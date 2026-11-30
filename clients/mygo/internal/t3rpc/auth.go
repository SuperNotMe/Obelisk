package t3rpc

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const (
	TokenExchangeGrantType        = "urn:ietf:params:oauth:grant-type:token-exchange"
	EnvironmentBootstrapTokenType = "urn:t3:params:oauth:token-type:environment-bootstrap"
	AccessTokenType               = "urn:ietf:params:oauth:token-type:access_token"
	OrchestrationProtocolVersion  = "2"
	webSocketTicketRPCPath        = "/api/auth/websocket-ticket/rpc"
)

// AuthError indicates the server rejected authentication (HTTP 401), distinct from transport errors.
type AuthError struct {
	StatusCode        int
	Endpoint          string
	Code              string
	Reason            string
	DPoPFailureReason string
	Body              string
}

func (e *AuthError) Error() string {
	var details []string
	if e.Code != "" {
		details = append(details, "code="+e.Code)
	}
	if e.Reason != "" {
		details = append(details, "reason="+e.Reason)
	}
	if e.DPoPFailureReason != "" {
		details = append(details, "dpop="+e.DPoPFailureReason)
	}
	if len(details) > 0 {
		return fmt.Sprintf("auth rejected at %s (HTTP %d: %s)", e.Endpoint, e.StatusCode, strings.Join(details, ", "))
	}
	if e.Body != "" {
		return fmt.Sprintf("auth rejected at %s (HTTP %d): %s", e.Endpoint, e.StatusCode, e.Body)
	}
	return fmt.Sprintf("auth rejected at %s (HTTP %d)", e.Endpoint, e.StatusCode)
}

// IsAuthError reports whether err or any error in its chain is an *AuthError.
func IsAuthError(err error) bool {
	var authErr *AuthError
	return errors.As(err, &authErr)
}

func parseAuthError(endpoint string, statusCode int, body []byte) *AuthError {
	ae := &AuthError{
		StatusCode: statusCode,
		Endpoint:   endpoint,
		Body:       strings.TrimSpace(string(body)),
	}
	var payload struct {
		Code              string `json:"code"`
		Reason            string `json:"reason"`
		DPoPFailureReason string `json:"dpopFailureReason"`
	}
	if json.Unmarshal(body, &payload) == nil {
		ae.Code = payload.Code
		ae.Reason = payload.Reason
		ae.DPoPFailureReason = payload.DPoPFailureReason
	}
	return ae
}

// AuthConfig configures authentication for Dial:
//   - DPoP mode: DPoPKey != nil and AccessToken != "" (obtain AccessToken first via AuthClient.ExchangePairing).
//   - Bearer dev mode: DPoPKey == nil with BearerToken != "" or Credential != "".
type AuthConfig struct {
	BaseURL     string
	Credential  string
	BearerToken string
	AccessToken string
	DPoPKey     *DPoPKey
	ClientLabel string
}

// AccessTokenResponse is the JSON payload returned by POST /oauth/token.
type AccessTokenResponse struct {
	AccessToken     string `json:"access_token"`
	IssuedTokenType string `json:"issued_token_type"`
	TokenType       string `json:"token_type"`
	ExpiresIn       int64  `json:"expires_in"`
	Scope           string `json:"scope"`
}

// TokenResult is the enriched result of a token exchange or renewal.
type TokenResult struct {
	AccessToken string
	TokenType   string
	ExpiresIn   int64
	ExpiresAt   time.Time
	Renewable   bool
	Scope       string
}

// AccessTokenInfo holds the renewal flag and expiry decoded from a T3 Code access token.
type AccessTokenInfo struct {
	Renewable bool
	ExpiresAt time.Time
}

// InspectAccessToken decodes rnw and exp from a T3 Code 2-part `base64url(claims).sig` token
// (apps/server/src/auth/SessionStore.ts:709-754) without verifying its signature.
func InspectAccessToken(token string) (AccessTokenInfo, error) {
	parts := strings.Split(strings.TrimSpace(token), ".")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		return AccessTokenInfo{}, errors.New("access token is not a 2-part T3 session token")
	}
	rawPayload, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return AccessTokenInfo{}, fmt.Errorf("decode access token payload: %w", err)
	}
	var claims struct {
		RNW *int  `json:"rnw"`
		EXP int64 `json:"exp"`
	}
	if err := json.Unmarshal(rawPayload, &claims); err != nil {
		return AccessTokenInfo{}, fmt.Errorf("parse access token claims: %w", err)
	}
	if claims.EXP <= 0 {
		return AccessTokenInfo{}, errors.New("access token missing exp claim")
	}
	return AccessTokenInfo{
		Renewable: claims.RNW != nil && *claims.RNW == 1,
		ExpiresAt: time.UnixMilli(claims.EXP).UTC(),
	}, nil
}

