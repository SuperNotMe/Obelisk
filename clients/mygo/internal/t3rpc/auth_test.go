package t3rpc

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func makeTestSessionToken(claims map[string]any) string {
	pBytes, _ := json.Marshal(claims)
	p := base64.RawURLEncoding.EncodeToString(pBytes)
	return p + ".test-sig"
}

func TestInspectAccessToken(t *testing.T) {
	t.Run("2-part session token with rnw=1 and ms exp", func(t *testing.T) {
		tok := makeTestSessionToken(map[string]any{
			"rnw": 1,
			"exp": 1700003600000,
		})
		info, err := InspectAccessToken(tok)
		if err != nil {
			t.Fatalf("InspectAccessToken: %v", err)
		}
		if !info.Renewable {
			t.Fatalf("Renewable = false, want true")
		}
		if info.ExpiresAt.UnixMilli() != 1700003600000 {
			t.Fatalf("ExpiresAt = %d ms, want 1700003600000", info.ExpiresAt.UnixMilli())
		}
	})

	t.Run("2-part bootstrap token without rnw", func(t *testing.T) {
		tok := makeTestSessionToken(map[string]any{
			"exp": 1700003600000,
		})
		info, err := InspectAccessToken(tok)
		if err != nil {
			t.Fatalf("InspectAccessToken: %v", err)
		}
		if info.Renewable {
			t.Fatalf("Renewable = true, want false")
		}
		if info.ExpiresAt.UnixMilli() != 1700003600000 {
			t.Fatalf("ExpiresAt = %d ms, want 1700003600000", info.ExpiresAt.UnixMilli())
		}
	})

	t.Run("rejects missing exp, 3-part JWT, and opaque token", func(t *testing.T) {
		cases := []string{
			makeTestSessionToken(map[string]any{"rnw": 1}),
			"a.b.c",
			"opaque-token",
		}
		for _, tok := range cases {
			if _, err := InspectAccessToken(tok); err == nil {
				t.Fatalf("InspectAccessToken(%q) succeeded, want error", tok)
			}
		}
	})
}

func TestParsePairingURL(t *testing.T) {
	tests := []struct {
		name     string
		input    string
		wantURL  string
		wantCred string
		wantErr  bool
	}{
		{
			name:     "t3 pair hash token",
			input:    "http://127.0.0.1:13773/pair#token=pair-secret-1",
			wantURL:  "http://127.0.0.1:13773",
			wantCred: "pair-secret-1",
		},
		{
			name:     "query token fallback",
			input:    "https://host.example.test/pair?token=pair-secret-2",
			wantURL:  "https://host.example.test",
			wantCred: "pair-secret-2",
		},
		{
			name:     "app link wrapper",
			input:    "t3code://pair?pairingUrl=http%3A%2F%2F127.0.0.1%3A13773%2Fpair%23token%3Dpair-secret-3",
			wantURL:  "http://127.0.0.1:13773",
			wantCred: "pair-secret-3",
		},
		{
			name:     "hosted pairing URL",
			input:    "https://app.t3.codes/pair?host=http%3A%2F%2F127.0.0.1%3A14000#token=pair-secret-4",
			wantURL:  "http://127.0.0.1:14000",
			wantCred: "pair-secret-4",
		},
		{
			name:    "missing token",
			input:   "http://127.0.0.1:13773/pair",
			wantErr: true,
		},
		{
			name:    "unsupported scheme",
			input:   "ftp://127.0.0.1/pair#token=abc",
			wantErr: true,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, err := ParsePairingURL(tc.input)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("ParsePairingURL(%q) = %+v, want error", tc.input, got)
				}
				return
			}
			if err != nil {
				t.Fatalf("ParsePairingURL(%q): %v", tc.input, err)
			}
			if got.BaseURL != tc.wantURL || got.Credential != tc.wantCred {
				t.Fatalf("ParsePairingURL(%q) = %+v, want BaseURL=%q Credential=%q", tc.input, got, tc.wantURL, tc.wantCred)
			}
		})
	}

	t.Run("invalid URL error does not leak token", func(t *testing.T) {
		_, err := ParsePairingURL("http://127.0.0.1:13773/pair\n#token=super-secret-value")
		if err == nil {
			t.Fatalf("expected parse error")
		}
		if strings.Contains(err.Error(), "super-secret-value") {
			t.Fatalf("error leaked pairing token: %v", err)
		}
	})
}

func TestHTTPOnlyBaseURLValidation(t *testing.T) {
	for _, bad := range []string{"ws://127.0.0.1:13773", "wss://example.test", "ftp://example.test"} {
		if _, err := joinHTTPURL(bad, "/oauth/token"); err == nil {
			t.Fatalf("joinHTTPURL(%q) succeeded, want error", bad)
		}
		if _, err := BuildWebSocketURL(bad, "ticket"); err == nil {
			t.Fatalf("BuildWebSocketURL(%q) succeeded, want error", bad)
		}
	}
}

