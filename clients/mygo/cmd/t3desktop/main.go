package main

import (
	"log"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"

	"obelisk/clients/mygo/internal/creds"
	"obelisk/clients/mygo/internal/session"
	"obelisk/clients/mygo/internal/view"
)

func main() {
	var sess *session.Session
	mygo.App.WhenReady(func() {
		var win *mygo.Window
		sess = session.New(session.Options{
			Store: creds.NewDefaultStore(),
			// Update redraws the window after each call, so OnChange is not needed.
			Post: func(fn func()) { win.Update(fn) },
		})
		app := view.New(sess)
		win = mygo.NewWindow(mygo.WindowOptions{
			Title:   "T3 Code",
			Width:   1100,
			Height:  760,
			Content: ui.View(app.View),
		})
		// When the OS ends the session the process may exit after OnQuit, before Run returns.
		win.OnClosed(sess.Close)
		mygo.App.OnQuit(sess.Close)
		sess.Start()
	})
	err := mygo.App.Run()
	if sess != nil {
		sess.Close()
	}
	if err != nil {
		log.Fatal(err)
	}
}
