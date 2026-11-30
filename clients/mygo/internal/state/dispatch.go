package state

import "obelisk/clients/mygo/internal/t3rpc"

// FollowUpBehavior selects the default Enter action while a thread is running.
// Phase 1 fixes this to DefaultFollowUpBehavior; future settings bind to followUpBehavior.
type FollowUpBehavior string

const (
	FollowUpSteer FollowUpBehavior = "steer"
	FollowUpQueue FollowUpBehavior = "queue"

	DefaultFollowUpBehavior = FollowUpSteer
)

// DispatchDecision holds the message.dispatch mode and optional deliveryIntent to send.
type DispatchDecision struct {
	DispatchMode   t3rpc.MessageDispatchMode
	DeliveryIntent string
}

// ResolveMessageDispatch maps composer state to wire message.dispatch fields
// (composerDispatch.ts, commands.ts).
func ResolveMessageDispatch(
	running bool,
	cmdModifier bool,
	canSteer bool,
	activeDefault FollowUpBehavior,
) DispatchDecision {
	if !running {
		return DispatchDecision{
			DispatchMode:   t3rpc.MessageDispatchMode{Type: t3rpc.DispatchModeStartImmediately},
			DeliveryIntent: t3rpc.DeliveryIntentAuto,
		}
	}
	if !canSteer {
		return DispatchDecision{
			DispatchMode: t3rpc.MessageDispatchMode{Type: t3rpc.DispatchModeQueueAfterActive},
		}
	}

	action := activeDefault
	if action == "" {
		action = DefaultFollowUpBehavior
	}
	if cmdModifier {
		if action == FollowUpQueue {
			action = FollowUpSteer
		} else {
			action = FollowUpQueue
		}
	}
	if action == FollowUpQueue {
		return DispatchDecision{
			DispatchMode: t3rpc.MessageDispatchMode{Type: t3rpc.DispatchModeQueueAfterActive},
		}
	}
	return DispatchDecision{
		DispatchMode:   t3rpc.MessageDispatchMode{Type: t3rpc.DispatchModeStartImmediately},
		DeliveryIntent: t3rpc.DeliveryIntentSteer,
	}
}
