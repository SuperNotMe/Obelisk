package t3rpc

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
)

const (
	TokenExchangeGrantType        = "urn:ietf:params:oauth:grant-type:token-exchange"
	EnvironmentBootstrapTokenType = "urn:t3:params:oauth:token-type:environment-bootstrap"
	AccessTokenType               = "urn:ietf:params:oauth:token-type:access_token"
	OrchestrationProtocolVersion  = "2"
)

// AuthConfig configures authentication against a T3 Code server.
// Either BearerToken (an already-exchanged access token) or Credential (a pairing
// credential or dev auth token) must be supplied.
type AuthConfig struct {
	BaseURL     string
	Credential  string
	BearerToken string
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

// WebSocketTicketResponse is the JSON payload returned by POST /api/auth/websocket-ticket/rpc.
type WebSocketTicketResponse struct {
	Ticket    string `json:"ticket"`
	ExpiresAt string `json:"expiresAt"`
}

// ExchangeToken exchanges a bootstrap/pairing/dev credential for a Bearer access token.
func ExchangeToken(
	ctx context.Context,
	httpClient *http.Client,
	baseURL string,
	credential string,
	clientLabel string,
) (AccessTokenResponse, error) {
	if strings.TrimSpace(credential) == "" {
		return AccessTokenResponse{}, fmt.Errorf("missing auth credential")
	}
	endpoint, err := joinHTTPURL(baseURL, "/oauth/token")
	if err != nil {
		return AccessTokenResponse{}, err
	}
	form := url.Values{}
	form.Set("grant_type", TokenExchangeGrantType)
	form.Set("subject_token", credential)
	form.Set("subject_token_type", EnvironmentBootstrapTokenType)
	form.Set("requested_token_type", AccessTokenType)
	if strings.TrimSpace(clientLabel) != "" {
		form.Set("client_label", clientLabel)
	}
	form.Set("client_device_type", "desktop")

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return AccessTokenResponse{}, fmt.Errorf("build token exchange request: %w", err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")

	resp, err := clientOrDefault(httpClient).Do(req)
	if err != nil {
		return AccessTokenResponse{}, fmt.Errorf("exchange token: %w", err)
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return AccessTokenResponse{}, fmt.Errorf("read token exchange response: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		return AccessTokenResponse{}, fmt.Errorf("POST /oauth/token failed with HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	var out AccessTokenResponse
	if err := json.Unmarshal(body, &out); err != nil {
		return AccessTokenResponse{}, fmt.Errorf("decode token exchange response: %w", err)
	}
	if strings.TrimSpace(out.AccessToken) == "" {
		return AccessTokenResponse{}, fmt.Errorf("token exchange response missing access_token")
	}
	return out, nil
}

// IssueWebSocketTicket mints a short-lived RPC WebSocket ticket using a Bearer access token.
// Falls back to the legacy unbound /api/auth/websocket-ticket path if /rpc returns 404.
func IssueWebSocketTicket(
	ctx context.Context,
	httpClient *http.Client,
	baseURL string,
	bearerToken string,
) (WebSocketTicketResponse, error) {
	if strings.TrimSpace(bearerToken) == "" {
		return WebSocketTicketResponse{}, fmt.Errorf("missing bearer token")
	}
	ticket, status, body, err := postWebSocketTicket(ctx, httpClient, baseURL, "/api/auth/websocket-ticket/rpc", bearerToken)
	if err == nil {
		return ticket, nil
	}
	if status == http.StatusNotFound {
		ticket, status, body, err = postWebSocketTicket(ctx, httpClient, baseURL, "/api/auth/websocket-ticket", bearerToken)
		if err == nil {
			return ticket, nil
		}
	}
	if status != 0 {
		return WebSocketTicketResponse{}, fmt.Errorf("issue websocket ticket failed with HTTP %d: %s", status, strings.TrimSpace(string(body)))
	}
	return WebSocketTicketResponse{}, err
}

func postWebSocketTicket(
	ctx context.Context,
	httpClient *http.Client,
	baseURL string,
	path string,
	bearerToken string,
) (WebSocketTicketResponse, int, []byte, error) {
	endpoint, err := joinHTTPURL(baseURL, path)
	if err != nil {
		return WebSocketTicketResponse{}, 0, nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, nil)
	if err != nil {
		return WebSocketTicketResponse{}, 0, nil, fmt.Errorf("build websocket ticket request: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+bearerToken)
	req.Header.Set("Accept", "application/json")

	resp, err := clientOrDefault(httpClient).Do(req)
	if err != nil {
		return WebSocketTicketResponse{}, 0, nil, fmt.Errorf("request websocket ticket: %w", err)
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return WebSocketTicketResponse{}, resp.StatusCode, nil, fmt.Errorf("read websocket ticket response: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		return WebSocketTicketResponse{}, resp.StatusCode, body, fmt.Errorf("http %d", resp.StatusCode)
	}

	var out WebSocketTicketResponse
	if err := json.Unmarshal(body, &out); err != nil {
		return WebSocketTicketResponse{}, resp.StatusCode, body, fmt.Errorf("decode websocket ticket response: %w", err)
	}
	if strings.TrimSpace(out.Ticket) == "" {
		return WebSocketTicketResponse{}, resp.StatusCode, body, fmt.Errorf("websocket ticket response missing ticket")
	}
	return out, resp.StatusCode, body, nil
}

// BuildWebSocketURL constructs the /ws upgrade URL with orchestrationProtocol=2 and wsTicket.
func BuildWebSocketURL(baseURL string, wsTicket string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(baseURL))
	if err != nil {
		return "", fmt.Errorf("parse base url: %w", err)
	}
	switch u.Scheme {
	case "http":
		u.Scheme = "ws"
	case "https":
		u.Scheme = "wss"
	case "ws", "wss":
	default:
		return "", fmt.Errorf("unsupported url scheme %q", u.Scheme)
	}
	if u.Path == "" || u.Path == "/" {
		u.Path = "/ws"
	} else {
		u.Path = strings.TrimRight(u.Path, "/") + "/ws"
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

func joinHTTPURL(baseURL string, endpointPath string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(baseURL))
	if err != nil {
		return "", fmt.Errorf("parse base url: %w", err)
	}
	switch u.Scheme {
	case "ws":
		u.Scheme = "http"
	case "wss":
		u.Scheme = "https"
	case "http", "https":
	default:
		return "", fmt.Errorf("unsupported url scheme %q", u.Scheme)
	}
	u.Path = strings.TrimRight(u.Path, "/") + endpointPath
	u.RawQuery = ""
	u.Fragment = ""
	return u.String(), nil
}

func clientOrDefault(c *http.Client) *http.Client {
	if c != nil {
		return c
	}
	return http.DefaultClient
}
