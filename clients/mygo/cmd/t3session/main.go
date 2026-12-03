package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"obelisk/clients/mygo/internal/creds"
	"obelisk/clients/mygo/internal/session"
	"obelisk/clients/mygo/internal/state"
	"obelisk/clients/mygo/internal/t3rpc"
)

// observingConn wraps a real t3rpc.Client so the CLI can verify exact afterSequence values.
type observingConn struct {
	client       *t3rpc.Client
	mu           *sync.Mutex
	shellInputs  *[]t3rpc.SubscribeShellInput
	threadInputs *[]t3rpc.SubscribeThreadInput
}

func (c observingConn) SubscribeServerConfig(ctx context.Context) (session.Stream[t3rpc.ServerConfigStreamEvent], error) {
	return c.client.SubscribeServerConfig(ctx)
}

func (c observingConn) SubscribeShell(ctx context.Context, input t3rpc.SubscribeShellInput) (session.Stream[t3rpc.ShellStreamItem], error) {
	c.mu.Lock()
	*c.shellInputs = append(*c.shellInputs, input)
	c.mu.Unlock()
	return c.client.SubscribeShell(ctx, input)
}

func (c observingConn) SubscribeThread(ctx context.Context, input t3rpc.SubscribeThreadInput) (session.Stream[t3rpc.ThreadStreamItem], error) {
	c.mu.Lock()
	*c.threadInputs = append(*c.threadInputs, input)
	c.mu.Unlock()
	return c.client.SubscribeThread(ctx, input)
}

func (c observingConn) DispatchCommand(ctx context.Context, command any) (t3rpc.DispatchCommandResult, error) {
	return c.client.DispatchCommand(ctx, command)
}

func (c observingConn) EnsureScratchProject(ctx context.Context) (t3rpc.EnsureScratchProjectResult, error) {
	return c.client.EnsureScratchProject(ctx)
}

func (c observingConn) Done() <-chan struct{} { return c.client.Done() }
func (c observingConn) Err() error            { return c.client.Err() }
func (c observingConn) Close() error          { return c.client.Close() }

type cliUI struct {
	queue chan func()
}

func newCLIUI() *cliUI {
	return &cliUI{queue: make(chan func(), 512)}
}

func (u *cliUI) Post(fn func()) {
	u.queue <- fn
}

func (u *cliUI) drain() {
	for {
		select {
		case fn := <-u.queue:
			fn()
		default:
			return
		}
	}
}

func (u *cliUI) waitUntil(ctx context.Context, desc string, cond func() bool) error {
	for {
		u.drain()
		if cond() {
			return nil
		}
		select {
		case fn := <-u.queue:
			fn()
		case <-ctx.Done():
			return fmt.Errorf("timed out waiting for %s: %w", desc, ctx.Err())
		}
	}
}

