// accounts.go  账号、登录、存档的最小实现 (HTTP + Store)，令牌和 Guard 是同一套
//
//	POST /api/register   {"name","password"}            201
//	POST /api/login      {"name","password"}            {"token","uid","expires"}
//	GET  /api/saves                                     {"keys":[...]}
//	GET  /api/save/{key}                                存档内容，ETag 是版本号
//	PUT  /api/save/{key}   (X-Expected-Version: n)      版本对不上回 409；n=0 表示"必须还不存在"
//	DELETE /api/save/{key}
//
// 鉴权走 Authorization: Bearer <token>，登录时发的，WebSocket 的 ?token= 也认它。
//
// 几个跟安全有关的点：
//   - 密码是 PBKDF2-HMAC-SHA256，每个账号单独的盐，默认 12 万次，常量时间比较
//   - 用户名不存在也照样算一次哈希，免得从耗时上猜出账号在不在
//   - 连续输错锁账号，再加 IP 限速，防爆破
//   - 存档大小和个数有上限，key 只许 [A-Za-z0-9_.-]
//
// 要留意：锁定和限速的计数都在内存里，多节点是各记各的。存档版本检查靠进程内的锁，
// 多个节点同时写同一份存档的话，得自己给 Store 做 CAS。
package wslat

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

func pbkdf2SHA256(pw, salt []byte, iter, keyLen int) []byte {
	prf := hmac.New(sha256.New, pw)
	const hLen = 32
	out := make([]byte, 0, ((keyLen+hLen-1)/hLen)*hLen)
	for block := 1; len(out) < keyLen; block++ {
		prf.Reset()
		prf.Write(salt)
		prf.Write([]byte{byte(block >> 24), byte(block >> 16), byte(block >> 8), byte(block)})
		u := prf.Sum(nil)
		t := append([]byte(nil), u...)
		for i := 1; i < iter; i++ {
			prf.Reset()
			prf.Write(u)
			u = prf.Sum(u[:0])
			for j := range t {
				t[j] ^= u[j]
			}
		}
		out = append(out, t...)
	}
	return out[:keyLen]
}

type AccountsConfig struct {
	Store        Store
	Guard        *Guard // 拿它的 TokenKey 签发和校验令牌，所以 TokenKey 必填
	Iterations   int    // PBKDF2 迭代次数，默认 120000
	TokenTTL     time.Duration
	MaxSaveBytes int // 单个存档最大多少，默认 256KiB
	MaxSaveKeys  int // 每人最多几个存档，默认 64
	LockAfter    int // 连错几次锁号，默认 5
	LockFor      time.Duration
	LoginRate    RateLimit // 每个 IP 登录/注册的频率，默认 1/s，可以攒 5 次
	Now          func() time.Time
}

type Accounts struct {
	cfg   AccountsConfig
	mu    sync.Mutex // 护着存档的读改写和失败计数
	fails map[string]*failState
	ipBk  map[string]*bucket
	dummy []byte
}

type failState struct {
	n     int
	until time.Time
}

type acctRec struct {
	Salt    string `json:"salt"`
	Hash    string `json:"hash"`
	Iter    int    `json:"iter"`
	Created int64  `json:"created"`
}

var (
	reName = regexp.MustCompile(`^[a-zA-Z0-9_]{3,24}$`)
	reKey  = regexp.MustCompile(`^[a-zA-Z0-9_.-]{1,64}$`)

	ErrBadName   = errors.New("用户名需为 3-24 位字母数字下划线")
	ErrBadPass   = errors.New("密码长度需为 8-128")
	ErrNameTaken = errors.New("用户名已被占用")
	ErrBadLogin  = errors.New("用户名或密码错误")
	ErrLocked    = errors.New("尝试次数过多，请稍后再试")
)

