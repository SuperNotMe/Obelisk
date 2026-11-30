package t3rpc

import (
	"crypto/ecdsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"strings"
	"testing"
	"time"
)

func TestDPoPKeyJWKRoundTripAndValidation(t *testing.T) {
	key, err := GenerateDPoPKey()
	if err != nil {
		t.Fatalf("GenerateDPoPKey: %v", err)
	}
	raw, err := key.MarshalJWK()
	if err != nil {
		t.Fatalf("MarshalJWK: %v", err)
	}
	parsed, err := ParseDPoPKeyJWK(raw)
	if err != nil {
		t.Fatalf("ParseDPoPKeyJWK: %v", err)
	}
	pub1, err := key.PublicJWK()
	if err != nil {
		t.Fatalf("key.PublicJWK: %v", err)
	}
	pub2, err := parsed.PublicJWK()
	if err != nil {
		t.Fatalf("parsed.PublicJWK: %v", err)
	}
	if pub1 != pub2 {
		t.Fatalf("PublicJWK mismatch after round-trip: %+v vs %+v", pub1, pub2)
	}

	// Reject corrupted coordinates.
	var bad DPoPPrivateJWK
	if err := json.Unmarshal(raw, &bad); err != nil {
		t.Fatalf("unmarshal JWK: %v", err)
	}
	otherKey, err := GenerateDPoPKey()
	if err != nil {
		t.Fatalf("GenerateDPoPKey(other): %v", err)
	}
	otherPub, _ := otherKey.PublicJWK()
	bad.X = otherPub.X
	badBytes, _ := json.Marshal(bad)
	if _, err := ParseDPoPKeyJWK(badBytes); err == nil {
		t.Fatalf("expected error for mismatched public coordinates")
	}

	if _, err := ParseDPoPKeyJWK([]byte(`{"kty":"RSA","crv":"P-256","x":"a","y":"b","d":"c"}`)); err == nil {
		t.Fatalf("expected error for unsupported kty")
	}
}

func TestDPoPSignProofFormatAndVerification(t *testing.T) {
	key, err := GenerateDPoPKey()
	if err != nil {
		t.Fatalf("GenerateDPoPKey: %v", err)
	}
	fixedNow := time.Date(2026, 11, 29, 12, 30, 0, 0, time.UTC)

	t.Run("without ath", func(t *testing.T) {
		proof, err := key.SignProof("post", "HTTPS://Example.COM:443/oauth/token?foo=1#frag", "", fixedNow)
		if err != nil {
			t.Fatalf("SignProof: %v", err)
		}
		header, payload, sigBytes, err := verifyCompactES256Proof(proof, &key.priv.PublicKey)
		if err != nil {
			t.Fatalf("verifyCompactES256Proof: %v", err)
		}
		if header["typ"] != "dpop+jwt" || header["alg"] != "ES256" {
			t.Fatalf("unexpected header: %v", header)
		}
		jwkMap, ok := header["jwk"].(map[string]any)
		if !ok {
			t.Fatalf("header jwk missing: %v", header)
		}
		if _, hasD := jwkMap["d"]; hasD {
			t.Fatalf("DPoP proof header must never include private scalar d")
		}
		if payload["htm"] != "POST" {
			t.Fatalf("htm = %v, want POST", payload["htm"])
		}
		if payload["htu"] != "https://example.com/oauth/token" {
			t.Fatalf("htu = %v, want https://example.com/oauth/token", payload["htu"])
		}
		if int64(payload["iat"].(float64)) != fixedNow.Unix() {
			t.Fatalf("iat = %v, want %d", payload["iat"], fixedNow.Unix())
		}
		if payload["jti"] == "" {
			t.Fatalf("jti must be non-empty")
		}
		if _, hasATH := payload["ath"]; hasATH {
			t.Fatalf("ath must be omitted when accessToken is empty, got %v", payload["ath"])
		}
		if len(sigBytes) != 64 {
			t.Fatalf("ES256 signature length = %d, want 64 (IEEE P1363 r||s)", len(sigBytes))
		}
	})

	t.Run("with ath", func(t *testing.T) {
		token := "access-token-sample-123"
		proof, err := key.SignProof("POST", "http://127.0.0.1:13773/api/auth/websocket-ticket/rpc", token, fixedNow)
		if err != nil {
			t.Fatalf("SignProof: %v", err)
		}
		_, payload, _, err := verifyCompactES256Proof(proof, &key.priv.PublicKey)
		if err != nil {
			t.Fatalf("verifyCompactES256Proof: %v", err)
		}
		wantATH := ComputeDPoPAccessTokenHash(token)
		if payload["ath"] != wantATH {
			t.Fatalf("ath = %v, want %q", payload["ath"], wantATH)
		}
	})

	t.Run("rejects zero timestamp", func(t *testing.T) {
		if _, err := key.SignProof("POST", "http://127.0.0.1:13773/oauth/token", "", time.Time{}); err == nil {
			t.Fatalf("expected error for zero timestamp")
		}
	})
}

