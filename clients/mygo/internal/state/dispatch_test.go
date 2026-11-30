package state

import (
	"testing"

	"obelisk/clients/mygo/internal/t3rpc"
)

func TestResolveMessageDispatch_ComposerDispatch(t *testing.T) {
	tests := []struct {
		name          string
		running       bool
		cmdModifier   bool
		canSteer      bool
		activeDefault FollowUpBehavior
		wantModeType  string
		wantIntent    string
	}{
		{
			name:          "idle + Enter -> start_immediately + auto",
			running:       false,
			cmdModifier:   false,
			canSteer:      true,
			activeDefault: "",
			wantModeType:  t3rpc.DispatchModeStartImmediately,
			wantIntent:    t3rpc.DeliveryIntentAuto,
		},
		{
			name:          "idle + Cmd+Enter -> start_immediately + auto",
			running:       false,
			cmdModifier:   true,
			canSteer:      false,
			activeDefault: FollowUpQueue,
			wantModeType:  t3rpc.DispatchModeStartImmediately,
			wantIntent:    t3rpc.DeliveryIntentAuto,
		},
		{
			name:          "running + Enter (default steer) -> start_immediately + steer",
			running:       true,
			cmdModifier:   false,
			canSteer:      true,
			activeDefault: "",
			wantModeType:  t3rpc.DispatchModeStartImmediately,
			wantIntent:    t3rpc.DeliveryIntentSteer,
		},
		{
			name:          "running + Cmd+Enter (default steer) -> queue_after_active without deliveryIntent",
			running:       true,
			cmdModifier:   true,
			canSteer:      true,
			activeDefault: "",
			wantModeType:  t3rpc.DispatchModeQueueAfterActive,
			wantIntent:    "",
		},
		{
			name:          "running + cannot steer + Enter -> queue_after_active without deliveryIntent",
			running:       true,
			cmdModifier:   false,
			canSteer:      false,
			activeDefault: FollowUpSteer,
			wantModeType:  t3rpc.DispatchModeQueueAfterActive,
			wantIntent:    "",
		},
		{
			name:          "running + cannot steer + Cmd+Enter -> queue_after_active without deliveryIntent",
			running:       true,
			cmdModifier:   true,
			canSteer:      false,
			activeDefault: FollowUpQueue,
			wantModeType:  t3rpc.DispatchModeQueueAfterActive,
			wantIntent:    "",
		},
		{
			name:          "running + Enter (followUpBehavior=queue) -> queue_after_active",
			running:       true,
			cmdModifier:   false,
			canSteer:      true,
			activeDefault: FollowUpQueue,
			wantModeType:  t3rpc.DispatchModeQueueAfterActive,
			wantIntent:    "",
		},
		{
			name:          "running + Cmd+Enter (followUpBehavior=queue) -> start_immediately + steer",
			running:       true,
			cmdModifier:   true,
			canSteer:      true,
			activeDefault: FollowUpQueue,
			wantModeType:  t3rpc.DispatchModeStartImmediately,
			wantIntent:    t3rpc.DeliveryIntentSteer,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := ResolveMessageDispatch(tc.running, tc.cmdModifier, tc.canSteer, tc.activeDefault)
			if got.DispatchMode.Type != tc.wantModeType {
				t.Fatalf("DispatchMode.Type = %q, want %q", got.DispatchMode.Type, tc.wantModeType)
			}
			if got.DeliveryIntent != tc.wantIntent {
				t.Fatalf("DeliveryIntent = %q, want %q", got.DeliveryIntent, tc.wantIntent)
			}
		})
	}
}
