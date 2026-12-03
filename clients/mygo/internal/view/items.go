package view

import (
	"fmt"
	"slices"
	"strings"

	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/markdown"

	"obelisk/clients/mygo/internal/state"
	"obelisk/clients/mygo/internal/t3rpc"
)

var chevron = ui.MustParseSVG([]byte(`<svg viewBox="0 0 16 16"><path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`))

var warningIcon = ui.MustParseSVG([]byte(`<svg viewBox="0 0 16 16"><path d="M8 2.5 14 13H2L8 2.5Z M8 6.5v3 M8 11.2v.1" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`))

var defaultApprovalOptions = []t3rpc.ProviderApprovalOption{
	{Decision: "cancel", Label: "Cancel"},
	{Decision: "decline", Label: "Decline"},
	{Decision: "acceptForSession", Label: "Always allow this session"},
	{Decision: "accept", Label: "Approve"},
}

// Web titles for a pending approval without a prompt (TimelinePendingApprovalRow.tsx).
var approvalKindTitles = map[string]string{
	"command":         "Command approval",
	"file-change":     "File change approval",
	"file-read":       "File read approval",
	"permission":      "App permission approval",
	"mcp-elicitation": "App access approval",
}

func (a *App) item(c *ui.Context, item t3rpc.TurnItem) {
	muted := c.Theme().TextMuted
	switch item.Type {
	case t3rpc.TurnItemTypeUserMessage:
		userMessage(c, item.UserMessage.Text)
	case t3rpc.TurnItemTypeAssistantMessage:
		markdownBody(c, item.AssistantMessage.Text, item.AssistantMessage.Streaming)
	case t3rpc.TurnItemTypeReasoning:
		a.reasoning(c, item)
	case t3rpc.TurnItemTypeProposedPlan:
		proposedPlan(c, item)
	case t3rpc.TurnItemTypeError:
		ui.Text(c, item.Error.Failure.Message).TextColor(c.Theme().Danger).Selectable()
	case t3rpc.TurnItemTypeSystemNotice:
		ui.Text(c, item.SystemNotice.Message).TextColor(muted).Selectable()
	case t3rpc.TurnItemTypeApprovalRequest:
		if pending, ok := a.pendingApproval(item.ApprovalRequest.RequestID); ok {
			a.approvalCard(c, item.ApprovalRequest, pending)
		} else {
			summaryRow(c, itemTitle(item), statusWord(item.Status), muted)
		}
	case t3rpc.TurnItemTypeTodoList:
		summaryRow(c, todoSummary(item.TodoList.Steps), "", muted)
	case t3rpc.TurnItemTypeCommandExecution,
		t3rpc.TurnItemTypeFileChange,
		t3rpc.TurnItemTypeFileSearch,
		t3rpc.TurnItemTypeWebSearch,
		t3rpc.TurnItemTypeDynamicTool,
		t3rpc.TurnItemTypeSubagent:
		summaryRow(c, itemTitle(item), statusWord(item.Status), muted)
	case t3rpc.TurnItemTypeUserInputRequest,
		t3rpc.TurnItemTypeSecretRequest,
		t3rpc.TurnItemTypeLinkRequest,
		t3rpc.TurnItemTypeFeedbackRequest:
		webOnlyRequest(c, item)
	default:
		summaryRow(c, itemTitle(item), "", muted)
	}
}

func userMessage(c *ui.Context, text string) {
	ui.Row(c).Children(func() {
		ui.Spacer(c)
		ui.Box(c).Padding(8, 12).Radius(14).Background(c.Theme().Surface).MaxWidthPercent(80).Children(func() {
			markdown.View(c, text, nil)
		})
	})
}

// markdownBody keeps Stream and View in the same place so a finished reply carries on revealing.
func markdownBody(c *ui.Context, text string, streaming bool) ui.Element {
	if streaming {
		return markdown.Stream(c, text, nil)
	}
	return markdown.View(c, text, nil)
}

