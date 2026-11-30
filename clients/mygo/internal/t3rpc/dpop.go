package t3rpc

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"
)

const (
	dpopJWTType = "dpop+jwt"
	dpopJWTAlg  = "ES256"
	p256KeySize = 32
)

// DPoPPublicJWK is the public EC P-256 JWK embedded in a DPoP proof header.
type DPoPPublicJWK struct {
	Kty string `json:"kty"`
	Crv string `json:"crv"`
	X   string `json:"x"`
	Y   string `json:"y"`
}

// DPoPPrivateJWK is the serializable EC P-256 private JWK persisted in CredentialStore.
type DPoPPrivateJWK struct {
	Kty string `json:"kty"`
	Crv string `json:"crv"`
	X   string `json:"x"`
	Y   string `json:"y"`
	D   string `json:"d"`
}

// DPoPKey holds a P-256 signing key used for RFC 9449 DPoP proofs.
type DPoPKey struct {
	priv *ecdsa.PrivateKey
}

// GenerateDPoPKey creates a new ECDSA P-256 key pair for DPoP authentication.
func GenerateDPoPKey() (*DPoPKey, error) {
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("generate P-256 DPoP key: %w", err)
	}
	return &DPoPKey{priv: priv}, nil
}

// ParseDPoPKeyJWK parses and validates a P-256 private JWK.
func ParseDPoPKeyJWK(data []byte) (*DPoPKey, error) {
	var jwk DPoPPrivateJWK
	if err := json.Unmarshal(data, &jwk); err != nil {
		return nil, fmt.Errorf("decode DPoP private JWK: %w", err)
	}
	if jwk.Kty != "EC" || jwk.Crv != "P-256" {
		return nil, fmt.Errorf("unsupported DPoP JWK kty=%q crv=%q", jwk.Kty, jwk.Crv)
	}
	xBytes, err := decodeP256Coord("x", jwk.X)
	if err != nil {
		return nil, err
	}
	yBytes, err := decodeP256Coord("y", jwk.Y)
	if err != nil {
		return nil, err
	}
	dBytes, err := decodeP256Coord("d", jwk.D)
	if err != nil {
		return nil, err
	}

	priv, err := ecdsa.ParseRawPrivateKey(elliptic.P256(), dBytes)
	if err != nil {
		return nil, fmt.Errorf("invalid P-256 private scalar: %w", err)
	}
	pubUncompressed, err := priv.PublicKey.Bytes()
	if err != nil {
		return nil, fmt.Errorf("encode P-256 public key: %w", err)
	}
	if len(pubUncompressed) != 1+2*p256KeySize || pubUncompressed[0] != 0x04 {
		return nil, errors.New("unexpected P-256 public key encoding")
	}
	if !bytes.Equal(pubUncompressed[1:1+p256KeySize], xBytes) || !bytes.Equal(pubUncompressed[1+p256KeySize:], yBytes) {
		return nil, errors.New("DPoP JWK public coordinates do not match private scalar")
	}
	return &DPoPKey{priv: priv}, nil
}

// MarshalJWK encodes the private key as a P-256 JWK JSON object.
func (k *DPoPKey) MarshalJWK() ([]byte, error) {
	if k == nil || k.priv == nil {
		return nil, errors.New("nil DPoP key")
	}
	pub, err := k.PublicJWK()
	if err != nil {
		return nil, err
	}
	dBytes, err := k.priv.Bytes()
	if err != nil {
		return nil, fmt.Errorf("encode P-256 private scalar: %w", err)
	}
	return json.Marshal(DPoPPrivateJWK{
		Kty: pub.Kty,
		Crv: pub.Crv,
		X:   pub.X,
		Y:   pub.Y,
		D:   base64.RawURLEncoding.EncodeToString(dBytes),
	})
}

// PublicJWK returns the public JWK without private key material.
func (k *DPoPKey) PublicJWK() (DPoPPublicJWK, error) {
	if k == nil || k.priv == nil {
		return DPoPPublicJWK{}, errors.New("nil DPoP key")
	}
	pubUncompressed, err := k.priv.PublicKey.Bytes()
	if err != nil {
		return DPoPPublicJWK{}, fmt.Errorf("encode P-256 public key: %w", err)
	}
	if len(pubUncompressed) != 1+2*p256KeySize || pubUncompressed[0] != 0x04 {
		return DPoPPublicJWK{}, errors.New("unexpected P-256 public key encoding")
	}
	return DPoPPublicJWK{
		Kty: "EC",
		Crv: "P-256",
		X:   base64.RawURLEncoding.EncodeToString(pubUncompressed[1 : 1+p256KeySize]),
		Y:   base64.RawURLEncoding.EncodeToString(pubUncompressed[1+p256KeySize:]),
	}, nil
}

