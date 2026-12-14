package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func dzdistroFixture(t *testing.T) (*dzdistroBackupsHandler, dzdistroBackupsConfig) {
	t.Helper()
	dir := t.TempDir()
	configPath := filepath.Join(dir, "panel.json")
	sshConfig := filepath.Join(dir, "ssh-config")
	cfg := dzdistroBackupsConfig{
		Version:   1,
		Operators: []string{"operator"},
		Status:    &dzdistroTarget{sshConfig, "status-host"},
		Recovery:  &dzdistroTarget{sshConfig, "recovery-host"},
		Tenant: map[string]dzdistroTenantTarget{
			"staging":    {dzdistroTarget: dzdistroTarget{sshConfig, "staging-bridge"}},
			"production": {dzdistroTarget: dzdistroTarget{sshConfig, "production-bridge"}},
		},
		TenantSince: map[string]string{"production": "2026-12-10T03:00:00Z"},
	}
	data, _ := json.Marshal(cfg)
	if err := os.WriteFile(configPath, data, 0600); err != nil {
		t.Fatal(err)
	}
	return &dzdistroBackupsHandler{configPath: configPath}, cfg
}

func TestDZDistroBackupsUnavailableStatusDoesNotHideRecovery(t *testing.T) {
	h, _ := dzdistroFixture(t)
	h.run = func(_ context.Context, _, alias, command string, _ any, _ int) ([]byte, error) {
		if alias != "status-host" || command != "nhws-backup-status" {
			t.Fatalf("summary contacted wrong target: %s %s", alias, command)
		}
		return nil, errors.New("test: status host offline")
	}
	response := recoveryHTTP(h, http.MethodGet, "", true)
	var summary dzdistroSummary
	if response.Code != 200 || json.Unmarshal(response.Body.Bytes(), &summary) != nil ||
		!summary.Recovery || len(summary.Tenant) != 2 ||
		!summary.Environments["staging"].Error || !summary.Environments["production"].Error {
		t.Fatalf("unusable recovery summary: %s", response.Body)
	}
}

func TestDZDistroBackupsRejectsBrowserTargetsAndUnknownActions(t *testing.T) {
	h, _ := dzdistroFixture(t)
	h.run = func(context.Context, string, string, string, any, int) ([]byte, error) {
		t.Fatal("invalid request reached a worker")
		return nil, nil
	}
	for _, body := range []string{
		`{"action":"apply","environment":"production","actor":"another-admin"}`,
		`{"action":"snapshots","environment":"other"}`,
		`{"action":"rehearse","environment":"production","sshAlias":"target"}`,
		`{"action":"rehearse","environment":"production","snapshotId":"short"}`,
		`{"action":"restore-environment","environment":"production"}`,
		`{"action":"preview","environment":"production","mode":"rollback","tenantId":"0","snapshotId":"` + testRecoverySnapshot + `"}`,
		`{"action":"preview","environment":"production","mode":"selective","tenantId":"42","snapshotId":"` + testRecoverySnapshot + `","selection":[{"family":"users","id":"1"}]}`,
	} {
		if resp := recoveryHTTP(h, http.MethodPost, body, true); resp.Code != 400 {
			t.Fatalf("%s: expected invalid request, got %d", body, resp.Code)
		}
	}
	if resp := recoveryHTTP(h, http.MethodGet, "", false); resp.Code != 401 {
		t.Fatalf("expected authentication failure, got %d", resp.Code)
	}
}

func TestDZDistroBackupsChecksSnapshotBeforeForwardingPreview(t *testing.T) {
	for _, captured := range []string{"2026-12-10T02:59:59Z", "2026-12-10T03:00:00Z"} {
		t.Run(captured, func(t *testing.T) {
			h, _ := dzdistroFixture(t)
			calls := 0
			h.run = func(_ context.Context, _, alias, command string, input any, limit int) ([]byte, error) {
				calls++
				req := input.(dzdistroWorkerAction)
				if req.Version != 1 || req.Actor != "operator" || req.Environment != "production" ||
					req.SnapshotID != testRecoverySnapshot || limit != dzdistroResponseLimit {
					t.Fatalf("request lost server authority or scope: %+v", req)
				}
				if calls == 1 {
					if alias != "recovery-host" || command != "nhws-postgres-recovery" || req.Action != "snapshots" {
						t.Fatalf("preview skipped the independent repository: %s %s", alias, command)
					}
					return []byte(`{"version":1,"environment":"production","ok":true,"snapshots":[{"id":"` +
						testRecoverySnapshot + `","time":"` + captured + `"}]}`), nil
				}
				encoded, err := json.Marshal(req)
				if err != nil || alias != "production-bridge" || command != "nhws-dzdistro-tenant-recovery" ||
					req.Action != "preview" || !strings.Contains(string(encoded), `"selection":[]`) {
					t.Fatalf("preview forwarded to wrong worker or with incorrect selection: %s", encoded)
				}
				return []byte(`{"version":1,"environment":"production","ok":true,"preview":{"id":"` +
					strings.Repeat("b", 32) + `","mode":"rollback","tenantId":"42","snapshotId":"` +
					testRecoverySnapshot + `","expiresAt":"2026-12-10T10:00:00Z","ready":false,"blockers":["dependency_uncovered"],"changes":[]}}`), nil
			}
			body := `{"action":"preview","environment":"production","mode":"rollback","tenantId":"42","snapshotId":"` + testRecoverySnapshot + `","selection":[]}`
			resp := recoveryHTTP(h, http.MethodPost, body, true)
			if captured == "2026-12-10T03:00:00Z" {
				if calls != 2 || resp.Code != 200 || !strings.Contains(resp.Body.String(), "dependency_uncovered") {
					t.Fatalf("eligible snapshot did not reach tenant preview: %s", resp.Body)
				}
			} else if calls != 1 || resp.Code != 409 || !strings.Contains(resp.Body.String(), "tenant_snapshot_unverified") {
				t.Fatalf("legacy snapshot was not refused: %s", resp.Body)
			}
		})
	}
}

