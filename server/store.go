// store.go  很薄的 KV 存储接口，账号、存档、封禁表、房间检查点都放这上面
//
// 自带两个实现：
//   - MemStore 全在内存，支持过期，测试和临时数据用
//   - FileStore 追加写日志（一行一个 JSON）+ 内存索引。写一半崩了那半行会忽略，可以压缩。
//     只能单进程用！别让几个进程写同一个文件。
//     要多机共享就自己实现 Store（Redis、SQL、etcd 都行，就 5 个方法）
//
// PutIfAbsent 一定要原子，注册时用户名唯一全靠它
package wslat

import (
	"bufio"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"sort"
	"strings"
	"sync"
	"time"
)

type Store interface {
	Get(key string) (val []byte, ok bool, err error)
	// Put 写入，ttl>0 到时间过期，0 不过期
	Put(key string, val []byte, ttl time.Duration) error
	// PutIfAbsent key 不在（或过期了）才写，返回写没写成。要原子
	PutIfAbsent(key string, val []byte, ttl time.Duration) (bool, error)
	Delete(key string) error
	// List 列出 prefix 开头、没过期的 key，升序
	List(prefix string) ([]string, error)
}

type memEntry struct {
	val []byte
	exp time.Time // 零值就是不过期
}

// MemStore 内存版
type MemStore struct {
	mu  sync.Mutex
	m   map[string]memEntry
	Now func() time.Time
}

func NewMemStore() *MemStore { return &MemStore{m: map[string]memEntry{}, Now: time.Now} }

func (s *MemStore) live(k string) (memEntry, bool) {
	e, ok := s.m[k]
	if ok && !e.exp.IsZero() && !s.Now().Before(e.exp) {
		delete(s.m, k)
		return memEntry{}, false
	}
	return e, ok
}

func (s *MemStore) expAt(ttl time.Duration) time.Time {
	if ttl <= 0 {
		return time.Time{}
	}
	return s.Now().Add(ttl)
}

func (s *MemStore) Get(k string) ([]byte, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.live(k)
	if !ok {
		return nil, false, nil
	}
	return append([]byte(nil), e.val...), true, nil
}

func (s *MemStore) Put(k string, v []byte, ttl time.Duration) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.m[k] = memEntry{append([]byte(nil), v...), s.expAt(ttl)}
	return nil
}

func (s *MemStore) PutIfAbsent(k string, v []byte, ttl time.Duration) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.live(k); ok {
		return false, nil
	}
	s.m[k] = memEntry{append([]byte(nil), v...), s.expAt(ttl)}
	return true, nil
}

func (s *MemStore) Delete(k string) error {
	s.mu.Lock()
	delete(s.m, k)
	s.mu.Unlock()
	return nil
}

func (s *MemStore) List(prefix string) ([]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []string
	for k := range s.m {
		if strings.HasPrefix(k, prefix) {
			if _, ok := s.live(k); ok {
				out = append(out, k)
			}
		}
	}
	sort.Strings(out)
	return out, nil
}

// ---------------------------------------------------------------- FileStore

type logRec struct {
	Op  string `json:"op"` // put | del
	K   string `json:"k"`
	V   string `json:"v,omitempty"` // base64
	Exp int64  `json:"exp,omitempty"`
}

// FileStore 追加日志 + 内存索引。先落盘再改内存，SyncWrites 打开就每次 fsync
type FileStore struct {
	mem        *MemStore
	mu         sync.Mutex // 写日志和改内存得排队做，顺序才对得上
	path       string
	f          *os.File
	ops        int
	SyncWrites bool
}

var ErrClosed = errors.New("store closed")

