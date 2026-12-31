package polaris

import (
	"context"
	"testing"
	"time"
)

func TestSeparateAddonWarnings(t *testing.T) {
	m := Object{"target": "https://sub.example.com", "type": "http", "warn_days": 14, "check_ssl": 1, "check_domain": 1}
	now := time.Now().Unix()
	for _, tc := range []struct{ ssl, domain, expect int }{{7, 30, 1}, {30, 7, 2}, {20, 15, 2}} {
		m["options_json"] = encode(Object{"sslWarnDays": tc.ssl, "domainWarnDays": tc.domain})
		if addonWarnDays(m, options(m), "domain") != int64(tc.domain) {
			t.Fatal(tc)
		}
		cached := Object{"days": 20, "verification": "valid", "tls_valid": true, "checkKey": sslCacheKey(m, "server", now)}
		live := Object{"ssl": cached}
		got := probeAddon(context.Background(), m, live, "ssl", now)
		cached["checkKey"] = sslCacheKey(m, "agent:a", now)
		agent := cachedAgentSSL(m, live, "a", now)
		if integer(got, "st") != int64(tc.expect) || integer(agent, "st") != int64(tc.expect) {
			t.Fatalf("%v: %v %v", tc, got, agent)
		}
	}
	for _, value := range []any{nil, "7", 0.0, 365.5, 1.5, 366.0, true} {
		if validateMonitorOptions(Object{"sslWarnDays": value}) == nil {
			t.Errorf("invalid warning accepted %v", value)
		}
	}
}
