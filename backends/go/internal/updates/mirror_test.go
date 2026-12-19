package updates

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
)

func TestOfficialClientRedirectWithMirror(t *testing.T) {
	r := OfficialReleases()
	if err := r.SetMirror("https://gh.proxy.org/v1/"); err != nil {
		t.Fatalf("SetMirror failed: %v", err)
	}
	if got := r.GetMirror(); got != "https://gh.proxy.org/v1" {
		t.Fatalf("GetMirror = %q", got)
	}
	check := r.Client.CheckRedirect
	allowed := []string{
		"https://gh.proxy.org/v1/https://github.com/XingLingQAQ/UptimePolaris/releases/download/v1.0.0/polaris-update.json",
		"https://gh.proxy.org/v1/https://release-assets.githubusercontent.com/asset/1",
		"https://release-assets.githubusercontent.com/asset/1",
	}
	for _, raw := range allowed {
		u, _ := url.Parse(raw)
		if err := check(&http.Request{URL: u}, nil); err != nil {
			t.Fatalf("expected allowed redirect %q, got %v", raw, err)
		}
	}
	blocked := []string{
		"https://gh.proxy.org/admin",
		"https://gh.proxy.org/v1/https://evil.org/payload",
		"https://evil.org/payload",
		"http://gh.proxy.org/v1/https://github.com/a/b",
	}
	for _, raw := range blocked {
		u, _ := url.Parse(raw)
		if err := check(&http.Request{URL: u}, nil); err == nil {
			t.Fatalf("expected blocked redirect %q", raw)
		}
	}
}

func TestControllerPersistsGitHubMirrorInPolicy(t *testing.T) {
	dir := t.TempDir()
	ctx := context.Background()
	r := OfficialReleases()
	c, err := NewController(ctx, dir, "secret-token", State{Current: "v1.0.0", Mode: "native", Supported: true}, r, func(context.Context, Release, func(string)) error { return nil })
	if err != nil {
		t.Fatalf("NewController: %v", err)
	}
	handler := c.Handler()

	// Invalid mirror header is rejected.
	req := httptest.NewRequest("GET", "/status", nil)
	req.Header.Set("Authorization", "Bearer secret-token")
	req.Header.Set(HeaderGitHubMirror, "http://127.0.0.1")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != 409 {
		t.Fatalf("expected 409 for invalid mirror header, got %d", rec.Code)
	}

	// Valid mirror header updates releases and persists to policy.json.
	req = httptest.NewRequest("GET", "/status", nil)
	req.Header.Set("Authorization", "Bearer secret-token")
	req.Header.Set(HeaderGitHubMirror, "https://gh.proxy.org/v1/")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != 200 {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	if got := r.GetMirror(); got != "https://gh.proxy.org/v1" {
		t.Fatalf("releases mirror = %q", got)
	}

	// Reloading controller from disk restores persisted mirror.
	r2 := OfficialReleases()
	c2, err := NewController(ctx, dir, "secret-token", State{Current: "v1.0.0", Mode: "native", Supported: true}, r2, func(context.Context, Release, func(string)) error { return nil })
	if err != nil {
		t.Fatalf("reload NewController: %v", err)
	}
	if got := r2.GetMirror(); got != "https://gh.proxy.org/v1" {
		t.Fatalf("reloaded mirror = %q, want https://gh.proxy.org/v1", got)
	}

	// Empty mirror header clears persisted mirror.
	req = httptest.NewRequest("GET", "/status", nil)
	req.Header.Set("Authorization", "Bearer secret-token")
	req.Header.Set(HeaderGitHubMirror, "")
	rec = httptest.NewRecorder()
	c2.Handler().ServeHTTP(rec, req)
	if rec.Code != 200 || r2.GetMirror() != "" {
		t.Fatalf("expected cleared mirror, code=%d mirror=%q", rec.Code, r2.GetMirror())
	}
}
