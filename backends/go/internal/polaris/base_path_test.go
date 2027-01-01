package polaris

import (
	"context"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gorilla/websocket"
)

func TestBasePathValidation(t *testing.T) {
	for _, value := range []string{"no-slash", "//host", "/ops//", "/a/../b", "/./b", "/a%2fb", "/a?b", "/a#b", "/agent", "/ops/push/reports"} {
		if _, err := normalizeBasePath(value); err == nil {
			t.Errorf("unexpected valid mount %q", value)
		}
	}
	for value, want := range map[string]string{"": "", "/": "", "/ops/v1.0/": "/ops/v1.0", "/polaris": "/polaris"} {
		if got, err := normalizeBasePath(value); err != nil || got != want {
			t.Errorf("mount %q: got %q, %v", value, got, err)
		}
	}
}

func TestBasePathLifecycle(t *testing.T) {
	const base = "/ops/polaris"
	config := DefaultConfig()
	config.BasePath = base + "/"
	config.DataDir, config.FrontendDir = t.TempDir(), t.TempDir()
	config.SetupKey = "frontend-setup-fixture"
	const shell = `<html data-polaris-base=""><link href="/api/public/icon?v=3"><link href="/assets/style.css"><script src="/assets/app.js"></script></html>`
	if err := os.WriteFile(filepath.Join(config.FrontendDir, "index.html"), []byte(shell), 0600); err != nil {
		t.Fatal(err)
	}
	s := openTestServer(t, config)
	s.client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	request := func(method, path, body string, want int) (http.Header, string) {
		t.Helper()
		req, err := http.NewRequest(method, s.server.URL+path, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		if method == "POST" {
			req.Header.Set("Content-Type", "application/json")
		}
		res, err := s.client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		data, err := io.ReadAll(res.Body)
		if err != nil || res.StatusCode != want {
			t.Fatalf("%s %s: %d, want %d: %v", method, path, res.StatusCode, want, err)
		}
		return res.Header, string(data)
	}
	for _, path := range []string{"/", "/api/auth/session", base + "-other/admin", base + "//api/overview", base + "/../admin"} {
		request("GET", path, "", 404)
	}
	h, _ := request("GET", base+"?page=1", "", 308)
	if h.Get("Location") != base+"/?page=1" {
		t.Fatal("lost query or prefix")
	}
	h, _ = request("GET", base+"/admin/settings", "", 302)
	if h.Get("Location") != base+"/setup" {
		t.Fatal("setup redirect escaped mount")
	}
	request("GET", base+"/api/public/health", "", 200)
	request("GET", base+"/api/overview", "", 503)
	checkShell := func(path string) {
		t.Helper()
		_, page := request("GET", base+path, "", 200)
		for _, link := range []string{`data-polaris-base="` + base + `"`, `href="` + base + `/api/public/icon?v=3"`, `href="` + base + `/assets/style.css"`, `src="` + base + `/assets/app.js"`} {
			if !strings.Contains(page, link) {
				t.Fatalf("%s lacks %s", path, link)
			}
		}
	}
	checkShell("/setup")
	h, _ = request("POST", base+"/api/auth/setup", `{"credential":"frontend-setup-fixture","username":"owner","password":"fixture-owner-secret"}`, 200)
	if !strings.Contains(h.Get("Set-Cookie"), "Path="+base+"/;") {
		t.Fatal("incorrect setup cookie path")
	}
	checkShell("/admin/settings")
	code, public := s.request(t, "GET", base+"/api/public/config", nil, false)
	expectStatus(t, code, 200, public)
	if str(object(public["siteMeta"]), "icon") != base+"/api/public/icon" || str(object(public["config"]), "icon") != base+"/api/public/icon" {
		t.Fatal("public icon escaped mount")
	}
	request("GET", base+"/api/overview", "", 200)
	code, created := s.request(t, "POST", base+"/api/admin/agents", Object{"name": "Mounted agent"}, false)
	expectStatus(t, code, 201, created)
	wsURL := "ws" + strings.TrimPrefix(s.server.URL, "http") + base + "/api/public/agent/" + str(created, "token")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	conn.Close()

	installed, err := s.app.installTheme(context.Background(), packageZip(t, themeManifest(), map[string]string{
		"assets/theme.css": `body{background:url(/assets/logo.png)}`,
		"assets/theme.js":  `window.logo="/assets/logo.png"`,
		"assets/logo.png":  "image",
	}), "")
	if err != nil {
		t.Fatal(err)
	}
	prefix := base + "/theme/" + str(installed, "prefix") + "/"
	for _, file := range []string{"index.html", "assets/theme.css", "assets/theme.js"} {
		_, content := request("GET", prefix+file, "", 200)
		if !strings.Contains(content, prefix+"assets/") {
			t.Fatalf("unmounted theme asset %s", file)
		}
	}
	_, state := s.request(t, "GET", base+"/api/admin/presentation", nil, false)
	settings := object(state["config"])
	page := object(object(settings["pages"])["monitor"])
	page["theme"] = Object{"short": "fixture", "version": installed["versionKey"], "theme": "status"}
	code, result := s.request(t, "PUT", base+"/api/admin/presentation", Object{"config": settings, "revision": state["revision"]}, false)
	expectStatus(t, code, 200, result)
	_, content := request("GET", base+"/", "", 200)
	for _, path := range []string{prefix + "assets/theme.css", prefix + "assets/theme.js", base + "/polaris-theme-sdk.js", base + "/polaris-maintenance.js"} {
		if !strings.Contains(content, path) {
			t.Fatalf("theme page lacks %s", path)
		}
	}
	code, result = s.request(t, "PUT", base+"/api/admin/settings", Object{"maintenance.enabled": true}, false)
	expectStatus(t, code, 200, result)
	h, _ = request("GET", base+"/monitor/1", "", 302)
	if h.Get("Location") != base+"/" {
		t.Fatal("maintenance redirect escaped mount")
	}
	_, content = request("GET", base+"/", "", 200)
	if !strings.Contains(content, base+"/login") || !strings.Contains(content, base+"/polaris-maintenance.js") {
		t.Fatal("maintenance links escaped mount")
	}
	h, _ = request("POST", base+"/api/auth/logout", "{}", 200)
	if !strings.Contains(h.Get("Set-Cookie"), "Path="+base+"/;") {
		t.Fatal("incorrect logout cookie path")
	}
	request("GET", base+"/api/overview", "", 401)
}