func main() {
	var (
		mode         = flag.String("mode", "full", "Mode: full (pair + actions + deleted-thread check + optional reconnect) or resume (reload cred file without pairing)")
		pairingURL   = flag.String("pairing-url", "", "Pairing URL from `t3 pair` (defaults to T3_PAIRING_URL)")
		threadIDFlag = flag.String("thread-id", "", "Existing thread ID to subscribe to in resume mode")
		providerID   = flag.String("provider", "devReplay", "Provider instanceId")
		approvalMod  = flag.String("approval-model", "approval", "Replay model for approval scenario")
		streamMod    = flag.String("stream-model", "bench-stream", "Replay model for steer/queue/stop scenario")
		waitRestart  = flag.Bool("wait-reconnect", false, "After scenarios, wait for server restart and verify reconnect + afterSequence resume")
		timeout      = flag.Duration("timeout", 90*time.Second, "Overall timeout")
	)
	flag.Parse()

	ctx, cancel := context.WithTimeout(context.Background(), *timeout)
	defer cancel()

	var (
		obsMu        sync.Mutex
		shellInputs  []t3rpc.SubscribeShellInput
		threadInputs []t3rpc.SubscribeThreadInput
		dialCount    atomic.Int32
	)

	ui := newCLIUI()
	sess := session.New(session.Options{
		Store: creds.NewDefaultStore(),
		Post:  ui.Post,
		Dial: func(dialCtx context.Context, auth t3rpc.AuthConfig) (session.Conn, error) {
			dialCount.Add(1)
			client, err := t3rpc.Dial(dialCtx, auth, t3rpc.ClientOptions{
				PingInterval: 2 * time.Second,
				PingTimeout:  6 * time.Second,
			})
			if err != nil {
				return nil, err
			}
			return observingConn{
				client:       client,
				mu:           &obsMu,
				shellInputs:  &shellInputs,
				threadInputs: &threadInputs,
			}, nil
		},
	})
	defer sess.Close()

	switch *mode {
	case "resume":
		runResume(ctx, ui, sess, *threadIDFlag)
	case "full":
		pairRaw := strings.TrimSpace(*pairingURL)
		if pairRaw == "" {
			pairRaw = strings.TrimSpace(os.Getenv("T3_PAIRING_URL"))
		}
		if pairRaw == "" {
			log.Fatal("missing -pairing-url / T3_PAIRING_URL in full mode")
		}
		runFull(ctx, ui, sess, pairRaw, *providerID, *approvalMod, *streamMod, *waitRestart, &obsMu, &shellInputs, &threadInputs, &dialCount)
	default:
		log.Fatalf("unknown -mode %q", *mode)
	}
}