func TestDZDistroBackupsDoesNotRetryOrExposeUncertainApply(t *testing.T) {
	h, _ := dzdistroFixture(t)
	calls := 0
	preview := strings.Repeat("b", 32)
	h.run = func(_ context.Context, _, alias, command string, input any, _ int) ([]byte, error) {
		calls++
		req := input.(dzdistroWorkerAction)
		if alias != "production-bridge" || command != "nhws-dzdistro-tenant-recovery" ||
			req.Action != "apply" || req.PreviewID != preview {
			t.Fatal("apply was not bound to the configured bridge and preview ID")
		}
		return []byte("synthetic sensitive worker output"), errors.New("connection ended")
	}
	body := `{"action":"apply","environment":"production","previewId":"` + preview + `","confirmation":"RECOVER 42 ` + testRecoverySnapshot + `"}`
	resp := recoveryHTTP(h, http.MethodPost, body, true)
	if calls != 1 || resp.Code != 502 || strings.Contains(resp.Body.String(), "synthetic sensitive") ||
		!strings.Contains(resp.Body.String(), "Check operation status") {
		t.Fatalf("uncertain apply was not contained: %s", resp.Body)
	}
}

func TestDZDistroBackupsPreservesEmptyCapabilities(t *testing.T) {
	h, _ := dzdistroFixture(t)
	h.run = func(context.Context, string, string, string, any, int) ([]byte, error) {
		return []byte(`{"version":1,"environment":"staging","ok":true,"previewEnabled":false,"applyEnabled":false,"reverseEnabled":false,"families":[]}`), nil
	}
	resp := recoveryHTTP(h, http.MethodPost, `{"action":"capabilities","environment":"staging"}`, true)
	if resp.Code != http.StatusOK || !strings.Contains(resp.Body.String(), `"families":[]`) {
		t.Fatalf("empty capability response was lost: %s", resp.Body)
	}
}

func dzdistroWriteConfig(t *testing.T, h *dzdistroBackupsHandler, cfg dzdistroBackupsConfig) {
	t.Helper()
	data, _ := json.Marshal(cfg)
	if err := os.WriteFile(h.configPath, data, 0600); err != nil {
		t.Fatal(err)
	}
}

func TestDZDistroBackupsListsOnlyAdmittedSnapshotsForPreview(t *testing.T) {
	h, cfg := dzdistroFixture(t)
	other := strings.Repeat("c", 64)
	cfg.TenantAdmitted = map[string][]string{"production": {testRecoverySnapshot}}
	dzdistroWriteConfig(t, h, cfg)
	h.run = func(_ context.Context, _, alias, _ string, _ any, _ int) ([]byte, error) {
		if alias != "recovery-host" {
			t.Fatalf("snapshot list contacted %s", alias)
		}
		return []byte(`{"version":1,"environment":"production","ok":true,"snapshots":[` +
			`{"id":"` + testRecoverySnapshot + `","time":"2026-12-12T01:00:00Z"},` +
			`{"id":"` + other + `","time":"2026-12-13T01:00:00Z"},` +
			`{"id":"` + strings.Repeat("d", 64) + `","time":"2026-12-09T01:00:00Z"}]}`), nil
	}
	resp := recoveryHTTP(h, http.MethodPost, `{"action":"snapshots","environment":"production"}`, true)
	var reply struct {
		Snapshots []dzdistroSnapshot `json:"snapshots"`
	}
	if resp.Code != 200 || json.Unmarshal(resp.Body.Bytes(), &reply) != nil || len(reply.Snapshots) != 3 {
		t.Fatalf("snapshot list failed: %s", resp.Body)
	}
	for _, snapshot := range reply.Snapshots {
		if snapshot.TenantEligible != (snapshot.ID == testRecoverySnapshot) {
			t.Fatalf("eligibility ignores admission: %+v", snapshot)
		}
	}

	h.run = func(context.Context, string, string, string, any, int) ([]byte, error) {
		t.Fatal("a preview of an unadmitted snapshot reached a worker")
		return nil, nil
	}
	body := `{"action":"preview","environment":"production","mode":"rollback","tenantId":"42","snapshotId":"` + other + `"}`
	if resp := recoveryHTTP(h, http.MethodPost, body, true); resp.Code != 409 ||
		!strings.Contains(resp.Body.String(), "tenant_snapshot_not_admitted") {
		t.Fatalf("unadmitted snapshot was not refused: %d %s", resp.Code, resp.Body)
	}

	h.run = func(context.Context, string, string, string, any, int) ([]byte, error) {
		return nil, errors.New("test: status host offline")
	}
	var summary dzdistroSummary
	if resp := recoveryHTTP(h, http.MethodGet, "", true); json.Unmarshal(resp.Body.Bytes(), &summary) != nil ||
		len(summary.Admitted) != 1 || summary.Admitted[0] != "production" {
		t.Fatalf("summary does not report the admitted list: %s", resp.Body)
	}
}

