package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"time"

	"github.com/garethgeorge/backrest/internal/auth"
)

const dzdistroResponseLimit = 64 << 10

var dzdistroEnvironments = []string{"staging", "production"}
var dzdistroFamilies = []string{"orders", "invoices", "payments", "stock_movements", "customers"}
var dzdistroCode = regexp.MustCompile(`^[a-z][a-z0-9_]{0,63}$`)

type dzdistroTarget struct {
	SSHConfig string `json:"sshConfig"`
	SSHAlias  string `json:"sshAlias"`
}

func (target dzdistroTarget) valid() bool {
	return filepath.IsAbs(target.SSHConfig) && recoveryAlias.MatchString(target.SSHAlias)
}

type dzdistroTenantTarget struct {
	dzdistroTarget
	BridgeVersion int `json:"bridgeVersion,omitempty"`
}

func (target dzdistroTenantTarget) version() int {
	if target.BridgeVersion == 0 {
		return 1
	}
	return target.BridgeVersion
}

type dzdistroBackupsConfig struct {
	Version     int                             `json:"version"`
	Operators   []string                        `json:"operators"`
	Status      *dzdistroTarget                 `json:"status"`
	Recovery    *dzdistroTarget                 `json:"recovery"`
	Tenant      map[string]dzdistroTenantTarget `json:"tenant"`
	TenantSince map[string]string               `json:"tenantRecoverySince"`
	// Snapshots DZDistro has admitted for previews. Without an entry, every
	// snapshot from tenantRecoverySince on is offered.
	TenantAdmitted map[string][]string `json:"tenantRecoverySnapshots"`
}

// dzdistroAdmittedLimit bounds the admitted list; each entry is a rebuilt candidate.
const dzdistroAdmittedLimit = 16

type dzdistroBackupsHandler struct {
	configPath string
	run        func(context.Context, string, string, string, any, int) ([]byte, error)
	searches   dzdistroSearchLimiter
	records    dzdistroRecordGate
}

func NewDZDistroBackupsHandler() http.Handler {
	return &dzdistroBackupsHandler{
		configPath: os.Getenv("BACKREST_DZDISTRO_BACKUPS_CONFIG"),
		run:        executeRecoverySSH,
	}
}

func dzdistroDecode(reader io.Reader, destination any) bool {
	decoder := json.NewDecoder(reader)
	decoder.DisallowUnknownFields()
	return decoder.Decode(destination) == nil && decoder.Decode(new(any)) == io.EOF
}

