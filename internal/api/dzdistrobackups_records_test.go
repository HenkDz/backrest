package api

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"testing"
)

const dzdistroRecordsBody = `{"action":"find-records","environment":"production","tenantId":"42","snapshotId":"` + testRecoverySnapshot +
	`","search":{"family":"invoices","text":"0042","from":null,"to":null,"amount":null}}`

const dzdistroRecordRow = `{"family":"invoices","id":"9","type":"invoice","number":"FA-2026-0042","date":"2026-11-30T23:59:59+01:00",` +
	`"party":"Épicerie El Baraka","detail":null,"amount":"1190.00","currency":"DZD","existsToday":false}`

func dzdistroRecordsReply(rows string) []byte {
	return []byte(`{"version":2,"environment":"production","ok":true,"records":[` + rows + `],"truncated":false}`)
}

// dzdistroRecordsFixture admits the test snapshot and answers the recovery host's lookup.
func dzdistroRecordsFixture(t *testing.T, bridge func(dzdistroWorkerAction) []byte) *dzdistroBackupsHandler {
	t.Helper()
	h := dzdistroV2Fixture(t)
	h.run = func(_ context.Context, _, _, command string, input any, _ int) ([]byte, error) {
		req := input.(dzdistroWorkerAction)
		if command == "nhws-postgres-recovery" {
			if req.Action != "snapshots" || req.SnapshotID != testRecoverySnapshot {
				t.Fatalf("unexpected lookup: %+v", req)
			}
			return []byte(`{"version":1,"environment":"production","ok":true,"snapshots":[{"id":"` + testRecoverySnapshot +
				`","time":"2030-01-01T00:00:00Z"}]}`), nil
		}
		return bridge(req), nil
	}
	return h
}

func TestDZDistroRecordSearchForwardsTheScopeAndReturnsOnlyTheMatches(t *testing.T) {
	h := dzdistroRecordsFixture(t, func(req dzdistroWorkerAction) []byte {
		raw, err := json.Marshal(req)
		if err != nil || string(raw) != strings.TrimSuffix(dzdistroRecordsBody, "}")+`,"version":2,"actor":"operator"}` {
			t.Fatalf("unbound record search: %s", raw)
		}
		return dzdistroRecordsReply(dzdistroRecordRow)
	})
	if resp := recoveryHTTP(h, http.MethodPost, dzdistroRecordsBody, false); resp.Code != 401 {
		t.Fatalf("unauthenticated search: %d", resp.Code)
	}
	resp := recoveryHTTP(h, http.MethodPost, dzdistroRecordsBody, true)
	var keys map[string]json.RawMessage
	if resp.Code != 200 || resp.Header().Get("Cache-Control") != "no-store" ||
		json.Unmarshal(resp.Body.Bytes(), &keys) != nil || len(keys) != 5 || string(keys["records"]) != "["+dzdistroRecordRow+"]" {
		t.Fatalf("matches were not delivered unchanged: %d %s", resp.Code, resp.Body)
	}
}

func TestDZDistroRecordSearchPassesOnARecreatedRecord(t *testing.T) {
	row := strings.Replace(dzdistroRecordRow, `"existsToday":false`, `"existsToday":false,"recreated":true`, 1)
	h := dzdistroRecordsFixture(t, func(dzdistroWorkerAction) []byte { return dzdistroRecordsReply(row) })
	resp := recoveryHTTP(h, http.MethodPost, dzdistroRecordsBody, true)
	if resp.Code != 200 || !strings.Contains(resp.Body.String(), `"records":[`+row+`]`) {
		t.Fatalf("recreated record lost: %d %s", resp.Code, resp.Body)
	}
}

