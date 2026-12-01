package view

import (
	"fmt"

	"github.com/egoist/mygo/ui"

	"obelisk/clients/mygo/internal/t3rpc"
)

const (
	contentWidth     = 760
	queueVisibleRows = 3
)

func (a *App) conversation(c *ui.Context) {
	a.resetOnThreadSwitch()
	thread := a.session.Thread()
	t := c.Theme()
	ui.Column(c).Fill().Children(func() {
		if !thread.Loaded {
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
	})
}

// timelineItems leaves out the items the web timeline skips (session-logic.ts).
func timelineItems(projected []t3rpc.ProjectedTurnItem) []*t3rpc.TurnItem {
	items := make([]*t3rpc.TurnItem, 0, len(projected))
	for i := range projected {
		if projected[i].Item.Type != t3rpc.TurnItemTypeCheckpoint {
			items = append(items, &projected[i].Item)
		}
	}
	return items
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

func centered(c *ui.Context, fn func()) {
	ui.Column(c).FillWidth().MaxWidth(contentWidth).Margin(0, ui.Auto).Children(fn)
}