func NewAccounts(cfg AccountsConfig) *Accounts {
	if cfg.Iterations <= 0 {
		cfg.Iterations = 120000
	}
	if cfg.TokenTTL <= 0 {
		cfg.TokenTTL = 24 * time.Hour
	}
	if cfg.MaxSaveBytes <= 0 {
		cfg.MaxSaveBytes = 256 << 10
	}
	if cfg.MaxSaveKeys <= 0 {
		cfg.MaxSaveKeys = 64
	}
	if cfg.LockAfter <= 0 {
		cfg.LockAfter = 5
	}
	if cfg.LockFor <= 0 {
		cfg.LockFor = 5 * time.Minute
	}
	if cfg.LoginRate.PerSec == 0 {
		cfg.LoginRate = RateLimit{PerSec: 1, Burst: 5}
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	a := &Accounts{cfg: cfg, fails: map[string]*failState{}, ipBk: map[string]*bucket{}}
	a.dummy = pbkdf2SHA256([]byte("x"), []byte("0123456789abcdef"), cfg.Iterations, 32)
	return a
}

func acctKey(uid string) string { return "acct/" + uid }

func (a *Accounts) Register(name, pass string) error {
	if !reName.MatchString(name) {
		return ErrBadName
	}
	if len(pass) < 8 || len(pass) > 128 {
		return ErrBadPass
	}
	uid := strings.ToLower(name)
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return err
	}
	rec, _ := json.Marshal(acctRec{
		Salt: base64.StdEncoding.EncodeToString(salt), Iter: a.cfg.Iterations, Created: a.cfg.Now().Unix(),
		Hash: base64.StdEncoding.EncodeToString(pbkdf2SHA256([]byte(pass), salt, a.cfg.Iterations, 32)),
	})
	ok, err := a.cfg.Store.PutIfAbsent(acctKey(uid), rec, 0) // 这一步要原子，用户名才不会重
	if err != nil {
		return err
	}
	if !ok {
		return ErrNameTaken
	}
	return nil
}

