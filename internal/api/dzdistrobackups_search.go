package api

import (
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	dzdistroSearchLimit    = 10
	dzdistroSearchMinQuery = 3
	dzdistroSearchMaxQuery = 64
	dzdistroSearchPerActor = 12
	dzdistroSearchWindow   = time.Minute
)

// dzdistroTenantMatch is one company offered to the operator. Contacts arrive
// masked from the bridge, and a reply that carries an unmasked one is refused.
type dzdistroTenantMatch struct {
	TenantID string  `json:"tenantId"`
	Name     string  `json:"name"`
	Slug     string  `json:"slug"`
	Email    *string `json:"email"`
	Phone    *string `json:"phone"`
}

func (action dzdistroAction) validSearch(version int) bool {
	length := utf8.RuneCountInString(strings.TrimSpace(action.Query))
	return version == 2 && action.Mode == "" && action.TenantID == "" && action.SnapshotID == "" &&
		len(action.Selection) == 0 && action.PreviewID == "" && action.OperationID == "" && action.Confirmation == "" &&
		utf8.ValidString(action.Query) && !strings.ContainsFunc(action.Query, unicode.IsControl) &&
		length >= dzdistroSearchMinQuery && length <= dzdistroSearchMaxQuery && len(action.Query) <= 256
}

// The bridge reveals at most the first character of a long address part and the
// last label of the domain, and the last three digits of a phone number.
var (
	dzdistroMaskedEmail = regexp.MustCompile(`^[^@\s\p{Z}\p{C}*.]?\*\*\*@[^@\s\p{Z}\p{C}*.]?\*\*\*(?:\.[\p{L}\p{N}-]{1,24})?$`)
	dzdistroMaskedPhone = regexp.MustCompile(`^\*\*\*[0-9]{3}$`)
)

func dzdistroMasked(value *string, pattern *regexp.Regexp) bool {
	return value == nil || pattern.MatchString(*value)
}

// dzdistroSearchLabel is a printable single-line name: no control or format
// characters that could make one company look like another in the pick list.
func dzdistroSearchLabel(value string) bool {
	return dzdistroValidReference(value) && !strings.ContainsFunc(value, func(r rune) bool {
		return unicode.In(r, unicode.Cf, unicode.Co, unicode.Zl, unicode.Zp)
	})
}

// dzdistroSearchReply is all that reaches the browser for a search.
type dzdistroSearchReply struct {
	Version     int                   `json:"version"`
	Environment string                `json:"environment"`
	OK          bool                  `json:"ok"`
	Tenants     []dzdistroTenantMatch `json:"tenants"`
	Truncated   bool                  `json:"truncated"`
}

// carriesOnlyMatches refuses a search reply that also answers another action.
func (reply dzdistroWorkerReply) carriesOnlyMatches() bool {
	return !(reply.Code != "" || reply.PreviewEnabled != nil || reply.ApplyEnabled != nil || reply.ReverseEnabled != nil ||
		reply.Families != nil || reply.OriginalEnabled != nil || reply.RecreateFamilies != nil || reply.Snapshots != nil ||
		reply.Rehearsal != nil || reply.Preview != nil || reply.Operation != nil || reply.SearchEnabled != nil)
}

func (reply dzdistroWorkerReply) validSearch() bool {
	if !reply.carriesOnlyMatches() || reply.Records != nil || reply.Tenants == nil || reply.Truncated == nil || len(*reply.Tenants) > dzdistroSearchLimit {
		return false
	}
	seen := make(map[string]bool, len(*reply.Tenants))
	for _, tenant := range *reply.Tenants {
		if !dzdistroNumericID(tenant.TenantID) || seen[tenant.TenantID] ||
			!dzdistroSearchLabel(tenant.Name) || !dzdistroSearchLabel(tenant.Slug) ||
			!dzdistroMasked(tenant.Email, dzdistroMaskedEmail) || !dzdistroMasked(tenant.Phone, dzdistroMaskedPhone) {
			return false
		}
		seen[tenant.TenantID] = true
	}
	return true
}

// dzdistroSearchLimiter bounds how fast one signed-in operator can search the
// tenant directory, so the masked results cannot be used to enumerate it.
type dzdistroSearchLimiter struct {
	mu     sync.Mutex
	recent map[string][]time.Time
}

func (limiter *dzdistroSearchLimiter) allow(actor string, now time.Time) bool {
	limiter.mu.Lock()
	defer limiter.mu.Unlock()
	if limiter.recent == nil {
		limiter.recent = make(map[string][]time.Time)
	}
	kept := limiter.recent[actor][:0]
	for _, at := range limiter.recent[actor] {
		if now.Sub(at) < dzdistroSearchWindow {
			kept = append(kept, at)
		}
	}
	if len(kept) >= dzdistroSearchPerActor {
		limiter.recent[actor] = kept
		return false
	}
	limiter.recent[actor] = append(kept, now)
	return true
}