// reasoning opens without a height animation: the text must be laid out in the frame
// of the click, or the list following its end scrolls the row away (HoldPlace).
func (a *App) reasoning(c *ui.Context, item t3rpc.TurnItem) {
	open, ok := a.reasoningOpen[item.ID]
	if !ok {
		open = new(bool)
		a.reasoningOpen[item.ID] = open
	}
	label := "Thought"
	if item.Reasoning.Streaming {
		label = "Thinking"
	}
	muted := c.Theme().TextMuted
	parts := ui.CollapsibleBase(c, open)
	parts.Trigger.AlignSelf(ui.Start).AlignItems(ui.Center).Gap(4).Children(func() {
		ui.Icon(c, chevron).TextColor(muted).Rotate(90 * parts.Progress())
		ui.Text(c, label).TextColor(muted)
	})
	if parts.Trigger.Changed() && *open {
		a.list.HoldPlace()
	}
	if *open {
		ui.Text(c, item.Reasoning.Text).TextColor(muted).Selectable().Padding(4, 0, 0, 20)
	}
}

func proposedPlan(c *ui.Context, item t3rpc.TurnItem) {
	t := c.Theme()
	ui.Column(c).Gap(8).Padding(12, 16).Radius(t.Radius).BorderWidth(1).BorderColor(t.Border).Children(func() {
		ui.Text(c, "Plan").Bold()
		markdownBody(c, item.ProposedPlan.Markdown, item.ProposedPlan.Streaming)
	})
}

func (a *App) pendingApproval(requestID string) (state.PendingApproval, bool) {
	for _, p := range a.session.PendingApprovals() {
		if p.RequestID == requestID {
			return p, true
		}
	}
	return state.PendingApproval{}, false
}

func (a *App) approvalCard(c *ui.Context, req *t3rpc.ApprovalRequestItem, pending state.PendingApproval) {
	t := c.Theme()
	text := req.Prompt
	if text == "" {
		text = approvalTitle(req.RequestKind)
	}
	// A request the provider can no longer take an answer for (not_resumable) stays visible but inert,
	// as does one answered until the server replies.
	disabled := pending.ResponseCapability == "not_resumable" || a.session.IsApprovalResponding(pending.RequestID)
	direct, more := splitApprovalOptions(approvalOptions(pending.Options))
	respond := func(option t3rpc.ProviderApprovalOption) {
		a.session.RespondApproval(pending.RequestID, option.Decision)
	}
	ui.Column(c).Gap(4).Padding(12, 16).Radius(t.Radius).BorderWidth(1).BorderColor(t.Warning).Children(func() {
		ui.Text(c, text).Selectable()
		for _, detail := range []string{req.AppName, req.Reason} {
			if detail != "" {
				ui.Text(c, detail).TextColor(t.TextMuted).Selectable()
			}
		}
		ui.Row(c).Gap(8).Padding(8, 0, 0, 0).Justify(ui.End).Wrap().Children(func() {
			for _, option := range direct {
				if approvalButton(c, option).Disabled(disabled).Clicked() {
					respond(option)
				}
			}
			if len(more) > 0 {
				moreApprovalOptions(c, more, disabled, respond)
			}
		})
	})
}

// splitApprovalOptions keeps Decline and Approve as buttons and the other answers for a menu,
// in their order (ComposerPendingApprovalActions.tsx).
func splitApprovalOptions(options []t3rpc.ProviderApprovalOption) (direct, more []t3rpc.ProviderApprovalOption) {
	for _, option := range options {
		if option.Decision == "decline" || option.Decision == "accept" {
			direct = append(direct, option)
		} else {
			more = append(more, option)
		}
	}
	return direct, more
}

func approvalButton(c *ui.Context, option t3rpc.ProviderApprovalOption) ui.Element {
	button := ui.Button
	if option.Decision == "accept" {
		button = ui.PrimaryButton
	}
	if option.Warning == "" {
		return button(c, option.Label)
	}
	return button(c, "").Label(option.Label).Tooltip(option.Warning).Children(func() {
		ui.Row(c).Gap(4).AlignItems(ui.Center).Children(func() {
			ui.Icon(c, warningIcon).TextColor(c.Theme().Warning)
			ui.Text(c, option.Label)
		})
	})
}

