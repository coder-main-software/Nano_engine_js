// static.go  静态文件服务，配合 web/nano-pack.js 打出来的哈希文件和预压缩文件
//
//   - 客户端支持 br/gzip、又有对应的 <file>.br / <file>.gz，就直接发现成的（不耗 CPU），带 Vary
//   - 文件名里有 .<10位十六进制>. 的当不可变资源，缓存一年 + immutable；html 和 manifest.json 永远 no-cache，不然拿不到新哈希
//   - 只放 GET/HEAD；不列目录；点开头的路径不给；.br/.gz 不能直接访问；路径穿越一律 404；带 nosniff
//   - Range 请求走没压缩的原文件（对压缩后的内容切字节没意义）；支持 ETag / If-None-Match
package wslat

import (
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
)

type StaticOptions struct {
	Dir string
	CSP string // 填了就加 Content-Security-Policy 头
}

var reHashed = regexp.MustCompile(`\.[0-9a-f]{10}\.[A-Za-z0-9]+$`)

func init() {
	for ext, typ := range map[string]string{
		".glb": "model/gltf-binary", ".gltf": "model/gltf+json", ".ktx2": "image/ktx2", ".wasm": "application/wasm",
		".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".json": "application/json", ".bin": "application/octet-stream",
	} {
		mime.AddExtensionType(ext, typ)
	}
}

func StaticHandler(opt StaticOptions) http.Handler {
	root, _ := filepath.Abs(opt.Dir)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		clean := path.Clean("/" + r.URL.Path)
		for _, seg := range strings.Split(clean, "/") {
			if strings.HasPrefix(seg, ".") && seg != "" {
				http.NotFound(w, r)
				return
			}
		}
		if strings.HasSuffix(clean, ".br") || strings.HasSuffix(clean, ".gz") {
			http.NotFound(w, r)
			return
		}
		full := filepath.Join(root, filepath.FromSlash(clean))
		if rel, err := filepath.Rel(root, full); err != nil || strings.HasPrefix(rel, "..") {
			http.NotFound(w, r)
			return
		}
		st, err := os.Stat(full)
		if err == nil && st.IsDir() {
			full = filepath.Join(full, "index.html")
			clean = path.Join(clean, "index.html")
			st, err = os.Stat(full)
		}
		if err != nil || st.IsDir() {
			http.NotFound(w, r)
			return
		}
		h := w.Header()
		ctype := mime.TypeByExtension(filepath.Ext(full))
		if ctype == "" {
			ctype = "application/octet-stream"
		}
		h.Set("Content-Type", ctype)
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		if opt.CSP != "" {
			h.Set("Content-Security-Policy", opt.CSP)
		}
		switch {
		case reHashed.MatchString(clean):
			h.Set("Cache-Control", "public, max-age=31536000, immutable")
		case strings.HasSuffix(clean, ".html") || strings.HasSuffix(clean, "manifest.json"):
			h.Set("Cache-Control", "no-cache")
		default:
			h.Set("Cache-Control", "public, max-age=3600")
		}
		h.Add("Vary", "Accept-Encoding")

		file, encName := full, ""
		if r.Header.Get("Range") == "" {
			ae := r.Header.Get("Accept-Encoding")
			for _, c := range []struct{ name, ext string }{{"br", ".br"}, {"gzip", ".gz"}} {
				if acceptsEncoding(ae, c.name) {
					if cst, err := os.Stat(full + c.ext); err == nil && !cst.IsDir() {
						file, encName, st = full+c.ext, c.name, cst
						break
					}
				}
			}
		}
		f, err := os.Open(file)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		defer f.Close()
		if encName != "" {
			h.Set("Content-Encoding", encName)
		}
		h.Set("ETag", fmt.Sprintf(`"%x-%x-%s"`, st.Size(), st.ModTime().UnixNano(), encName))
		http.ServeContent(w, r, "", st.ModTime(), io.ReadSeeker(f))
	})
}

// acceptsEncoding 看 Accept-Encoding，q=0 算不要
func acceptsEncoding(header, name string) bool {
	for _, part := range strings.Split(header, ",") {
		p := strings.Split(strings.TrimSpace(part), ";")
		if strings.EqualFold(strings.TrimSpace(p[0]), name) {
			for _, param := range p[1:] {
				if kv := strings.SplitN(strings.TrimSpace(param), "=", 2); len(kv) == 2 && kv[0] == "q" && (kv[1] == "0" || kv[1] == "0.0") {
					return false
				}
			}
			return true
		}
	}
	return false
}
