package creds

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestFileStoreRoundTripPermissionsAndDelete(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "nested", "creds.json")
	store := NewFileStore(path)

	// Missing file returns ErrNotFound.
	if _, err := store.Load(); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Load(missing) err = %v, want ErrNotFound", err)
	}

	// Deleting a missing file is a no-op.
	if err := store.Delete(); err != nil {
		t.Fatalf("Delete(missing) err = %v", err)
	}

	want := Credentials{
		BaseURL:     "http://127.0.0.1:13773",
		AccessToken: "jwt.payload.sig",
		ExpiresAt:   time.Date(2026, 11, 29, 18, 0, 0, 0, time.UTC),
		Renewable:   true,
		DPoPKeyJWK:  json.RawMessage(`{"kty":"EC","crv":"P-256","x":"aaa","y":"bbb","d":"ccc"}`),
	}
	if err := store.Save(want); err != nil {
		t.Fatalf("Save: %v", err)
	}

	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("Stat(%s): %v", path, err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("file perm = %04o, want 0600", perm)
	}

	got, err := store.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if got.BaseURL != want.BaseURL ||
		got.AccessToken != want.AccessToken ||
		!got.ExpiresAt.Equal(want.ExpiresAt) ||
		got.Renewable != want.Renewable ||
		string(got.DPoPKeyJWK) != string(want.DPoPKeyJWK) {
		t.Fatalf("loaded credentials mismatch:\ngot:  %+v\nwant: %+v", got, want)
	}

	// Overwrite keeps 0600 permissions.
	want.AccessToken = "jwt.payload.sig2"
	want.Renewable = false
	if err := store.Save(want); err != nil {
		t.Fatalf("Save(overwrite): %v", err)
	}
	info, err = os.Stat(path)
	if err != nil {
		t.Fatalf("Stat(overwrite): %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("overwritten file perm = %04o, want 0600", perm)
	}
	got, err = store.Load()
	if err != nil {
		t.Fatalf("Load(overwrite): %v", err)
	}
	if got.AccessToken != "jwt.payload.sig2" || got.Renewable {
		t.Fatalf("unexpected overwritten creds: %+v", got)
	}

	if err := store.Delete(); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	if _, err := store.Load(); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Load(after delete) err = %v, want ErrNotFound", err)
	}
}

func TestNewDefaultStoreSelection(t *testing.T) {
	t.Run("uses FileStore when T3_MYGO_CRED_FILE is set", func(t *testing.T) {
		p := filepath.Join(t.TempDir(), "dev-creds.json")
		t.Setenv(EnvCredFile, p)
		store := NewDefaultStore()
		if _, ok := store.(*FileStore); !ok {
			t.Fatalf("NewDefaultStore() = %T, want *FileStore", store)
		}
	})

	t.Run("uses KeychainStore when T3_MYGO_CRED_FILE is empty", func(t *testing.T) {
		t.Setenv(EnvCredFile, "")
		store := NewDefaultStore()
		if _, ok := store.(KeychainStore); !ok {
			t.Fatalf("NewDefaultStore() = %T, want KeychainStore", store)
		}
	})
}