func readDZDistroBackupsConfig(path string) (dzdistroBackupsConfig, error) {
	var cfg dzdistroBackupsConfig
	if !filepath.IsAbs(path) {
		return cfg, errors.New("DZDistro backups are not configured.")
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 16384 ||
		runtime.GOOS != "windows" && info.Mode().Perm()&0077 != 0 {
		return cfg, errors.New("DZDistro backups require a private configuration file.")
	}
	raw, err := os.ReadFile(path)
	if err != nil || !dzdistroDecode(bytes.NewReader(raw), &cfg) || cfg.Version != 1 || len(cfg.Operators) == 0 ||
		cfg.Status != nil && !cfg.Status.valid() || cfg.Recovery != nil && !cfg.Recovery.valid() {
		return cfg, errors.New("Invalid DZDistro backups configuration.")
	}
	for _, operator := range cfg.Operators {
		if operator == "" || len(operator) > 128 {
			return cfg, errors.New("Invalid DZDistro backup operator.")
		}
	}
	for environment, target := range cfg.Tenant {
		if !slices.Contains(dzdistroEnvironments, environment) || !target.valid() ||
			(target.version() != 1 && target.version() != 2) {
			return cfg, errors.New("Invalid tenant recovery target.")
		}
	}
	for environment, since := range cfg.TenantSince {
		if _, ok := cfg.Tenant[environment]; !ok || cfg.Recovery == nil || !dzdistroValidTime(since) {
			return cfg, errors.New("Invalid tenant recovery snapshot boundary.")
		}
	}
	for environment, admitted := range cfg.TenantAdmitted {
		if cfg.TenantSince[environment] == "" || len(admitted) == 0 || len(admitted) > dzdistroAdmittedLimit {
			return cfg, errors.New("Invalid admitted tenant recovery snapshots.")
		}
		for i, id := range admitted {
			if !recoverySnapshotID.MatchString(id) || slices.Contains(admitted[:i], id) {
				return cfg, errors.New("Invalid admitted tenant recovery snapshots.")
			}
		}
	}
	return cfg, nil
}

type dzdistroSelection struct {
	Family string `json:"family"`
	ID     string `json:"id"`
}

type dzdistroAction struct {
	Action       string                `json:"action"`
	Environment  string                `json:"environment"`
	Mode         string                `json:"mode,omitempty"`
	TenantID     string                `json:"tenantId,omitempty"`
	SnapshotID   string                `json:"snapshotId,omitempty"`
	Selection    []dzdistroSelection   `json:"selection,omitempty"`
	PreviewID    string                `json:"previewId,omitempty"`
	OperationID  string                `json:"operationId,omitempty"`
	Confirmation string                `json:"confirmation,omitempty"`
	Record       *dzdistroSelection    `json:"record,omitempty"`
	Cursor       *string               `json:"cursor,omitempty"`
	Query        string                `json:"query,omitempty"`
	Search       *dzdistroRecordSearch `json:"search,omitempty"`
}

type dzdistroWorkerAction struct {
	dzdistroAction
	Version   int                  `json:"version"`
	Actor     string               `json:"actor"`
	Selection *[]dzdistroSelection `json:"selection,omitempty"`
	Cursor    json.RawMessage      `json:"cursor,omitempty"`
}

func dzdistroNumericID(id string) bool {
	value, err := strconv.ParseInt(id, 10, 64)
	return err == nil && value > 0 && strconv.FormatInt(value, 10) == id
}

func (action dzdistroAction) valid(version int) bool {
	if !slices.Contains(dzdistroEnvironments, action.Environment) {
		return false
	}
	if action.Action != "find-records" && action.Search != nil {
		return false
	}
	if action.Action == "read-original" || action.Action == "read-plan" {
		return version == 2 && action.Query == "" && action.validPageRequest()
	}
	if action.Record != nil || action.Cursor != nil {
		return false
	}
	if action.Action == "find-tenants" {
		return action.validSearch(version)
	}
	if action.Action == "find-records" {
		return action.validRecordSearch(version)
	}
	if action.Query != "" {
		return false
	}
	switch action.Action {
	case "preview":
		if action.PreviewID != "" || action.OperationID != "" || action.Confirmation != "" ||
			!dzdistroNumericID(action.TenantID) || !recoverySnapshotID.MatchString(action.SnapshotID) {
			return false
		}
		if action.Mode == "rollback" {
			return len(action.Selection) == 0
		}
		if action.Mode != "selective" || len(action.Selection) == 0 || len(action.Selection) > 100 {
			return false
		}
		seen := make(map[dzdistroSelection]bool, len(action.Selection))
		for _, record := range action.Selection {
			if !slices.Contains(dzdistroFamilies, record.Family) || !dzdistroNumericID(record.ID) || seen[record] {
				return false
			}
			seen[record] = true
		}
		return true
	case "snapshots", "rehearse", "capabilities", "apply", "preview-reverse", "reverse", "status":
		if action.Mode != "" || action.TenantID != "" || len(action.Selection) != 0 {
			return false
		}
		if action.Action == "rehearse" || action.Action == "snapshots" {
			return (action.Action == "snapshots" && action.SnapshotID == "" || recoverySnapshotID.MatchString(action.SnapshotID)) &&
				action.PreviewID == "" && action.OperationID == "" && action.Confirmation == ""
		}
		if action.SnapshotID != "" {
			return false
		}
		switch action.Action {
		case "apply", "reverse":
			return recoveryID.MatchString(action.PreviewID) && action.OperationID == "" &&
				action.validConfirmation(version)
		case "status":
			if action.Confirmation != "" {
				return false
			}
			return (recoveryID.MatchString(action.PreviewID) && action.OperationID == "") ||
				(version == 2 && action.PreviewID == "" && recoveryID.MatchString(action.OperationID))
		case "preview-reverse":
			return action.PreviewID == "" && recoveryID.MatchString(action.OperationID) && action.Confirmation == ""
		default:
			return action.PreviewID == "" && action.OperationID == "" && action.Confirmation == ""
		}
	default:
		return false
	}
}

type dzdistroPoint struct {
	Time     string `json:"time,omitempty"`
	Snapshot string `json:"snapshot,omitempty"`
	Kind     string `json:"kind,omitempty"`
	State    string `json:"state,omitempty"`
}

type dzdistroEnvironmentStatus struct {
	Latest  *dzdistroPoint `json:"latest"`
	Next    *dzdistroPoint `json:"next"`
	Restore *dzdistroPoint `json:"restore"`
	Error   bool           `json:"unavailable,omitempty"`
}

type dzdistroSummary struct {
	ReadAt       string                               `json:"readAt,omitempty"`
	Environments map[string]dzdistroEnvironmentStatus `json:"environments"`
	Recovery     bool                                 `json:"recoveryConfigured"`
	Tenant       []string                             `json:"tenantConfigured"`
	Admitted     []string                             `json:"tenantAdmissionListed,omitempty"`
}

func dzdistroValidTime(value string) bool {
	_, err := time.Parse(time.RFC3339Nano, value)
	return err == nil
}

func (status dzdistroEnvironmentStatus) valid() bool {
	latest, next, restore := status.Latest, status.Next, status.Restore
	if status.Error {
		return latest == nil && next == nil && restore == nil
	}
	if latest != nil && (!recoverySnapshotID.MatchString(latest.Snapshot) || !dzdistroValidTime(latest.Time)) ||
		next != nil && (!slices.Contains([]string{"daily", "first"}, next.Kind) || !dzdistroValidTime(next.Time)) ||
		restore == nil {
		return false
	}
	if restore.State == "verified" {
		return recoverySnapshotID.MatchString(restore.Snapshot) && dzdistroValidTime(restore.Time)
	}
	return slices.Contains([]string{"running", "failed", "scheduled", "pending"}, restore.State) &&
		restore.Time == "" && restore.Snapshot == ""
}

func (h *dzdistroBackupsHandler) summary(w http.ResponseWriter, r *http.Request, cfg dzdistroBackupsConfig) {
	summary := dzdistroSummary{
		Environments: make(map[string]dzdistroEnvironmentStatus, len(dzdistroEnvironments)),
		Recovery:     cfg.Recovery != nil,
		Tenant:       []string{},
	}
	var remote dzdistroSummary
	if cfg.Status != nil {
		ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
		defer cancel()
		output, err := h.run(ctx, cfg.Status.SSHConfig, cfg.Status.SSHAlias, "nhws-backup-status",
			struct {
				Version int `json:"version"`
			}{1}, dzdistroResponseLimit)
		if err == nil && dzdistroDecode(bytes.NewReader(output), &remote) && dzdistroValidTime(remote.ReadAt) {
			summary.ReadAt = remote.ReadAt
		}
	}
	for _, environment := range dzdistroEnvironments {
		if _, ok := cfg.Tenant[environment]; ok {
			summary.Tenant = append(summary.Tenant, environment)
		}
		if _, ok := cfg.TenantAdmitted[environment]; ok {
			summary.Admitted = append(summary.Admitted, environment)
		}
		status, ok := remote.Environments[environment]
		if summary.ReadAt == "" || !ok || !status.valid() {
			status = dzdistroEnvironmentStatus{Error: true}
		}
		summary.Environments[environment] = status
	}
	recoveryJSON(w, http.StatusOK, summary)
}

type dzdistroPreviewChange struct {
	dzdistroSelection
	Effect       string    `json:"effect"`
	RefusalCodes *[]string `json:"refusalCodes,omitempty"`
}

type dzdistroPreview struct {
	ID         string                  `json:"id"`
	Mode       string                  `json:"mode"`
	TenantID   string                  `json:"tenantId"`
	SnapshotID string                  `json:"snapshotId"`
	ExpiresAt  string                  `json:"expiresAt"`
	Ready      bool                    `json:"ready"`
	Blockers   []string                `json:"blockers"`
	Changes    []dzdistroPreviewChange `json:"changes"`
	PlanDigest json.RawMessage         `json:"planDigest,omitempty"`
}

type dzdistroOperation struct {
	ID           string                 `json:"id"`
	PreviewID    string                 `json:"previewId"`
	Mode         string                 `json:"mode"`
	TenantID     string                 `json:"tenantId"`
	SnapshotID   string                 `json:"snapshotId"`
	State        string                 `json:"state"`
	Code         string                 `json:"code,omitempty"`
	Replacements *[]dzdistroReplacement `json:"replacements,omitempty"`
}

type dzdistroRehearsal struct {
	SnapshotID string            `json:"snapshotId"`
	VerifiedAt string            `json:"verifiedAt"`
	DurationMS int64             `json:"durationMs"`
	RowCounts  map[string]string `json:"rowCounts"`
}

type dzdistroSnapshot struct {
	ID             string `json:"id"`
	Time           string `json:"time"`
	TenantEligible bool   `json:"tenantEligible,omitempty"`
}

type dzdistroWorkerReply struct {
	dzdistroPage
	Version          int                    `json:"version"`
	Environment      string                 `json:"environment"`
	OK               *bool                  `json:"ok"`
	Code             string                 `json:"code,omitempty"`
	PreviewEnabled   *bool                  `json:"previewEnabled,omitempty"`
	ApplyEnabled     *bool                  `json:"applyEnabled,omitempty"`
	ReverseEnabled   *bool                  `json:"reverseEnabled,omitempty"`
	Families         *[]string              `json:"families,omitempty"`
	OriginalEnabled  *bool                  `json:"originalEnabled,omitempty"`
	RecreateFamilies *[]string              `json:"recreateFamilies,omitempty"`
	Snapshots        *[]dzdistroSnapshot    `json:"snapshots,omitempty"`
	Rehearsal        *dzdistroRehearsal     `json:"rehearsal,omitempty"`
	Preview          *dzdistroPreview       `json:"preview,omitempty"`
	Operation        *dzdistroOperation     `json:"operation,omitempty"`
	SearchEnabled    *bool                  `json:"tenantSearchEnabled,omitempty"`
	Tenants          *[]dzdistroTenantMatch `json:"tenants,omitempty"`
	Records          *[]dzdistroRecordMatch `json:"records,omitempty"`
	Truncated        *bool                  `json:"truncated,omitempty"`
}

func (reply dzdistroWorkerReply) valid(action dzdistroAction, version int) bool {
	if reply.Version != version || reply.Environment != action.Environment || reply.OK == nil {
		return false
	}
	if !*reply.OK {
		return dzdistroCode.MatchString(reply.Code)
	}
	if action.Action == "read-original" || action.Action == "read-plan" {
		return version == 2 && reply.dzdistroPage.valid()
	}
	if reply.dzdistroPage.present() {
		return false
	}
	if action.Action == "find-tenants" {
		return version == 2 && reply.validSearch()
	}
	if action.Action == "find-records" {
		return version == 2 && reply.validRecords(action.Search.Family)
	}
	if reply.Tenants != nil || reply.Records != nil || reply.Truncated != nil || reply.SearchEnabled != nil && (action.Action != "capabilities" || version != 2) {
		return false
	}
	switch action.Action {
	case "capabilities":
		return reply.PreviewEnabled != nil && reply.ApplyEnabled != nil && reply.ReverseEnabled != nil &&
			reply.Families != nil &&
			!slices.ContainsFunc(*reply.Families, func(family string) bool { return !slices.Contains(dzdistroFamilies, family) }) &&
			reply.validV2Capabilities(version)
	case "snapshots":
		return reply.Snapshots != nil && len(*reply.Snapshots) <= 100 &&
			!slices.ContainsFunc(*reply.Snapshots, func(item dzdistroSnapshot) bool {
				return !recoverySnapshotID.MatchString(item.ID) || !dzdistroValidTime(item.Time) ||
					action.SnapshotID != "" && item.ID != action.SnapshotID
			})
	case "rehearse":
		report := reply.Rehearsal
		if report == nil || report.SnapshotID != action.SnapshotID || !dzdistroValidTime(report.VerifiedAt) ||
			report.DurationMS < 0 || len(report.RowCounts) == 0 || len(report.RowCounts) > 10 {
			return false
		}
		for table, count := range report.RowCounts {
			if !dzdistroCode.MatchString(table) || count != "0" && !dzdistroNumericID(count) {
				return false
			}
		}
		return true
	case "preview", "preview-reverse":
		preview := reply.Preview
		if preview == nil || !recoveryID.MatchString(preview.ID) || !dzdistroNumericID(preview.TenantID) ||
			!recoverySnapshotID.MatchString(preview.SnapshotID) || !dzdistroValidTime(preview.ExpiresAt) ||
			preview.Blockers == nil || preview.Changes == nil || len(preview.Blockers) > 200 || len(preview.Changes) > 200 ||
			preview.Ready && (len(preview.Blockers) != 0 || len(preview.Changes) == 0) {
			return false
		}
		for _, code := range preview.Blockers {
			if !dzdistroCode.MatchString(code) {
				return false
			}
		}
		for _, change := range preview.Changes {
			if !slices.Contains(dzdistroFamilies, change.Family) || !dzdistroNumericID(change.ID) ||
				!change.valid(version, preview.Mode, preview.Ready) {
				return false
			}
		}
		if !preview.validPlanDigest(version) {
			return false
		}
		if action.Action == "preview-reverse" {
			return preview.Mode == "reverse"
		}
		return preview.Mode == action.Mode && preview.TenantID == action.TenantID && preview.SnapshotID == action.SnapshotID
	default:
		op := reply.Operation
		if op == nil {
			return action.Action == "status"
		}
		return recoveryID.MatchString(op.ID) && recoveryID.MatchString(op.PreviewID) &&
			(action.PreviewID == "" || op.PreviewID == action.PreviewID) &&
			(action.OperationID == "" || op.ID == action.OperationID) &&
			dzdistroNumericID(op.TenantID) && recoverySnapshotID.MatchString(op.SnapshotID) &&
			slices.Contains([]string{"selective", "rollback", "reverse"}, op.Mode) &&
			slices.Contains([]string{"running", "applied", "reversed", "failed", "held"}, op.State) &&
			(op.Code == "" || dzdistroCode.MatchString(op.Code)) && op.validReplacements(version)
	}
}

func (h *dzdistroBackupsHandler) worker(ctx context.Context, target dzdistroTarget, command string, request dzdistroWorkerAction) (dzdistroWorkerReply, bool) {
	output, runErr := h.run(ctx, target.SSHConfig, target.SSHAlias, command, request, dzdistroResponseLimit)
	var reply dzdistroWorkerReply
	verified := dzdistroDecode(bytes.NewReader(output), &reply) && reply.valid(request.dzdistroAction, request.Version) &&
		(runErr == nil || !*reply.OK)
	return reply, verified
}

func (h *dzdistroBackupsHandler) tenantSnapshotEligible(ctx context.Context, cfg dzdistroBackupsConfig, action dzdistroAction, actor string) bool {
	lookup := dzdistroWorkerAction{
		dzdistroAction: dzdistroAction{Action: "snapshots", Environment: action.Environment, SnapshotID: action.SnapshotID},
		Version:        1,
		Actor:          actor,
	}
	ctx, cancel := context.WithTimeout(ctx, 35*time.Second)
	defer cancel()
	reply, verified := h.worker(ctx, *cfg.Recovery, "nhws-postgres-recovery", lookup)
	return verified && *reply.OK && len(*reply.Snapshots) == 1 && (*reply.Snapshots)[0].ID == action.SnapshotID &&
		cfg.tenantEligible(action.Environment, (*reply.Snapshots)[0])
}

// admitted reports whether previews may use this snapshot. Without an admitted
// list for the environment, the boundary alone decides.
func (cfg dzdistroBackupsConfig) admitted(environment, id string) bool {
	list, ok := cfg.TenantAdmitted[environment]
	return !ok || slices.Contains(list, id)
}

func (cfg dzdistroBackupsConfig) tenantEligible(environment string, snapshot dzdistroSnapshot) bool {
	return dzdistroSnapshotEligible(snapshot, cfg.TenantSince[environment]) && cfg.admitted(environment, snapshot.ID)
}

func dzdistroSnapshotEligible(snapshot dzdistroSnapshot, since string) bool {
	start, err := time.Parse(time.RFC3339Nano, since)
	captured, parseErr := time.Parse(time.RFC3339Nano, snapshot.Time)
	return err == nil && parseErr == nil && !captured.Before(start)
}

func (h *dzdistroBackupsHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	reject := func(status int, message string) {
		recoveryJSON(w, status, map[string]string{"error": message})
	}
	user, ok := r.Context().Value(auth.UserContextKey).(interface{ GetName() string })
	_, authErr := auth.ParseBearerToken(r.Header.Get("Authorization"))
	if !ok || user.GetName() == "" || authErr != nil {
		reject(http.StatusUnauthorized, "Sign in to use DZDistro backups.")
		return
	}
	cfg, err := readDZDistroBackupsConfig(h.configPath)
	if err != nil {
		reject(http.StatusServiceUnavailable, err.Error())
		return
	}
	if !slices.Contains(cfg.Operators, user.GetName()) {
		reject(http.StatusForbidden, "Your account is not authorized for DZDistro backups.")
		return
	}
	if r.Method == http.MethodGet {
		h.summary(w, r, cfg)
		return
	}
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", "GET, POST")
		reject(http.StatusMethodNotAllowed, "Method not allowed.")
		return
	}
	mediaType, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if mediaType != "application/json" {
		reject(http.StatusUnsupportedMediaType, "Backup requests must be JSON.")
		return
	}
	var action dzdistroAction
	if !dzdistroDecode(http.MaxBytesReader(w, r.Body, 16384), &action) {
		reject(http.StatusBadRequest, "Invalid DZDistro backup request.")
		return
	}
	tenant, connected := cfg.Tenant[action.Environment]
	target, version := tenant.dzdistroTarget, tenant.version()
	command := "nhws-dzdistro-tenant-recovery"
	if action.Action == "snapshots" || action.Action == "rehearse" {
		connected = cfg.Recovery != nil
		version = 1
		if connected {
			target = *cfg.Recovery
		}
		command = "nhws-postgres-recovery"
	}
	if !action.valid(version) {
		reject(http.StatusBadRequest, "Invalid DZDistro backup request.")
		return
	}
	if !connected {
		reject(http.StatusServiceUnavailable, "This recovery worker is not configured.")
		return
	}
	if action.Action == "apply" && cfg.TenantSince[action.Environment] == "" {
		recoveryJSON(w, http.StatusConflict, map[string]string{"code": "tenant_snapshot_boundary_unset"})
		return
	}
	if action.Action == "find-records" {
		release, code := h.records.enter(action.Environment, user.GetName())
		if code != "" {
			recoveryJSON(w, http.StatusTooManyRequests, map[string]string{"code": code})
			return
		}
		defer release()
	}
	if action.Action == "preview" || action.Action == "find-records" {
		if code := h.snapshotRefusal(r.Context(), cfg, action, user.GetName()); code != "" {
			recoveryJSON(w, http.StatusConflict, map[string]string{"code": code})
			return
		}
	}
	if action.Action == "find-tenants" && !h.searches.allow(user.GetName(), time.Now()) {
		recoveryJSON(w, http.StatusTooManyRequests, map[string]string{"code": "search_rate_limited"})
		return
	}
	timeout := 35 * time.Second
	if slices.Contains([]string{"rehearse", "preview", "preview-reverse", "apply", "reverse"}, action.Action) ||
		action.Action == "read-original" && action.Cursor == nil {
		timeout = 20 * time.Minute
	} else if action.Action == "find-records" {
		timeout = dzdistroRecordTimeout
	}
	ctx, cancel := context.WithTimeout(r.Context(), timeout)
	defer cancel()
	request := dzdistroWorkerAction{dzdistroAction: action, Version: version, Actor: user.GetName()}
	if action.Action == "preview" {
		request.Selection = &action.Selection
		if action.Selection == nil {
			empty := []dzdistroSelection{}
			request.Selection = &empty
		}
	}
	if action.Action == "read-original" || action.Action == "read-plan" {
		request.Cursor, _ = json.Marshal(action.Cursor)
	}
	reply, verified := h.worker(ctx, target, command, request)
	if !verified {
		message := "The recovery worker did not return a verified response."
		if action.Action == "apply" || action.Action == "reverse" {
			message = "The recovery outcome is unknown. Check operation status before taking further action."
		}
		reject(http.StatusBadGateway, message)
		return
	}
	// Worker refusals carry stable codes. The browser never receives SSH diagnostics.
	if !*reply.OK {
		recoveryJSON(w, http.StatusConflict, map[string]string{"code": reply.Code})
		return
	}
	if action.Action == "find-tenants" {
		recoveryJSON(w, http.StatusOK, dzdistroSearchReply{
			Version: reply.Version, Environment: reply.Environment, OK: true,
			Tenants: *reply.Tenants, Truncated: *reply.Truncated,
		})
		return
	}
	if action.Action == "find-records" {
		recoveryJSON(w, http.StatusOK, dzdistroRecordReply{
			Version: reply.Version, Environment: reply.Environment, OK: true,
			Records: *reply.Records, Truncated: *reply.Truncated,
		})
		return
	}
	if action.Action == "snapshots" {
		for i := range *reply.Snapshots {
			item := &(*reply.Snapshots)[i]
			item.TenantEligible = cfg.tenantEligible(action.Environment, *item)
		}
	}
	recoveryJSON(w, http.StatusOK, reply)
}
