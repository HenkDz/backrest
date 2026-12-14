package api

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
)

const dzdistroSearchBody = `{"action":"find-tenants","environment":"staging","query":"atlas"}`

func TestDZDistroTenantSearchForwardsOnlyTheQueryAndReturnsMaskedMatches(t *testing.T) {
	h := dzdistroV2Fixture(t)
	calls := 0
	h.run = func(_ context.Context, _, alias, command string, input any, limit int) ([]byte, error) {
		calls++
		req := input.(dzdistroWorkerAction)
		raw, err := json.Marshal(req)
		if err != nil || alias != "staging-bridge" || command != "nhws-dzdistro-tenant-recovery" || limit != 65536 ||
			string(raw) != `{"action":"find-tenants","environment":"staging","query":"atlas","version":2,"actor":"operator"}` {
			t.Fatalf("unbound search request: %s", raw)
		}
		return []byte(`{"version":2,"environment":"staging","ok":true,"truncated":false,"tenants":[` +
			`{"tenantId":"42","name":"Atlas Distribution","slug":"atlas","email":"k***@m***.example","phone":"***456"},` +
			`{"tenantId":"43","name":"Atlas Sud","slug":"atlas-sud","email":null,"phone":null}]}`), nil
	}
	if resp := recoveryHTTP(h, http.MethodPost, dzdistroSearchBody, false); resp.Code != 401 || calls != 0 {
		t.Fatal("unauthenticated search reached the worker")
	}
	resp := recoveryHTTP(h, http.MethodPost, dzdistroSearchBody, true)
	var reply dzdistroWorkerReply
	if resp.Code != 200 || resp.Header().Get("Cache-Control") != "no-store" ||
		json.Unmarshal(resp.Body.Bytes(), &reply) != nil || len(*reply.Tenants) != 2 || *reply.Truncated ||
		(*reply.Tenants)[0].TenantID != "42" || *(*reply.Tenants)[0].Email != "k***@m***.example" ||
		(*reply.Tenants)[1].Email != nil {
		t.Fatalf("search result was not delivered: %d %s", resp.Code, resp.Body)
	}
	var keys map[string]json.RawMessage
	if json.Unmarshal(resp.Body.Bytes(), &keys) != nil || len(keys) != 5 || keys["tenants"] == nil || keys["truncated"] == nil {
		t.Fatalf("search reply carries more than the search: %s", resp.Body)
	}
}

func TestDZDistroTenantSearchRejectsInvalidRequestsBeforeTheWorker(t *testing.T) {
	h := dzdistroV2Fixture(t)
	h.run = func(context.Context, string, string, string, any, int) ([]byte, error) {
		t.Fatal("invalid search reached a worker")
		return nil, nil
	}
	for _, body := range []string{
		`{"action":"find-tenants","environment":"staging"}`,
		`{"action":"find-tenants","environment":"staging","query":"ab"}`,
		`{"action":"find-tenants","environment":"staging","query":"  ab  "}`,
		`{"action":"find-tenants","environment":"staging","query":"` + strings.Repeat("a", 65) + `"}`,
		`{"action":"find-tenants","environment":"staging","query":"at\u0000las"}`,
		`{"action":"find-tenants","environment":"staging","query":"atlas","tenantId":"1"}`,
		`{"action":"find-tenants","environment":"staging","query":"atlas","limit":500}`,
		`{"action":"find-tenants","environment":"staging","query":"atlas","actor":"someone-else"}`,
		`{"action":"capabilities","environment":"staging","query":"atlas"}`,
		`{"action":"read-plan","environment":"staging","previewId":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","cursor":null,"query":"atlas"}`,
	} {
		if resp := recoveryHTTP(h, http.MethodPost, body, true); resp.Code != 400 {
			t.Fatalf("accepted %s: %d %s", body, resp.Code, resp.Body)
		}
	}
	// A version 1 bridge has no directory search.
	v1, _ := dzdistroFixture(t)
	v1.run = h.run
	if resp := recoveryHTTP(v1, http.MethodPost, dzdistroSearchBody, true); resp.Code != 400 {
		t.Fatalf("version 1 search accepted: %d", resp.Code)
	}
}