// ComputeDPoPAccessTokenHash computes the RFC 9449 ath claim: base64url(sha256(token)).
func ComputeDPoPAccessTokenHash(accessToken string) string {
	sum := sha256.Sum256([]byte(accessToken))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

// NormalizeDPoPHTU normalizes an HTTP(S) URL for the DPoP htu claim:
// lowercase scheme and host, strip default ports, strip query and fragment.
func NormalizeDPoPHTU(rawURL string) (string, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return "", errors.New("empty DPoP htu URL")
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("parse DPoP htu URL: %w", err)
	}
	scheme := strings.ToLower(u.Scheme)
	switch scheme {
	case "http", "https":
	default:
		return "", fmt.Errorf("unsupported DPoP htu scheme %q", u.Scheme)
	}
	hostname := strings.ToLower(u.Hostname())
	if hostname == "" {
		return "", errors.New("DPoP htu URL missing host")
	}
	port := u.Port()
	if (scheme == "http" && port == "80") || (scheme == "https" && port == "443") {
		port = ""
	}
	host := hostname
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	if port != "" {
		host += ":" + port
	}
	path := u.EscapedPath()
	if path == "" {
		path = "/"
	}
	return scheme + "://" + host + path, nil
}

type dpopJWTHeader struct {
	Typ string        `json:"typ"`
	Alg string        `json:"alg"`
	JWK DPoPPublicJWK `json:"jwk"`
}

type dpopJWTPayload struct {
	HTM string `json:"htm"`
	HTU string `json:"htu"`
	JTI string `json:"jti"`
	IAT int64  `json:"iat"`
	ATH string `json:"ath,omitempty"`
}

// SignProof creates a compact ES256 DPoP proof JWT with a 64-byte IEEE P1363 (r||s) signature.
// Pass an empty accessToken when no ath claim is required (e.g. POST /oauth/token).
func (k *DPoPKey) SignProof(method, rawURL, accessToken string, now time.Time) (string, error) {
	if k == nil || k.priv == nil {
		return "", errors.New("nil DPoP key")
	}
	if now.IsZero() {
		return "", errors.New("zero timestamp for DPoP proof")
	}
	htm := strings.ToUpper(strings.TrimSpace(method))
	if htm == "" {
		return "", errors.New("empty HTTP method for DPoP proof")
	}
	htu, err := NormalizeDPoPHTU(rawURL)
	if err != nil {
		return "", err
	}
	pub, err := k.PublicJWK()
	if err != nil {
		return "", err
	}
	var jtiBytes [16]byte
	if _, err := rand.Read(jtiBytes[:]); err != nil {
		return "", fmt.Errorf("generate DPoP jti: %w", err)
	}

	headerJSON, err := json.Marshal(dpopJWTHeader{
		Typ: dpopJWTType,
		Alg: dpopJWTAlg,
		JWK: pub,
	})
	if err != nil {
		return "", fmt.Errorf("encode DPoP header: %w", err)
	}
	payload := dpopJWTPayload{
		HTM: htm,
		HTU: htu,
		JTI: base64.RawURLEncoding.EncodeToString(jtiBytes[:]),
		IAT: now.Unix(),
	}
	if accessToken != "" {
		payload.ATH = ComputeDPoPAccessTokenHash(accessToken)
	}
	payloadJSON, err := json.Marshal(payload)
	if err != nil {
		return "", fmt.Errorf("encode DPoP payload: %w", err)
	}

	signingInput := base64.RawURLEncoding.EncodeToString(headerJSON) + "." +
		base64.RawURLEncoding.EncodeToString(payloadJSON)
	digest := sha256.Sum256([]byte(signingInput))
	r, s, err := ecdsa.Sign(rand.Reader, k.priv, digest[:])
	if err != nil {
		return "", fmt.Errorf("sign DPoP proof: %w", err)
	}
	// ES256 requires fixed 64-byte IEEE P1363 r||s, not ASN.1 DER (packages/shared/src/dpop.ts:175-183).
	var sig [2 * p256KeySize]byte
	r.FillBytes(sig[:p256KeySize])
	s.FillBytes(sig[p256KeySize:])
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig[:]), nil
}

func decodeP256Coord(name, encoded string) ([]byte, error) {
	if encoded == "" {
		return nil, fmt.Errorf("DPoP JWK missing %s", name)
	}
	raw, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		return nil, fmt.Errorf("decode DPoP JWK %s: %w", name, err)
	}
	if len(raw) != p256KeySize {
		return nil, fmt.Errorf("DPoP JWK %s length = %d, want %d", name, len(raw), p256KeySize)
	}
	return raw, nil
}