func TestDPoPDialAndRenewalFlow(t *testing.T) {
	key, err := GenerateDPoPKey()
	if err != nil {
		t.Fatalf("GenerateDPoPKey: %v", err)
	}
	fixedNow := time.Date(2026, 11, 29, 15, 0, 0, 0, time.UTC)
	clock := func() time.Time { return fixedNow }

	// Set token exp to +2h while expires_in is 3600s to prove ExpiresAt comes strictly from token exp.
	initialExp := fixedNow.Add(2 * time.Hour)
	renewedExp := fixedNow.Add(3 * time.Hour)
	initialToken := makeTestSessionToken(map[string]any{
		"rnw": 1,
		"exp": initialExp.UnixMilli(),
	})
	renewedToken := makeTestSessionToken(map[string]any{
		"rnw": 1,
		"exp": renewedExp.UnixMilli(),
	})

	var (
		tokenCalls   int
		ticketCalls  int
		wsDPoPHeader string
		renewForm    map[string]string
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		wantHTU := "http://" + r.Host + r.URL.Path
		switch r.URL.Path {
		case "/oauth/token":
			tokenCalls++
			if err := r.ParseForm(); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			proof := r.Header.Get("DPoP")
			if proof == "" {
				http.Error(w, "missing DPoP", http.StatusUnauthorized)
				return
			}
			_, payload, _, err := verifyCompactES256Proof(proof, &key.priv.PublicKey)
			if err != nil {
				t.Errorf("/oauth/token invalid DPoP proof: %v", err)
				http.Error(w, "invalid DPoP", http.StatusUnauthorized)
				return
			}
			if payload["htm"] != "POST" {
				t.Errorf("/oauth/token htm = %v, want POST", payload["htm"])
			}
			if payload["htu"] != wantHTU {
				t.Errorf("/oauth/token htu = %v, want %q", payload["htu"], wantHTU)
			}
			if _, hasATH := payload["ath"]; hasATH {
				t.Errorf("/oauth/token proof must not carry ath")
			}

			w.Header().Set("Content-Type", "application/json")
			switch r.Form.Get("subject_token_type") {
			case EnvironmentBootstrapTokenType:
				if r.Form.Get("client_device_type") != "desktop" || r.Form.Get("client_label") != "mygo-test" {
					t.Errorf("unexpected client metadata: device=%q label=%q", r.Form.Get("client_device_type"), r.Form.Get("client_label"))
				}
				if r.Form.Get("subject_token") != "one-time-pair-code" {
					http.Error(w, `{"code":"auth_invalid","reason":"invalid_credential"}`, http.StatusUnauthorized)
					return
				}
				_ = json.NewEncoder(w).Encode(AccessTokenResponse{
					AccessToken:     initialToken,
					IssuedTokenType: AccessTokenType,
					TokenType:       "DPoP",
					ExpiresIn:       3600,
					Scope:           "orchestration:read orchestration:operate",
				})
			case AccessTokenType:
				renewForm = map[string]string{
					"grant_type":           r.Form.Get("grant_type"),
					"subject_token":        r.Form.Get("subject_token"),
					"subject_token_type":   r.Form.Get("subject_token_type"),
					"requested_token_type": r.Form.Get("requested_token_type"),
					"scope":                r.Form.Get("scope"),
				}
				if r.Form.Get("subject_token") != initialToken {
					http.Error(w, `{"code":"auth_invalid","reason":"invalid_credential"}`, http.StatusUnauthorized)
					return
				}
				if r.Form.Get("scope") != "" {
					http.Error(w, `{"code":"invalid_request","reason":"invalid_scope"}`, http.StatusBadRequest)
					return
				}
				_ = json.NewEncoder(w).Encode(AccessTokenResponse{
					AccessToken:     renewedToken,
					IssuedTokenType: AccessTokenType,
					TokenType:       "DPoP",
					ExpiresIn:       3600,
					Scope:           "orchestration:read orchestration:operate",
				})
			default:
				http.Error(w, "bad subject_token_type", http.StatusBadRequest)
			}

		case "/api/auth/websocket-ticket/rpc":
			ticketCalls++
			if got := r.Header.Get("Authorization"); got != "DPoP "+initialToken {
				t.Errorf("ticket Authorization = %q, want DPoP <initialToken>", got)
				http.Error(w, "bad auth", http.StatusUnauthorized)
				return
			}
			_, payload, _, err := verifyCompactES256Proof(r.Header.Get("DPoP"), &key.priv.PublicKey)
			if err != nil {
				t.Errorf("ticket invalid DPoP proof: %v", err)
				http.Error(w, "invalid DPoP", http.StatusUnauthorized)
				return
			}
			if payload["htm"] != "POST" || payload["htu"] != wantHTU {
				t.Errorf("ticket proof htm=%v htu=%v, want POST %q", payload["htm"], payload["htu"], wantHTU)
			}
			if payload["ath"] != ComputeDPoPAccessTokenHash(initialToken) {
				t.Errorf("ticket ath mismatch: got %v", payload["ath"])
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(WebSocketTicketResponse{
				Ticket:    "dpop-ws-ticket-1",
				ExpiresAt: fixedNow.Add(5 * time.Minute).Format(time.RFC3339),
			})

		case "/ws":
			wsDPoPHeader = r.Header.Get("DPoP")
			if wsDPoPHeader == "" {
				http.Error(w, `{"code":"auth_invalid","reason":"invalid_credential","dpopFailureReason":"invalid_proof"}`, http.StatusUnauthorized)
				return
			}
			_, payload, _, err := verifyCompactES256Proof(wsDPoPHeader, &key.priv.PublicKey)
			if err != nil {
				t.Errorf("/ws invalid DPoP proof: %v", err)
				http.Error(w, "invalid DPoP", http.StatusUnauthorized)
				return
			}
			if payload["htm"] != "GET" || payload["htu"] != wantHTU {
				t.Errorf("/ws proof htm=%v htu=%v, want GET %q", payload["htm"], payload["htu"], wantHTU)
			}
			if payload["ath"] != ComputeDPoPAccessTokenHash("dpop-ws-ticket-1") {
				t.Errorf("/ws ath mismatch: got %v", payload["ath"])
			}
			conn, err := websocket.Accept(w, r, nil)
			if err != nil {
				return
			}
			defer conn.CloseNow()
			for {
				_, data, err := conn.Read(r.Context())
				if err != nil {
					return
				}
				var msg map[string]any
				_ = json.Unmarshal(data, &msg)
				switch msg["_tag"] {
				case "Request":
					resp, _ := json.Marshal(map[string]any{
						"_tag":      "Exit",
						"requestId": msg["id"],
						"exit": map[string]any{
							"_tag":  "Success",
							"value": map[string]any{"serverTime": "2026-11-29T15:00:00Z"},
						},
					})
					_ = conn.Write(r.Context(), websocket.MessageText, resp)
				case "Eof":
					return
				}
			}

		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	authClient := AuthClient{
		HTTP:    srv.Client(),
		BaseURL: srv.URL,
		Key:     key,
		Now:     clock,
	}

	// 1. Pair exchange + rnw/exp inspection (exp differs from expires_in).
	tokRes, err := authClient.ExchangePairing(ctx, "one-time-pair-code", "mygo-test")
	if err != nil {
		t.Fatalf("ExchangePairing: %v", err)
	}
	if tokRes.TokenType != "DPoP" || !tokRes.Renewable {
		t.Fatalf("unexpected TokenResult: %+v", tokRes)
	}
	if !tokRes.ExpiresAt.Equal(initialExp) {
		t.Fatalf("ExpiresAt = %v, want %v (from token exp, not expires_in)", tokRes.ExpiresAt, initialExp)
	}

	// 2. Dial rejects empty AccessToken in both DPoP and bearer modes.
	if _, err := Dial(ctx, AuthConfig{
		BaseURL: srv.URL,
		DPoPKey: key,
	}, ClientOptions{HTTPClient: srv.Client(), Now: clock}); err == nil {
		t.Fatalf("Dial with DPoPKey and empty AccessToken succeeded, want error")
	}
	if _, err := Dial(ctx, AuthConfig{
		BaseURL: srv.URL,
	}, ClientOptions{HTTPClient: srv.Client(), Now: clock}); err == nil {
		t.Fatalf("Dial with empty AccessToken succeeded, want error")
	}

	// 3. Dial with DPoP access token (exercises /api/auth/websocket-ticket/rpc + /ws DPoP upgrade header).
	client, err := Dial(ctx, AuthConfig{
		BaseURL:     srv.URL,
		AccessToken: tokRes.AccessToken,
		DPoPKey:     key,
	}, ClientOptions{
		HTTPClient:   srv.Client(),
		PingInterval: time.Second,
		PingTimeout:  3 * time.Second,
		Now:          clock,
	})
	if err != nil {
		t.Fatalf("Dial(DPoP): %v", err)
	}
	probe, err := client.Probe(ctx)
	if err != nil {
		t.Fatalf("Probe: %v", err)
	}
	if probe.ServerTime != "2026-11-29T15:00:00Z" {
		t.Fatalf("unexpected probe: %+v", probe)
	}
	_ = client.Close()

	if ticketCalls != 1 {
		t.Fatalf("ticketCalls = %d, want 1", ticketCalls)
	}
	if wsDPoPHeader == "" {
		t.Fatalf("expected DPoP header on /ws upgrade")
	}

	// 4. Advance injected clock and renew token.
	fixedNow = fixedNow.Add(59 * time.Minute)
	renewed, err := authClient.Renew(ctx, tokRes.AccessToken)
	if err != nil {
		t.Fatalf("Renew: %v", err)
	}
	if renewed.AccessToken != renewedToken || !renewed.Renewable || !renewed.ExpiresAt.Equal(renewedExp) {
		t.Fatalf("unexpected renewed token: %+v", renewed)
	}
	if renewForm["grant_type"] != TokenExchangeGrantType ||
		renewForm["subject_token_type"] != AccessTokenType ||
		renewForm["requested_token_type"] != AccessTokenType ||
		renewForm["scope"] != "" {
		t.Fatalf("unexpected renewal form params: %+v", renewForm)
	}
	if tokenCalls != 2 {
		t.Fatalf("tokenCalls = %d, want 2", tokenCalls)
	}
}

func TestExchangePairingFailsOnMalformedToken(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(AccessTokenResponse{
			AccessToken:     "not-a-session-token",
			IssuedTokenType: AccessTokenType,
			TokenType:       "Bearer",
			ExpiresIn:       3600,
		})
	}))
	defer srv.Close()

	authClient := AuthClient{HTTP: srv.Client(), BaseURL: srv.URL}
	if _, err := authClient.ExchangePairing(context.Background(), "cred", "test"); err == nil {
		t.Fatalf("expected error when server returns malformed access token")
	}
}

