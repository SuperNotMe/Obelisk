package view

import (
	"strings"

	"github.com/egoist/mygo/ui"
)

var linkIcon = ui.MustParseSVG([]byte(`<svg viewBox="0 0 16 16"><path d="M6.5 9.5a3 3 0 0 0 4.2 0l2.1-2.1a3 3 0 0 0-4.2-4.2l-.8.8M9.5 6.5a3 3 0 0 0-4.2 0L3.2 8.6a3 3 0 0 0 4.2 4.2l.8-.8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`))

type pairingForm struct {
	open bool
	link string
	// submitted is set once Pair is pressed, so an error from an earlier pairing does not show.
	submitted bool
	// pairCount is the session's count of pairings as Pair was pressed; a new one closes the window.
	pairCount uint64
}

func (a *App) openPairing() {
	a.pairing = pairingForm{open: true}
	a.newThread.open = false
}

func (a *App) pairingDialog(c *ui.Context) {
	f := &a.pairing
	ui.Modal(c, &f.open, func() {
		err := a.session.PairError()
		pairing := f.submitted && err == nil
		ui.Column(c).Gap(12).Width(440).Children(func() {
			link := ui.TextInput(c, &f.link).Label("Pairing link").Placeholder("Link from t3 pair").AutoFocus()
			if f.submitted && err != nil {
				ui.Text(c, errorText(err)).TextColor(c.Theme().Danger).Selectable()
			}
			ui.Row(c).Gap(8).Justify(ui.End).Children(func() {
				if ui.Button(c, "Cancel").Clicked() {
					f.open = false
				}
				label := "Pair"
				if pairing {
					label = "Pairing…"
				}
				pair := ui.PrimaryButton(c, label).Disabled(pairing || strings.TrimSpace(f.link) == "")
				if (pair.Clicked() || link.Submitted()) && !pairing {
					a.submitPairing()
				}
			})
		})
	})
}

func (a *App) submitPairing() {
	link := strings.TrimSpace(a.pairing.link)
	if link == "" {
		return
	}
	a.pairing.submitted = true
	a.pairing.pairCount = a.session.PairCount()
	a.session.Pair(link)
}