// Login 验密码、发令牌，返回 (token, uid)
func (a *Accounts) Login(name, pass string) (string, string, error) {
	uid := strings.ToLower(name)
	now := a.cfg.Now()
	a.mu.Lock()
	fs := a.fails[uid]
	if fs != nil && now.Before(fs.until) {
		a.mu.Unlock()
		return "", "", ErrLocked
	}
	a.mu.Unlock()

	raw, ok, err := a.cfg.Store.Get(acctKey(uid))
	if err != nil {
		return "", "", err
	}
	var rec acctRec
	good := false
	if ok && json.Unmarshal(raw, &rec) == nil {
		salt, _ := base64.StdEncoding.DecodeString(rec.Salt)
		want, _ := base64.StdEncoding.DecodeString(rec.Hash)
		got := pbkdf2SHA256([]byte(pass), salt, rec.Iter, len(want))
		good = len(want) > 0 && subtle.ConstantTimeCompare(got, want) == 1
	} else {
		subtle.ConstantTimeCompare(pbkdf2SHA256([]byte(pass), []byte("0123456789abcdef"), a.cfg.Iterations, 32), a.dummy) // 账号不存在也要花一样的时间 (¬_¬)
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if !good {
		if fs == nil {
			fs = &failState{}
			a.fails[uid] = fs
		}
		if fs.n++; fs.n >= a.cfg.LockAfter {
			fs.until, fs.n = now.Add(a.cfg.LockFor), 0
		}
		return "", "", ErrBadLogin
	}
	delete(a.fails, uid)
	return a.cfg.Guard.IssueToken(uid, a.cfg.TokenTTL), uid, nil
}

// Authenticate 从 Authorization: Bearer 里拿令牌校验，返回 uid
func (a *Accounts) Authenticate(r *http.Request) (string, error) {
	h := r.Header.Get("Authorization")
	if !strings.HasPrefix(h, "Bearer ") {
		return "", errToken
	}
	return a.cfg.Guard.VerifyToken(strings.TrimPrefix(h, "Bearer "))
}

func (a *Accounts) ipAllowed(ip string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	b := a.ipBk[ip]
	if b == nil {
		if len(a.ipBk) > 10000 { // 不然 IP 一多内存就被撑爆了
			a.ipBk = map[string]*bucket{}
		}
		b = newBucket(a.cfg.LoginRate)
		a.ipBk[ip] = b
	}
	return b.take(1, a.cfg.Now())
}

// ==== 存档 ====

type saveRec struct {
	V    int    `json:"v"`
	Data string `json:"data"` // base64
}

func saveKey(uid, key string) string { return "save/" + uid + "/" + key }

// Handler 是 /api/ 下面那些路由，自己挂：http.Handle("/api/", a.Handler())
func (a *Accounts) Handler() http.Handler {
	mux := http.NewServeMux()
	jsonOut := func(w http.ResponseWriter, code int, v any) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(code)
		json.NewEncoder(w).Encode(v)
	}
	fail := func(w http.ResponseWriter, code int, msg string) { jsonOut(w, code, map[string]string{"error": msg}) }
	cred := func(w http.ResponseWriter, r *http.Request) (name, pass string, ok bool) {
		if !a.ipAllowed(hostOnly(r.RemoteAddr)) {
			fail(w, http.StatusTooManyRequests, "请求过于频繁")
			return
		}
		var in struct{ Name, Password string }
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&in); err != nil {
			fail(w, http.StatusBadRequest, "请求格式错误")
			return
		}
		return in.Name, in.Password, true
	}
	mux.HandleFunc("POST /api/register", func(w http.ResponseWriter, r *http.Request) {
		name, pass, ok := cred(w, r)
		if !ok {
			return
		}
		switch err := a.Register(name, pass); {
		case err == nil:
			jsonOut(w, http.StatusCreated, map[string]string{"uid": strings.ToLower(name)})
		case errors.Is(err, ErrNameTaken):
			fail(w, http.StatusConflict, err.Error())
		case errors.Is(err, ErrBadName), errors.Is(err, ErrBadPass):
			fail(w, http.StatusBadRequest, err.Error())
		default:
			fail(w, http.StatusInternalServerError, "服务器错误")
		}
	})
	mux.HandleFunc("POST /api/login", func(w http.ResponseWriter, r *http.Request) {
		name, pass, ok := cred(w, r)
		if !ok {
			return
		}
		tok, uid, err := a.Login(name, pass)
		switch {
		case err == nil:
			jsonOut(w, http.StatusOK, map[string]any{"token": tok, "uid": uid, "expires": a.cfg.Now().Add(a.cfg.TokenTTL).Unix()})
		case errors.Is(err, ErrLocked):
			fail(w, http.StatusTooManyRequests, err.Error())
		case errors.Is(err, ErrBadLogin):
			fail(w, http.StatusUnauthorized, err.Error())
		default:
			fail(w, http.StatusInternalServerError, "服务器错误")
		}
	})
	authed := func(h func(w http.ResponseWriter, r *http.Request, uid string)) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			uid, err := a.Authenticate(r)
			if err != nil {
				fail(w, http.StatusUnauthorized, "未登录或令牌无效")
				return
			}
			h(w, r, uid)
		}
	}
	mux.HandleFunc("GET /api/saves", authed(func(w http.ResponseWriter, r *http.Request, uid string) {
		ks, _ := a.cfg.Store.List("save/" + uid + "/")
		for i := range ks {
			ks[i] = strings.TrimPrefix(ks[i], "save/"+uid+"/")
		}
		jsonOut(w, http.StatusOK, map[string]any{"keys": ks})
	}))
	mux.HandleFunc("GET /api/save/{key}", authed(func(w http.ResponseWriter, r *http.Request, uid string) {
		key := r.PathValue("key")
		if !reKey.MatchString(key) {
			fail(w, http.StatusBadRequest, "非法存档名")
			return
		}
		raw, ok, _ := a.cfg.Store.Get(saveKey(uid, key))
		if !ok {
			fail(w, http.StatusNotFound, "不存在")
			return
		}
		var rec saveRec
		json.Unmarshal(raw, &rec)
		data, _ := base64.StdEncoding.DecodeString(rec.Data)
		w.Header().Set("ETag", strconv.Itoa(rec.V))
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Write(data)
	}))
	mux.HandleFunc("PUT /api/save/{key}", authed(func(w http.ResponseWriter, r *http.Request, uid string) {
		key := r.PathValue("key")
		if !reKey.MatchString(key) {
			fail(w, http.StatusBadRequest, "非法存档名")
			return
		}
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, int64(a.cfg.MaxSaveBytes)))
		if err != nil {
			fail(w, http.StatusRequestEntityTooLarge, "存档过大")
			return
		}
		a.mu.Lock()
		defer a.mu.Unlock()
		cur := 0
		raw, exists, _ := a.cfg.Store.Get(saveKey(uid, key))
		if exists {
			var rec saveRec
			json.Unmarshal(raw, &rec)
			cur = rec.V
		}
		if h := r.Header.Get("X-Expected-Version"); h != "" {
			if want, err := strconv.Atoi(h); err != nil || want != cur {
				w.Header().Set("ETag", strconv.Itoa(cur))
				fail(w, http.StatusConflict, "版本冲突")
				return
			}
		}
		if !exists {
			if ks, _ := a.cfg.Store.List("save/" + uid + "/"); len(ks) >= a.cfg.MaxSaveKeys {
				fail(w, http.StatusForbidden, "存档数量已达上限")
				return
			}
		}
		nv, _ := json.Marshal(saveRec{V: cur + 1, Data: base64.StdEncoding.EncodeToString(body)})
		if err := a.cfg.Store.Put(saveKey(uid, key), nv, 0); err != nil {
			fail(w, http.StatusInternalServerError, "服务器错误")
			return
		}
		w.Header().Set("ETag", strconv.Itoa(cur+1))
		w.WriteHeader(http.StatusNoContent)
	}))
	mux.HandleFunc("DELETE /api/save/{key}", authed(func(w http.ResponseWriter, r *http.Request, uid string) {
		key := r.PathValue("key")
		if !reKey.MatchString(key) {
			fail(w, http.StatusBadRequest, "非法存档名")
			return
		}
		a.cfg.Store.Delete(saveKey(uid, key))
		w.WriteHeader(http.StatusNoContent)
	}))
	return mux
}