// WebSocketTicketResponse is the JSON payload returned by POST /api/auth/websocket-ticket/rpc.
type WebSocketTicketResponse struct {
	Ticket    string `json:"ticket"`
	ExpiresAt string `json:"expiresAt"`
}

// PairingTarget holds the server base URL and one-time credential parsed from a pairing link.
type PairingTarget struct {
	BaseURL    string
	Credential string
}

// ParsePairingURL extracts the server base URL and token from a `t3 pair` URL,
// hosted pairing link (`?host=...#token=...`), or `t3code://pair?pairingUrl=...` app link.
func ParsePairingURL(raw string) (PairingTarget, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return PairingTarget{}, errors.New("empty pairing URL")
	}
	// Do not wrap url.Parse's error: it embeds the raw URL, which carries #token=.
	u, err := url.Parse(trimmed)
	if err != nil {
		return PairingTarget{}, errors.New("invalid pairing URL")
	}
	if strings.HasPrefix(strings.ToLower(u.Scheme), "t3code") && strings.EqualFold(u.Host, "pair") {
		inner := strings.TrimSpace(u.Query().Get("pairingUrl"))
		if inner == "" {
			return PairingTarget{}, errors.New("pairing app link missing pairingUrl")
		}
		return ParsePairingURL(inner)
	}
	scheme := strings.ToLower(u.Scheme)
	switch scheme {
	case "http", "https", "ws", "wss":
	default:
		return PairingTarget{}, fmt.Errorf("unsupported pairing URL scheme %q", u.Scheme)
	}
	if u.Host == "" {
		return PairingTarget{}, errors.New("pairing URL missing host")
	}

	token := ""
	if u.Fragment != "" {
		if fragParams, err := url.ParseQuery(u.Fragment); err == nil {
			token = strings.TrimSpace(fragParams.Get("token"))
		}
	}
	if token == "" {
		token = strings.TrimSpace(u.Query().Get("token"))
	}
	if token == "" {
		return PairingTarget{}, errors.New("pairing URL missing token")
	}

	targetURL := u
	if hostedHost := strings.TrimSpace(u.Query().Get("host")); hostedHost != "" {
		normalized := hostedHost
		if !strings.Contains(normalized, "://") {
			normalized = "https://" + strings.TrimLeft(normalized, "/")
		}
		parsedHost, err := url.Parse(normalized)
		if err != nil || parsedHost.Host == "" {
			return PairingTarget{}, fmt.Errorf("invalid hosted pairing host %q", hostedHost)
		}
		targetURL = parsedHost
	}

	baseScheme := strings.ToLower(targetURL.Scheme)
	switch baseScheme {
	case "ws":
		baseScheme = "http"
	case "wss":
		baseScheme = "https"
	case "http", "https":
	default:
		return PairingTarget{}, fmt.Errorf("unsupported target URL scheme %q", targetURL.Scheme)
	}

	return PairingTarget{
		BaseURL:    baseScheme + "://" + targetURL.Host,
		Credential: token,
	}, nil
}

// AuthClient performs HTTP token exchange, renewal, ticket minting, and DPoP signing.
// When Key is nil, ExchangePairing and IssueTicket use Bearer authentication.
type AuthClient struct {
	HTTP    *http.Client
	BaseURL string
	Key     *DPoPKey
	Now     func() time.Time
}

func (a AuthClient) httpClient() *http.Client {
	if a.HTTP != nil {
		return a.HTTP
	}
	return http.DefaultClient
}

func (a AuthClient) now() time.Time {
	if a.Now != nil {
		return a.Now()
	}
	return time.Now()
}

// ExchangePairing exchanges a pairing, bootstrap, or dev credential for an access token.
// When Key is non-nil, the request sends a DPoP proof (without ath) to bind the token.
func (a AuthClient) ExchangePairing(ctx context.Context, credential, clientLabel string) (TokenResult, error) {
	raw, err := a.postTokenExchange(ctx, credential, EnvironmentBootstrapTokenType, clientLabel)
	if err != nil {
		return TokenResult{}, err
	}
	return buildTokenResult(raw)
}

