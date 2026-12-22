package wslat

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestPBKDF2Vectors(t *testing.T) {
	for _, v := range []struct {
		pw, salt string
		iter, n  int
		want     string
	}{
		{"password", "salt", 1, 32, "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"},
		{"password", "salt", 2, 32, "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43"},
		{"password", "salt", 4096, 32, "c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a"},
		{"passwordPASSWORDpassword", "saltSALTsaltSALTsaltSALTsaltSALTsalt", 4096, 40,
			"348c89dbcbd32b2f32d814b8116e84cf2b17347ebc1800181c4e2a1fb8dd53e1c635518c7dac47e9"},
	} {
		if got := hex.EncodeToString(pbkdf2SHA256([]byte(v.pw), []byte(v.salt), v.iter, v.n)); got != v.want {
			t.Errorf("pbkdf2(%s,%d): got %s want %s", v.pw, v.iter, got, v.want)
		}
	}
}

type acctEnv struct {
	a   *Accounts
	g   *Guard
	srv *httptest.Server
	clk *clock
}

func newAcctEnv(t *testing.T) *acctEnv {
	c := newClock()
	g := NewGuard(GuardConfig{Rules: NanoLinkRules(), TokenKey: []byte("secret"), Now: c.now})
	st := NewMemStore()
	st.Now = c.now
	a := NewAccounts(AccountsConfig{Store: st, Guard: g, Iterations: 50, Now: c.now,
		LoginRate: RateLimit{PerSec: 1000, Burst: 1000}, MaxSaveBytes: 1024, MaxSaveKeys: 3, LockAfter: 3})
	srv := httptest.NewServer(a.Handler())
	t.Cleanup(srv.Close)
	return &acctEnv{a, g, srv, c}
}

func (e *acctEnv) do(method, path, token, body string, hdr ...string) (*http.Response, string) {
	req, _ := http.NewRequest(method, e.srv.URL+path, strings.NewReader(body))
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		panic(err)
	}
	defer resp.Body.Close()
	var b bytes.Buffer
	b.ReadFrom(resp.Body)
	return resp, b.String()
}

func TestAccountsRegisterLogin(t *testing.T) {
	e := newAcctEnv(t)
	cred := func(n, p string) string {
		b, _ := json.Marshal(map[string]string{"name": n, "password": p})
		return string(b)
	}
	if r, _ := e.do("POST", "/api/register", "", cred("Alice", "hunter2hunter2")); r.StatusCode != 201 {
		t.Fatalf("注册应 201: %d", r.StatusCode)
	}
	if r, _ := e.do("POST", "/api/register", "", cred("alice", "another-pass")); r.StatusCode != 409 {
		t.Fatalf("用户名大小写无关且唯一，应 409: %d", r.StatusCode)
	}
	if r, _ := e.do("POST", "/api/register", "", cred("a!", "hunter2hunter2")); r.StatusCode != 400 {
		t.Fatal("非法用户名应 400")
	}
	if r, _ := e.do("POST", "/api/register", "", cred("bobby", "short")); r.StatusCode != 400 {
		t.Fatal("过短密码应 400")
	}
	// 库里可不能出现明文密码
	raw, _, _ := e.a.cfg.Store.Get("acct/alice")
	if bytes.Contains(raw, []byte("hunter2")) {
		t.Fatal("明文密码泄漏到存储")
	}
	r, body := e.do("POST", "/api/login", "", cred("ALICE", "hunter2hunter2"))
	if r.StatusCode != 200 {
		t.Fatalf("登录应 200: %d %s", r.StatusCode, body)
	}
	var out struct{ Token, Uid string }
	json.Unmarshal([]byte(body), &out)
	if uid, err := e.g.VerifyToken(out.Token); err != nil || uid != "alice" || out.Uid != "alice" {
		t.Fatalf("令牌应能被 Guard 校验（同一把钥匙）: %q %v", uid, err)
	}
	// 密码错和用户不存在，回的 401 和提示要一模一样
	r1, b1 := e.do("POST", "/api/login", "", cred("alice", "wrong-password"))
	r2, b2 := e.do("POST", "/api/login", "", cred("nobody", "wrong-password"))
	if r1.StatusCode != 401 || r2.StatusCode != 401 || b1 != b2 {
		t.Fatalf("不应泄露账号是否存在: %d/%d %q %q", r1.StatusCode, r2.StatusCode, b1, b2)
	}
}

func TestLoginLockout(t *testing.T) {
	e := newAcctEnv(t)
	e.a.Register("carol", "correct-horse")
	for i := 0; i < 3; i++ { // LockAfter=3
		if _, _, err := e.a.Login("carol", "bad"); err != ErrBadLogin {
			t.Fatalf("第 %d 次应为口令错误: %v", i, err)
		}
	}
	if _, _, err := e.a.Login("carol", "correct-horse"); err != ErrLocked {
		t.Fatalf("锁定期间即使口令正确也应拒绝: %v", err)
	}
	e.clk.adv(6 * time.Minute)
	if _, _, err := e.a.Login("carol", "correct-horse"); err != nil {
		t.Fatalf("锁定到期后应可登录: %v", err)
	}
}