func TestNormalizeDPoPHTU(t *testing.T) {
	tests := []struct {
		name    string
		input   string
		want    string
		wantErr bool
	}{
		{
			name:  "lowercase scheme and host, strip default http port, query, fragment",
			input: "HTTP://Example.COM:80/oauth/token?a=1#sec",
			want:  "http://example.com/oauth/token",
		},
		{
			name:  "strip default https port and add root slash",
			input: "HTTPS://API.Example.Test:443?x=1",
			want:  "https://api.example.test/",
		},
		{
			name:  "preserve non-default port",
			input: "http://127.0.0.1:13773/ws?wsTicket=abc&dpop=xyz",
			want:  "http://127.0.0.1:13773/ws",
		},
		{
			name:  "ipv6 default port stripped",
			input: "http://[::1]:80/ws?wsTicket=abc",
			want:  "http://[::1]/ws",
		},
		{
			name:  "ipv6 non-default port preserved",
			input: "http://[::1]:13773/ws?wsTicket=abc",
			want:  "http://[::1]:13773/ws",
		},
		{
			name:    "reject ws scheme",
			input:   "ws://127.0.0.1:13773/ws",
			wantErr: true,
		},
		{
			name:    "reject empty",
			input:   "   ",
			wantErr: true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, err := NormalizeDPoPHTU(tc.input)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("NormalizeDPoPHTU(%q) = %q, want error", tc.input, got)
				}
				return
			}
			if err != nil {
				t.Fatalf("NormalizeDPoPHTU(%q) error: %v", tc.input, err)
			}
			if got != tc.want {
				t.Fatalf("NormalizeDPoPHTU(%q) = %q, want %q", tc.input, got, tc.want)
			}
		})
	}
}

func verifyCompactES256Proof(proof string, pub *ecdsa.PublicKey) (map[string]any, map[string]any, []byte, error) {
	parts := strings.Split(proof, ".")
	if len(parts) != 3 {
		return nil, nil, nil, fmt.Errorf("expected 3 JWT parts, got %d", len(parts))
	}
	headerBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return nil, nil, nil, fmt.Errorf("decode header: %w", err)
	}
	payloadBytes, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, nil, nil, fmt.Errorf("decode payload: %w", err)
	}
	sigBytes, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return nil, nil, nil, fmt.Errorf("decode signature: %w", err)
	}
	if len(sigBytes) != 64 {
		return nil, nil, nil, fmt.Errorf("signature length = %d, want 64", len(sigBytes))
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	r := new(big.Int).SetBytes(sigBytes[:32])
	s := new(big.Int).SetBytes(sigBytes[32:])
	if !ecdsa.Verify(pub, digest[:], r, s) {
		return nil, nil, nil, errors.New("ES256 P1363 signature failed verification")
	}

	var header, payload map[string]any
	if err := json.Unmarshal(headerBytes, &header); err != nil {
		return nil, nil, nil, fmt.Errorf("unmarshal header: %w", err)
	}
	if err := json.Unmarshal(payloadBytes, &payload); err != nil {
		return nil, nil, nil, fmt.Errorf("unmarshal payload: %w", err)
	}
	return header, payload, sigBytes, nil
}
