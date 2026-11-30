package creds

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/egoist/mygo"
)

const (
	EnvCredFile     = "T3_MYGO_CRED_FILE"
	keychainAccount = "default-session"
)

// ErrNotFound is returned by CredentialStore.Load when no credentials are stored.
var ErrNotFound = errors.New("creds: credentials not found")

// Credentials holds the persisted server connection and DPoP authentication state.
type Credentials struct {
	BaseURL     string          `json:"baseUrl"`
	AccessToken string          `json:"accessToken"`
	ExpiresAt   time.Time       `json:"expiresAt"`
	Renewable   bool            `json:"renewable"`
	DPoPKeyJWK  json.RawMessage `json:"dpopKeyJwk,omitempty"`
}

// CredentialStore persists client credentials across restarts.
type CredentialStore interface {
	Load() (Credentials, error)
	Save(creds Credentials) error
	Delete() error
}

// NewDefaultStore returns a FileStore when T3_MYGO_CRED_FILE is set,
// otherwise a KeychainStore backed by mygo.Secrets.
func NewDefaultStore() CredentialStore {
	if filePath := strings.TrimSpace(os.Getenv(EnvCredFile)); filePath != "" {
		return NewFileStore(filePath)
	}
	return KeychainStore{}
}

// KeychainStore persists credentials via mygo.Secrets under the app identifier,
// which keeps `mygo dev` builds apart from the installed app.
type KeychainStore struct{}

func (KeychainStore) Load() (Credentials, error) {
	raw, err := mygo.Secrets.Get(keychainAccount)
	if err != nil {
		if errors.Is(err, mygo.ErrSecretNotFound) {
			return Credentials{}, ErrNotFound
		}
		return Credentials{}, fmt.Errorf("load keychain credentials: %w", err)
	}
	var out Credentials
	if err := json.Unmarshal(raw, &out); err != nil {
		return Credentials{}, fmt.Errorf("decode keychain credentials: %w", err)
	}
	return out, nil
}

func (KeychainStore) Save(creds Credentials) error {
	data, err := json.Marshal(creds)
	if err != nil {
		return fmt.Errorf("encode keychain credentials: %w", err)
	}
	if err := mygo.Secrets.Set(keychainAccount, data); err != nil {
		return fmt.Errorf("save keychain credentials: %w", err)
	}
	return nil
}

func (KeychainStore) Delete() error {
	if err := mygo.Secrets.Delete(keychainAccount); err != nil {
		return fmt.Errorf("delete keychain credentials: %w", err)
	}
	return nil
}

// FileStore persists credentials to a JSON file with 0600 permissions.
type FileStore struct {
	path string
}

// NewFileStore constructs a file-backed CredentialStore at path.
func NewFileStore(path string) *FileStore {
	return &FileStore{path: path}
}

func (s *FileStore) Load() (Credentials, error) {
	data, err := os.ReadFile(s.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return Credentials{}, ErrNotFound
		}
		return Credentials{}, fmt.Errorf("read credentials file: %w", err)
	}
	var out Credentials
	if err := json.Unmarshal(data, &out); err != nil {
		return Credentials{}, fmt.Errorf("decode credentials file: %w", err)
	}
	return out, nil
}

func (s *FileStore) Save(creds Credentials) error {
	if strings.TrimSpace(s.path) == "" {
		return errors.New("empty credentials file path")
	}
	data, err := json.Marshal(creds)
	if err != nil {
		return fmt.Errorf("encode credentials: %w", err)
	}
	dir := filepath.Dir(s.path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create credentials directory: %w", err)
	}
	tmp, err := os.CreateTemp(dir, ".t3-creds-*")
	if err != nil {
		return fmt.Errorf("create temp credentials file: %w", err)
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("write temp credentials file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close temp credentials file: %w", err)
	}
	if err := os.Rename(tmpPath, s.path); err != nil {
		return fmt.Errorf("commit credentials file: %w", err)
	}
	cleanup = false
	return nil
}

func (s *FileStore) Delete() error {
	if err := os.Remove(s.path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("delete credentials file: %w", err)
	}
	return nil
}
