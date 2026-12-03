package view

import (
	"errors"
	"fmt"
	"strings"

	"github.com/egoist/mygo/ui"

	"obelisk/clients/mygo/internal/state"
	"obelisk/clients/mygo/internal/t3rpc"
)

const (
	contentWidth     = 760
	queueVisibleRows = 3

	// Server markers of the workspace preparation items (turnItemPresentation.ts).
	workspacePreparationInput       = "Preparing workspace"
	workspacePreparationFailureCode = "workspace_preparation_failed"
)

func (a *App) conversation(c *ui.Context) {
	a.resetOnThreadSwitch()
	thread := a.session.Thread()
	t := c.Theme()
	ui.Column(c).Fill().Children(func() {
		if !thread.Loaded {
			// An action without a thread, as creating one, still needs to show why it failed.
			ui.Spacer(c)
			a.actionError(c)
			return
		}
		ui.Row(c).Padding(10, 20).BorderWidth(0, 0, 1, 0).BorderColor(t.Border).Children(func() {
			ui.Text(c, threadTitle(thread.Thread.Title)).Bold().SingleLine()
		})
		items := timelineItems(thread.VisibleItems)
		a.list.Key = func(i int) any { return items[i].ID }
		a.list.FollowEnd = true
		ui.List(c, &a.list, len(items), func(i int) {
			centered(c, func() { a.item(c, *items[i]) })
		}).Grow(1).Padding(20, 20).Gap(16).Justify(ui.End)
		a.queuedMessages(c)
		a.actionError(c)
		a.composer(c, thread)
	})
}

// timelineItems leaves out the items the web timeline skips (session-logic.ts).
func timelineItems(projected []t3rpc.ProjectedTurnItem) []*t3rpc.TurnItem {
	items := make([]*t3rpc.TurnItem, 0, len(projected))
	for i := range projected {
		item := &projected[i].Item
		if item.Type == t3rpc.TurnItemTypeCheckpoint {
			continue
		}
		if isWorkspacePreparation(item) && item.DeferredWork == nil {
			continue
		}
		items = append(items, item)
	}
	return items
}

func isWorkspacePreparation(item *t3rpc.TurnItem) bool {
	switch item.Type {
	case t3rpc.TurnItemTypeCommandExecution:
		return item.CommandExecution.Input == workspacePreparationInput
	case t3rpc.TurnItemTypeError:
		code := item.Error.Failure.Code
		return item.Status == "cancelled" && code != nil && *code == workspacePreparationFailureCode
	}
	return false
}

func (a *App) resetOnThreadSwitch() {
	id := a.session.SelectedThreadID()
	if id == a.listThreadID {
		return
	}
	a.listThreadID = id
	a.list = ui.ListState{}
	a.reasoningOpen = map[string]*bool{}
	a.showAllQueued = false
}

func (a *App) queuedMessages(c *ui.Context) {
	queued := a.session.QueuedMessages()
	if len(queued) == 0 {
		return
	}
	t := c.Theme()
	ui.Column(c).Padding(10, 20).BorderWidth(1, 0, 0, 0).BorderColor(t.Border).Children(func() {
		centered(c, func() {
			ui.Column(c).Gap(4).Children(func() {
				ui.Text(c, fmt.Sprintf("%d queued", len(queued))).FontSize(t.FontSize - 1).TextColor(t.TextMuted)
				shown := queued
				if !a.showAllQueued {
					shown = queued[:min(len(queued), queueVisibleRows)]
				}
				for _, q := range shown {
					ui.Text(c, q.Text).SingleLine()
				}
				if len(queued) > queueVisibleRows {
					label := fmt.Sprintf("Show all %d queued", len(queued))
					if a.showAllQueued {
						label = "Show fewer"
					}
					toggle := ui.ButtonBase(c).AlignSelf(ui.Start).Children(func() {
						ui.Text(c, label).FontSize(t.FontSize - 1).TextColor(t.TextMuted)
					})
					if toggle.Clicked() {
						a.showAllQueued = !a.showAllQueued
					}
				}
			})
		})
	})
}

func (a *App) actionError(c *ui.Context) {
	err := a.session.ActionError()
	if err == nil {
		return
	}
	t := c.Theme()
	ui.Column(c).Padding(10, 20, 0, 20).Children(func() {
		centered(c, func() {
			ui.Text(c, errorText(err)).FontSize(t.FontSize - 1).TextColor(t.Danger).Selectable()
		})
	})
}

// errorText prefers the server's own message to the full RPC failure.
func errorText(err error) string {
	var rpcErr *t3rpc.RPCError
	if errors.As(err, &rpcErr) && rpcErr.Message() != "" {
		return rpcErr.Message()
	}
	return err.Error()
}

func (a *App) composer(c *ui.Context, thread *state.ThreadState) {
	ui.Column(c).Padding(10, 20, 16, 20).Children(func() {
		centered(c, func() {
			ui.Row(c).Gap(8).AlignItems(ui.End).Children(func() {
				// A styled TextArea has a minimum height that Lines does not lift; MinHeight(0) lets it start at one line.
				ui.TextArea(c.Key(a.listThreadID), a.draft(a.listThreadID)).Lines(1, 8).MinHeight(0).Label("Message").
					Grow(1).OnTextKey(a.composerKey)
				if thread.IsRunning() && ui.Button(c, "Stop").Clicked() {
					a.session.Stop()
				}
			})
		})
	})
}

// composerKey sends on Enter, queues behind a running turn on Cmd+Enter, and leaves
// Shift+Enter to break the line. An input method keeps Enter while it composes.
func (a *App) composerKey(k ui.TextKey) bool {
	if k.Key != ui.KeyEnter || (k.Mods != 0 && k.Mods != ui.Cmd) {
		return false
	}
	text := strings.TrimSpace(k.Text())
	if text != "" && a.session.Send(text, k.Mods == ui.Cmd) {
		k.SetText("")
	}
	return true
}

func (a *App) draft(threadID string) *string {
	d, ok := a.drafts[threadID]
	if !ok {
		d = new(string)
		a.drafts[threadID] = d
	}
	return d
}

func centered(c *ui.Context, fn func()) {
	ui.Column(c).FillWidth().MaxWidth(contentWidth).Margin(0, ui.Auto).Children(fn)
}