func TestAuthErrorClassification401VsNetwork(t *testing.T) {
	key, err := GenerateDPoPKey()
	if err != nil {
		t.Fatalf("GenerateDPoPKey: %v", err)
	}
	fixedNow := time.Date(2026, 11, 29, 16, 0, 0, 0, time.UTC)
	clock := func() time.Time { return fixedNow }

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"code":              "auth_invalid",
			"reason":            "invalid_credential",
			"dpopFailureReason": "key_mismatch",
		})
	}))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	authClient := AuthClient{HTTP: srv.Client(), BaseURL: srv.URL, Key: key, Now: clock}

	checkAuthErr := func(t *testing.T, err error, wantEndpoint string) {
		t.Helper()
		if err == nil {
			t.Fatalf("expected 401 AuthError, got nil")
		}
		var authErr *AuthError
		if !errors.As(err, &authErr) {
			t.Fatalf("errors.As(*AuthError) = false for %T: %v", err, err)
		}
		if !IsAuthError(err) {
			t.Fatalf("IsAuthError = false")
		}
		if authErr.StatusCode != http.StatusUnauthorized || authErr.Endpoint != wantEndpoint {
			t.Fatalf("unexpected AuthError: %+v", authErr)
		}
		if authErr.Code != "auth_invalid" || authErr.Reason != "invalid_credential" || authErr.DPoPFailureReason != "key_mismatch" {
			t.Fatalf("AuthError metadata not parsed: %+v", authErr)
		}
	}

	t.Run("401 on /oauth/token exchange", func(t *testing.T) {
		_, err := authClient.ExchangePairing(ctx, "bad-cred", "test")
		checkAuthErr(t, err, "/oauth/token")
	})

	t.Run("401 on /oauth/token renew", func(t *testing.T) {
		_, err := authClient.Renew(ctx, "revoked-token")
		checkAuthErr(t, err, "/oauth/token")
	})

	t.Run("401 on /api/auth/websocket-ticket/rpc", func(t *testing.T) {
		_, err := authClient.IssueTicket(ctx, "expired-token")
		checkAuthErr(t, err, "/api/auth/websocket-ticket/rpc")
	})

	t.Run("401 on /ws upgrade", func(t *testing.T) {
		wsURL, err := BuildWebSocketURL(srv.URL, "bad-ticket")
		if err != nil {
			t.Fatalf("BuildWebSocketURL: %v", err)
		}
		_, err = DialURL(ctx, wsURL, ClientOptions{HTTPClient: srv.Client()})
		checkAuthErr(t, err, "/ws")
	})

	t.Run("network error is not AuthError", func(t *testing.T) {
		closedSrv := httptest.NewServer(http.NotFoundHandler())
		closedURL := closedSrv.URL
		closedSrv.Close()

		closedClient := AuthClient{HTTP: closedSrv.Client(), BaseURL: closedURL, Key: key, Now: clock}
		_, err := closedClient.ExchangePairing(ctx, "cred", "test")
		if err == nil {
			t.Fatalf("expected network error, got nil")
		}
		if IsAuthError(err) {
			t.Fatalf("network error misclassified as AuthError: %v", err)
		}
	})
}