// moreApprovalOptions draws its menu in the window: the system's menus take no warning icon.
func moreApprovalOptions(c *ui.Context, options []t3rpc.ProviderApprovalOption, disabled bool, respond func(t3rpc.ProviderApprovalOption)) {
	// Disabled goes first, so the menu button does not open in the frame the card turns inert.
	ui.Button(c, "More").Disabled(disabled).PopoverMenuButton(func(m *ui.Menu) {
		for _, option := range options {
			item := m.Item(option.Label).ID(option.Decision).Disabled(disabled)
			if option.Warning != "" {
				item.Tooltip(option.Warning).Content(func(x ui.MenuItemContent) {
					iconColor := x.Context.Theme().Warning
					if x.Highlighted {
						iconColor = x.Text
					}
					ui.Row(x.Context).Gap(6).AlignItems(ui.Center).Children(func() {
						ui.Icon(x.Context, warningIcon).TextColor(iconColor)
						ui.Text(x.Context, option.Label)
					})
				})
			}
			if item.Chosen() {
				respond(option)
			}
		}
	}, ui.PopoverMenuButtonOptions{At: ui.AnchorTopEnd, Self: ui.AnchorBottomEnd})
}

// approvalOptions falls back to the web's default answers (ComposerPendingApprovalActions.tsx).
func approvalOptions(options []t3rpc.ProviderApprovalOption) []t3rpc.ProviderApprovalOption {
	if len(options) > 0 {
		return options
	}
	return defaultApprovalOptions
}

func approvalTitle(kind string) string {
	if title, ok := approvalKindTitles[kind]; ok {
		return title
	}
	return "Approval requested"
}

func webOnlyRequest(c *ui.Context, item t3rpc.TurnItem) {
	t := c.Theme()
	status := statusWord(item.Status)
	if awaitsUser(item.Status) {
		status = "Respond on web"
	}
	ui.Column(c).Gap(2).Children(func() {
		summaryRow(c, itemTitle(item), status, t.Text)
		for _, detail := range []string{item.RequestRef.Reason, item.RequestRef.URL} {
			if detail != "" {
				ui.Text(c, detail).FontSize(t.FontSize - 1).TextColor(t.TextMuted).Selectable()
			}
		}
	})
}

func awaitsUser(status string) bool {
	return status == "pending" || status == "waiting"
}

func summaryRow(c *ui.Context, title, status string, titleColor ui.Color) {
	t := c.Theme()
	ui.Row(c).Gap(8).AlignItems(ui.Center).Children(func() {
		ui.Text(c, title).TextColor(titleColor).SingleLine()
		if status != "" {
			color := t.TextMuted
			if status == "Failed" {
				color = t.Danger
			}
			ui.Text(c, status).FontSize(t.FontSize - 1).TextColor(color).SingleLine().Shrink(0)
		}
	})
}

func todoSummary(steps []t3rpc.PlanStep) string {
	done := 0
	for _, step := range steps {
		if step.Status == "completed" {
			done++
		}
	}
	summary := fmt.Sprintf("Tasks %d/%d", done, len(steps))
	if current, ok := firstStep(steps, "running"); ok {
		return summary + " · " + current
	}
	if current, ok := firstStep(steps, "pending"); ok {
		return summary + " · " + current
	}
	return summary
}

func firstStep(steps []t3rpc.PlanStep, status string) (string, bool) {
	i := slices.IndexFunc(steps, func(step t3rpc.PlanStep) bool { return step.Status == status })
	if i < 0 {
		return "", false
	}
	return steps[i].Text, true
}

func itemTitle(item t3rpc.TurnItem) string {
	if item.Title != nil && *item.Title != "" {
		return *item.Title
	}
	switch item.Type {
	case t3rpc.TurnItemTypeApprovalRequest:
		return "Approval requested"
	case t3rpc.TurnItemTypeCommandExecution:
		return "Command"
	case t3rpc.TurnItemTypeDynamicTool:
		return "Tool"
	case t3rpc.TurnItemTypeUserInputRequest:
		return "Input requested"
	case t3rpc.TurnItemTypeSecretRequest:
		if item.RequestRef.Label != "" {
			return item.RequestRef.Label
		}
		return "Secret"
	case t3rpc.TurnItemTypeLinkRequest:
		return "Link"
	case t3rpc.TurnItemTypeFeedbackRequest:
		return "Feedback for the T3 team"
	case t3rpc.TurnItemTypeRunInterruptResult:
		return item.InterruptResult.Message
	}
	words := strings.ReplaceAll(item.Type, "_", " ")
	if words == "" {
		return "Item"
	}
	return strings.ToUpper(words[:1]) + words[1:]
}

func statusWord(status string) string {
	switch status {
	case "pending", "waiting":
		return "Waiting"
	case "running":
		return "Running"
	case "failed":
		return "Failed"
	case "cancelled":
		return "Cancelled"
	case "interrupted":
		return "Interrupted"
	default:
		return ""
	}
}
