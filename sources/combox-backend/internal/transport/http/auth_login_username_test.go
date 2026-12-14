package http

import (
	"context"
	"encoding/json"
	stdhttp "net/http"
	"net/http/httptest"
	"strings"
	"testing"

	authsvc "combox-backend/internal/service/auth"
)

type usernameLoginAuth struct {
	stubAuthService
	legacy   bool
	gotLogin string
}

func (s *usernameLoginAuth) IsLegacyUnverified(context.Context, string) (bool, error) {
	return s.legacy, nil
}

func (s *usernameLoginAuth) Login(_ context.Context, in authsvc.LoginInput) (authsvc.User, authsvc.Tokens, error) {
	s.gotLogin = in.Login
	return authsvc.User{
			ID:                 "u-legacy",
			Email:              "boxchat-legacy@legacy.invalid",
			Username:           in.Login,
			FirstName:          "Legacy",
			IsLegacyUnverified: s.legacy,
		}, authsvc.Tokens{
			AccessToken:  "access",
			RefreshToken: "refresh",
			ExpiresInSec: 900,
		}, nil
}

func postLogin(t *testing.T, svc AuthService, emailCode EmailCodeService, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(stdhttp.MethodPost, "/api/private/v1/auth/login", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rr := httptest.NewRecorder()
	newLoginHandler(svc, emailCode, testTranslator(), "en")(rr, req)
	return rr
}

// A bare nickname is not an email and cannot obtain a login_key. Both legacy
// boxchat accounts and current username accounts must reach password login
// without an EmailCodeService; before this fix every nick login died as
// "invalid email" / login_key_required.
func TestLoginUsernameSkipsEmailCodeGate(t *testing.T) {
	for _, tc := range []struct {
		name   string
		legacy bool
	}{
		{name: "legacy boxchat user", legacy: true},
		{name: "current username user", legacy: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc := &usernameLoginAuth{legacy: tc.legacy}
			rr := postLogin(t, svc, nil, `{"login":"DisAgree ","password":"secret"}`)
			if rr.Code != stdhttp.StatusOK {
				t.Fatalf("status = %d, body = %s", rr.Code, rr.Body.String())
			}
			if svc.gotLogin != "DisAgree " {
				t.Fatalf("Login got %q, want original username", svc.gotLogin)
			}
			var payload map[string]any
			if err := json.Unmarshal(rr.Body.Bytes(), &payload); err != nil {
				t.Fatalf("decode response: %v", err)
			}
			if payload["migration_required"] != tc.legacy {
				t.Fatalf("migration_required = %v, want %v", payload["migration_required"], tc.legacy)
			}
		})
	}
}

func TestLoginEmailStillRequiresEmailCodeService(t *testing.T) {
	svc := &usernameLoginAuth{}
	rr := postLogin(t, svc, nil, `{"login":"user@example.com","password":"secret"}`)
	if rr.Code != stdhttp.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503, body = %s", rr.Code, rr.Body.String())
	}
	if svc.gotLogin != "" {
		t.Fatalf("email login skipped the code gate: Login got %q", svc.gotLogin)
	}
}
