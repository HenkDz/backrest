package api

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"testing"
)

func dzdistroV2Fixture(t *testing.T) *dzdistroBackupsHandler {
	t.Helper()
	h, cfg := dzdistroFixture(t)
	for environment, target := range cfg.Tenant {
		target.BridgeVersion = 2
		cfg.Tenant[environment] = target
	}
	data, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(h.configPath, data, 0600); err != nil {
		t.Fatal(err)
	}
	return h
}

func TestDZDistroBackupsV2OriginalDoesNotNeedLivePreviewEligibility(t *testing.T) {
	h := dzdistroV2Fixture(t)
	calls := 0
	h.run = func(_ context.Context, _, alias, command string, input any, limit int) ([]byte, error) {
		calls++
		req := input.(dzdistroWorkerAction)
		if alias != "staging-bridge" || command != "nhws-dzdistro-tenant-recovery" || limit != 65536 ||
			req.Version != 2 || req.Action != "read-original" || req.Actor != "operator" || req.Environment != "staging" ||
			req.TenantID != "42" || req.SnapshotID != testRecoverySnapshot ||
			req.Record == nil || *req.Record != (dzdistroSelection{Family: "invoices", ID: "9"}) {
			t.Fatalf("unbound original request: %+v", req)
		}
		cursor, next := `null`, `"original_2"`
		if calls == 2 {
			cursor, next = `"original_2"`, `null`
		}
		raw, err := json.Marshal(req)
		if err != nil || !strings.Contains(string(raw), `"cursor":`+cursor) {
			t.Fatalf("wrong cursor contract: %s", raw)
		}
		return []byte(`{"version":2,"environment":"staging","ok":true,"digest":"` + testRecoverySnapshot +
			`","contentBase64":"e30=","nextCursor":` + next + `}`), nil
	}
	base := `{"action":"read-original","environment":"staging","tenantId":"42","snapshotId":"` +
		testRecoverySnapshot + `","record":{"family":"invoices","id":"9"},"cursor":`
	if resp := recoveryHTTP(h, http.MethodPost, base+`null}`, false); resp.Code != 401 || calls != 0 {
		t.Fatal("unauthenticated original request reached the worker")
	}
	for _, cursor := range []string{`null`, `"original_2"`} {
		resp := recoveryHTTP(h, http.MethodPost, base+cursor+"}", true)
		if resp.Code != 200 || resp.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("original page was not delivered privately: %s", resp.Body)
		}
	}
}

func TestDZDistroBackupsV2ReadPlanRefusesInvalidPagesWithoutDowngrading(t *testing.T) {
	preview := strings.Repeat("b", 32)
	body := `{"action":"read-plan","environment":"production","previewId":"` + preview + `","cursor":null}`
	for _, fields := range []string{
		`"version":1,"digest":"` + testRecoverySnapshot + `","contentBase64":"e30=","nextCursor":null`,
		`"version":2,"digest":"` + testRecoverySnapshot + `","contentBase64":"e30","nextCursor":null`,
		`"version":2,"digest":"` + testRecoverySnapshot + `","contentBase64":"e30=","nextCursor":"invalid cursor!"`,
		`"version":2,"digest":"` + testRecoverySnapshot + `","contentBase64":"e30="`,
		`"version":2,"digest":"` + testRecoverySnapshot + `","contentBase64":"` + strings.Repeat("A", 61444) + `","nextCursor":null`,
	} {
		h := dzdistroV2Fixture(t)
		calls := 0
		h.run = func(_ context.Context, _, _, _ string, input any, _ int) ([]byte, error) {
			calls++
			req := input.(dzdistroWorkerAction)
			if req.Version != 2 || req.PreviewID != preview || string(req.Cursor) != "null" {
				t.Fatalf("wrong page request: %+v", req)
			}
			return []byte(`{"environment":"production","ok":true,` + fields + `}`), nil
		}
		resp := recoveryHTTP(h, http.MethodPost, body, true)
		if resp.Code != http.StatusBadGateway || calls != 1 || strings.Contains(resp.Body.String(), "contentBase64") {
			t.Fatalf("invalid page forwarded or retried: %d / %d", resp.Code, calls)
		}
	}
	legacy, _ := dzdistroFixture(t)
	legacy.run = func(context.Context, string, string, string, any, int) ([]byte, error) {
		t.Fatal("version 2 page reached the version 1 worker")
		return nil, nil
	}
	if resp := recoveryHTTP(legacy, http.MethodPost, body, true); resp.Code != 400 {
		t.Fatalf("unexpected version 1 response: %d", resp.Code)
	}
}

func TestDZDistroBackupsV2ApplyBindsConfirmationAndKeepsReplacementReferences(t *testing.T) {
	h := dzdistroV2Fixture(t)
	preview := strings.Repeat("b", 32)
	operation := strings.Repeat("d", 32)
	digest := strings.Repeat("c", 64)
	calls := 0
	h.run = func(_ context.Context, _, alias, command string, input any, _ int) ([]byte, error) {
		calls++
		req := input.(dzdistroWorkerAction)
		if alias != "production-bridge" || command != "nhws-dzdistro-tenant-recovery" ||
			req.Version != 2 || req.PreviewID != preview && (req.Action != "status" || req.OperationID != operation) {
			t.Fatalf("mutating request was not scoped: %+v", req)
		}
		return []byte(`{"version":2,"environment":"production","ok":true,"operation":{"id":"` +
			operation + `","previewId":"` + preview + `","mode":"selective","tenantId":"42","snapshotId":"` +
			testRecoverySnapshot + `","state":"applied","replacements":[{"family":"invoices","id":"9","replacementId":"10","replacementNumber":"FAC-0010"},{"family":"payments","id":"8","replacementId":"cash-16","replacementNumber":null}]}}`), nil
	}
	base := `{"action":"apply","environment":"production","previewId":"` + preview + `","confirmation":"`
	for _, confirmation := range []string{
		"RECOVER 42 " + testRecoverySnapshot,
		"APPLY " + strings.Repeat("e", 32) + " " + digest,
		"REVERSE " + preview + " " + digest,
	} {
		if resp := recoveryHTTP(h, http.MethodPost, base+confirmation+`"}`, true); resp.Code != 400 || calls != 0 {
			t.Fatalf("unbound confirmation was forwarded: %s", resp.Body)
		}
	}
	applied := recoveryHTTP(h, http.MethodPost, base+"APPLY "+preview+" "+digest+`"}`, true)
	status := recoveryHTTP(h, http.MethodPost, `{"action":"status","environment":"production","previewId":"`+preview+`"}`, true)
	statusByOperation := recoveryHTTP(h, http.MethodPost, `{"action":"status","environment":"production","operationId":"`+operation+`"}`, true)
	for _, resp := range []string{applied.Body.String(), status.Body.String(), statusByOperation.Body.String()} {
		if !strings.Contains(resp, `"replacementNumber":"FAC-0010"`) || !strings.Contains(resp, `"replacementNumber":null`) {
			t.Fatalf("lost replacement receipt: %s", resp)
		}
	}
}
