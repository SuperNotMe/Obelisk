package state

import (
	"encoding/json"
	"testing"

	"obelisk/clients/mygo/internal/t3rpc"
)

func TestConfigStateApplyAndProviderDeltas_ServerContract(t *testing.T) {
	var c ConfigState

	// Deltas before initial snapshot are ignored.
	changed, err := c.Apply(t3rpc.ServerConfigStreamEvent{
		Type:    "providerStatusDeltas",
		Payload: json.RawMessage(`{"providers":[]}`),
	})
	if err != nil || changed || c.Ready {
		t.Fatalf("pre-snapshot delta should be ignored: changed=%v err=%v ready=%v", changed, err, c.Ready)
	}

	// Snapshot initializes config and providers.
	changed, err = c.Apply(t3rpc.ServerConfigStreamEvent{
		Type: "snapshot",
		Config: &t3rpc.ServerConfig{
			Environment: t3rpc.EnvironmentDescriptor{EnvironmentID: "env-1", Label: "Local"},
			Cwd:         "/work",
			Providers: []t3rpc.ServerProvider{
				{
					InstanceID:  "codex",
					Driver:      "codex",
					DisplayName: "Codex",
					Enabled:     true,
					Installed:   true,
					Status:      "ready",
					Models: []t3rpc.ServerProviderModel{
						{Slug: "gpt-5", Name: "GPT-5", IsDefault: true},
					},
				},
				{
					InstanceID: "claude",
					Driver:     "claudeAgent",
					Enabled:    true,
					Installed:  true,
					Status:     "starting",
					Models: []t3rpc.ServerProviderModel{
						{Slug: "sonnet", Name: "Sonnet"},
					},
				},
			},
		},
	})
	if err != nil || !changed || !c.Ready || len(c.Providers) != 2 {
		t.Fatalf("snapshot failed: changed=%v err=%v state=%+v", changed, err, c)
	}

	// providerStatusDeltas:
	// - claude omits `models` -> retains previous models
	// - codex sends explicit empty `models: []` -> replaces with empty
	// - unknown provider omitting `models` -> dropped
	// - new provider with `models` -> added
	deltaPayload := json.RawMessage(`{
		"providers": [
			{"instanceId":"codex","driver":"codex","displayName":"Codex","enabled":true,"installed":true,"status":"ready","models":[]},
			{"instanceId":"claude","driver":"claudeAgent","displayName":"Claude","enabled":true,"installed":true,"status":"ready"},
			{"instanceId":"ghost","driver":"pi","enabled":true,"installed":true,"status":"ready"},
			{"instanceId":"devReplay","driver":"acpRegistry","displayName":"Replay (dev)","enabled":true,"installed":true,"status":"ready","models":[{"slug":"approval","name":"Approval"}]}
		]
	}`)
	changed, err = c.Apply(t3rpc.ServerConfigStreamEvent{
		Type:    "providerStatusDeltas",
		Payload: deltaPayload,
	})
	if err != nil || !changed {
		t.Fatalf("providerStatusDeltas failed: changed=%v err=%v", changed, err)
	}
	if len(c.Providers) != 3 {
		t.Fatalf("len(Providers) = %d, want 3 (ghost dropped): %+v", len(c.Providers), c.Providers)
	}
	if len(c.Providers[0].Models) != 0 {
		t.Fatalf("codex explicit empty models should replace old models: %+v", c.Providers[0].Models)
	}
	if c.Providers[1].InstanceID != "claude" || c.Providers[1].Status != "ready" || len(c.Providers[1].Models) != 1 || c.Providers[1].Models[0].Slug != "sonnet" {
		t.Fatalf("claude delta should retain models: %+v", c.Providers[1])
	}
	if c.Providers[2].InstanceID != "devReplay" || len(c.Providers[2].Models) != 1 {
		t.Fatalf("new provider devReplay missing: %+v", c.Providers[2])
	}

	// providerStatuses replaces the full list.
	changed, err = c.Apply(t3rpc.ServerConfigStreamEvent{
		Type: "providerStatuses",
		Payload: json.RawMessage(`{
			"providers": [
				{"instanceId":"codex","driver":"codex","enabled":true,"installed":true,"status":"ready","models":[{"slug":"o3","name":"o3"}]}
			]
		}`),
	})
	if err != nil || !changed || len(c.Providers) != 1 || c.Providers[0].Models[0].Slug != "o3" {
		t.Fatalf("providerStatuses failed: changed=%v err=%v providers=%+v", changed, err, c.Providers)
	}

	// Subsequent snapshot replaces providers completely (models is required in ServerConfig snapshots).
	changed, err = c.Apply(t3rpc.ServerConfigStreamEvent{
		Type: "snapshot",
		Config: &t3rpc.ServerConfig{
			Environment: t3rpc.EnvironmentDescriptor{EnvironmentID: "env-1", Label: "Local"},
			Cwd:         "/work2",
			Providers: []t3rpc.ServerProvider{
				{
					InstanceID: "codex",
					Driver:     "codex",
					Enabled:    true,
					Installed:  true,
					Status:     "ready",
					Models:     []t3rpc.ServerProviderModel{},
				},
			},
		},
	})
	if err != nil || !changed || c.Cwd != "/work2" || len(c.Providers) != 1 || len(c.Providers[0].Models) != 0 {
		t.Fatalf("subsequent snapshot should replace providers without retaining old models: %+v", c)
	}

	// Unknown config event types are ignored without error.
	changed, err = c.Apply(t3rpc.ServerConfigStreamEvent{
		Type:    "settingsUpdated",
		Payload: json.RawMessage(`{"settings":{}}`),
	})
	if err != nil || changed {
		t.Fatalf("unknown event should be no-op: changed=%v err=%v", changed, err)
	}
}