func TestDZDistroRecordSearchOnlyReadsAnAdmittedSnapshot(t *testing.T) {
	h := dzdistroRecordsFixture(t, func(dzdistroWorkerAction) []byte {
		t.Fatal("the bridge was asked about a snapshot that is not admitted")
		return nil
	})
	cfg, err := readDZDistroBackupsConfig(h.configPath)
	if err != nil {
		t.Fatal(err)
	}
	since := cfg.TenantSince
	for code, change := range map[string]func(){
		"tenant_snapshot_not_admitted": func() {
			cfg.TenantSince = since
			cfg.TenantAdmitted = map[string][]string{"production": {strings.Repeat("e", 64)}}
		},
		"tenant_snapshot_unverified": func() {
			cfg.TenantAdmitted, cfg.TenantSince = nil, map[string]string{"production": "2031-01-01T00:00:00Z"}
		},
		"tenant_snapshot_boundary_unset": func() { cfg.TenantAdmitted, cfg.TenantSince = nil, nil },
	} {
		change()
		raw, _ := json.Marshal(cfg)
		if err := os.WriteFile(h.configPath, raw, 0600); err != nil {
			t.Fatal(err)
		}
		if resp := recoveryHTTP(h, http.MethodPost, dzdistroRecordsBody, true); resp.Code != 409 || !strings.Contains(resp.Body.String(), code) {
			t.Fatalf("%s: %d %s", code, resp.Code, resp.Body)
		}
	}
}

func TestDZDistroRecordSearchRejectsInvalidRequestsBeforeAnyWorker(t *testing.T) {
	h := dzdistroV2Fixture(t)
	h.run = func(context.Context, string, string, string, any, int) ([]byte, error) {
		t.Fatal("invalid search reached a worker")
		return nil, nil
	}
	search := `{"family":"invoices","text":"0042","from":null,"to":null,"amount":null}`
	for name, replacement := range map[string]string{
		"no criteria":        `{"family":"invoices","text":null,"from":null,"to":null,"amount":null}`,
		"blank text":         `{"family":"invoices","text":"  ","from":null,"to":null,"amount":null}`,
		"long text":          `{"family":"invoices","text":"` + strings.Repeat("a", 65) + `","from":null,"to":null,"amount":null}`,
		"control character":  `{"family":"invoices","text":"a\u0000b","from":null,"to":null,"amount":null}`,
		"impossible date":    `{"family":"invoices","text":null,"from":"2026-02-30","to":null,"amount":null}`,
		"reversed range":     `{"family":"invoices","text":null,"from":"2026-12-02","to":"2026-12-01","amount":null}`,
		"zero amount":        `{"family":"invoices","text":null,"from":null,"to":null,"amount":"0.00"}`,
		"signed amount":      `{"family":"invoices","text":null,"from":null,"to":null,"amount":"-5"}`,
		"amount of movement": `{"family":"stock_movements","text":null,"from":null,"to":null,"amount":"5"}`,
		"unknown family":     `{"family":"users","text":"a","from":null,"to":null,"amount":null}`,
		"extra field":        `{"family":"invoices","text":"a","from":null,"to":null,"amount":null,"sql":"x"}`,
		"null search":        `null`,
	} {
		if resp := recoveryHTTP(h, http.MethodPost, strings.Replace(dzdistroRecordsBody, search, replacement, 1), true); resp.Code != 400 {
			t.Fatalf("%s accepted: %d %s", name, resp.Code, resp.Body)
		}
	}
	for _, body := range []string{
		strings.Replace(dzdistroRecordsBody, `"tenantId":"42",`, ``, 1),
		strings.Replace(dzdistroRecordsBody, `"tenantId":"42"`, `"tenantId":"42","query":"atlas"`, 1),
		strings.Replace(dzdistroRecordsBody, testRecoverySnapshot, "latest", 1),
		`{"action":"capabilities","environment":"production","search":` + search + `}`,
		`{"action":"preview","environment":"production","mode":"rollback","tenantId":"42","snapshotId":"` + testRecoverySnapshot + `","search":` + search + `}`,
	} {
		if resp := recoveryHTTP(h, http.MethodPost, body, true); resp.Code != 400 {
			t.Fatalf("accepted %s: %d", body, resp.Code)
		}
	}
	v1, _ := dzdistroFixture(t)
	v1.run = h.run
	if resp := recoveryHTTP(v1, http.MethodPost, dzdistroRecordsBody, true); resp.Code != 400 {
		t.Fatalf("version 1 search accepted: %d", resp.Code)
	}
}

