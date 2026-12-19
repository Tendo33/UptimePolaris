package githubmirror

import (
	"net/url"
	"regexp"
	"strings"
)

const MaxLength = 512

var allowlistedHosts = map[string]bool{
	"github.com":                           true,
	"raw.githubusercontent.com":            true,
	"release-assets.githubusercontent.com": true,
	"objects.githubusercontent.com":        true,
	"api.github.com":                       true,
}

var (
	authorityPattern   = regexp.MustCompile(`^[A-Za-z0-9.-]+$`)
	hostLabelPattern   = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)
	numericOrHexTLD    = regexp.MustCompile(`(^|\.)(?:\d+|0x[0-9a-f]+)$`)
	reservedHostSuffix = regexp.MustCompile(`(^|\.)(localhost|local|localdomain|internal|home|arpa|invalid|test|example)$`)
)

func hasInvalidMirrorChars(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c < 0x21 || c > 0x7e || c == '\\' {
			return true
		}
		if c == '%' {
			if i+2 >= len(s) || !isHex(s[i+1]) || !isHex(s[i+2]) {
				return true
			}
			hi := strings.ToLower(s[i+1 : i+3])
			if hi == "2e" || hi == "2f" || hi == "5c" {
				return true
			}
		}
	}
	return false
}

func isHex(b byte) bool {
	return (b >= '0' && b <= '9') || (b >= 'a' && b <= 'f') || (b >= 'A' && b <= 'F')
}

// Normalize validates and normalizes a GitHub mirror prefix.
// Empty string means direct GitHub access. Invalid values return ("", false).
func Normalize(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", true
	}
	if len(trimmed) > MaxLength || hasInvalidMirrorChars(trimmed) {
		return "", false
	}
	if len(trimmed) < 8 || !strings.EqualFold(trimmed[:8], "https://") {
		return "", false
	}
	if strings.ContainsAny(trimmed, "?#") {
		return "", false
	}

	afterScheme := trimmed[8:]
	authority := afterScheme
	rawPath := ""
	if idx := strings.IndexByte(afterScheme, '/'); idx >= 0 {
		authority = afterScheme[:idx]
		rawPath = afterScheme[idx:]
	}
	if authority == "" || !authorityPattern.MatchString(authority) {
		return "", false
	}

	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme != "https" || parsed.User != nil || parsed.Port() != "" || parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", false
	}

	host := strings.ToLower(parsed.Hostname())
	if !strings.Contains(host, ".") || len(host) > 253 || strings.HasPrefix(host, ".") || strings.HasSuffix(host, ".") || strings.Contains(host, "..") {
		return "", false
	}
	for _, label := range strings.Split(host, ".") {
		if !hostLabelPattern.MatchString(label) {
			return "", false
		}
	}
	if numericOrHexTLD.MatchString(host) || reservedHostSuffix.MatchString(host) {
		return "", false
	}

	if rawPath != "" {
		trimmedPath := strings.TrimRight(rawPath, "/")
		if strings.Contains(trimmedPath, "//") {
			return "", false
		}
		for _, seg := range strings.Split(trimmedPath, "/") {
			if seg == "." || seg == ".." {
				return "", false
			}
		}
	}

	cleanPath := strings.TrimRight(parsed.EscapedPath(), "/")
	normalized := "https://" + host + cleanPath
	if len(normalized) > MaxLength {
		return "", false
	}
	return normalized, true
}

// IsTarget reports whether u is an allowlisted official GitHub HTTPS URL.
func IsTarget(u *url.URL) bool {
	if u == nil || u.Scheme != "https" || u.User != nil || u.Fragment != "" {
		return false
	}
	if p := u.Port(); p != "" && p != "443" {
		return false
	}
	return allowlistedHosts[strings.ToLower(u.Hostname())]
}

// IsTargetString reports whether rawURL is an allowlisted official GitHub HTTPS URL.
func IsTargetString(rawURL string) bool {
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return false
	}
	return IsTarget(parsed)
}

// Rewrite applies the configured mirror prefix to allowlisted GitHub HTTPS URLs.
// Non-allowlisted URLs or empty/invalid mirrors return rawURL unchanged.
func Rewrite(rawURL, mirror string) string {
	normalized, ok := Normalize(mirror)
	if !ok || normalized == "" {
		return rawURL
	}
	parsed, err := url.Parse(rawURL)
	if err != nil || !IsTarget(parsed) {
		return rawURL
	}
	return normalized + "/" + parsed.String()
}

// Unwrap extracts the canonical official GitHub URL from either a direct GitHub URL
// or a mirror-prefixed URL matching the configured mirror.
func Unwrap(rawURL, mirror string) (canonical string, viaMirror bool, ok bool) {
	parsed, err := url.Parse(rawURL)
	if err != nil || parsed.Scheme != "https" || parsed.User != nil || parsed.Fragment != "" {
		return "", false, false
	}
	if p := parsed.Port(); p != "" && p != "443" {
		return "", false, false
	}

	if normalized, valid := Normalize(mirror); valid && normalized != "" {
		mirrorURL, err := url.Parse(normalized)
		if err == nil && strings.EqualFold(parsed.Host, mirrorURL.Host) {
			prefix := normalized + "/"
			full := "https://" + strings.ToLower(parsed.Host) + parsed.RequestURI()
			if !strings.HasPrefix(full, prefix) {
				return "", false, false
			}
			inner := full[len(prefix):]
			if len(inner) < 8 || !strings.EqualFold(inner[:8], "https://") {
				return "", false, false
			}
			innerParsed, err := url.Parse(inner)
			if err != nil || !IsTarget(innerParsed) {
				return "", false, false
			}
			return innerParsed.String(), true, true
		}
	}

	if IsTarget(parsed) {
		return parsed.String(), false, true
	}
	return "", false, false
}
