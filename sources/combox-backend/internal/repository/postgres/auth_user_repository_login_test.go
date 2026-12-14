package postgres

import (
	"strings"
	"testing"
)

// TestFindUserByLoginSQLNormalizesLegacyUsernames pins the lookup shape:
// boxchat usernames were imported verbatim ("DisAgree", "wopt2 "), so the
// query must compare lowercased, trimmed values against username and
// legacy_username instead of only matching the lowercased input exactly.
func TestFindUserByLoginSQLNormalizesLegacyUsernames(t *testing.T) {
	for _, want := range []string{
		"lower(email) = lower(btrim($1))",
		"lower(btrim(username)) = lower(btrim($1))",
		"lower(btrim(legacy_username)) = lower(btrim($1))",
	} {
		if !strings.Contains(findUserByLoginSQL, want) {
			t.Fatalf("findUserByLoginSQL missing %q:\n%s", want, findUserByLoginSQL)
		}
	}
}