func TestDZDistroRecordSearchRefusesUnexpectedReplies(t *testing.T) {
	edit := func(from, to string) string { return strings.Replace(dzdistroRecordRow, from, to, 1) }
	rows := make([]string, dzdistroRecordLimit+1)
	for i := range rows {
		rows[i] = edit(`"id":"9"`, `"id":"`+strings.Repeat("1", i+1)[:min(i+1, 18)]+`"`)
	}
	for name, reply := range map[string][]byte{
		"another family":  dzdistroRecordsReply(edit(`"invoices"`, `"orders"`)),
		"extra field":     dzdistroRecordsReply(edit(`"type"`, `"phone":"1","type"`)),
		"no existence":    dzdistroRecordsReply(edit(`,"existsToday":false`, ``)),
		"odd recreated":   dzdistroRecordsReply(edit(`"existsToday":false`, `"existsToday":false,"recreated":"yes"`)),
		"bidi party":      dzdistroRecordsReply(edit(`Baraka`, `Bar‮aka`)),
		"free amount":     dzdistroRecordsReply(edit(`1190.00`, `1190 DA`)),
		"bad date":        dzdistroRecordsReply(edit(`2026-11-30T23:59:59+01:00`, `yesterday`)),
		"duplicate":       dzdistroRecordsReply(dzdistroRecordRow + "," + dzdistroRecordRow),
		"too many":        dzdistroRecordsReply(strings.Join(rows, ",")),
		"tenants instead": []byte(`{"version":2,"environment":"production","ok":true,"tenants":[],"truncated":false}`),
		"preview mixed":   []byte(`{"version":2,"environment":"production","ok":true,"records":[],"truncated":false,"previewEnabled":true}`),
	} {
		h := dzdistroRecordsFixture(t, func(dzdistroWorkerAction) []byte { return reply })
		if resp := recoveryHTTP(h, http.MethodPost, dzdistroRecordsBody, true); resp.Code != 502 {
			t.Fatalf("%s accepted: %d %s", name, resp.Code, resp.Body)
		}
	}
	h := dzdistroRecordsFixture(t, func(dzdistroWorkerAction) []byte {
		return []byte(`{"version":2,"environment":"production","ok":false,"code":"disabled"}`)
	})
	if resp := recoveryHTTP(h, http.MethodPost, dzdistroRecordsBody, true); resp.Code != 409 || !strings.Contains(resp.Body.String(), `"disabled"`) {
		t.Fatalf("refusal lost: %d %s", resp.Code, resp.Body)
	}
}

func TestDZDistroRecordSearchRunsOneAtATimeAndIsRateLimited(t *testing.T) {
	var h *dzdistroBackupsHandler
	nested := true
	h = dzdistroRecordsFixture(t, func(dzdistroWorkerAction) []byte {
		if nested {
			nested = false
			if resp := recoveryHTTP(h, http.MethodPost, dzdistroRecordsBody, true); resp.Code != 429 || !strings.Contains(resp.Body.String(), "search_busy") {
				t.Fatalf("a second search ran beside the first: %d %s", resp.Code, resp.Body)
			}
		}
		return dzdistroRecordsReply("")
	})
	for i := 0; i < dzdistroSearchPerActor; i++ {
		if resp := recoveryHTTP(h, http.MethodPost, dzdistroRecordsBody, true); resp.Code != 200 {
			t.Fatalf("search %d refused: %d %s", i, resp.Code, resp.Body)
		}
	}
	if resp := recoveryHTTP(h, http.MethodPost, dzdistroRecordsBody, true); resp.Code != 429 || !strings.Contains(resp.Body.String(), "search_rate_limited") {
		t.Fatalf("limit not applied: %d %s", resp.Code, resp.Body)
	}
	if _, taken := h.records.busy.Load("production"); taken {
		t.Fatal("a refused search kept its place")
	}
}