func TestConfigStateSelectableProviders_ProviderInstances(t *testing.T) {
	c := ConfigState{
		Ready: true,
		Providers: []t3rpc.ServerProvider{
			{
				InstanceID:  "ready-one",
				Driver:      "codex",
				DisplayName: "Codex",
				Enabled:     true,
				Installed:   true,
				Status:      "ready",
				Models:      []t3rpc.ServerProviderModel{{Slug: "m1", Name: "M1"}},
			},
			{
				InstanceID: "fallback-name",
				Driver:     "antigravity",
				Enabled:    true,
				Installed:  false, // status=ready is healthy regardless of installed flag
				Status:     "ready",
				Models:     []t3rpc.ServerProviderModel{{Slug: "m2", Name: "M2"}},
			},
			{
				InstanceID: "warn-auth",
				Driver:     "claudeAgent",
				Enabled:    true,
				Installed:  true,
				Status:     "warning",
				Auth:       t3rpc.ServerProviderAuth{Status: "authenticated"},
				Models:     []t3rpc.ServerProviderModel{{Slug: "m3", Name: "M3"}},
			},
			{
				InstanceID:     "error-retained",
				Driver:         "codex",
				Enabled:        true,
				Installed:      true,
				Status:         "error",
				ModelsRetained: true,
				Models:         []t3rpc.ServerProviderModel{{Slug: "m4", Name: "M4"}},
			},
			{
				InstanceID: "warn-subprovider-ok",
				Driver:     "fx",
				Enabled:    true,
				Installed:  true,
				Status:     "warning",
				SubProviders: []t3rpc.ServerProviderSubProvider{
					{Name: "broken", UnavailableReason: "signed out"},
					{Name: "good"},
				},
				Models: []t3rpc.ServerProviderModel{
					{Slug: "m-good", Name: "Good", SubProvider: "good"},
				},
			},
			{
				InstanceID: "warn-subprovider-none-usable",
				Driver:     "fx",
				Enabled:    true,
				Installed:  true,
				Status:     "warning",
				Auth:       t3rpc.ServerProviderAuth{Status: "authenticated"},
				SubProviders: []t3rpc.ServerProviderSubProvider{
					{Name: "broken", UnavailableReason: "signed out"},
				},
				Models: []t3rpc.ServerProviderModel{
					{Slug: "m-bad", Name: "Bad", SubProvider: "broken"},
				},
			},
			{
				InstanceID: "warn-unauth",
				Driver:     "claudeAgent",
				Enabled:    true,
				Installed:  true,
				Status:     "warning",
				Auth:       t3rpc.ServerProviderAuth{Status: "unauthenticated"},
				Models:     []t3rpc.ServerProviderModel{{Slug: "m", Name: "M"}},
			},
			{
				InstanceID: "disabled",
				Driver:     "codex",
				Enabled:    false,
				Installed:  true,
				Status:     "ready",
				Models:     []t3rpc.ServerProviderModel{{Slug: "m", Name: "M"}},
			},
			{
				InstanceID: "error-no-retained",
				Driver:     "codex",
				Enabled:    true,
				Installed:  true,
				Status:     "error",
				Models:     []t3rpc.ServerProviderModel{{Slug: "m", Name: "M"}},
			},
			{
				InstanceID:   "unavailable",
				Driver:       "codex",
				Enabled:      true,
				Installed:    true,
				Status:       "ready",
				Availability: "unavailable",
				Models:       []t3rpc.ServerProviderModel{{Slug: "m", Name: "M"}},
			},
			{
				InstanceID: "no-models",
				Driver:     "codex",
				Enabled:    true,
				Installed:  true,
				Status:     "ready",
			},
		},
	}

	got := c.SelectableProviders()
	wantIDs := []string{"ready-one", "fallback-name", "warn-auth", "error-retained", "warn-subprovider-ok"}
	if len(got) != len(wantIDs) {
		t.Fatalf("len(SelectableProviders) = %d, want %d: %+v", len(got), len(wantIDs), got)
	}
	for i, want := range wantIDs {
		if got[i].InstanceID != want {
			t.Fatalf("got[%d].InstanceID = %q, want %q", i, got[i].InstanceID, want)
		}
	}
	if got[0].DisplayName != "Codex" || got[1].DisplayName != "fallback-name" {
		t.Fatalf("unexpected display names: %+v, %+v", got[0], got[1])
	}
}
