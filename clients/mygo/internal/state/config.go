package state

import (
	"encoding/json"
	"fmt"
	"slices"

	"obelisk/clients/mygo/internal/t3rpc"
)

// SelectableProvider is a picker-ready provider and its model list for creating a new thread.
type SelectableProvider struct {
	InstanceID  string
	Driver      string
	DisplayName string
	Models      []t3rpc.ServerProviderModel
}

// ConfigState holds the reduced subscribeServerConfig state.
// Mutated on the UI main thread only; not concurrency-safe.
type ConfigState struct {
	Ready       bool
	Environment t3rpc.EnvironmentDescriptor
	Cwd         string
	Providers   []t3rpc.ServerProvider
}

// Apply reduces one subscribeServerConfig stream event (serverConfigProjection.ts, server.ts).
func (c *ConfigState) Apply(ev t3rpc.ServerConfigStreamEvent) (bool, error) {
	switch ev.Type {
	case "snapshot":
		if ev.Config == nil {
			return false, nil
		}
		c.Ready = true
		c.Environment = ev.Config.Environment
		c.Cwd = ev.Config.Cwd
		c.Providers = cloneProviders(ev.Config.Providers)
		return true, nil
	case "providerStatuses":
		if !c.Ready {
			return false, nil
		}
		var payload t3rpc.ProviderStatusesPayload
		if err := json.Unmarshal(ev.Payload, &payload); err != nil {
			return false, fmt.Errorf("decode providerStatuses: %w", err)
		}
		c.Providers = cloneProviders(payload.Providers)
		return true, nil
	case "providerStatusDeltas":
		if !c.Ready {
			return false, nil
		}
		var payload t3rpc.ProviderStatusesPayload
		if err := json.Unmarshal(ev.Payload, &payload); err != nil {
			return false, fmt.Errorf("decode providerStatusDeltas: %w", err)
		}
		c.Providers = applyProviderDeltas(c.Providers, payload.Providers)
		return true, nil
	default:
		return false, nil
	}
}

// SelectableProviders returns picker-ready providers with at least one model (providerInstances.ts).
func (c *ConfigState) SelectableProviders() []SelectableProvider {
	out := make([]SelectableProvider, 0, len(c.Providers))
	for _, p := range c.Providers {
		if !isProviderPickerReady(p) || len(p.Models) == 0 {
			continue
		}
		name := p.DisplayName
		if name == "" {
			name = p.InstanceID
		}
		out = append(out, SelectableProvider{
			InstanceID:  p.InstanceID,
			Driver:      p.Driver,
			DisplayName: name,
			Models:      slices.Clone(p.Models),
		})
	}
	return out
}

func isProviderHealthy(p t3rpc.ServerProvider) bool {
	if !p.Enabled || p.Availability == "unavailable" {
		return false
	}
	if p.Status == "ready" {
		return true
	}
	if p.Status != "warning" || len(p.SubProviders) == 0 {
		return false
	}
	usable := make(map[string]struct{}, len(p.SubProviders))
	for _, sp := range p.SubProviders {
		if sp.UnavailableReason == "" {
			usable[sp.Name] = struct{}{}
		}
	}
	for _, m := range p.Models {
		if _, ok := usable[m.SubProvider]; m.SubProvider != "" && ok {
			return true
		}
	}
	return false
}

func isProviderPickerReady(p t3rpc.ServerProvider) bool {
	if isProviderHealthy(p) {
		return true
	}
	if !p.Enabled || p.Availability == "unavailable" || p.SubProviders != nil {
		return false
	}
	if p.ModelsRetained {
		return true
	}
	return p.Status == "warning" && p.Installed && p.Auth.Status == "authenticated" && len(p.Models) > 0
}

// applyProviderDeltas retains previous models when omitted by a delta (nil slice),
// and drops unknown providers whose omitted models cannot be rebuilt.
func applyProviderDeltas(previous, deltas []t3rpc.ServerProvider) []t3rpc.ServerProvider {
	held := make(map[string]t3rpc.ServerProvider, len(previous))
	for _, p := range previous {
		held[p.InstanceID] = p
	}
	next := make([]t3rpc.ServerProvider, 0, len(deltas))
	for _, d := range deltas {
		if d.Models == nil {
			base, ok := held[d.InstanceID]
			if !ok {
				continue
			}
			d.Models = slices.Clone(base.Models)
		} else {
			d.Models = slices.Clone(d.Models)
		}
		d.SubProviders = slices.Clone(d.SubProviders)
		next = append(next, d)
	}
	return next
}

func cloneProviders(providers []t3rpc.ServerProvider) []t3rpc.ServerProvider {
	out := make([]t3rpc.ServerProvider, len(providers))
	for i, p := range providers {
		p.Models = slices.Clone(p.Models)
		p.SubProviders = slices.Clone(p.SubProviders)
		out[i] = p
	}
	return out
}
