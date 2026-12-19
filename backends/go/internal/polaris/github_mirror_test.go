package polaris

import (
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestGitHubMirrorSettingValidationAndNormalization(t *testing.T) {
	s := newTestServer(t)
	code, updated := s.request(t, "PUT", "/api/admin/settings", Object{"site.githubMirror": "https://GH.PROXY.ORG/v1/"}, true)
	if code != 200 {
		t.Fatalf("expected 200, got %d: %v", code, updated)
	}
	if got := str(object(updated["values"]), "site.githubMirror"); got != "https://gh.proxy.org/v1" {
		t.Fatalf("normalized site.githubMirror = %q", got)
	}

	code, bad := s.request(t, "PUT", "/api/admin/settings", Object{"site.githubMirror": "http://127.0.0.1"}, true)
	if code != 400 || str(bad, "error") != "invalid_settings" {
		t.Fatalf("expected 400 invalid_settings, got %d: %v", code, bad)
	}

	code, cleared := s.request(t, "PUT", "/api/admin/settings", Object{"site.githubMirror": ""}, true)
	if code != 200 || str(object(cleared["values"]), "site.githubMirror") != "" {
		t.Fatalf("expected cleared mirror, got %d: %v", code, cleared)
	}
}

func TestAgentReleaseWithMirrorDirect200AndCacheIsolation(t *testing.T) {
	origClient := releaseClient
	t.Cleanup(func() {
		releaseClient = origClient
		releaseCache.Lock()
		releaseCache.entries = nil
		releaseCache.Unlock()
	})
	releaseCache.Lock()
	releaseCache.entries = nil
	releaseCache.Unlock()

	mirror := "https://gh.proxy.org/v1"
	const sha = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	manifestJSON := `{"repository":"` + releaseRepository + `","tag":"v1.2.3","version":"1.2.3","platforms":[{"key":"linux-x86_64","file":"polaris-agent-1.2.3-linux-x86_64","size":1024,"sha256":"` + sha + `","version":"1.2.3"}]}`

	var requested []string
	releaseClient = &http.Client{
		Transport: releaseTransport(func(r *http.Request) (*http.Response, error) {
			requested = append(requested, r.URL.String())
			if r.URL.String() == mirror+"/https://github.com/"+releaseRepository+"/releases/latest/download/manifest.json" {
				return &http.Response{
					StatusCode: 200,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       io.NopCloser(strings.NewReader(manifestJSON)),
				}, nil
			}
			return &http.Response{StatusCode: 404, Body: io.NopCloser(strings.NewReader(""))}, nil
		}),
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
	}

	manifest, err := latestAgentReleaseWithMirror(mirror)
	if err != nil {
		t.Fatalf("latestAgentReleaseWithMirror failed: %v", err)
	}
	if str(manifest, "version") != "1.2.3" {
		t.Fatalf("manifest version = %q", str(manifest, "version"))
	}
	if got := agentReleaseURLWithMirror("v1.2.3", "polaris-agent-1.2.3-linux-x86_64", mirror); got != mirror+"/https://github.com/"+releaseRepository+"/releases/download/v1.2.3/polaris-agent-1.2.3-linux-x86_64" {
		t.Fatalf("mirrored release url = %q", got)
	}
	// Direct cache bucket must remain isolated from mirror cache bucket.
	if cachedAgentManifestWithMirror("") != nil {
		t.Fatal("direct cache bucket should not be populated by mirrored fetch")
	}
	if cachedAgentManifestWithMirror(mirror) == nil {
		t.Fatal("mirrored cache bucket should be populated")
	}
}

func TestAgentReleaseWithMirrorDirectRedirectToReleaseAssets(t *testing.T) {
	origClient := releaseClient
	t.Cleanup(func() {
		releaseClient = origClient
		releaseCache.Lock()
		releaseCache.entries = nil
		releaseCache.Unlock()
	})
	releaseCache.Lock()
	releaseCache.entries = nil
	releaseCache.Unlock()

	mirror := "https://gh.proxy.org/v1"
	const sha = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	manifestJSON := `{"repository":"` + releaseRepository + `","tag":"v2.0.0","version":"2.0.0","platforms":[{"key":"linux-x86_64","file":"polaris-agent-2.0.0-linux-x86_64","size":2048,"sha256":"` + sha + `","version":"2.0.0"}]}`
	assetURL := "https://release-assets.githubusercontent.com/github-production-release-asset/999?sig=xyz"

	releaseClient = &http.Client{
		Transport: releaseTransport(func(r *http.Request) (*http.Response, error) {
			switch r.URL.String() {
			case mirror + "/https://github.com/" + releaseRepository + "/releases/latest/download/manifest.json":
				return &http.Response{
					StatusCode: 302,
					Header:     http.Header{"Location": []string{assetURL}},
					Body:       io.NopCloser(strings.NewReader("")),
				}, nil
			case mirror + "/" + assetURL:
				return &http.Response{
					StatusCode: 200,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       io.NopCloser(strings.NewReader(manifestJSON)),
				}, nil
			default:
				return &http.Response{StatusCode: 404, Body: io.NopCloser(strings.NewReader(""))}, nil
			}
		}),
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
	}

	manifest, err := latestAgentReleaseWithMirror(mirror)
	if err != nil {
		t.Fatalf("latestAgentReleaseWithMirror direct 302 to release-assets failed: %v", err)
	}
	if str(manifest, "version") != "2.0.0" {
		t.Fatalf("manifest version = %q, want 2.0.0", str(manifest, "version"))
	}
}