// OpenFileStore 打开或新建日志并重放，末尾写坏/写了一半的记录直接忽略
func OpenFileStore(path string) (*FileStore, error) {
	fs := &FileStore{mem: NewMemStore(), path: path, SyncWrites: true}
	if f, err := os.Open(path); err == nil {
		sc := bufio.NewScanner(f)
		sc.Buffer(make([]byte, 1<<20), 64<<20)
		for sc.Scan() {
			var r logRec
			if json.Unmarshal(sc.Bytes(), &r) != nil {
				continue // 半行或者坏掉的，跳过
			}
			fs.apply(r)
			fs.ops++
		}
		f.Close()
	} else if !os.IsNotExist(err) {
		return nil, err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return nil, err
	}
	// 上次崩溃可能留了没换行的半行，先补个换行，不然新记录会粘上去一起丢
	if st, err := f.Stat(); err == nil && st.Size() > 0 {
		if rf, err := os.Open(path); err == nil {
			b := make([]byte, 1)
			if _, err := rf.ReadAt(b, st.Size()-1); err == nil && b[0] != '\n' {
				f.Write([]byte("\n"))
			}
			rf.Close()
		}
	}
	fs.f = f
	return fs, nil
}

func (s *FileStore) apply(r logRec) {
	switch r.Op {
	case "put":
		v, err := base64.StdEncoding.DecodeString(r.V)
		if err != nil {
			return
		}
		e := memEntry{val: v}
		if r.Exp != 0 {
			e.exp = time.Unix(0, r.Exp)
			if !s.mem.Now().Before(e.exp) {
				delete(s.mem.m, r.K)
				return
			}
		}
		s.mem.m[r.K] = e
	case "del":
		delete(s.mem.m, r.K)
	}
}

func (s *FileStore) append(r logRec) error {
	if s.f == nil {
		return ErrClosed
	}
	b, _ := json.Marshal(r)
	if _, err := s.f.Write(append(b, '\n')); err != nil {
		return err
	}
	if s.SyncWrites {
		if err := s.f.Sync(); err != nil {
			return err
		}
	}
	s.ops++
	return nil
}

func (s *FileStore) Get(k string) ([]byte, bool, error) { return s.mem.Get(k) }
func (s *FileStore) List(p string) ([]string, error)    { return s.mem.List(p) }

func (s *FileStore) putRec(k string, v []byte, ttl time.Duration) logRec {
	r := logRec{Op: "put", K: k, V: base64.StdEncoding.EncodeToString(v)}
	if ttl > 0 {
		r.Exp = s.mem.Now().Add(ttl).UnixNano()
	}
	return r
}

func (s *FileStore) Put(k string, v []byte, ttl time.Duration) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.append(s.putRec(k, v, ttl)); err != nil {
		return err
	}
	return s.mem.Put(k, v, ttl)
}

func (s *FileStore) PutIfAbsent(k string, v []byte, ttl time.Duration) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok, _ := s.mem.Get(k); ok {
		return false, nil
	}
	if err := s.append(s.putRec(k, v, ttl)); err != nil {
		return false, err
	}
	return true, s.mem.Put(k, v, ttl)
}

func (s *FileStore) Delete(k string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.append(logRec{Op: "del", K: k}); err != nil {
		return err
	}
	return s.mem.Delete(k)
}

// Compact 只留现在还活着的数据重写一遍（原子替换），日志膨胀得厉害时调
func (s *FileStore) Compact() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	tmp := s.path + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	s.mem.mu.Lock()
	n := 0
	for k, e := range s.mem.m {
		if !e.exp.IsZero() && !s.mem.Now().Before(e.exp) {
			continue
		}
		r := logRec{Op: "put", K: k, V: base64.StdEncoding.EncodeToString(e.val)}
		if !e.exp.IsZero() {
			r.Exp = e.exp.UnixNano()
		}
		b, _ := json.Marshal(r)
		f.Write(append(b, '\n'))
		n++
	}
	s.mem.mu.Unlock()
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	f.Close()
	s.f.Close()
	if err := os.Rename(tmp, s.path); err != nil {
		return err
	}
	nf, err := os.OpenFile(s.path, os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		s.f = nil
		return err
	}
	s.f, s.ops = nf, n
	return nil
}

// Ops 日志里有多少条，用来判断该不该 Compact
func (s *FileStore) Ops() int { s.mu.Lock(); defer s.mu.Unlock(); return s.ops }

func (s *FileStore) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.f == nil {
		return nil
	}
	err := s.f.Close()
	s.f = nil
	return err
}