func TestDZDistroTenantSearchRefusesUnmaskedOversizedOrMisplacedReplies(t *testing.T) {
	h := dzdistroV2Fixture(t)
	match := `{"tenantId":"42","name":"Atlas","slug":"atlas","email":"k***@m***.example","phone":"***456"}`
	many := strings.TrimSuffix(strings.Repeat(`{"tenantId":"7","name":"Atlas","slug":"atlas","email":null,"phone":null},`, 11), ",")
	for name, tenants := range map[string]string{
		"clear email":      strings.Replace(match, "k***@m***.example", "karim@mailbox.example", 1),
		"clear phone":      strings.Replace(match, "***456", "213555123456", 1),
		"extra field":      strings.Replace(match, `"slug"`, `"password":"x","slug"`, 1),
		"numeric id":       strings.Replace(match, `"42"`, `42`, 1),
		"control in name":  strings.Replace(match, "Atlas", `At\u0007las`, 1),
		"bidi in name":     strings.Replace(match, "Atlas", `At\u202Elas`, 1),
		"email with stars": strings.Replace(match, "k***@m***.example", "karim@mailbox.example***", 1),
		"long local part":  strings.Replace(match, "k***@m***.example", "ka***@m***.example", 1),
		"phone with stars": strings.Replace(match, "***456", "213555123456***", 1),
		"long phone tail":  strings.Replace(match, "***456", "***123456", 1),
		"duplicates":       match + "," + match,
		"eleven":           many,
	} {
		h.run = func(context.Context, string, string, string, any, int) ([]byte, error) {
			return []byte(`{"version":2,"environment":"staging","ok":true,"truncated":false,"tenants":[` + tenants + `]}`), nil
		}
		h.searches = dzdistroSearchLimiter{}
		if resp := recoveryHTTP(h, http.MethodPost, dzdistroSearchBody, true); resp.Code != 502 {
			t.Fatalf("%s accepted: %d %s", name, resp.Code, resp.Body)
		}
	}
	for name, reply := range map[string]string{
		"no truncated flag": `{"version":2,"environment":"staging","ok":true,"tenants":[]}`,
		"no list":           `{"version":2,"environment":"staging","ok":true,"truncated":false}`,
		"capability mixed":  `{"version":2,"environment":"staging","ok":true,"truncated":false,"tenants":[],"tenantSearchEnabled":true}`,
		"snapshots mixed":   `{"version":2,"environment":"staging","ok":true,"truncated":false,"tenants":[],"snapshots":[]}`,
		"preview mixed":     `{"version":2,"environment":"staging","ok":true,"truncated":false,"tenants":[],"previewEnabled":true}`,
	} {
		h.run = func(context.Context, string, string, string, any, int) ([]byte, error) { return []byte(reply), nil }
		h.searches = dzdistroSearchLimiter{}
		if resp := recoveryHTTP(h, http.MethodPost, dzdistroSearchBody, true); resp.Code != 502 {
			t.Fatalf("%s accepted: %d %s", name, resp.Code, resp.Body)
		}
	}
	// A bridge without the feature refuses with a stable code, and other actions never carry tenants.
	h.run = func(context.Context, string, string, string, any, int) ([]byte, error) {
		return []byte(`{"version":2,"environment":"staging","ok":false,"code":"disabled"}`), nil
	}
	if resp := recoveryHTTP(h, http.MethodPost, dzdistroSearchBody, true); resp.Code != 409 || !strings.Contains(resp.Body.String(), `"disabled"`) {
		t.Fatalf("refusal lost: %d %s", resp.Code, resp.Body)
	}
	capabilities := `{"version":2,"environment":"staging","ok":true,"previewEnabled":true,"applyEnabled":false,"reverseEnabled":false,` +
		`"families":["orders"],"originalEnabled":false,"recreateFamilies":[]`
	for suffix, status := range map[string]int{`}`: 200, `,"tenantSearchEnabled":true}`: 200, `,"tenants":[],"truncated":false}`: 502} {
		h.run = func(context.Context, string, string, string, any, int) ([]byte, error) {
			return []byte(capabilities + suffix), nil
		}
		resp := recoveryHTTP(h, http.MethodPost, `{"action":"capabilities","environment":"staging"}`, true)
		if resp.Code != status {
			t.Fatalf("capabilities%s: %d %s", suffix, resp.Code, resp.Body)
		}
	}
}

func TestDZDistroTenantSearchIsRateLimitedPerOperator(t *testing.T) {
	h := dzdistroV2Fixture(t)
	calls := 0
	h.run = func(context.Context, string, string, string, any, int) ([]byte, error) {
		calls++
		return []byte(`{"version":2,"environment":"staging","ok":true,"truncated":false,"tenants":[]}`), nil
	}
	for i := 0; i < dzdistroSearchPerActor; i++ {
		if resp := recoveryHTTP(h, http.MethodPost, dzdistroSearchBody, true); resp.Code != 200 {
			t.Fatalf("search %d refused: %d", i, resp.Code)
		}
	}
	resp := recoveryHTTP(h, http.MethodPost, dzdistroSearchBody, true)
	if resp.Code != http.StatusTooManyRequests || !strings.Contains(resp.Body.String(), "search_rate_limited") || calls != dzdistroSearchPerActor {
		t.Fatalf("limit not applied: %d %s after %d calls", resp.Code, resp.Body, calls)
	}
	// Other actions are not throttled by searches, and the window moves on.
	h.run = func(context.Context, string, string, string, any, int) ([]byte, error) {
		return []byte(`{"version":2,"environment":"staging","ok":true,"previewEnabled":true,"applyEnabled":false,"reverseEnabled":false,` +
			`"families":[],"originalEnabled":false,"recreateFamilies":[]}`), nil
	}
	if resp := recoveryHTTP(h, http.MethodPost, `{"action":"capabilities","environment":"staging"}`, true); resp.Code != 200 {
		t.Fatalf("capabilities throttled: %d", resp.Code)
	}
	var limiter dzdistroSearchLimiter
	start := time.Unix(1_800_000_000, 0)
	for i := 0; i < dzdistroSearchPerActor; i++ {
		if !limiter.allow("a", start) {
			t.Fatal("refused inside the allowance")
		}
	}
	if limiter.allow("a", start.Add(59*time.Second)) || !limiter.allow("b", start) || !limiter.allow("a", start.Add(61*time.Second)) {
		t.Fatal("window or per-operator separation is wrong")
	}
}