func TestDZDistroBackupsWithoutAdmittedListKeepsBoundary(t *testing.T) {
	h, _ := dzdistroFixture(t)
	h.run = func(context.Context, string, string, string, any, int) ([]byte, error) {
		return []byte(`{"version":1,"environment":"production","ok":true,"snapshots":[` +
			`{"id":"` + testRecoverySnapshot + `","time":"2026-12-12T01:00:00Z"}]}`), nil
	}
	resp := recoveryHTTP(h, http.MethodPost, `{"action":"snapshots","environment":"production"}`, true)
	if resp.Code != 200 || !strings.Contains(resp.Body.String(), `"tenantEligible":true`) {
		t.Fatalf("boundary-only eligibility changed: %s", resp.Body)
	}
	h.run = func(context.Context, string, string, string, any, int) ([]byte, error) {
		return nil, errors.New("test: status host offline")
	}
	if resp := recoveryHTTP(h, http.MethodGet, "", true); strings.Contains(resp.Body.String(), "tenantAdmissionListed") {
		t.Fatalf("summary reports an admitted list that is not configured: %s", resp.Body)
	}
}

func TestDZDistroBackupsRejectsInvalidAdmittedSnapshots(t *testing.T) {
	for name, admitted := range map[string]map[string][]string{
		"no boundary": {"staging": {testRecoverySnapshot}},
		"empty":       {"production": {}},
		"short id":    {"production": {"abc"}},
		"duplicate":   {"production": {testRecoverySnapshot, testRecoverySnapshot}},
		"too many": {"production": func() []string {
			ids := make([]string, dzdistroAdmittedLimit+1)
			for i := range ids {
				ids[i] = strings.Repeat(string(rune('a'+i%6)), 63) + string(rune('0'+i%10))
			}
			return ids
		}()},
	} {
		t.Run(name, func(t *testing.T) {
			h, cfg := dzdistroFixture(t)
			cfg.TenantAdmitted = admitted
			dzdistroWriteConfig(t, h, cfg)
			if _, err := readDZDistroBackupsConfig(h.configPath); err == nil {
				t.Fatal("invalid admitted snapshots were accepted")
			}
		})
	}
}

func TestDZDistroBackupsForwardsAdmittedSnapshotPreview(t *testing.T) {
	h, cfg := dzdistroFixture(t)
	cfg.TenantAdmitted = map[string][]string{"production": {strings.Repeat("e", 64), testRecoverySnapshot}}
	dzdistroWriteConfig(t, h, cfg)
	var aliases []string
	h.run = func(_ context.Context, _, alias, _ string, input any, _ int) ([]byte, error) {
		aliases = append(aliases, alias)
		if input.(dzdistroWorkerAction).Action == "snapshots" {
			return []byte(`{"version":1,"environment":"production","ok":true,"snapshots":[{"id":"` +
				testRecoverySnapshot + `","time":"2026-12-12T01:00:00Z"}]}`), nil
		}
		return []byte(`{"version":1,"environment":"production","ok":true,"preview":{"id":"` +
			strings.Repeat("b", 32) + `","mode":"selective","tenantId":"42","snapshotId":"` +
			testRecoverySnapshot + `","expiresAt":"2026-12-12T10:00:00Z","ready":false,"blockers":["dependency_uncovered"],"changes":[]}}`), nil
	}
	body := `{"action":"preview","environment":"production","mode":"selective","tenantId":"42","snapshotId":"` +
		testRecoverySnapshot + `","selection":[{"family":"customers","id":"39"}]}`
	resp := recoveryHTTP(h, http.MethodPost, body, true)
	if resp.Code != 200 || strings.Join(aliases, ",") != "recovery-host,production-bridge" {
		t.Fatalf("admitted snapshot preview did not reach the lookup and bridge: %d %v %s", resp.Code, aliases, resp.Body)
	}
}