func TestSavesAPI(t *testing.T) {
	e := newAcctEnv(t)
	e.a.Register("dave", "password-dave")
	e.a.Register("erin", "password-erin")
	tokD, _, _ := e.a.Login("dave", "password-dave")
	tokE, _, _ := e.a.Login("erin", "password-erin")

	if r, _ := e.do("GET", "/api/saves", "", ""); r.StatusCode != 401 {
		t.Fatal("未登录应 401")
	}
	if r, _ := e.do("PUT", "/api/save/slot1", "garbage", "x"); r.StatusCode != 401 {
		t.Fatal("坏令牌应 401")
	}
	if r, _ := e.do("PUT", "/api/save/slot1", tokD, "level=3", "X-Expected-Version", "0"); r.StatusCode != 204 || r.Header.Get("ETag") != "1" {
		t.Fatalf("首次写入(期望版本 0)应成功，ETag=1: %d %s", r.StatusCode, r.Header.Get("ETag"))
	}
	if r, _ := e.do("PUT", "/api/save/slot1", tokD, "level=4", "X-Expected-Version", "0"); r.StatusCode != 409 {
		t.Fatalf("版本冲突应 409: %d", r.StatusCode)
	}
	if r, _ := e.do("PUT", "/api/save/slot1", tokD, "level=4", "X-Expected-Version", "1"); r.StatusCode != 204 || r.Header.Get("ETag") != "2" {
		t.Fatal("期望版本正确应成功并递增")
	}
	r, body := e.do("GET", "/api/save/slot1", tokD, "")
	if r.StatusCode != 200 || body != "level=4" || r.Header.Get("ETag") != "2" {
		t.Fatalf("读回: %d %q etag=%s", r.StatusCode, body, r.Header.Get("ETag"))
	}
	// 用户隔离
	if r, _ := e.do("GET", "/api/save/slot1", tokE, ""); r.StatusCode != 404 {
		t.Fatal("erin 不应读到 dave 的存档")
	}
	// 非法 key / 过大 / 数量上限
	if r, _ := e.do("GET", "/api/save/..%2Fetc", tokD, ""); r.StatusCode == 200 {
		t.Fatal("路径穿越必须被拒")
	}
	if r, _ := e.do("PUT", "/api/save/big", tokD, strings.Repeat("x", 2000)); r.StatusCode != 413 {
		t.Fatalf("超限应 413: %d", r.StatusCode)
	}
	e.do("PUT", "/api/save/s2", tokD, "1")
	e.do("PUT", "/api/save/s3", tokD, "1")
	if r, _ := e.do("PUT", "/api/save/s4", tokD, "1"); r.StatusCode != 403 {
		t.Fatalf("数量上限(3)应 403: %d", r.StatusCode)
	}
	if r, _ := e.do("PUT", "/api/save/slot1", tokD, "level=5"); r.StatusCode != 204 {
		t.Fatal("覆盖已有存档不受数量上限影响")
	}
	_, lst := e.do("GET", "/api/saves", tokD, "")
	if !strings.Contains(lst, `"slot1"`) || !strings.Contains(lst, `"s3"`) {
		t.Fatalf("列表: %s", lst)
	}
	e.do("DELETE", "/api/save/slot1", tokD, "")
	if r, _ := e.do("GET", "/api/save/slot1", tokD, ""); r.StatusCode != 404 {
		t.Fatal("删除后应 404")
	}
}

func TestGuardUIDAndSharedBanStore(t *testing.T) {
	c := newClock()
	shared := NewMemStore()
	shared.Now = c.now
	g1 := NewGuard(GuardConfig{Rules: NanoLinkRules(), BanStore: shared, Now: c.now})
	g2 := NewGuard(GuardConfig{Rules: NanoLinkRules(), BanStore: shared, Now: c.now})
	g1.Ban("5.5.5.5", time.Minute)
	if !g2.isBanned("5.5.5.5", c.now()) {
		t.Fatal("节点 1 的封禁应在节点 2 生效（共享 Store）")
	}
	c.adv(2 * time.Minute)
	if g2.isBanned("5.5.5.5", c.now()) {
		t.Fatal("到期应自动解封")
	}
	g1.Ban("6.6.6.6", time.Hour)
	g2.Unban("6.6.6.6")
	if g1.isBanned("6.6.6.6", c.now()) {
		t.Fatal("解封应跨节点生效")
	}
	// 踢多了会封，封禁记录也进共享 Store
	g3 := NewGuard(GuardConfig{Rules: NanoLinkRules(), BanStore: shared, BanAfterKicks: 2, Now: c.now})
	g3.recordKick("7.7.7.7", c.now())
	g3.recordKick("7.7.7.7", c.now())
	if !g1.isBanned("7.7.7.7", c.now()) {
		t.Fatal("踢出累计封禁应写入共享存储")
	}
	_ = fmt.Sprint
}