func runFull(
	ctx context.Context,
	ui *cliUI,
	sess *session.Session,
	pairRaw, providerID, approvalMod, streamMod string,
	waitRestart bool,
	obsMu *sync.Mutex,
	shellInputs *[]t3rpc.SubscribeShellInput,
	threadInputs *[]t3rpc.SubscribeThreadInput,
	dialCount *atomic.Int32,
) {
	sess.Start()
	if err := ui.waitUntil(ctx, "initial unpaired status", func() bool {
		return sess.Status() == session.StatusUnpaired
	}); err != nil {
		log.Fatal(err)
	}
	fmt.Printf("1. Session started unpaired; pairing via DPoP (credFile=%s)...\n", os.Getenv(creds.EnvCredFile))
	sess.Pair(pairRaw)

	if err := ui.waitUntil(ctx, "connected + provider ready + shell loaded", func() bool {
		if sess.PairError() != nil {
			log.Fatalf("Pair failed: %v", sess.PairError())
		}
		if sess.ActionError() != nil {
			log.Fatalf("Pair saved no credentials: %v", sess.ActionError())
		}
		if sess.Status() != session.StatusConnected || len(sess.Sidebar()) == 0 {
			return false
		}
		for _, p := range sess.SelectableProviders() {
			if p.InstanceID == providerID {
				return true
			}
		}
		return false
	}); err != nil {
		log.Fatal(err)
	}
	fmt.Printf("   connected: baseURL=%s renewable=%v expiresAt=%s projects=%d selectableProviders=%d\n",
		sess.BaseURL(),
		sess.TokenRenewable(),
		sess.TokenExpiresAt().Format(time.RFC3339),
		len(sess.Sidebar()),
		len(sess.SelectableProviders()),
	)

	projectID := sess.Sidebar()[0].ID

	// Step A: Approval scenario.
	fmt.Printf("2. Creating approval thread (%s/%s) in project %s...\n", providerID, approvalMod, projectID)
	approvalThreadID := sess.CreateThread(projectID, providerID, approvalMod)
	if err := ui.waitUntil(ctx, "approval thread loaded", func() bool {
		if sess.ActionError() != nil {
			log.Fatalf("CreateThread(approval) failed: %v", sess.ActionError())
		}
		return sess.SelectedThreadID() == approvalThreadID && sess.Thread().Loaded
	}); err != nil {
		log.Fatal(err)
	}

	fmt.Printf("   sending message on %s (idle -> auto)...\n", approvalThreadID)
	sess.Send("Run approval scenario", false)
	if err := ui.waitUntil(ctx, "pending approval", func() bool {
		if sess.ActionError() != nil {
			log.Fatalf("Send(approval) failed: %v", sess.ActionError())
		}
		return len(sess.PendingApprovals()) > 0
	}); err != nil {
		log.Fatal(err)
	}
	req := sess.PendingApprovals()[0]
	fmt.Printf("   pending approval: id=%s kind=%s cap=%s options=%d -> RespondApproval(accept)\n",
		req.RequestID, req.RequestKind, req.ResponseCapability, len(req.Options))
	sess.RespondApproval(req.RequestID, "accept")

	if err := ui.waitUntil(ctx, "approval run settled", func() bool {
		if sess.ActionError() != nil {
			log.Fatalf("RespondApproval failed: %v", sess.ActionError())
		}
		return len(sess.PendingApprovals()) == 0 && len(sess.Thread().Runs) > 0 && !sess.Thread().IsRunning()
	}); err != nil {
		log.Fatal(err)
	}
	fmt.Printf("   approval turn settled: runs=%d visibleItems=%d seq=%d\n",
		len(sess.Thread().Runs), len(sess.Thread().VisibleItems), sess.Thread().Sequence)

	// Step B: Stream scenario -> queue (Cmd), steer (Enter), and thread.stop.
	fmt.Printf("3. Creating stream thread (%s/%s) for queue + steer + stop...\n", providerID, streamMod)
	streamThreadID := sess.CreateThread(projectID, providerID, streamMod)
	if err := ui.waitUntil(ctx, "stream thread loaded", func() bool {
		if sess.ActionError() != nil {
			log.Fatalf("CreateThread(stream) failed: %v", sess.ActionError())
		}
		return sess.SelectedThreadID() == streamThreadID && sess.Thread().Loaded
	}); err != nil {
		log.Fatal(err)
	}

	fmt.Printf("   sending initial long-running turn on %s...\n", streamThreadID)
	sess.Send("Start long stream for steer, queue, and stop test", false)
	if err := ui.waitUntil(ctx, "stream run running", func() bool {
		if sess.ActionError() != nil {
			log.Fatalf("Send(stream) failed: %v", sess.ActionError())
		}
		return sess.Thread().Phase() == state.ThreadPhaseRunning
	}); err != nil {
		log.Fatal(err)
	}
	fmt.Printf("   stream active: phase=%s canSteer=%v\n", sess.Thread().Phase(), sess.Thread().CanSteer())

	fmt.Println("   dispatching queued follow-up (cmd=true -> queue_after_active)...")
	sess.Send("Queued follow-up message", true)
	if err := ui.waitUntil(ctx, "queued message visible in QueuedMessages()", func() bool {
		if sess.ActionError() != nil {
			log.Fatalf("Send(queue) failed: %v", sess.ActionError())
		}
		return len(sess.QueuedMessages()) > 0
	}); err != nil {
		log.Fatal(err)
	}
	fmt.Printf("   queued follow-up confirmed: count=%d text=%q\n",
		len(sess.QueuedMessages()), sess.QueuedMessages()[0].Text)

	fmt.Printf("   dispatching running Enter follow-up (cmd=false, canSteer=%v)...\n", sess.Thread().CanSteer())
	prevMsgs := len(sess.Thread().Messages)
	sess.Send("Steer follow-up message", false)
	if err := ui.waitUntil(ctx, "steer/follow-up message recorded", func() bool {
		if sess.ActionError() != nil {
			log.Fatalf("Send(steer) failed: %v", sess.ActionError())
		}
		return len(sess.Thread().Messages) > prevMsgs
	}); err != nil {
		log.Fatal(err)
	}
	fmt.Printf("   running Enter follow-up accepted: messages=%d runs=%d\n",
		len(sess.Thread().Messages), len(sess.Thread().Runs))

	fmt.Println("   dispatching Stop() (thread.stop)...")
	sess.Stop()
	if err := ui.waitUntil(ctx, "thread stopped", func() bool {
		if sess.ActionError() != nil {
			log.Fatalf("Stop() failed: %v", sess.ActionError())
		}
		return !sess.Thread().IsRunning()
	}); err != nil {
		log.Fatal(err)
	}
	fmt.Printf("   stop settled: phase=%s runs=%d visibleItems=%d seq=%d\n",
		sess.Thread().Phase(), len(sess.Thread().Runs), len(sess.Thread().VisibleItems), sess.Thread().Sequence)

	// Step C: Delete a selected thread from a second connection and verify main connection stays up.
	fmt.Println("4. Deleting selected thread from a second connection (verify connection stays up)...")
	deleteThreadID := sess.CreateThread(projectID, providerID, approvalMod)
	if err := ui.waitUntil(ctx, "delete-target thread loaded", func() bool {
		if sess.ActionError() != nil {
			log.Fatalf("CreateThread(delete-target) failed: %v", sess.ActionError())
		}
		return sess.SelectedThreadID() == deleteThreadID && sess.Thread().Loaded
	}); err != nil {
		log.Fatal(err)
	}
	dialsBeforeDelete := dialCount.Load()
	if err := deleteThreadViaSecondClient(ctx, deleteThreadID); err != nil {
		log.Fatalf("deleteThreadViaSecondClient failed: %v", err)
	}
	if err := ui.waitUntil(ctx, "deleted thread observed on thread or shell stream", func() bool {
		if sess.Thread().Thread.DeletedAt != nil {
			return true
		}
		for _, g := range sess.Sidebar() {
			for _, th := range g.Threads {
				if th.ID == deleteThreadID {
					return false
				}
			}
		}
		return true
	}); err != nil {
		log.Fatal(err)
	}
	// Also force a fresh subscribe to the deleted thread so server returns ProjectionStoreThreadNotFoundError,
	// and observe for 1.6s that the main connection stays connected with zero extra dials.
	sess.SelectThread(streamThreadID)
	if err := ui.waitUntil(ctx, "switched back to stream thread", func() bool {
		return sess.SelectedThreadID() == streamThreadID && sess.Thread().Loaded
	}); err != nil {
		log.Fatal(err)
	}
	sess.SelectThread(deleteThreadID)
	obsMu.Lock()
	subsBeforeWait := len(*threadInputs)
	obsMu.Unlock()
	checkDeadline := time.NewTimer(1600 * time.Millisecond)
	defer checkDeadline.Stop()
	for {
		ui.drain()
		if sess.Status() != session.StatusConnected {
			log.Fatalf("connection dropped after subscribing to deleted thread: status=%s err=%v", sess.Status(), sess.LastError())
		}
		select {
		case fn := <-ui.queue:
			fn()
		case <-checkDeadline.C:
			goto deletedChecked
		}
	}
deletedChecked:
	obsMu.Lock()
	subsAfterWait := len(*threadInputs)
	obsMu.Unlock()
	if dialCount.Load() != dialsBeforeDelete {
		log.Fatalf("connection re-dialed after deleted thread: before=%d after=%d", dialsBeforeDelete, dialCount.Load())
	}
	fmt.Printf("   deleted thread handled cleanly: status=%s dials=%d (unchanged) threadSubAttempts=%d\n",
		sess.Status(), dialCount.Load(), subsAfterWait-subsBeforeWait)

	// Switch back to streamThreadID for the reconnect + afterSequence check.
	sess.SelectThread(streamThreadID)
	if err := ui.waitUntil(ctx, "stream thread re-selected", func() bool {
		return sess.SelectedThreadID() == streamThreadID && sess.Thread().Loaded
	}); err != nil {
		log.Fatal(err)
	}

	if waitRestart {
		shellSeqBefore := sess.Shell().Sequence
		threadSeqBefore := sess.Thread().Sequence
		obsMu.Lock()
		shellSubCountBefore := len(*shellInputs)
		threadSubCountBefore := len(*threadInputs)
		obsMu.Unlock()

		fmt.Printf("READY_FOR_RESTART threadId=%s shellSeq=%d threadSeq=%d\n",
			streamThreadID, shellSeqBefore, threadSeqBefore)

		if err := ui.waitUntil(ctx, "reconnecting after server stop", func() bool {
			return sess.Status() == session.StatusReconnecting
		}); err != nil {
			log.Fatal(err)
		}
		fmt.Printf("5. Disconnect detected -> status=%s\n", sess.Status())

		if err := ui.waitUntil(ctx, "reconnected after server restart", func() bool {
			if sess.Status() != session.StatusConnected {
				return false
			}
			obsMu.Lock()
			ok := len(*shellInputs) > shellSubCountBefore && len(*threadInputs) > threadSubCountBefore
			obsMu.Unlock()
			return ok
		}); err != nil {
			log.Fatal(err)
		}
		obsMu.Lock()
		lastShell := (*shellInputs)[len(*shellInputs)-1]
		lastThread := (*threadInputs)[len(*threadInputs)-1]
		obsMu.Unlock()
		fmt.Printf("   reconnected: status=%s shellAfterSeq=%v threadAfterSeq=%v (threadId=%s)\n",
			sess.Status(),
			fmtOptInt64(lastShell.AfterSequence),
			fmtOptInt64(lastThread.AfterSequence),
			lastThread.ThreadID,
		)
	}

	fmt.Printf("RESULT_THREAD_ID=%s\n", streamThreadID)
}

