package wslat

import (
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func storeContract(t *testing.T, mk func(now func() time.Time) Store, setNow func(Store, func() time.Time)) {
	t.Helper()
	now := time.Unix(1_700_000_000, 0)
	clock := func() time.Time { return now }
	s := mk(clock)
	if _, ok, _ := s.Get("a"); ok {
		t.Fatal("空库不应有 a")
	}
	s.Put("a", []byte("1"), 0)
	s.Put("user/b", []byte("2"), 0)
	s.Put("user/a", []byte("3"), 0)
	if v, ok, _ := s.Get("a"); !ok || string(v) != "1" {
		t.Fatal("读回 a")
	}
	if ks, _ := s.List("user/"); fmt.Sprint(ks) != "[user/a user/b]" {
		t.Fatalf("List 应升序且只含前缀: %v", ks)
	}
	// 拿到的是拷贝，改它影响不到库里
	v, _, _ := s.Get("a")
	v[0] = 'X'
	if v2, _, _ := s.Get("a"); string(v2) != "1" {
		t.Fatal("Get 应返回副本")
	}
	s.Delete("a")
	if _, ok, _ := s.Get("a"); ok {
		t.Fatal("删除后不应存在")
	}
	// 过期
	s.Put("tmp", []byte("x"), time.Minute)
	now = now.Add(30 * time.Second)
	if _, ok, _ := s.Get("tmp"); !ok {
		t.Fatal("未到期应存在")
	}
	now = now.Add(31 * time.Second)
	if _, ok, _ := s.Get("tmp"); ok {
		t.Fatal("到期应消失")
	}
	if ks, _ := s.List("tmp"); len(ks) != 0 {
		t.Fatal("到期不应出现在 List")
	}
	// 100 个一起抢，只能成 1 个
	var wg sync.WaitGroup
	var mu sync.Mutex
	wins := 0
	for i := 0; i < 100; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			ok, err := s.PutIfAbsent("name/alice", []byte(fmt.Sprint(i)), 0)
			if err != nil {
				t.Error(err)
			}
			if ok {
				mu.Lock()
				wins++
				mu.Unlock()
			}
		}(i)
	}
	wg.Wait()
	if wins != 1 {
		t.Fatalf("PutIfAbsent 必须原子：成功 %d 次", wins)
	}
	// 过期了就能重新占
	s.PutIfAbsent("lease", []byte("a"), time.Second)
	now = now.Add(2 * time.Second)
	if ok, _ := s.PutIfAbsent("lease", []byte("b"), 0); !ok {
		t.Fatal("过期后应可重新写入")
	}
}

func TestMemStoreContract(t *testing.T) {
	var ms *MemStore
	storeContract(t, func(now func() time.Time) Store { ms = NewMemStore(); ms.Now = now; return ms }, nil)
}

func TestFileStoreContractAndRecovery(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "db.log")
	var fs *FileStore
	storeContract(t, func(now func() time.Time) Store {
		var err error
		fs, err = OpenFileStore(p)
		if err != nil {
			t.Fatal(err)
		}
		fs.SyncWrites = false
		fs.mem.Now = now
		return fs
	}, nil)
	fs.Put("keep", []byte("v1"), 0)
	fs.Put("keep", []byte("v2"), 0)
	fs.Put("gone", []byte("x"), 0)
	fs.Delete("gone")
	fs.Close()

	// 假装崩溃：日志末尾留半行
	f, _ := os.OpenFile(p, os.O_APPEND|os.O_WRONLY, 0o600)
	f.WriteString(`{"op":"put","k":"half","v":"AAAA`)
	f.Close()

	fs2, err := OpenFileStore(p)
	if err != nil {
		t.Fatal(err)
	}
	fs2.SyncWrites = false
	if v, ok, _ := fs2.Get("keep"); !ok || string(v) != "v2" {
		t.Fatalf("重放后应得到最新值，got %q %v", v, ok)
	}
	if _, ok, _ := fs2.Get("gone"); ok {
		t.Fatal("已删除的不应复活")
	}
	if _, ok, _ := fs2.Get("half"); ok {
		t.Fatal("半行记录应被忽略")
	}
	// 后面接着写的不能跟着丢
	fs2.Put("after", []byte("ok"), 0)
	fs2.Close()
	fs3, _ := OpenFileStore(p)
	if v, ok, _ := fs3.Get("after"); !ok || string(v) != "ok" {
		t.Fatal("崩溃恢复后的新写入应能持久化")
	}
	// 压缩完日志变小，内容不变
	for i := 0; i < 500; i++ {
		fs3.SyncWrites = false
		fs3.Put("hot", []byte(fmt.Sprint(i)), 0)
	}
	before := fs3.Ops()
	if err := fs3.Compact(); err != nil {
		t.Fatal(err)
	}
	if fs3.Ops() >= before/10 {
		t.Fatalf("压缩应显著缩小日志: %d → %d", before, fs3.Ops())
	}
	fs3.Put("post", []byte("c"), 0) // 压缩后仍可写
	fs3.Close()
	fs4, _ := OpenFileStore(p)
	defer fs4.Close()
	for k, want := range map[string]string{"hot": "499", "keep": "v2", "after": "ok", "post": "c"} {
		if v, ok, _ := fs4.Get(k); !ok || string(v) != want {
			t.Fatalf("压缩后 %s: want %s got %q", k, want, v)
		}
	}
}
