package api

import (
	"context"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	dzdistroRecordLimit = 20
	// The staging relay ends a session after 100 seconds, so nothing is gained by waiting longer.
	dzdistroRecordTimeout = 2 * time.Minute
)

var (
	dzdistroAmountFamilies = []string{"orders", "invoices", "payments"}
	dzdistroSearchAmount   = regexp.MustCompile(`^(?:0|[1-9][0-9]{0,14})(?:\.[0-9]{1,2})?$`)
	dzdistroRecordAmount   = regexp.MustCompile(`^-?[0-9]{1,16}\.[0-9]{2}$`)
	dzdistroCurrency       = regexp.MustCompile(`^[A-Z]{3}$`)
)

// dzdistroRecordSearch finds records of one family in the snapshot. Unused
// criteria are null, and at least one is set.
type dzdistroRecordSearch struct {
	Family string  `json:"family"`
	Text   *string `json:"text"`
	From   *string `json:"from"`
	To     *string `json:"to"`
	Amount *string `json:"amount"`
}

func (search dzdistroRecordSearch) valid() bool {
	if !slices.Contains(dzdistroFamilies, search.Family) ||
		search.Text == nil && search.From == nil && search.To == nil && search.Amount == nil {
		return false
	}
	if search.Text != nil {
		length := utf8.RuneCountInString(strings.TrimSpace(*search.Text))
		if !utf8.ValidString(*search.Text) || strings.ContainsFunc(*search.Text, unicode.IsControl) ||
			length < 1 || length > dzdistroSearchMaxQuery || len(*search.Text) > 256 {
			return false
		}
	}
	for _, day := range []*string{search.From, search.To} {
		if day != nil {
			if _, err := time.Parse(time.DateOnly, *day); err != nil {
				return false
			}
		}
	}
	if search.From != nil && search.To != nil && *search.From > *search.To {
		return false
	}
	return search.Amount == nil || slices.Contains(dzdistroAmountFamilies, search.Family) &&
		dzdistroSearchAmount.MatchString(*search.Amount) && strings.ContainsAny(*search.Amount, "123456789")
}

func (action dzdistroAction) validRecordSearch(version int) bool {
	return version == 2 && action.Mode == "" && dzdistroNumericID(action.TenantID) && recoverySnapshotID.MatchString(action.SnapshotID) &&
		len(action.Selection) == 0 && action.PreviewID == "" && action.OperationID == "" && action.Confirmation == "" &&
		action.Query == "" && action.Search != nil && action.Search.valid()
}

// dzdistroRecordMatch is one record offered to the operator: enough to choose
// the right one, and nothing else from the snapshot.
type dzdistroRecordMatch struct {
	dzdistroSelection
	Type        string  `json:"type"`
	Number      *string `json:"number"`
	Date        *string `json:"date"`
	Party       *string `json:"party"`
	Detail      *string `json:"detail"`
	Amount      *string `json:"amount"`
	Currency    *string `json:"currency"`
	ExistsToday *bool   `json:"existsToday"`
	// Recovery gave it a new ID. An older bridge, or one that cannot read this, leaves it out.
	Recreated bool `json:"recreated,omitempty"`
}

// dzdistroRecordReply is all that reaches the browser for a record search.
type dzdistroRecordReply struct {
	Version     int                   `json:"version"`
	Environment string                `json:"environment"`
	OK          bool                  `json:"ok"`
	Records     []dzdistroRecordMatch `json:"records"`
	Truncated   bool                  `json:"truncated"`
}

func (reply dzdistroWorkerReply) validRecords(family string) bool {
	if !reply.carriesOnlyMatches() || reply.Tenants != nil || reply.Records == nil || reply.Truncated == nil ||
		len(*reply.Records) > dzdistroRecordLimit {
		return false
	}
	seen := make(map[string]bool, len(*reply.Records))
	for _, record := range *reply.Records {
		if record.Family != family || !dzdistroNumericID(record.ID) || seen[record.ID] || !dzdistroCode.MatchString(record.Type) ||
			record.ExistsToday == nil || record.Date != nil && !dzdistroValidTime(*record.Date) ||
			!dzdistroMasked(record.Amount, dzdistroRecordAmount) || !dzdistroMasked(record.Currency, dzdistroCurrency) {
			return false
		}
		for _, label := range []*string{record.Number, record.Party, record.Detail} {
			if label != nil && !dzdistroSearchLabel(*label) {
				return false
			}
		}
		seen[record.ID] = true
	}
	return true
}

// dzdistroRecordGate admits one record search per environment at a time. The
// test database has one preview session and few connections to share.
type dzdistroRecordGate struct {
	busy     sync.Map
	searches dzdistroSearchLimiter
}

// enter returns a release function, or the code that refuses the search.
func (gate *dzdistroRecordGate) enter(environment, actor string) (func(), string) {
	if _, taken := gate.busy.LoadOrStore(environment, true); taken {
		return nil, "search_busy"
	}
	release := func() { gate.busy.Delete(environment) }
	if !gate.searches.allow(actor, time.Now()) {
		release()
		return nil, "search_rate_limited"
	}
	return release, ""
}

// snapshotRefusal applies the rules that decide which snapshot a preview or a
// record search may read. An empty code admits it.
func (h *dzdistroBackupsHandler) snapshotRefusal(ctx context.Context, cfg dzdistroBackupsConfig, action dzdistroAction, actor string) string {
	switch {
	case cfg.TenantSince[action.Environment] == "":
		return "tenant_snapshot_boundary_unset"
	case !cfg.admitted(action.Environment, action.SnapshotID):
		return "tenant_snapshot_not_admitted"
	case !h.tenantSnapshotEligible(ctx, cfg, action, actor):
		return "tenant_snapshot_unverified"
	}
	return ""
}