func deleteThreadViaSecondClient(ctx context.Context, threadID string) error {
	loaded, err := creds.NewDefaultStore().Load()
	if err != nil {
		return err
	}
	var key *t3rpc.DPoPKey
	if len(loaded.DPoPKeyJWK) > 0 {
		key, err = t3rpc.ParseDPoPKeyJWK(loaded.DPoPKeyJWK)
		if err != nil {
			return err
		}
	}
	client, err := t3rpc.Dial(ctx, t3rpc.AuthConfig{
		BaseURL:     loaded.BaseURL,
		AccessToken: loaded.AccessToken,
		DPoPKey:     key,
	}, t3rpc.ClientOptions{})
	if err != nil {
		return err
	}
	defer client.Close()

	_, err = client.DispatchCommand(ctx, struct {
		Type      string `json:"type"`
		CommandID string `json:"commandId"`
		ThreadID  string `json:"threadId"`
	}{
		Type:      "thread.delete",
		CommandID: "cmd-delete-e2e",
		ThreadID:  threadID,
	})
	return err
}

func runResume(ctx context.Context, ui *cliUI, sess *session.Session, threadID string) {
	fmt.Printf("6. Restarting session from cred file (%s) without pairing...\n", os.Getenv(creds.EnvCredFile))
	sess.Start()
	if err := ui.waitUntil(ctx, "connected from saved creds", func() bool {
		if sess.Status() == session.StatusUnpaired || sess.Status() == session.StatusAuthExpired {
			log.Fatalf("resume failed with status=%s err=%v", sess.Status(), sess.LastError())
		}
		return sess.Status() == session.StatusConnected && len(sess.Sidebar()) > 0
	}); err != nil {
		log.Fatal(err)
	}
	fmt.Printf("   resumed ok without pairing: baseURL=%s renewable=%v projects=%d\n",
		sess.BaseURL(), sess.TokenRenewable(), len(sess.Sidebar()))

	if threadID == "" && len(sess.Sidebar()[0].Threads) > 0 {
		threadID = sess.Sidebar()[0].Threads[0].ID
	}
	if threadID != "" {
		sess.SelectThread(threadID)
		if err := ui.waitUntil(ctx, "resumed thread loaded", func() bool {
			return sess.Thread().Loaded && sess.Thread().Thread.ID == threadID
		}); err != nil {
			log.Fatal(err)
		}
		fmt.Printf("   subscribed existing thread %s: runs=%d turnItems=%d visibleItems=%d seq=%d\n",
			threadID, len(sess.Thread().Runs), len(sess.Thread().TurnItems), len(sess.Thread().VisibleItems), sess.Thread().Sequence)
	}
}

func fmtOptInt64(v *int64) string {
	if v == nil {
		return "<nil>"
	}
	return fmt.Sprintf("%d", *v)
}
