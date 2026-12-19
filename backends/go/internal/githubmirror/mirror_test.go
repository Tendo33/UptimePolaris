package githubmirror

import (
	"net"
	"strings"
	"testing"
)

func TestNormalize(t *testing.T) {
	valid := map[string]string{
		"":                               "",
		"   ":                            "",
		"https://gh.proxy.org":           "https://gh.proxy.org",
		"https://GH.PROXY.ORG/":          "https://gh.proxy.org",
		"https://gh.proxy.org/prefix/":   "https://gh.proxy.org/prefix",
		"https://gh.proxy.org/a/b///":    "https://gh.proxy.org/a/b",
	}
	for input, want := range valid {
		got, ok := Normalize(input)
		if !ok || got != want {
			t.Fatalf("Normalize(%q) = (%q, %v), want (%q, true)", input, got, ok, want)
		}
	}

	invalid := []string{
		"http://gh.proxy.org",
		"https://user:pass@gh.proxy.org",
		"https://gh.proxy.org:8443",
		"https://gh.proxy.org:443",
		"https://gh.proxy.org?x=1",
		"https://gh.proxy.org#frag",
		"https://127.0.0.1",
		"https://10.0.0.1",
		"https://[::1]",
		"https://localhost",
		"https://sub.localhost",
		"https://mirror.local",
		"https://mirror.localdomain",
		"https://mirror.internal",
		"https://mirror.home.arpa",
		"https://mirror.example",
		"https://mirror.test",
		"https://mirror.invalid",
		"https://gh.proxy.org/../etc",
		"https://gh.proxy.org/a//b",
		"https://gh.proxy.org/%2e%2e",
		"https://gh.proxy.org/%2f",
		"https://gh.proxy.org\\foo",
		"https://gh.proxy.org/" + strings.Repeat("a", MaxLength),
	}
	for _, input := range invalid {
		if got, ok := Normalize(input); ok {
			t.Fatalf("Normalize(%q) = (%q, true), want false", input, got)
		}
	}
}

func TestRewriteAndUnwrap(t *testing.T) {
	mirror := "https://gh.proxy.org/v1/"
	targets := []string{
		"https://github.com/XingLingQAQ/UptimePolaris/releases/latest/download/polaris-update.json",
		"https://raw.githubusercontent.com/XingLingQAQ/UptimePolaris-Themes/main/registry.json",
		"https://release-assets.githubusercontent.com/github-production-release-asset/123?sig=abc",
		"https://objects.githubusercontent.com/github-production-release-asset/456",
		"https://api.github.com/repos/XingLingQAQ/UptimePolaris/releases",
	}
	for _, target := range targets {
		rewritten := Rewrite(target, mirror)
		want := "https://gh.proxy.org/v1/" + target
		if rewritten != want {
			t.Fatalf("Rewrite(%q) = %q, want %q", target, rewritten, want)
		}
		canonical, viaMirror, ok := Unwrap(rewritten, mirror)
		if !ok || !viaMirror || canonical != target {
			t.Fatalf("Unwrap(%q) = (%q, %v, %v), want (%q, true, true)", rewritten, canonical, viaMirror, ok, target)
		}
		directCanonical, directVia, directOK := Unwrap(target, mirror)
		if !directOK || directVia || directCanonical != target {
			t.Fatalf("Unwrap direct(%q) = (%q, %v, %v)", target, directCanonical, directVia, directOK)
		}
	}

	nonGitHub := "https://cdn.jsdelivr.net/npm/pkg/file.json"
	if got := Rewrite(nonGitHub, mirror); got != nonGitHub {
		t.Fatalf("non-github URL was rewritten: %q", got)
	}
	if _, _, ok := Unwrap("https://gh.proxy.org/v1/https://evil.com/x", mirror); ok {
		t.Fatal("expected non-github inner URL to be rejected")
	}
	if _, _, ok := Unwrap("https://gh.proxy.org/admin", mirror); ok {
		t.Fatal("expected arbitrary mirror path to be rejected")
	}
	if _, _, ok := Unwrap("https://evil.github.com/a/b", mirror); ok {
		t.Fatal("expected spoofed github subdomain to be rejected")
	}
}

func TestIsPublicIP(t *testing.T) {
	public := []string{
		"1.1.1.1",
		"8.8.8.8",
		"140.82.112.4",
		"2606:4700:4700::1111",
		"2001:4860:4860::8888",
	}
	for _, raw := range public {
		ip := net.ParseIP(raw)
		if !IsPublicIP(ip) {
			t.Fatalf("IsPublicIP(%q) = false, want true", raw)
		}
	}

	nonPublic := []string{
		"127.0.0.1",
		"10.0.0.1",
		"172.16.0.1",
		"192.168.1.1",
		"100.64.0.1",
		"169.254.169.254",
		"0.0.0.0",
		"224.0.0.1",
		"198.18.0.1",
		"::1",
		"::",
		"fc00::1",
		"fe80::1",
		"2001:db8::1",
		"::ffff:127.0.0.1",
		"::ffff:169.254.169.254",
	}
	for _, raw := range nonPublic {
		ip := net.ParseIP(raw)
		if IsPublicIP(ip) {
			t.Fatalf("IsPublicIP(%q) = true, want false", raw)
		}
	}
}
