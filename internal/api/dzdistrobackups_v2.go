package api

import (
	"encoding/base64"
	"encoding/json"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

const dzdistroPageBytes = 45 << 10

var dzdistroCursor = regexp.MustCompile(`^[A-Za-z0-9_-]{1,512}$`)
var dzdistroRecreateFamilies = []string{"orders", "invoices", "payments", "stock_movements"}

func (action dzdistroAction) validPageRequest() bool {
	if action.Mode != "" || len(action.Selection) != 0 || action.OperationID != "" || action.Confirmation != "" ||
		(action.Cursor != nil && !dzdistroCursor.MatchString(*action.Cursor)) {
		return false
	}
	if action.Action == "read-plan" {
		return recoveryID.MatchString(action.PreviewID) && action.TenantID == "" && action.SnapshotID == "" && action.Record == nil
	}
	return action.PreviewID == "" && dzdistroNumericID(action.TenantID) && recoverySnapshotID.MatchString(action.SnapshotID) &&
		action.Record != nil && slices.Contains(dzdistroFamilies, action.Record.Family) && dzdistroNumericID(action.Record.ID)
}

func (action dzdistroAction) validConfirmation(version int) bool {
	if version == 1 {
		return action.Confirmation != "" && len(action.Confirmation) <= 160
	}
	prefix := "APPLY"
	if action.Action == "reverse" {
		prefix = "REVERSE"
	}
	parts := strings.Split(action.Confirmation, " ")
	return len(parts) == 3 && parts[0] == prefix && parts[1] == action.PreviewID &&
		recoverySnapshotID.MatchString(parts[2])
}

type dzdistroPage struct {
	Digest        string          `json:"digest,omitempty"`
	ContentBase64 string          `json:"contentBase64,omitempty"`
	NextCursor    json.RawMessage `json:"nextCursor,omitempty"`
}

func (page dzdistroPage) present() bool {
	return page.Digest != "" || page.ContentBase64 != "" || page.NextCursor != nil
}

func (page dzdistroPage) valid() bool {
	if !recoverySnapshotID.MatchString(page.Digest) || page.ContentBase64 == "" ||
		len(page.ContentBase64) > base64.StdEncoding.EncodedLen(dzdistroPageBytes) || page.NextCursor == nil {
		return false
	}
	decoded, err := base64.StdEncoding.Strict().DecodeString(page.ContentBase64)
	if err != nil || len(decoded) > dzdistroPageBytes || base64.StdEncoding.EncodeToString(decoded) != page.ContentBase64 {
		return false
	}
	var cursor *string
	return json.Unmarshal(page.NextCursor, &cursor) == nil && (cursor == nil || dzdistroCursor.MatchString(*cursor))
}

func (reply dzdistroWorkerReply) validV2Capabilities(version int) bool {
	if version == 1 {
		return reply.OriginalEnabled == nil && reply.RecreateFamilies == nil
	}
	if reply.OriginalEnabled == nil || reply.RecreateFamilies == nil || len(*reply.RecreateFamilies) > len(dzdistroRecreateFamilies) {
		return false
	}
	return !slices.ContainsFunc(*reply.RecreateFamilies, func(family string) bool {
		return !slices.Contains(dzdistroRecreateFamilies, family)
	})
}

func (change dzdistroPreviewChange) valid(version int, mode string, ready bool) bool {
	standard := change.Effect != nil && slices.Contains([]string{"recover", "compensate", "supersede", "preserve"}, *change.Effect)
	if version == 1 {
		return standard && change.RefusalCodes == nil
	}
	if change.RefusalCodes == nil || len(*change.RefusalCodes) > 200 ||
		slices.ContainsFunc(*change.RefusalCodes, func(code string) bool { return !dzdistroCode.MatchString(code) }) {
		return false
	}
	if change.Effect == nil {
		return !ready && len(*change.RefusalCodes) != 0
	}
	return len(*change.RefusalCodes) == 0 &&
		(standard || *change.Effect == "recreate" && mode == "selective" && slices.Contains(dzdistroRecreateFamilies, change.Family))
}

func (preview dzdistroPreview) validPlanDigest(version int) bool {
	if version == 1 {
		return preview.PlanDigest == nil
	}
	var digest *string
	if json.Unmarshal(preview.PlanDigest, &digest) != nil {
		return false
	}
	if digest == nil {
		return !preview.Ready
	}
	if !recoverySnapshotID.MatchString(*digest) {
		return false
	}
	return !preview.Ready || slices.ContainsFunc(preview.Changes, func(change dzdistroPreviewChange) bool {
		return change.Effect != nil && *change.Effect != "preserve"
	})
}

type dzdistroReplacement struct {
	dzdistroSelection
	ReplacementID     string          `json:"replacementId"`
	ReplacementNumber json.RawMessage `json:"replacementNumber"`
}

func (op dzdistroOperation) validReplacements(version int) bool {
	if version == 1 {
		return op.Replacements == nil
	}
	if op.Replacements == nil || len(*op.Replacements) > 200 {
		return false
	}
	if len(*op.Replacements) > 0 && (op.Mode != "selective" || op.State != "applied") {
		return false
	}
	seen := make(map[dzdistroSelection]bool, len(*op.Replacements))
	for _, replacement := range *op.Replacements {
		if !slices.Contains(dzdistroRecreateFamilies, replacement.Family) || !dzdistroNumericID(replacement.ID) ||
			seen[replacement.dzdistroSelection] || !dzdistroValidReference(replacement.ReplacementID) {
			return false
		}
		seen[replacement.dzdistroSelection] = true
		var number *string
		if json.Unmarshal(replacement.ReplacementNumber, &number) != nil {
			return false
		}
		isDocument := replacement.Family == "orders" || replacement.Family == "invoices"
		if isDocument {
			if number == nil || !dzdistroValidReference(*number) {
				return false
			}
		} else if number != nil {
			return false
		}
	}
	return true
}

func dzdistroValidReference(value string) bool {
	return strings.TrimSpace(value) != "" && utf8.RuneCountInString(value) <= 128 &&
		!strings.ContainsFunc(value, unicode.IsControl)
}