// Renew renews a DPoP-bound access token via POST /oauth/token.
// Per apps/server/src/auth/http.ts:412-425, scope is omitted and DPoP proof carries no ath.
func (a AuthClient) Renew(ctx context.Context, accessToken string) (TokenResult, error) {
	if a.Key == nil {
		return TokenResult{}, errors.New("missing DPoP key for access token renewal")
	}
	if strings.TrimSpace(accessToken) == "" {
		return TokenResult{}, errors.New("missing access token for renewal")
	}
	raw, err := a.postTokenExchange(ctx, accessToken, AccessTokenType, "")
	if err != nil {
		return TokenResult{}, err
	}
	return buildTokenResult(raw)
}

func (a AuthClient) postTokenExchange(
	ctx context.Context,
	subjectToken string,
	subjectTokenType string,
	clientLabel string,
) (AccessTokenResponse, error) {
	if strings.TrimSpace(subjectToken) == "" {
		return AccessTokenResponse{}, errors.New("missing auth credential")
	}
	endpoint, err := joinHTTPURL(a.BaseURL, "/oauth/token")
	if err != nil {
		return AccessTokenResponse{}, err
	}
	form := url.Values{}
	form.Set("grant_type", TokenExchangeGrantType)
	form.Set("subject_token", subjectToken)
	form.Set("subject_token_type", subjectTokenType)
	form.Set("requested_token_type", AccessTokenType)
	if subjectTokenType == EnvironmentBootstrapTokenType {
		if strings.TrimSpace(clientLabel) != "" {
			form.Set("client_label", clientLabel)
		}
		form.Set("client_device_type", "desktop")
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return AccessTokenResponse{}, fmt.Errorf("build token exchange request: %w", err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")
	if a.Key != nil {
		proof, err := a.Key.SignProof(http.MethodPost, endpoint, "", a.now())
		if err != nil {
			return AccessTokenResponse{}, fmt.Errorf("sign DPoP proof for /oauth/token: %w", err)
		}
		req.Header.Set("DPoP", proof)
	}

	resp, err := a.httpClient().Do(req)
	if err != nil {
		return AccessTokenResponse{}, fmt.Errorf("exchange token: %w", err)
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return AccessTokenResponse{}, fmt.Errorf("read token exchange response: %w", err)
	}
	if resp.StatusCode == http.StatusUnauthorized {
		return AccessTokenResponse{}, parseAuthError("/oauth/token", resp.StatusCode, body)
	}
	if resp.StatusCode != http.StatusOK {
		return AccessTokenResponse{}, fmt.Errorf("POST /oauth/token failed with HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	var out AccessTokenResponse
	if err := json.Unmarshal(body, &out); err != nil {
		return AccessTokenResponse{}, fmt.Errorf("decode token exchange response: %w", err)
	}
	if strings.TrimSpace(out.AccessToken) == "" {
		return AccessTokenResponse{}, errors.New("token exchange response missing access_token")
	}
	return out, nil
}

func buildTokenResult(raw AccessTokenResponse) (TokenResult, error) {
	info, err := InspectAccessToken(raw.AccessToken)
	if err != nil {
		return TokenResult{}, fmt.Errorf("inspect issued access token: %w", err)
	}
	return TokenResult{
		AccessToken: raw.AccessToken,
		TokenType:   raw.TokenType,
		ExpiresIn:   raw.ExpiresIn,
		ExpiresAt:   info.ExpiresAt,
		Renewable:   info.Renewable,
		Scope:       raw.Scope,
	}, nil
}

// IssueTicket mints a short-lived RPC WebSocket ticket at POST /api/auth/websocket-ticket/rpc.
// When Key is non-nil, it sends Authorization: DPoP and a proof with ath = sha256(accessToken).
func (a AuthClient) IssueTicket(ctx context.Context, accessToken string) (WebSocketTicketResponse, error) {
	if strings.TrimSpace(accessToken) == "" {
		return WebSocketTicketResponse{}, errors.New("missing access token for websocket ticket")
	}
	endpoint, err := joinHTTPURL(a.BaseURL, webSocketTicketRPCPath)
	if err != nil {
		return WebSocketTicketResponse{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, nil)
	if err != nil {
		return WebSocketTicketResponse{}, fmt.Errorf("build websocket ticket request: %w", err)
	}
	if a.Key != nil {
		proof, err := a.Key.SignProof(http.MethodPost, endpoint, accessToken, a.now())
		if err != nil {
			return WebSocketTicketResponse{}, fmt.Errorf("sign DPoP proof for %s: %w", webSocketTicketRPCPath, err)
		}
		req.Header.Set("Authorization", "DPoP "+accessToken)
		req.Header.Set("DPoP", proof)
	} else {
		req.Header.Set("Authorization", "Bearer "+accessToken)
	}
	req.Header.Set("Accept", "application/json")

	resp, err := a.httpClient().Do(req)
	if err != nil {
		return WebSocketTicketResponse{}, fmt.Errorf("request websocket ticket: %w", err)
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return WebSocketTicketResponse{}, fmt.Errorf("read websocket ticket response: %w", err)
	}
	if resp.StatusCode == http.StatusUnauthorized {
		return WebSocketTicketResponse{}, parseAuthError(webSocketTicketRPCPath, resp.StatusCode, body)
	}
	if resp.StatusCode != http.StatusOK {
		return WebSocketTicketResponse{}, fmt.Errorf("issue websocket ticket failed with HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	var out WebSocketTicketResponse
	if err := json.Unmarshal(body, &out); err != nil {
		return WebSocketTicketResponse{}, fmt.Errorf("decode websocket ticket response: %w", err)
	}
	if strings.TrimSpace(out.Ticket) == "" {
		return WebSocketTicketResponse{}, errors.New("websocket ticket response missing ticket")
	}
	return out, nil
}

// SignUpgradeProof signs a GET DPoP proof for the /ws upgrade carrying ath = sha256(wsTicket).
func (a AuthClient) SignUpgradeProof(wsTicket string) (string, error) {
	if a.Key == nil {
		return "", errors.New("missing DPoP key for websocket upgrade")
	}
	if strings.TrimSpace(wsTicket) == "" {
		return "", errors.New("missing websocket ticket for DPoP proof")
	}
	upgradeHTTPURL, err := joinHTTPURL(a.BaseURL, "/ws")
	if err != nil {
		return "", err
	}
	return a.Key.SignProof(http.MethodGet, upgradeHTTPURL, wsTicket, a.now())
}

// BuildWebSocketURL constructs the /ws upgrade URL with orchestrationProtocol=2 and wsTicket.
func BuildWebSocketURL(baseURL string, wsTicket string) (string, error) {
	u, err := parseWebSocketBaseURL(baseURL)
	if err != nil {
		return "", err
	}
	q := u.Query()
	q.Set("orchestrationProtocol", OrchestrationProtocolVersion)
	q.Set("connectionMethod", "direct")
	if strings.TrimSpace(wsTicket) != "" {
		q.Set("wsTicket", wsTicket)
	}
	u.RawQuery = q.Encode()
	return u.String(), nil
}

func parseWebSocketBaseURL(baseURL string) (*url.URL, error) {
	u, err := url.Parse(strings.TrimSpace(baseURL))
	if err != nil {
		return nil, fmt.Errorf("parse base url: %w", err)
	}
	switch strings.ToLower(u.Scheme) {
	case "http":
		u.Scheme = "ws"
	case "https":
		u.Scheme = "wss"
	default:
		return nil, fmt.Errorf("unsupported url scheme %q", u.Scheme)
	}
	if u.Path == "" || u.Path == "/" {
		u.Path = "/ws"
	} else {
		u.Path = strings.TrimRight(u.Path, "/") + "/ws"
	}
	u.RawQuery = ""
	u.Fragment = ""
	return u, nil
}

func joinHTTPURL(baseURL string, endpointPath string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(baseURL))
	if err != nil {
		return "", fmt.Errorf("parse base url: %w", err)
	}
	switch strings.ToLower(u.Scheme) {
	case "http":
		u.Scheme = "http"
	case "https":
		u.Scheme = "https"
	default:
		return "", fmt.Errorf("unsupported url scheme %q", u.Scheme)
	}
	u.Path = strings.TrimRight(u.Path, "/") + endpointPath
	u.RawQuery = ""
	u.Fragment = ""
	return u.String(), nil
}
