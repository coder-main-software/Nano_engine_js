package wslat

import (
	"bytes"
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestStaticHandler(t *testing.T) {
	dir := t.TempDir()
	put := func(rel string, data []byte) {
		p := filepath.Join(dir, rel)
		os.MkdirAll(filepath.Dir(p), 0o755)
		os.WriteFile(p, data, 0o644)
	}
	body := bytes.Repeat([]byte("hello model "), 200)
	var gz bytes.Buffer
	zw := gzip.NewWriter(&gz)
	zw.Write(body)
	zw.Close()
	put("index.html", []byte("<html>hi</html>"))
	put("assets/manifest.json", []byte(`{"a":1}`))
	put("assets/duck.0123456789.glb", body)
	brBytes := bytes.Repeat([]byte("B"), gz.Len()) // 故意和 gz 一样大、一样的修改时间，ETag 要是没带编码就撞了
	put("assets/duck.0123456789.glb.br", brBytes)
	put("assets/duck.0123456789.glb.gz", gz.Bytes())
	same := time.Unix(1_700_000_000, 0)
	os.Chtimes(filepath.Join(dir, "assets/duck.0123456789.glb.br"), same, same)
	os.Chtimes(filepath.Join(dir, "assets/duck.0123456789.glb.gz"), same, same)
	put("gzonly.txt", body)
	put("gzonly.txt.gz", gz.Bytes())
	put("plain.bin", []byte("plain"))
	put(".secret", []byte("top secret"))
	put(".git/config", []byte("repo"))
	put("sub/other.txt", []byte("x")) // sub 目录故意不放 index.html
	os.WriteFile(filepath.Join(filepath.Dir(dir), "outside.txt"), []byte("OUTSIDE"), 0o644)
	srv := httptest.NewServer(StaticHandler(StaticOptions{Dir: dir, CSP: "default-src 'self'"}))
	defer srv.Close()

	get := func(method, p string, hdr ...string) (*http.Response, []byte) {
		req, _ := http.NewRequest(method, srv.URL+p, nil)
		for i := 0; i+1 < len(hdr); i += 2 {
			req.Header.Set(hdr[i], hdr[i+1])
		}
		tr := &http.Transport{DisableCompression: true} // 关掉 Go 客户端的自动解压，才看得到原始字节
		resp, err := (&http.Client{Transport: tr}).Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp, b
	}

	r, b := get("GET", "/assets/duck.0123456789.glb", "Accept-Encoding", "gzip, br")
	if r.Header.Get("Content-Encoding") != "br" || !bytes.Equal(b, brBytes) || r.Header.Get("Content-Type") != "model/gltf-binary" {
		t.Fatalf("应优先发 br 且类型按原扩展名: %v %q %q", r.Header, b, r.Header.Get("Content-Type"))
	}
	if !strings.Contains(r.Header.Get("Vary"), "Accept-Encoding") {
		t.Fatal("必须带 Vary: Accept-Encoding，否则 CDN 会把 br 发给不支持的客户端")
	}
	if cc := r.Header.Get("Cache-Control"); !strings.Contains(cc, "immutable") || !strings.Contains(cc, "31536000") {
		t.Fatalf("哈希文件应 immutable: %q", cc)
	}
	r, b = get("GET", "/assets/duck.0123456789.glb", "Accept-Encoding", "gzip")
	if r.Header.Get("Content-Encoding") != "gzip" || !bytes.Equal(b, gz.Bytes()) {
		t.Fatal("只接受 gzip 时发 gzip")
	}
	r, b = get("GET", "/assets/duck.0123456789.glb", "Accept-Encoding", "br;q=0, gzip;q=0")
	if r.Header.Get("Content-Encoding") != "" || !bytes.Equal(b, body) {
		t.Fatal("q=0 表示拒绝，应发原文件")
	}
	r, b = get("GET", "/assets/duck.0123456789.glb")
	if r.Header.Get("Content-Encoding") != "" || !bytes.Equal(b, body) {
		t.Fatal("不带 Accept-Encoding 发原文件")
	}
	// 没有 br 就退 gzip，都没有就发原文件
	if r, _ = get("GET", "/gzonly.txt", "Accept-Encoding", "br, gzip"); r.Header.Get("Content-Encoding") != "gzip" {
		t.Fatal("br 缺失应回落 gzip")
	}
	if r, b = get("GET", "/plain.bin", "Accept-Encoding", "br, gzip"); r.Header.Get("Content-Encoding") != "" || string(b) != "plain" {
		t.Fatal("没有预压缩版本应发原文件")
	}
	// Range 走原文件，回 206，没有 Content-Encoding
	r, b = get("GET", "/assets/duck.0123456789.glb", "Accept-Encoding", "br", "Range", "bytes=0-4")
	if r.StatusCode != 206 || r.Header.Get("Content-Encoding") != "" || string(b) != "hello" {
		t.Fatalf("Range 应对原文件生效: %d %q", r.StatusCode, b)
	}
	// 缓存策略
	if r, _ = get("GET", "/"); r.Header.Get("Cache-Control") != "no-cache" || !strings.Contains(string(b), "") {
		t.Fatalf("html no-cache: %q", r.Header.Get("Cache-Control"))
	}
	if r, _ = get("GET", "/assets/manifest.json"); r.Header.Get("Cache-Control") != "no-cache" {
		t.Fatal("manifest no-cache")
	}
	if r, _ = get("GET", "/plain.bin"); r.Header.Get("Cache-Control") != "public, max-age=3600" {
		t.Fatalf("普通资源短缓存: %q", r.Header.Get("Cache-Control"))
	}
	if r.Header.Get("X-Content-Type-Options") != "nosniff" || r.Header.Get("Content-Security-Policy") != "default-src 'self'" {
		t.Fatal("安全头")
	}
	// 条件请求
	r, _ = get("GET", "/plain.bin")
	etag := r.Header.Get("ETag")
	if r2, _ := get("GET", "/plain.bin", "If-None-Match", etag); r2.StatusCode != 304 {
		t.Fatalf("ETag 命中应 304: %d", r2.StatusCode)
	}
	// 不同编码 ETag 要不一样，不然缓存会把 br 和 gzip 搞混
	r1, _ := get("GET", "/assets/duck.0123456789.glb", "Accept-Encoding", "br")
	r2, _ := get("GET", "/assets/duck.0123456789.glb", "Accept-Encoding", "gzip")
	if r1.Header.Get("ETag") == r2.Header.Get("ETag") {
		t.Fatal("不同编码变体的 ETag 必须不同")
	}
	// HEAD 无正文
	if r, b = get("HEAD", "/plain.bin"); r.StatusCode != 200 || len(b) != 0 {
		t.Fatal("HEAD 无正文")
	}
	if r, _ = get("POST", "/plain.bin"); r.StatusCode != 405 {
		t.Fatal("POST 应 405")
	}
	// 这些都不该拿到：隐藏文件、.git、目录列表、直接要预压缩文件、路径穿越
	for _, p := range []string{"/.secret", "/.git/config", "/sub/", "/sub", "/assets/duck.0123456789.glb.br", "/gzonly.txt.gz",
		"/../outside.txt", "/%2e%2e/outside.txt", "/assets/../../outside.txt", "/..%2foutside.txt", "/nope"} {
		if r, b = get("GET", p); r.StatusCode == 200 || strings.Contains(string(b), "OUTSIDE") || strings.Contains(string(b), "secret") {
			t.Errorf("%s 应被拒绝，实际 %d %q", p, r.StatusCode, b)
		}
	}
}
