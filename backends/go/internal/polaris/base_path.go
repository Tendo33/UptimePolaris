package polaris

import (
	"bytes"
	"errors"
	"net/http"
	"regexp"
	"strings"
)

var baseSegment = regexp.MustCompile(`^[A-Za-z0-9_-][A-Za-z0-9._-]*$`)

func normalizeBasePath(value string) (string, error) {
	if value == "" || value == "/" {
		return "", nil
	}
	base := strings.TrimSuffix(value, "/")
	for _, part := range strings.Split(strings.TrimPrefix(base, "/"), "/") {
		// Agent endpoint discovery uses these two path segments as delimiters.
		// Agent 推导上报端点时用这两个路径段作分隔符。
		if !strings.HasPrefix(base, "/") || !baseSegment.MatchString(part) || part == "agent" || part == "push" {
			return "", errors.New("invalid base-path: use / or a path such as /polaris without agent or push segments")
		}
	}
	return base, nil
}

// Strip once at the boundary so the setup gate and route permissions see the same path.
// 只在入口剥离一次前缀，初始化检查和路由权限使用同一路径。
func mountHandler(base string, next http.Handler) http.Handler {
	if base == "" {
		return next
	}
	mounted := http.StripPrefix(base, next)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := r.URL.EscapedPath()
		if path == base {
			target := base + "/"
			if r.URL.RawQuery != "" {
				target += "?" + r.URL.RawQuery
			}
			http.Redirect(w, r, target, http.StatusPermanentRedirect)
			return
		}
		if !strings.HasPrefix(path, base+"/") || strings.Contains(path, "//") || strings.Contains(path+"/", "/../") || strings.Contains(path+"/", "/./") {
			http.NotFound(w, r)
			return
		}
		mounted.ServeHTTP(w, r)
	})
}

func mountShell(data []byte, base string) []byte {
	if base == "" {
		return data
	}
	data = bytes.Replace(data, []byte(`data-polaris-base=""`), []byte(`data-polaris-base="`+base+`"`), 1)
	for _, attr := range []string{`src="/assets/`, `href="/assets/`, `href="/api/public/icon`} {
		data = bytes.ReplaceAll(data, []byte(attr), []byte(strings.Replace(attr, "/", base+"/", 1)))
	}
	return data
}
