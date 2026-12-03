package session

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"obelisk/clients/mygo/internal/creds"
	"obelisk/clients/mygo/internal/t3rpc"
)

// fakeClock drives all timers deterministically without time.Sleep.
type fakeClock struct {
	mu      sync.Mutex
	now     time.Time
	timers  []*fakeTimer
	created chan time.Duration
}

func newFakeClock(start time.Time) *fakeClock {
	return &fakeClock{
		now:     start,
		created: make(chan time.Duration, 64),
	}
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) NewTimer(d time.Duration) Timer {
	c.mu.Lock()
	ft := &fakeTimer{
		clock:    c,
		deadline: c.now.Add(d),
		ch:       make(chan time.Time, 1),
	}
	if d <= 0 {
		ft.fired = true
		ft.ch <- c.now
	} else {
		c.timers = append(c.timers, ft)
	}
	c.mu.Unlock()
	select {
	case c.created <- d:
	default:
	}
	return ft
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	c.now = c.now.Add(d)
	now := c.now
	var remaining []*fakeTimer
	var toFire []*fakeTimer
	for _, ft := range c.timers {
		if ft.stopped || ft.fired {
			continue
		}
		if !ft.deadline.After(now) {
			ft.fired = true
			toFire = append(toFire, ft)
		} else {
			remaining = append(remaining, ft)
		}
	}
	c.timers = remaining
	c.mu.Unlock()

	for _, ft := range toFire {
		select {
		case ft.ch <- now:
		default:
		}
	}
}

func (c *fakeClock) ActiveTimerCount() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	n := 0
	for _, ft := range c.timers {
		if !ft.stopped && !ft.fired {
			n++
		}
	}
	return n
}

func (c *fakeClock) WaitTimer(t *testing.T) time.Duration {
	t.Helper()
	select {
	case d := <-c.created:
		return d
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for timer registration")
		return 0
	}
}

type fakeTimer struct {
	clock    *fakeClock
	deadline time.Time
	ch       chan time.Time
	stopped  bool
	fired    bool
}

func (t *fakeTimer) C() <-chan time.Time { return t.ch }

func (t *fakeTimer) Stop() bool {
	t.clock.mu.Lock()
	defer t.clock.mu.Unlock()
	wasActive := !t.stopped && !t.fired
	t.stopped = true
	return wasActive
}

type streamEntry[T any] struct {
	item T
	err  error
}

// fakeStream is an in-memory Stream[T] supporting buffered items and per-item decode errors.
type fakeStream[T any] struct {
	ch     chan streamEntry[T]
	mu     sync.Mutex
	closed bool
	err    error
	onDrop chan struct{}
}

func newFakeStream[T any]() *fakeStream[T] {
	return &fakeStream[T]{
		ch:     make(chan streamEntry[T], 128),
		onDrop: make(chan struct{}),
	}
}

func (s *fakeStream[T]) Push(items ...T) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return
	}
	for _, item := range items {
		s.ch <- streamEntry[T]{item: item}
	}
}

func (s *fakeStream[T]) PushErr(err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return
	}
	s.ch <- streamEntry[T]{err: err}
}

func (s *fakeStream[T]) Fail(err error) {
	s.mu.Lock()
	if !s.closed {
		s.closed = true
		s.err = err
		close(s.ch)
		close(s.onDrop)
	}
	s.mu.Unlock()
}

func (s *fakeStream[T]) Close() error {
	s.Fail(io.EOF)
	return nil
}

func (s *fakeStream[T]) Closed() <-chan struct{} {
	return s.onDrop
}

func (s *fakeStream[T]) terminalErr() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.err != nil {
		return s.err
	}
	return io.EOF
}

func (s *fakeStream[T]) Next(ctx context.Context) (T, error) {
	var zero T
	select {
	case entry, ok := <-s.ch:
		if !ok {
			return zero, s.terminalErr()
		}
		if entry.err != nil {
			return zero, entry.err
		}
		return entry.item, nil
	case <-ctx.Done():
		return zero, ctx.Err()
	}
}

func (s *fakeStream[T]) TryNext() (T, bool, error) {
	var zero T
	select {
	case entry, ok := <-s.ch:
		if !ok {
			return zero, false, s.terminalErr()
		}
		if entry.err != nil {
			return zero, false, entry.err
		}
		return entry.item, true, nil
	default:
		return zero, false, nil
	}
}

type threadSubCall struct {
	Input  t3rpc.SubscribeThreadInput
	Stream *fakeStream[t3rpc.ThreadStreamItem]
}

type shellSubCall struct {
	Input  t3rpc.SubscribeShellInput
	Stream *fakeStream[t3rpc.ShellStreamItem]
}

type configSubCall struct {
	Stream *fakeStream[t3rpc.ServerConfigStreamEvent]
}

type fakeConn struct {
	mu           sync.Mutex
	closed       bool
	closeErr     error
	done         chan struct{}
	configSubs   chan configSubCall
	shellSubs    chan shellSubCall
	threadSubs   chan threadSubCall
	commands     chan any
	dispatchErr  error
	blockCmd     chan struct{}
	threadSubErr func(t3rpc.SubscribeThreadInput) error
	// threadPreload fills each new thread stream before the session reads it, so the items arrive in one batch.
	threadPreload []t3rpc.ThreadStreamItem
	scratchCalls  atomic.Int32
	scratchID     string
	scratchErr    error
}

func newFakeConn() *fakeConn {
	return &fakeConn{
		done:       make(chan struct{}),
		configSubs: make(chan configSubCall, 16),
		shellSubs:  make(chan shellSubCall, 16),
		threadSubs: make(chan threadSubCall, 32),
		commands:   make(chan any, 32),
		scratchID:  "proj-scratch",
	}
}

func (c *fakeConn) SubscribeServerConfig(ctx context.Context) (Stream[t3rpc.ServerConfigStreamEvent], error) {
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	st := newFakeStream[t3rpc.ServerConfigStreamEvent]()
	context.AfterFunc(ctx, func() { _ = st.Close() })
	c.configSubs <- configSubCall{Stream: st}
	return st, nil
}

func (c *fakeConn) SubscribeShell(ctx context.Context, input t3rpc.SubscribeShellInput) (Stream[t3rpc.ShellStreamItem], error) {
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	st := newFakeStream[t3rpc.ShellStreamItem]()
	context.AfterFunc(ctx, func() { _ = st.Close() })
	c.shellSubs <- shellSubCall{Input: input, Stream: st}
	return st, nil
}

func (c *fakeConn) SubscribeThread(ctx context.Context, input t3rpc.SubscribeThreadInput) (Stream[t3rpc.ThreadStreamItem], error) {
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	c.mu.Lock()
	errFn := c.threadSubErr
	preload := c.threadPreload
	c.mu.Unlock()
	if errFn != nil {
		if err := errFn(input); err != nil {
			c.threadSubs <- threadSubCall{Input: input}
			return nil, err
		}
	}
	st := newFakeStream[t3rpc.ThreadStreamItem]()
	st.Push(preload...)
	context.AfterFunc(ctx, func() { _ = st.Close() })
	c.threadSubs <- threadSubCall{Input: input, Stream: st}
	return st, nil
}

func (c *fakeConn) DispatchCommand(ctx context.Context, command any) (t3rpc.DispatchCommandResult, error) {
	c.mu.Lock()
	block := c.blockCmd
	err := c.dispatchErr
	c.mu.Unlock()
	if block != nil {
		select {
		case <-block:
		case <-ctx.Done():
			return t3rpc.DispatchCommandResult{}, ctx.Err()
		}
	}
	if ctx.Err() != nil {
		return t3rpc.DispatchCommandResult{}, ctx.Err()
	}
	if err != nil {
		return t3rpc.DispatchCommandResult{}, err
	}
	c.commands <- command
	return t3rpc.DispatchCommandResult{Sequence: 1}, nil
}

func (c *fakeConn) EnsureScratchProject(ctx context.Context) (t3rpc.EnsureScratchProjectResult, error) {
	if ctx.Err() != nil {
		return t3rpc.EnsureScratchProjectResult{}, ctx.Err()
	}
	c.scratchCalls.Add(1)
	if c.scratchErr != nil {
		return t3rpc.EnsureScratchProjectResult{}, c.scratchErr
	}
	return t3rpc.EnsureScratchProjectResult{ProjectID: c.scratchID}, nil
}

func (c *fakeConn) Done() <-chan struct{} { return c.done }

func (c *fakeConn) Err() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.closeErr
}

func (c *fakeConn) Drop(err error) {
	c.mu.Lock()
	if !c.closed {
		c.closed = true
		c.closeErr = err
		close(c.done)
	}
	c.mu.Unlock()
}

func (c *fakeConn) Close() error {
	c.Drop(t3rpc.ErrClosed)
	return nil
}

type memStore struct {
	mu      sync.Mutex
	has     bool
	creds   creds.Credentials
	saves   int
	saveErr error
}

func (m *memStore) Load() (creds.Credentials, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.has {
		return creds.Credentials{}, creds.ErrNotFound
	}
	return m.creds, nil
}

func (m *memStore) Save(c creds.Credentials) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.saveErr != nil {
		return m.saveErr
	}
	m.has = true
	m.creds = c
	m.saves++
	return nil
}

func (m *memStore) Delete() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.has = false
	m.creds = creds.Credentials{}
	return nil
}

func (m *memStore) SetSaveErr(err error) {
	m.mu.Lock()
	m.saveErr = err
	m.mu.Unlock()
}

func (m *memStore) Snapshot() (creds.Credentials, int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.creds, m.saves
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func jsonResponse(status int, body any) *http.Response {
	data, _ := json.Marshal(body)
	return &http.Response{
		StatusCode: status,
		Header:     http.Header{"Content-Type": []string{"application/json"}},
		Body:       io.NopCloser(strings.NewReader(string(data))),
	}
}

func makeSessionToken(renewable bool, exp time.Time) string {
	claims := map[string]any{"exp": exp.UnixMilli()}
	if renewable {
		claims["rnw"] = 1
	}
	raw, _ := json.Marshal(claims)
	return base64.RawURLEncoding.EncodeToString(raw) + ".sig"
}

func makeTestCreds(t *testing.T, baseURL string, renewable bool, exp time.Time) creds.Credentials {
	t.Helper()
	key, err := t3rpc.GenerateDPoPKey()
	if err != nil {
		t.Fatalf("GenerateDPoPKey: %v", err)
	}
	jwk, err := key.MarshalJWK()
	if err != nil {
		t.Fatalf("MarshalJWK: %v", err)
	}
	return creds.Credentials{
		BaseURL:     baseURL,
		AccessToken: makeSessionToken(renewable, exp),
		ExpiresAt:   exp,
		Renewable:   renewable,
		DPoPKeyJWK:  jwk,
	}
}

func makeJSONSyntaxErr() error {
	var v any
	return json.Unmarshal([]byte(`{bad-json`), &v)
}

// uiRunner serializes all UI-thread work via an explicit channel so tests run
// Session reads/actions on the same logical UI thread as post(fn) with -race.
type uiRunner struct {
	queue      chan func()
	paused     atomic.Bool
	mu         sync.Mutex
	held       []func()
	heldNotify chan struct{}
}

func newUIRunner() *uiRunner {
	return &uiRunner{
		queue:      make(chan func(), 256),
		heldNotify: make(chan struct{}, 1),
	}
}

func (u *uiRunner) Post(fn func()) {
	if u.paused.Load() {
		u.mu.Lock()
		if u.paused.Load() {
			u.held = append(u.held, fn)
			u.mu.Unlock()
			select {
			case u.heldNotify <- struct{}{}:
			default:
			}
			return
		}
		u.mu.Unlock()
	}
	u.queue <- fn
}

func (u *uiRunner) Pause() {
	u.mu.Lock()
	u.paused.Store(true)
	u.mu.Unlock()
}

func (u *uiRunner) ResumeAndDrain() {
	u.mu.Lock()
	u.paused.Store(false)
	held := u.held
	u.held = nil
	u.mu.Unlock()
	for _, fn := range held {
		fn()
	}
	u.Drain()
}

func (u *uiRunner) WaitHeld(t *testing.T) {
	t.Helper()
	deadline := time.After(2 * time.Second)
	for {
		u.mu.Lock()
		n := len(u.held)
		u.mu.Unlock()
		if n > 0 {
			return
		}
		select {
		case <-u.heldNotify:
		case <-deadline:
			t.Fatalf("timed out waiting for paused UI post")
		}
	}
}

func (u *uiRunner) Drain() {
	for {
		select {
		case fn := <-u.queue:
			fn()
		default:
			return
		}
	}
}

func (u *uiRunner) WaitUntil(t *testing.T, check func() bool) {
	t.Helper()
	deadline := time.After(2 * time.Second)
	for {
		u.Drain()
		if check() {
			return
		}
		select {
		case fn := <-u.queue:
			fn()
		case <-deadline:
			t.Fatalf("timed out waiting for UI condition")
		}
	}
}

func waitRecvWithUI[T any](t *testing.T, ui *uiRunner, ch <-chan T, desc string) T {
	t.Helper()
	deadline := time.After(2 * time.Second)
	for {
		ui.Drain()
		select {
		case v := <-ch:
			return v
		case fn := <-ui.queue:
			fn()
		case <-deadline:
			var zero T
			t.Fatalf("timed out waiting for %s", desc)
			return zero
		}
	}
}

func waitRecv[T any](t *testing.T, ch <-chan T, desc string) T {
	t.Helper()
	select {
	case v := <-ch:
		return v
	case <-time.After(2 * time.Second):
		var zero T
		t.Fatalf("timed out waiting for %s", desc)
		return zero
	}
}

func TestNewPanicsWithoutPost(t *testing.T) {
	defer func() {
		if r := recover(); r == nil {
			t.Fatalf("expected New with nil Post to panic")
		}
	}()
	_ = New(Options{})
}

func TestSessionConnectDisconnectBackoffAndAfterSequenceResume(t *testing.T) {
	now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
	clk := newFakeClock(now)
	store := &memStore{}
	_ = store.Save(makeTestCreds(t, "http://127.0.0.1:13773", false, now.Add(time.Hour)))
	ui := newUIRunner()

	conn1 := newFakeConn()
	conn2 := newFakeConn()
	dialAttempt := 0
	dialed := make(chan int, 16)
	var seenStatuses []Status

	var sess *Session
	sess = New(Options{
		Store: store,
		Post:  ui.Post,
		Clock: clk,
		OnChange: func() {
			seenStatuses = append(seenStatuses, sess.Status())
		},
		Dial: func(ctx context.Context, auth t3rpc.AuthConfig) (Conn, error) {
			dialAttempt++
			attempt := dialAttempt
			dialed <- attempt
			switch {
			case attempt == 1:
				return conn1, nil
			case attempt >= 2 && attempt <= 7:
				return nil, errors.New("connection refused")
			default:
				return conn2, nil
			}
		},
	})
	defer sess.Close()

	sess.Start()
	if a := waitRecv(t, dialed, "initial dial"); a != 1 {
		t.Fatalf("first dial attempt = %d, want 1", a)
	}
	ui.WaitUntil(t, func() bool { return sess.Status() == StatusConnected })

	cfgSub1 := waitRecv(t, conn1.configSubs, "config sub 1")
	shellSub1 := waitRecv(t, conn1.shellSubs, "shell sub 1")
	if shellSub1.Input.AfterSequence != nil {
		t.Fatalf("initial shell subscribe unexpectedly set AfterSequence=%v", *shellSub1.Input.AfterSequence)
	}

	cfgSub1.Stream.Push(t3rpc.ServerConfigStreamEvent{
		Type: "snapshot",
		Config: &t3rpc.ServerConfig{
			Cwd: "/repo",
			Providers: []t3rpc.ServerProvider{{
				InstanceID: "devReplay",
				Driver:     "acpRegistry",
				Enabled:    true,
				Installed:  true,
				Status:     "ready",
				Models:     []t3rpc.ServerProviderModel{{Slug: "approval", Name: "Approval"}},
			}},
		},
	})
	shellSub1.Stream.Push(t3rpc.ShellStreamItem{
		Kind: "snapshot",
		Snapshot: &t3rpc.ShellSnapshot{
			SnapshotSequence: 10,
			Projects:         []t3rpc.ProjectShell{{ID: "p1", Title: "Proj", WorkspaceRoot: "/repo"}},
			Threads:          []t3rpc.ThreadShell{{ID: "th-1", ProjectID: "p1", Title: "Hello", Status: "idle"}},
		},
	})
	ui.WaitUntil(t, func() bool {
		return len(sess.Sidebar()) == 1 && len(sess.SelectableProviders()) == 1
	})

	sess.SelectThread("th-1")
	thSub1 := waitRecv(t, conn1.threadSubs, "thread sub 1")
	if thSub1.Input.ThreadID != "th-1" || thSub1.Input.AfterSequence != nil {
		t.Fatalf("unexpected initial thread subscribe input: %+v", thSub1.Input)
	}
	thSub1.Stream.Push(
		t3rpc.ThreadStreamItem{
			Kind:             "snapshot",
			SnapshotSequence: 20,
			Projection: &t3rpc.ThreadProjection{
				Thread:           t3rpc.ThreadSummary{ID: "th-1", ProjectID: "p1", Title: "Hello"},
				VisibleTurnItems: []t3rpc.ProjectedTurnItem{},
			},
		},
		t3rpc.ThreadStreamItem{
			Kind:     "event",
			Sequence: 21,
			Event: &t3rpc.ThreadDomainEvent{
				ThreadID: "th-1",
				Type:     "turn-item.updated",
				Payload:  json.RawMessage(`{"id":"ti-1","type":"user_message","ordinal":1,"status":"completed","messageId":"m1","inputIntent":"turn_start","text":"hi"}`),
			},
		},
	)
	ui.WaitUntil(t, func() bool { return sess.Thread().Sequence == 21 })

	// Reset recorded statuses before disconnect to assert retry stays Reconnecting without flickering to Connecting.
	seenStatuses = nil
	conn1.Drop(errors.New("socket reset"))

	wantDelays := []time.Duration{
		500 * time.Millisecond,
		1 * time.Second,
		2 * time.Second,
		4 * time.Second,
		8 * time.Second,
		15 * time.Second,
		15 * time.Second,
	}
	for i, want := range wantDelays {
		gotDelay := clk.WaitTimer(t)
		if gotDelay != want {
			t.Fatalf("backoff[%d] = %v, want %v", i, gotDelay, want)
		}
		ui.WaitUntil(t, func() bool {
			return sess.Status() == StatusReconnecting && sess.NextRetryAt().Equal(clk.Now().Add(want))
		})
		clk.Advance(want)
		waitRecv(t, dialed, "reconnect dial")
	}

	ui.WaitUntil(t, func() bool { return sess.Status() == StatusConnected })
	for _, st := range seenStatuses {
		if st == StatusConnecting {
			t.Fatalf("retry loop flickered to StatusConnecting: %v", seenStatuses)
		}
	}

	_ = waitRecv(t, conn2.configSubs, "config sub 2")
	shellSub2 := waitRecv(t, conn2.shellSubs, "shell sub 2")
	if shellSub2.Input.AfterSequence == nil || *shellSub2.Input.AfterSequence != 10 {
		t.Fatalf("reconnect shell AfterSequence = %v, want 10", shellSub2.Input.AfterSequence)
	}
	thSub2 := waitRecv(t, conn2.threadSubs, "thread sub 2")
	if thSub2.Input.ThreadID != "th-1" || thSub2.Input.AfterSequence == nil || *thSub2.Input.AfterSequence != 21 {
		t.Fatalf("reconnect thread input = %+v, want th-1 afterSequence=21", thSub2.Input)
	}
}

func TestSessionSelectThreadCancelsOldStreamAndDiscardsLateFrames(t *testing.T) {
	now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
	clk := newFakeClock(now)
	store := &memStore{}
	_ = store.Save(makeTestCreds(t, "http://127.0.0.1:13773", false, now.Add(time.Hour)))
	ui := newUIRunner()
	conn := newFakeConn()

	sess := New(Options{
		Store: store,
		Post:  ui.Post,
		Clock: clk,
		Dial:  func(ctx context.Context, auth t3rpc.AuthConfig) (Conn, error) { return conn, nil },
	})
	defer sess.Close()

	sess.Start()
	ui.WaitUntil(t, func() bool { return sess.Status() == StatusConnected })
	_ = waitRecv(t, conn.configSubs, "config sub")
	_ = waitRecv(t, conn.shellSubs, "shell sub")

	sess.SelectThread("th-A")
	subA := waitRecv(t, conn.threadSubs, "thread A sub")
	subA.Stream.Push(t3rpc.ThreadStreamItem{
		Kind:             "snapshot",
		SnapshotSequence: 5,
		Projection: &t3rpc.ThreadProjection{
			Thread:           t3rpc.ThreadSummary{ID: "th-A", Title: "Thread A"},
			VisibleTurnItems: []t3rpc.ProjectedTurnItem{},
		},
	})
	ui.WaitUntil(t, func() bool { return sess.Thread().Thread.ID == "th-A" })

	ui.Pause()
	subA.Stream.Push(t3rpc.ThreadStreamItem{
		Kind:     "event",
		Sequence: 6,
		Event: &t3rpc.ThreadDomainEvent{
			ThreadID: "th-A",
			Type:     "turn-item.updated",
			Payload:  json.RawMessage(`{"id":"ti-late-A","type":"assistant_message","ordinal":1,"status":"completed","messageId":"mA","text":"late from A","streaming":false}`),
		},
	})
	ui.WaitHeld(t)

	// Switch to thread B on the UI thread; threadCtx cancellation closes stream A off-thread.
	sess.SelectThread("th-B")
	select {
	case <-subA.Stream.Closed():
	case <-time.After(2 * time.Second):
		t.Fatalf("SelectThread did not cancel/close old stream A")
	}

	subB := waitRecv(t, conn.threadSubs, "thread B sub")
	if subB.Input.ThreadID != "th-B" || subB.Input.AfterSequence != nil {
		t.Fatalf("unexpected thread B subscribe: %+v", subB.Input)
	}
	subB.Stream.Push(t3rpc.ThreadStreamItem{
		Kind:             "snapshot",
		SnapshotSequence: 1,
		Projection: &t3rpc.ThreadProjection{
			Thread:           t3rpc.ThreadSummary{ID: "th-B", Title: "Thread B"},
			VisibleTurnItems: []t3rpc.ProjectedTurnItem{},
		},
	})

	ui.ResumeAndDrain()
	ui.WaitUntil(t, func() bool { return sess.Thread().Thread.ID == "th-B" })

	if sess.Thread().Thread.ID != "th-B" || len(sess.Thread().VisibleItems) != 0 {
		t.Fatalf("late frame from thread A leaked into thread B: %+v", sess.Thread().VisibleItems)
	}
}

func TestSessionAuthError401StopsRetryAndPreservesUIState(t *testing.T) {
	now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
	clk := newFakeClock(now)
	store := &memStore{}
	_ = store.Save(makeTestCreds(t, "http://127.0.0.1:13773", false, now.Add(time.Hour)))
	ui := newUIRunner()

	conn1 := newFakeConn()
	var dials atomic.Int32

	sess := New(Options{
		Store: store,
		Post:  ui.Post,
		Clock: clk,
		Dial: func(ctx context.Context, auth t3rpc.AuthConfig) (Conn, error) {
			n := dials.Add(1)
			if n == 1 {
				return conn1, nil
			}
			if n == 2 {
				return nil, &t3rpc.AuthError{StatusCode: http.StatusUnauthorized, Endpoint: "/ws", Code: "auth_invalid"}
			}
			t.Errorf("unexpected extra dial #%d after 401 AuthExpired", n)
			return nil, errors.New("unexpected extra dial")
		},
	})
	defer sess.Close()

	sess.Start()
	ui.WaitUntil(t, func() bool { return sess.Status() == StatusConnected })

	_ = waitRecv(t, conn1.configSubs, "config sub")
	shellSub := waitRecv(t, conn1.shellSubs, "shell sub")
	shellSub.Stream.Push(t3rpc.ShellStreamItem{
		Kind: "snapshot",
		Snapshot: &t3rpc.ShellSnapshot{
			SnapshotSequence: 3,
			Projects:         []t3rpc.ProjectShell{{ID: "p1", Title: "KeepMe"}},
			Threads:          []t3rpc.ThreadShell{{ID: "th-1", ProjectID: "p1", Title: "Preserved"}},
		},
	})
	ui.WaitUntil(t, func() bool { return len(sess.Sidebar()) == 1 })

	conn1.Drop(errors.New("eof"))
	d := clk.WaitTimer(t)
	clk.Advance(d)

	ui.WaitUntil(t, func() bool { return sess.Status() == StatusAuthExpired })

	// Supervisor goroutine must have exited.
	sess.mu.Lock()
	supDone := sess.supDone
	sess.mu.Unlock()
	select {
	case <-supDone:
	case <-time.After(2 * time.Second):
		t.Fatalf("supervisor goroutine did not exit after 401 AuthExpired")
	}

	if !t3rpc.IsAuthError(sess.LastError()) {
		t.Fatalf("LastError = %v, want *t3rpc.AuthError", sess.LastError())
	}
	if len(sess.Sidebar()) != 1 || sess.Sidebar()[0].Title != "KeepMe" {
		t.Fatalf("UI state not preserved on 401: %+v", sess.Sidebar())
	}

	sess.RetryNow()
	clk.Advance(time.Hour)
	ui.Drain()
	if got := clk.ActiveTimerCount(); got != 0 {
		t.Fatalf("ActiveTimerCount = %d after 401 + Advance, want 0", got)
	}
	if got := dials.Load(); got != 2 {
		t.Fatalf("dials = %d, want 2", got)
	}
}

func TestSessionRenewableTokenFlows(t *testing.T) {
	t.Run("renews 60s before expiry while connected and saves", func(t *testing.T) {
		now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
		clk := newFakeClock(now)
		initialExp := now.Add(10 * time.Minute)
		renewedExp := now.Add(70 * time.Minute)
		renewedTok := makeSessionToken(true, renewedExp)

		store := &memStore{}
		_ = store.Save(makeTestCreds(t, "http://127.0.0.1:13773", true, initialExp))
		ui := newUIRunner()
		conn := newFakeConn()

		var renewCalls atomic.Int32
		httpClient := &http.Client{
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.Header.Get("DPoP") == "" {
					t.Errorf("missing DPoP header on renew")
				}
				renewCalls.Add(1)
				return jsonResponse(http.StatusOK, t3rpc.AccessTokenResponse{
					AccessToken:     renewedTok,
					IssuedTokenType: t3rpc.AccessTokenType,
					TokenType:       "DPoP",
					ExpiresIn:       3600,
				}), nil
			}),
		}

		sess := New(Options{
			Store:      store,
			Post:       ui.Post,
			Clock:      clk,
			HTTPClient: httpClient,
			Dial:       func(ctx context.Context, auth t3rpc.AuthConfig) (Conn, error) { return conn, nil },
		})
		defer sess.Close()

		sess.Start()
		ui.WaitUntil(t, func() bool { return sess.Status() == StatusConnected })

		wait := clk.WaitTimer(t)
		if wait != 9*time.Minute {
			t.Fatalf("renewal timer = %v, want 9m", wait)
		}

		clk.Advance(9*time.Minute - time.Second)
		ui.Drain()
		if renewCalls.Load() != 0 {
			t.Fatalf("renewed too early")
		}

		clk.Advance(time.Second)
		ui.WaitUntil(t, func() bool { return sess.TokenExpiresAt().Equal(renewedExp) })

		saved, saves := store.Snapshot()
		if saves < 2 || saved.AccessToken != renewedTok || !saved.ExpiresAt.Equal(renewedExp) {
			t.Fatalf("store not updated with renewed token: saves=%d creds=%+v", saves, saved)
		}
		nextWait := clk.WaitTimer(t)
		wantNext := renewedExp.Add(-60 * time.Second).Sub(clk.Now())
		if nextWait != wantNext {
			t.Fatalf("next renewal timer = %v, want %v", nextWait, wantNext)
		}
	})

	t.Run("expired renewable token renews before dialing", func(t *testing.T) {
		now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
		clk := newFakeClock(now)
		expiredAt := now.Add(-5 * time.Minute)
		freshExp := now.Add(time.Hour)
		freshTok := makeSessionToken(true, freshExp)

		store := &memStore{}
		_ = store.Save(makeTestCreds(t, "http://127.0.0.1:13773", true, expiredAt))
		ui := newUIRunner()
		conn := newFakeConn()

		httpClient := &http.Client{
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				return jsonResponse(http.StatusOK, t3rpc.AccessTokenResponse{
					AccessToken:     freshTok,
					IssuedTokenType: t3rpc.AccessTokenType,
					TokenType:       "DPoP",
					ExpiresIn:       3600,
				}), nil
			}),
		}

		dialTokenCh := make(chan string, 1)
		sess := New(Options{
			Store:      store,
			Post:       ui.Post,
			Clock:      clk,
			HTTPClient: httpClient,
			Dial: func(ctx context.Context, auth t3rpc.AuthConfig) (Conn, error) {
				dialTokenCh <- auth.AccessToken
				return conn, nil
			},
		})
		defer sess.Close()

		sess.Start()
		gotToken := waitRecv(t, dialTokenCh, "dial after pre-dial renew")
		if gotToken != freshTok {
			t.Fatalf("Dial received stale token, want renewed token")
		}
		ui.WaitUntil(t, func() bool { return sess.Status() == StatusConnected })
	})

	t.Run("dial 401 triggers renew then redial succeeds", func(t *testing.T) {
		now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
		clk := newFakeClock(now)
		freshExp := now.Add(2 * time.Hour)
		freshTok := makeSessionToken(true, freshExp)

		store := &memStore{}
		_ = store.Save(makeTestCreds(t, "http://127.0.0.1:13773", true, now.Add(30*time.Minute)))
		ui := newUIRunner()
		conn := newFakeConn()

		httpClient := &http.Client{
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				return jsonResponse(http.StatusOK, t3rpc.AccessTokenResponse{
					AccessToken:     freshTok,
					IssuedTokenType: t3rpc.AccessTokenType,
					TokenType:       "DPoP",
					ExpiresIn:       3600,
				}), nil
			}),
		}

		var dials atomic.Int32
		dialTokens := make(chan string, 2)
		sess := New(Options{
			Store:      store,
			Post:       ui.Post,
			Clock:      clk,
			HTTPClient: httpClient,
			Dial: func(ctx context.Context, auth t3rpc.AuthConfig) (Conn, error) {
				dialTokens <- auth.AccessToken
				if dials.Add(1) == 1 {
					return nil, &t3rpc.AuthError{StatusCode: http.StatusUnauthorized, Endpoint: "/ws"}
				}
				return conn, nil
			},
		})
		defer sess.Close()

		sess.Start()
		tok1 := waitRecv(t, dialTokens, "dial 1")
		tok2 := waitRecv(t, dialTokens, "dial 2 after renew")
		if tok1 == freshTok || tok2 != freshTok {
			t.Fatalf("expected dial 1 stale then dial 2 renewed: tok1==fresh:%v tok2==fresh:%v", tok1 == freshTok, tok2 == freshTok)
		}
		ui.WaitUntil(t, func() bool { return sess.Status() == StatusConnected })
	})

	t.Run("renewal network error backs off and succeeds on retry", func(t *testing.T) {
		now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
		clk := newFakeClock(now)
		renewedExp := now.Add(70 * time.Minute)
		renewedTok := makeSessionToken(true, renewedExp)

		store := &memStore{}
		_ = store.Save(makeTestCreds(t, "http://127.0.0.1:13773", true, now.Add(10*time.Minute)))
		ui := newUIRunner()
		conn := newFakeConn()

		var renewAttempts atomic.Int32
		httpClient := &http.Client{
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				if renewAttempts.Add(1) == 1 {
					return nil, errors.New("temporary DNS failure")
				}
				return jsonResponse(http.StatusOK, t3rpc.AccessTokenResponse{
					AccessToken:     renewedTok,
					IssuedTokenType: t3rpc.AccessTokenType,
					TokenType:       "DPoP",
					ExpiresIn:       3600,
				}), nil
			}),
		}

		sess := New(Options{
			Store:      store,
			Post:       ui.Post,
			Clock:      clk,
			HTTPClient: httpClient,
			Dial:       func(ctx context.Context, auth t3rpc.AuthConfig) (Conn, error) { return conn, nil },
		})
		defer sess.Close()

		sess.Start()
		ui.WaitUntil(t, func() bool { return sess.Status() == StatusConnected })

		// Advance to 60s before expiry -> first renew fails -> schedules 500ms backoff.
		firstWait := clk.WaitTimer(t)
		clk.Advance(firstWait)
		retryWait := clk.WaitTimer(t)
		if retryWait != 500*time.Millisecond {
			t.Fatalf("renew retry backoff = %v, want 500ms", retryWait)
		}
		clk.Advance(retryWait)
		ui.WaitUntil(t, func() bool { return sess.TokenExpiresAt().Equal(renewedExp) })
		if sess.Status() != StatusConnected {
			t.Fatalf("status = %s, want connected", sess.Status())
		}
	})

	t.Run("401 during renewal stops connection and enters AuthExpired", func(t *testing.T) {
		now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
		clk := newFakeClock(now)
		store := &memStore{}
		_ = store.Save(makeTestCreds(t, "http://127.0.0.1:13773", true, now.Add(2*time.Minute)))
		ui := newUIRunner()
		conn := newFakeConn()

		httpClient := &http.Client{
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				return jsonResponse(http.StatusUnauthorized, map[string]string{
					"code":   "auth_invalid",
					"reason": "session_expired",
				}), nil
			}),
		}

		sess := New(Options{
			Store:      store,
			Post:       ui.Post,
			Clock:      clk,
			HTTPClient: httpClient,
			Dial:       func(ctx context.Context, auth t3rpc.AuthConfig) (Conn, error) { return conn, nil },
		})
		defer sess.Close()

		sess.Start()
		ui.WaitUntil(t, func() bool { return sess.Status() == StatusConnected })
		wait := clk.WaitTimer(t)
		clk.Advance(wait)

		ui.WaitUntil(t, func() bool { return sess.Status() == StatusAuthExpired })
		if clk.ActiveTimerCount() != 0 {
			t.Fatalf("expected no active timers after renewal 401")
		}
	})
}

func TestSessionSaveCredentialsFailureStillConnectsAndDoesNotRetryRenewal(t *testing.T) {
	t.Run("Pair save failure reports ActionError and still connects", func(t *testing.T) {
		now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
		clk := newFakeClock(now)
		store := &memStore{saveErr: errors.New("keychain locked")}
		ui := newUIRunner()
		conn := newFakeConn()

		issuedTok := makeSessionToken(false, now.Add(time.Hour))
		httpClient := &http.Client{
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				return jsonResponse(http.StatusOK, t3rpc.AccessTokenResponse{
					AccessToken:     issuedTok,
					IssuedTokenType: t3rpc.AccessTokenType,
					TokenType:       "DPoP",
					ExpiresIn:       3600,
				}), nil
			}),
		}

		sess := New(Options{
			Store:      store,
			Post:       ui.Post,
			Clock:      clk,
			HTTPClient: httpClient,
			Dial:       func(ctx context.Context, auth t3rpc.AuthConfig) (Conn, error) { return conn, nil },
		})
		defer sess.Close()

		sess.Start()
		ui.WaitUntil(t, func() bool { return sess.Status() == StatusUnpaired })
		sess.Pair("http://127.0.0.1:13773/pair#token=pair-code")

		ui.WaitUntil(t, func() bool { return sess.Status() == StatusConnected })
		if sess.ActionError() == nil || !strings.Contains(sess.ActionError().Error(), "keychain locked") {
			t.Fatalf("ActionError = %v, want keychain locked", sess.ActionError())
		}
	})

	t.Run("Renew save failure updates in-memory creds and schedules next expiry without retry", func(t *testing.T) {
		now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
		clk := newFakeClock(now)
		renewedExp := now.Add(70 * time.Minute)
		renewedTok := makeSessionToken(true, renewedExp)

		store := &memStore{}
		_ = store.Save(makeTestCreds(t, "http://127.0.0.1:13773", true, now.Add(10*time.Minute)))
		store.SetSaveErr(errors.New("disk full"))
		ui := newUIRunner()
		conn := newFakeConn()

		var renewCalls atomic.Int32
		httpClient := &http.Client{
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				renewCalls.Add(1)
				return jsonResponse(http.StatusOK, t3rpc.AccessTokenResponse{
					AccessToken:     renewedTok,
					IssuedTokenType: t3rpc.AccessTokenType,
					TokenType:       "DPoP",
					ExpiresIn:       3600,
				}), nil
			}),
		}

		sess := New(Options{
			Store:      store,
			Post:       ui.Post,
			Clock:      clk,
			HTTPClient: httpClient,
			Dial:       func(ctx context.Context, auth t3rpc.AuthConfig) (Conn, error) { return conn, nil },
		})
		defer sess.Close()

		sess.Start()
		ui.WaitUntil(t, func() bool { return sess.Status() == StatusConnected })

		wait := clk.WaitTimer(t)
		clk.Advance(wait)
		ui.WaitUntil(t, func() bool { return sess.TokenExpiresAt().Equal(renewedExp) })

		if sess.LastError() == nil || !strings.Contains(sess.LastError().Error(), "disk full") {
			t.Fatalf("LastError = %v, want disk full", sess.LastError())
		}
		// Next timer must be for renewedExp - 60s (60m), NOT 500ms retry backoff.
		nextWait := clk.WaitTimer(t)
		wantNext := renewedExp.Add(-60 * time.Second).Sub(clk.Now())
		if nextWait != wantNext {
			t.Fatalf("next timer after save failure = %v, want %v (must not retry renewal)", nextWait, wantNext)
		}
		if renewCalls.Load() != 1 {
			t.Fatalf("renewCalls = %d, want 1", renewCalls.Load())
		}
	})
}

func TestSessionNonRenewableTokenSkipsRenewalLoop(t *testing.T) {
	now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
	exp := now.Add(time.Hour)
	clk := newFakeClock(now)
	store := &memStore{}
	_ = store.Save(makeTestCreds(t, "http://127.0.0.1:13773", false, exp))
	ui := newUIRunner()
	conn := newFakeConn()

	var httpCalls atomic.Int32
	httpClient := &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			httpCalls.Add(1)
			return jsonResponse(http.StatusOK, nil), nil
		}),
	}

	sess := New(Options{
		Store:      store,
		Post:       ui.Post,
		Clock:      clk,
		HTTPClient: httpClient,
		Dial:       func(ctx context.Context, auth t3rpc.AuthConfig) (Conn, error) { return conn, nil },
	})
	defer sess.Close()

	sess.Start()
	ui.WaitUntil(t, func() bool { return sess.Status() == StatusConnected })
	_ = waitRecv(t, conn.configSubs, "config sub")
	_ = waitRecv(t, conn.shellSubs, "shell sub")

	if sess.TokenRenewable() || !sess.TokenExpiresAt().Equal(exp) {
		t.Fatalf("unexpected token metadata: renewable=%v exp=%v", sess.TokenRenewable(), sess.TokenExpiresAt())
	}
	if clk.ActiveTimerCount() != 0 {
		t.Fatalf("non-renewable token scheduled %d timers, want 0", clk.ActiveTimerCount())
	}
	clk.Advance(2 * time.Hour)
	ui.Drain()
	if httpCalls.Load() != 0 {
		t.Fatalf("non-renewable token unexpectedly called /oauth/token")
	}
}

func TestSessionSingleSubscriptionErrorKeepsConnectionAndBacksOff(t *testing.T) {
	now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
	clk := newFakeClock(now)
	store := &memStore{}
	_ = store.Save(makeTestCreds(t, "http://127.0.0.1:13773", false, now.Add(time.Hour)))
	ui := newUIRunner()
	conn := newFakeConn()

	var dials atomic.Int32
	sess := New(Options{
		Store: store,
		Post:  ui.Post,
		Clock: clk,
		Dial: func(ctx context.Context, auth t3rpc.AuthConfig) (Conn, error) {
			dials.Add(1)
			return conn, nil
		},
	})
	defer sess.Close()

	sess.Start()
	ui.WaitUntil(t, func() bool { return sess.Status() == StatusConnected })
	_ = waitRecv(t, conn.configSubs, "config sub")
	shellSub := waitRecv(t, conn.shellSubs, "shell sub")
	shellSub.Stream.Push(t3rpc.ShellStreamItem{
		Kind: "snapshot",
		Snapshot: &t3rpc.ShellSnapshot{
			SnapshotSequence: 1,
			Projects:         []t3rpc.ProjectShell{{ID: "p1", Title: "Proj"}},
		},
	})
	ui.WaitUntil(t, func() bool { return len(sess.Sidebar()) == 1 })

	// Subscribe to thread that gets a server-side stream error (e.g. deleted thread -> RPCError / io.EOF).
	sess.SelectThread("th-deleted")
	thSub1 := waitRecv(t, conn.threadSubs, "thread sub 1")
	thSub1.Stream.Push(t3rpc.ThreadStreamItem{
		Kind:             "snapshot",
		SnapshotSequence: 5,
		Projection: &t3rpc.ThreadProjection{
			Thread:           t3rpc.ThreadSummary{ID: "th-deleted", Title: "Gone"},
			VisibleTurnItems: []t3rpc.ProjectedTurnItem{},
		},
	})
	ui.WaitUntil(t, func() bool { return sess.Thread().Sequence == 5 })

	// Fail ONLY the thread stream; connection must remain open and healthy.
	conn.mu.Lock()
	conn.threadSubErr = func(t3rpc.SubscribeThreadInput) error {
		return &t3rpc.RPCError{Method: t3rpc.MethodSubscribeThread}
	}
	conn.mu.Unlock()
	thSub1.Stream.Fail(io.EOF)

	// Subscription backoff 500ms; RetryNow must NOT wake subscription backoff.
	delay1 := clk.WaitTimer(t)
	if delay1 != 500*time.Millisecond {
		t.Fatalf("sub backoff 1 = %v, want 500ms", delay1)
	}
	sess.RetryNow()
	ui.Drain()
	select {
	case <-conn.threadSubs:
		t.Fatalf("RetryNow unexpectedly woke subscription backoff")
	default:
	}

	// Shell stream continues delivering live updates on the same connection.
	shellSub.Stream.Push(t3rpc.ShellStreamItem{
		Kind:     "thread.updated",
		Sequence: 2,
		Location: "active",
		Thread:   &t3rpc.ThreadShell{ID: "th-live", ProjectID: "p1", Title: "Still Alive"},
	})
	ui.WaitUntil(t, func() bool { return len(sess.Sidebar()[0].Threads) == 1 })
	if sess.Status() != StatusConnected || dials.Load() != 1 {
		t.Fatalf("single stream error broke connection: status=%s dials=%d", sess.Status(), dials.Load())
	}

	// Advance 500ms -> retries thread subscribe WITH preserved afterSequence=5, fails -> backs off 1s.
	clk.Advance(500 * time.Millisecond)
	thSub2 := waitRecvWithUI(t, ui, conn.threadSubs, "thread sub retry 2")
	if thSub2.Input.AfterSequence == nil || *thSub2.Input.AfterSequence != 5 {
		t.Fatalf("non-decode stream retry dropped AfterSequence: %+v", thSub2.Input)
	}
	delay2 := clk.WaitTimer(t)
	if delay2 != time.Second {
		t.Fatalf("sub backoff 2 = %v, want 1s", delay2)
	}
	if dials.Load() != 1 {
		t.Fatalf("dials = %d, want 1", dials.Load())
	}
}

func TestSessionDecodeAndApplyErrorBackoffCapAndReset(t *testing.T) {
	now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
	clk := newFakeClock(now)
	store := &memStore{}
	_ = store.Save(makeTestCreds(t, "http://127.0.0.1:13773", false, now.Add(time.Hour)))
	ui := newUIRunner()
	conn := newFakeConn()

	sess := New(Options{
		Store: store,
		Post:  ui.Post,
		Clock: clk,
		Dial:  func(ctx context.Context, auth t3rpc.AuthConfig) (Conn, error) { return conn, nil },
	})
	defer sess.Close()

	sess.Start()
	ui.WaitUntil(t, func() bool { return sess.Status() == StatusConnected })
	_ = waitRecv(t, conn.configSubs, "config sub")
	_ = waitRecv(t, conn.shellSubs, "shell sub")

	// 1. Batch 2nd frame decode error (TryNext) must NOT be swallowed; resets state and resubscribes without afterSequence.
	sess.SelectThread("th-1")
	thSub1 := waitRecv(t, conn.threadSubs, "thread sub 1")
	thSub1.Stream.Push(t3rpc.ThreadStreamItem{
		Kind:             "snapshot",
		SnapshotSequence: 5,
		Projection: &t3rpc.ThreadProjection{
			Thread:           t3rpc.ThreadSummary{ID: "th-1", Title: "Initial"},
			VisibleTurnItems: []t3rpc.ProjectedTurnItem{},
		},
	})
	ui.WaitUntil(t, func() bool { return sess.Thread().Sequence == 5 })

	// Push valid frame #1 + decode error frame #2 in the same batch while UI is paused briefly.
	ui.Pause()
	thSub1.Stream.Push(t3rpc.ThreadStreamItem{
		Kind:     "event",
		Sequence: 6,
		Event: &t3rpc.ThreadDomainEvent{
			ThreadID: "th-1",
			Type:     "turn-item.updated",
			Payload:  json.RawMessage(`{"id":"ti-1","type":"user_message","ordinal":1,"status":"completed","messageId":"m1","inputIntent":"turn_start","text":"ok"}`),
		},
	})
	thSub1.Stream.PushErr(makeJSONSyntaxErr())
	ui.ResumeAndDrain()

	// Wait for backoff timers across 7 consecutive bad payloads (cap at 15s), verifying AfterSequence == nil each time.
	wantDelays := []time.Duration{
		500 * time.Millisecond,
		1 * time.Second,
		2 * time.Second,
		4 * time.Second,
		8 * time.Second,
		15 * time.Second,
		15 * time.Second,
	}
	// A snapshot and a corrupt event in one batch is an Apply error; preloading keeps them in one batch.
	applyErrorBatch := []t3rpc.ThreadStreamItem{
		{
			Kind:             "snapshot",
			SnapshotSequence: 10,
			Projection: &t3rpc.ThreadProjection{
				Thread:           t3rpc.ThreadSummary{ID: "th-1", Title: "Snap"},
				VisibleTurnItems: []t3rpc.ProjectedTurnItem{},
			},
		},
		{
			Kind:     "event",
			Sequence: 11,
			Event: &t3rpc.ThreadDomainEvent{
				ThreadID: "th-1",
				Type:     "turn-item.updated",
				Payload:  json.RawMessage(`{corrupt`),
			},
		},
	}
	var lastSub threadSubCall
	for i, want := range wantDelays {
		gotDelay := waitTimerWithUI(t, ui, clk)
		if gotDelay != want {
			t.Fatalf("bad-frame backoff[%d] = %v, want %v", i, gotDelay, want)
		}
		if sess.Thread().Loaded {
			t.Fatalf("expected ThreadState reset after decode/Apply error at step %d", i)
		}
		// Every resubscribe but the last fails again, driving backoff to the 15s cap.
		conn.mu.Lock()
		conn.threadPreload = nil
		if i < len(wantDelays)-1 {
			conn.threadPreload = applyErrorBatch
		}
		conn.mu.Unlock()
		clk.Advance(want)
		lastSub = waitRecvWithUI(t, ui, conn.threadSubs, "resubscribe after decode/Apply error")
		if lastSub.Input.AfterSequence != nil {
			t.Fatalf("resubscribe[%d] unexpectedly sent AfterSequence=%v", i, *lastSub.Input.AfterSequence)
		}
	}

	// Send a valid snapshot -> succeeds and resets failures back to 0.
	lastSub.Stream.Push(t3rpc.ThreadStreamItem{
		Kind:             "snapshot",
		SnapshotSequence: 20,
		Projection: &t3rpc.ThreadProjection{
			Thread:           t3rpc.ThreadSummary{ID: "th-1", Title: "Healthy"},
			VisibleTurnItems: []t3rpc.ProjectedTurnItem{},
		},
	})
	ui.WaitUntil(t, func() bool { return sess.Thread().Thread.Title == "Healthy" && sess.Thread().Sequence == 20 })

	// Next Apply error must start fresh at 500ms.
	lastSub.Stream.Push(t3rpc.ThreadStreamItem{
		Kind:     "event",
		Sequence: 21,
		Event: &t3rpc.ThreadDomainEvent{
			ThreadID: "th-1",
			Type:     "turn-item.updated",
			Payload:  json.RawMessage(`{corrupt-again`),
		},
	})
	resetDelay := waitTimerWithUI(t, ui, clk)
	if resetDelay != 500*time.Millisecond {
		t.Fatalf("backoff after healthy recovery = %v, want 500ms", resetDelay)
	}
}

func waitTimerWithUI(t *testing.T, ui *uiRunner, clk *fakeClock) time.Duration {
	t.Helper()
	deadline := time.After(2 * time.Second)
	for {
		ui.Drain()
		select {
		case d := <-clk.created:
			return d
		case fn := <-ui.queue:
			fn()
		case <-deadline:
			t.Fatalf("timed out waiting for timer with UI pump")
			return 0
		}
	}
}

func TestSessionPairDifferentServerResetsUIState(t *testing.T) {
	now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
	clk := newFakeClock(now)
	store := &memStore{}
	_ = store.Save(makeTestCreds(t, "http://127.0.0.1:13773", false, now.Add(time.Hour)))
	ui := newUIRunner()

	conn1 := newFakeConn()
	conn2 := newFakeConn()
	newTok := makeSessionToken(false, now.Add(2*time.Hour))

	httpClient := &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			return jsonResponse(http.StatusOK, t3rpc.AccessTokenResponse{
				AccessToken:     newTok,
				IssuedTokenType: t3rpc.AccessTokenType,
				TokenType:       "DPoP",
				ExpiresIn:       3600,
			}), nil
		}),
	}

	sess := New(Options{
		Store:      store,
		Post:       ui.Post,
		Clock:      clk,
		HTTPClient: httpClient,
		Dial: func(ctx context.Context, auth t3rpc.AuthConfig) (Conn, error) {
			if auth.BaseURL == "http://127.0.0.1:13773" {
				return conn1, nil
			}
			return conn2, nil
		},
	})
	defer sess.Close()

	sess.Start()
	ui.WaitUntil(t, func() bool { return sess.Status() == StatusConnected })
	cfgSub1 := waitRecv(t, conn1.configSubs, "config 1")
	shellSub1 := waitRecv(t, conn1.shellSubs, "shell 1")
	cfgSub1.Stream.Push(t3rpc.ServerConfigStreamEvent{
		Type:   "snapshot",
		Config: &t3rpc.ServerConfig{Cwd: "/server1"},
	})
	shellSub1.Stream.Push(t3rpc.ShellStreamItem{
		Kind: "snapshot",
		Snapshot: &t3rpc.ShellSnapshot{
			SnapshotSequence: 7,
			Projects:         []t3rpc.ProjectShell{{ID: "p1", Title: "OldServer"}},
			Threads:          []t3rpc.ThreadShell{{ID: "th-old", ProjectID: "p1", Title: "Old"}},
		},
	})
	ui.WaitUntil(t, func() bool { return len(sess.Sidebar()) == 1 && sess.Config().Cwd == "/server1" })

	sess.SelectThread("th-old")
	thSub1 := waitRecv(t, conn1.threadSubs, "thread 1")
	thSub1.Stream.Push(t3rpc.ThreadStreamItem{
		Kind:             "snapshot",
		SnapshotSequence: 9,
		Projection: &t3rpc.ThreadProjection{
			Thread:           t3rpc.ThreadSummary{ID: "th-old", Title: "Old"},
			VisibleTurnItems: []t3rpc.ProjectedTurnItem{},
		},
	})
	ui.WaitUntil(t, func() bool { return sess.Thread().Loaded })

	// Pair to a different server -> resets all UI state and subscribes without afterSequence.
	sess.Pair("http://127.0.0.1:14000/pair#token=new-server")
	ui.WaitUntil(t, func() bool { return sess.BaseURL() == "http://127.0.0.1:14000" && sess.Status() == StatusConnected })

	if sess.SelectedThreadID() != "" || sess.Thread().Loaded || len(sess.Sidebar()) != 0 || sess.Config().Cwd != "" {
		t.Fatalf("Pair to different server did not reset UI state: selected=%q loaded=%v sidebar=%d cwd=%q",
			sess.SelectedThreadID(), sess.Thread().Loaded, len(sess.Sidebar()), sess.Config().Cwd)
	}
	shellSub2 := waitRecv(t, conn2.shellSubs, "shell 2")
	if shellSub2.Input.AfterSequence != nil {
		t.Fatalf("new server shell subscribe carried old AfterSequence=%v", *shellSub2.Input.AfterSequence)
	}
}

func TestSessionCloseDuringBackoffAndPair(t *testing.T) {
	t.Run("Close during backoff", func(t *testing.T) {
		now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
		clk := newFakeClock(now)
		store := &memStore{}
		_ = store.Save(makeTestCreds(t, "http://127.0.0.1:13773", false, now.Add(time.Hour)))
		ui := newUIRunner()

		sess := New(Options{
			Store: store,
			Post:  ui.Post,
			Clock: clk,
			Dial: func(ctx context.Context, auth t3rpc.AuthConfig) (Conn, error) {
				return nil, errors.New("offline")
			},
		})
		sess.Start()
		_ = clk.WaitTimer(t)
		ui.WaitUntil(t, func() bool { return sess.Status() == StatusReconnecting })
		sess.Close()
	})

	t.Run("Close during in-flight Pair", func(t *testing.T) {
		now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
		clk := newFakeClock(now)
		store := &memStore{}
		ui := newUIRunner()

		started := make(chan struct{})
		httpClient := &http.Client{
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				close(started)
				<-r.Context().Done()
				return nil, r.Context().Err()
			}),
		}

		sess := New(Options{
			Store:      store,
			Post:       ui.Post,
			Clock:      clk,
			HTTPClient: httpClient,
			Dial:       func(ctx context.Context, auth t3rpc.AuthConfig) (Conn, error) { return newFakeConn(), nil },
		})
		sess.Start()
		ui.WaitUntil(t, func() bool { return sess.Status() == StatusUnpaired })
		sess.Pair("http://127.0.0.1:13773/pair#token=pair-in-flight")
		waitRecv(t, started, "in-flight Pair HTTP request")
		sess.Close()
	})
}

type blockingStore struct {
	memStore
	loading chan struct{}
	release chan struct{}
}

func (b *blockingStore) Load() (creds.Credentials, error) {
	close(b.loading)
	<-b.release
	return b.memStore.Load()
}

// The view opens the pairing window as the status turns unpaired, so a new session must not start there.
func TestNewSessionIsConnectingUntilStartKnowsBetter(t *testing.T) {
	sess := New(Options{Store: &memStore{}, Post: func(fn func()) { fn() }})
	defer sess.Close()
	if got := sess.Status(); got != StatusConnecting {
		t.Fatalf("status before Start = %q, want %q", got, StatusConnecting)
	}
}

func TestSessionStartWithoutCredentialsIsUnpaired(t *testing.T) {
	ui := newUIRunner()
	var statuses []Status
	var sess *Session
	sess = New(Options{
		Store:    &memStore{},
		Post:     ui.Post,
		OnChange: func() { statuses = append(statuses, sess.Status()) },
		Dial: func(ctx context.Context, auth t3rpc.AuthConfig) (Conn, error) {
			t.Error("dialed without credentials")
			return nil, errors.New("unexpected dial")
		},
	})
	defer sess.Close()

	sess.Start()
	ui.WaitUntil(t, func() bool { return len(statuses) == 2 })
	if statuses[0] != StatusConnecting || statuses[1] != StatusUnpaired {
		t.Fatalf("statuses = %v, want [Connecting Unpaired]", statuses)
	}
}

func TestSessionStartLoadsInBackgroundAndCloseStopsIt(t *testing.T) {
	now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
	store := &blockingStore{loading: make(chan struct{}), release: make(chan struct{})}
	_ = store.Save(makeTestCreds(t, "http://127.0.0.1:13773", false, now.Add(time.Hour)))
	ui := newUIRunner()
	sess := New(Options{
		Store: store,
		Post:  ui.Post,
		Clock: newFakeClock(now),
		Dial:  func(ctx context.Context, auth t3rpc.AuthConfig) (Conn, error) { return newFakeConn(), nil },
	})

	started := make(chan struct{})
	go func() {
		sess.Start()
		close(started)
	}()
	waitRecv(t, started, "Start to return while the store is loading")
	waitRecv(t, store.loading, "store load")
	ui.Drain()
	if sess.Status() != StatusConnecting {
		t.Fatalf("status while loading = %v, want Connecting", sess.Status())
	}

	closed := make(chan struct{})
	go func() {
		sess.Close()
		close(closed)
	}()
	for !sess.isClosed() {
		runtime.Gosched()
	}
	close(store.release)
	waitRecv(t, closed, "Close to return")

	sess.mu.Lock()
	defer sess.mu.Unlock()
	if sess.hasCreds || sess.supCancel != nil {
		t.Fatalf("after Close: hasCreds=%v supervisor started=%v, want neither", sess.hasCreds, sess.supCancel != nil)
	}
}

func (s *Session) isClosed() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closed
}

func TestSessionRetryNowInterruptsBackoff(t *testing.T) {
	now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
	clk := newFakeClock(now)
	store := &memStore{}
	_ = store.Save(makeTestCreds(t, "http://127.0.0.1:13773", false, now.Add(time.Hour)))
	ui := newUIRunner()
	conn := newFakeConn()

	var dials atomic.Int32
	sess := New(Options{
		Store: store,
		Post:  ui.Post,
		Clock: clk,
		Dial: func(ctx context.Context, auth t3rpc.AuthConfig) (Conn, error) {
			if dials.Add(1) == 1 {
				return nil, errors.New("offline")
			}
			return conn, nil
		},
	})
	defer sess.Close()

	sess.Start()
	_ = clk.WaitTimer(t)
	ui.WaitUntil(t, func() bool { return sess.Status() == StatusReconnecting })

	sess.RetryNow()
	ui.WaitUntil(t, func() bool { return sess.Status() == StatusConnected })
	if dials.Load() != 2 {
		t.Fatalf("dials = %d, want 2", dials.Load())
	}
}

func TestSessionBatchingAndDerivedCache(t *testing.T) {
	now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
	clk := newFakeClock(now)
	store := &memStore{}
	_ = store.Save(makeTestCreds(t, "http://127.0.0.1:13773", false, now.Add(time.Hour)))

	ui := newUIRunner()
	var postCount atomic.Int32
	var changeCount atomic.Int32
	conn := newFakeConn()

	sess := New(Options{
		Store: store,
		Post: func(fn func()) {
			postCount.Add(1)
			ui.Post(fn)
		},
		OnChange: func() { changeCount.Add(1) },
		Clock:    clk,
		Dial:     func(ctx context.Context, auth t3rpc.AuthConfig) (Conn, error) { return conn, nil },
	})
	defer sess.Close()

	sess.Start()
	ui.WaitUntil(t, func() bool { return sess.Status() == StatusConnected })
	_ = waitRecv(t, conn.configSubs, "config sub")
	shellSub := waitRecv(t, conn.shellSubs, "shell sub")

	postsBefore := postCount.Load()
	shellSub.Stream.Push(
		t3rpc.ShellStreamItem{
			Kind: "snapshot",
			Snapshot: &t3rpc.ShellSnapshot{
				SnapshotSequence: 1,
				Projects:         []t3rpc.ProjectShell{{ID: "p1", Title: "P1"}},
			},
		},
		t3rpc.ShellStreamItem{Kind: "thread.updated", Sequence: 2, Location: "active", Thread: &t3rpc.ThreadShell{ID: "t1", ProjectID: "p1", Title: "T1", UpdatedAt: "2026-11-30T01:00:00Z"}},
		t3rpc.ShellStreamItem{Kind: "thread.updated", Sequence: 3, Location: "active", Thread: &t3rpc.ThreadShell{ID: "t2", ProjectID: "p1", Title: "T2", UpdatedAt: "2026-11-30T02:00:00Z"}},
		t3rpc.ShellStreamItem{Kind: "thread.updated", Sequence: 4, Location: "active", Thread: &t3rpc.ThreadShell{ID: "t3", ProjectID: "p1", Title: "T3", UpdatedAt: "2026-11-30T03:00:00Z"}},
	)
	ui.WaitUntil(t, func() bool {
		return len(sess.Sidebar()) == 1 && len(sess.Sidebar()[0].Threads) == 3
	})
	if delta := postCount.Load() - postsBefore; delta >= 4 {
		t.Fatalf("expected readable frames to batch into fewer posts, got %d posts for 4 items", delta)
	}

	changesBefore := changeCount.Load()
	sidebarPtr := &sess.Sidebar()[0]
	postsSync := postCount.Load()
	shellSub.Stream.Push(t3rpc.ShellStreamItem{Kind: "synchronized"})
	ui.WaitUntil(t, func() bool { return postCount.Load() > postsSync })
	if changeCount.Load() != changesBefore {
		t.Fatalf("no-op synchronized frame triggered OnChange")
	}
	if &sess.Sidebar()[0] != sidebarPtr {
		t.Fatalf("no-op synchronized frame recomputed cached Sidebar")
	}
}

func TestSessionPairAndUserActions(t *testing.T) {
	now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
	clk := newFakeClock(now)
	store := &memStore{}
	ui := newUIRunner()
	conn := newFakeConn()

	issuedExp := now.Add(time.Hour)
	issuedTok := makeSessionToken(true, issuedExp)
	httpClient := &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			return jsonResponse(http.StatusOK, t3rpc.AccessTokenResponse{
				AccessToken:     issuedTok,
				IssuedTokenType: t3rpc.AccessTokenType,
				TokenType:       "DPoP",
				ExpiresIn:       3600,
			}), nil
		}),
	}

	dialedAuth := make(chan t3rpc.AuthConfig, 1)
	sess := New(Options{
		Store:      store,
		Post:       ui.Post,
		Clock:      clk,
		HTTPClient: httpClient,
		Dial: func(ctx context.Context, auth t3rpc.AuthConfig) (Conn, error) {
			dialedAuth <- auth
			return conn, nil
		},
	})
	defer sess.Close()

	sess.Start()
	ui.WaitUntil(t, func() bool { return sess.Status() == StatusUnpaired })

	sess.Pair("not a pairing link")
	if sess.PairError() == nil {
		t.Fatal("a bad link reports no pairing error")
	}
	if n := sess.PairCount(); n != 0 {
		t.Fatalf("PairCount after a bad link = %d, want 0", n)
	}

	sess.Pair("http://127.0.0.1:13773/pair#token=one-time-pair")
	auth := waitRecv(t, dialedAuth, "dial after Pair")
	if auth.BaseURL != "http://127.0.0.1:13773" || auth.AccessToken != issuedTok || auth.DPoPKey == nil {
		t.Fatalf("unexpected AuthConfig after Pair: %+v", auth)
	}
	ui.WaitUntil(t, func() bool { return sess.Status() == StatusConnected })
	if n := sess.PairCount(); n != 1 || sess.PairError() != nil {
		t.Fatalf("after pairing: PairCount %d, PairError %v; want 1 and none", n, sess.PairError())
	}

	saved, saves := store.Snapshot()
	if saves != 1 || saved.AccessToken != issuedTok || !saved.Renewable {
		t.Fatalf("Pair did not save credentials: saves=%d creds=%+v", saves, saved)
	}

	_ = waitRecv(t, conn.configSubs, "config sub")
	_ = waitRecv(t, conn.shellSubs, "shell sub")

	newThreadID := sess.CreateThread("", "devReplay", "approval")
	createCmdRaw := waitRecv(t, conn.commands, "thread.create command")
	createCmd, ok := createCmdRaw.(t3rpc.ThreadCreateCommand)
	if !ok {
		t.Fatalf("expected ThreadCreateCommand, got %T", createCmdRaw)
	}
	if conn.scratchCalls.Load() != 1 || createCmd.ProjectID != "proj-scratch" ||
		createCmd.ThreadID != newThreadID || createCmd.CommandID == "" ||
		createCmd.RuntimeMode != "approval-required" || createCmd.InteractionMode != "default" ||
		createCmd.ModelSelection.InstanceID != "devReplay" || createCmd.ModelSelection.Model != "approval" {
		t.Fatalf("unexpected ThreadCreateCommand: %+v", createCmd)
	}
	ui.WaitUntil(t, func() bool { return sess.SelectedThreadID() == newThreadID })

	thSub := waitRecv(t, conn.threadSubs, "auto-selected thread sub")

	// Send before thread snapshot arrives must fail with ErrThreadNotLoaded.
	sess.Send("too early", false)
	ui.WaitUntil(t, func() bool { return errors.Is(sess.ActionError(), ErrThreadNotLoaded) })

	thSub.Stream.Push(t3rpc.ThreadStreamItem{
		Kind:             "snapshot",
		SnapshotSequence: 1,
		Projection: &t3rpc.ThreadProjection{
			Thread:           t3rpc.ThreadSummary{ID: newThreadID},
			VisibleTurnItems: []t3rpc.ProjectedTurnItem{},
		},
	})
	ui.WaitUntil(t, func() bool { return sess.Thread().Loaded })

	// 1. Idle Send -> start_immediately + auto.
	sess.Send("hello idle", false)
	cmd1 := waitRecv(t, conn.commands, "idle Send").(t3rpc.MessageDispatchCommand)
	if cmd1.DispatchMode.Type != t3rpc.DispatchModeStartImmediately || cmd1.DeliveryIntent != t3rpc.DeliveryIntentAuto || cmd1.CommandID == "" || cmd1.MessageID == "" {
		t.Fatalf("unexpected idle Send command: %+v", cmd1)
	}

	thSub.Stream.Push(
		t3rpc.ThreadStreamItem{
			Kind:     "event",
			Sequence: 2,
			Event: &t3rpc.ThreadDomainEvent{
				ThreadID: newThreadID,
				Type:     "provider-session.attached",
				Payload:  json.RawMessage(`{"id":"ps-1","status":"running","capabilities":{"turns":{"supportsActiveSteering":true,"supportsInterrupt":true}}}`),
			},
		},
		t3rpc.ThreadStreamItem{
			Kind:     "event",
			Sequence: 3,
			Event: &t3rpc.ThreadDomainEvent{
				ThreadID: newThreadID,
				Type:     "run.created",
				Payload:  json.RawMessage(`{"id":"r1","threadId":"` + newThreadID + `","ordinal":1,"status":"running"}`),
			},
		},
	)
	ui.WaitUntil(t, func() bool { return sess.Thread().IsRunning() && sess.Thread().CanSteer() })

	// 2. Running + Enter -> start_immediately + steer.
	sess.Send("steer me", false)
	cmd2 := waitRecv(t, conn.commands, "steer Send").(t3rpc.MessageDispatchCommand)
	if cmd2.DispatchMode.Type != t3rpc.DispatchModeStartImmediately || cmd2.DeliveryIntent != t3rpc.DeliveryIntentSteer {
		t.Fatalf("unexpected steer Send command: %+v", cmd2)
	}

	// 3. Running + Cmd+Enter -> queue_after_active without deliveryIntent.
	sess.Send("queue me", true)
	cmd3 := waitRecv(t, conn.commands, "queue Send").(t3rpc.MessageDispatchCommand)
	if cmd3.DispatchMode.Type != t3rpc.DispatchModeQueueAfterActive || cmd3.DeliveryIntent != "" {
		t.Fatalf("unexpected queue Send command: %+v", cmd3)
	}

	// 4. RespondApproval -> runtime-request.respond.
	sess.RespondApproval("req-42", "accept")
	cmd4 := waitRecv(t, conn.commands, "RespondApproval").(t3rpc.RuntimeRequestRespondCommand)
	if cmd4.Type != t3rpc.CommandRuntimeRequestRespond || cmd4.RequestID != "req-42" || cmd4.Decision != "accept" || cmd4.CommandID == "" {
		t.Fatalf("unexpected RespondApproval command: %+v", cmd4)
	}

	// 5. Stop -> thread.stop.
	sess.Stop()
	cmd5 := waitRecv(t, conn.commands, "Stop").(t3rpc.ThreadStopCommand)
	if cmd5.Type != t3rpc.CommandThreadStop || cmd5.ThreadID != newThreadID || cmd5.CommandID == "" {
		t.Fatalf("unexpected Stop command: %+v", cmd5)
	}

	// 6. Action failure while connection drops MUST report ActionError (session is still open).
	conn.mu.Lock()
	conn.blockCmd = make(chan struct{})
	conn.mu.Unlock()
	sess.Stop()
	conn.Drop(errors.New("socket dropped mid-command"))
	ui.WaitUntil(t, func() bool { return sess.ActionError() != nil })
}

// connectedSession starts a session on stored credentials whose first dial reaches conn;
// later dials fail, so a dropped conn leaves it reconnecting.
func connectedSession(t *testing.T, conn *fakeConn) (*Session, *uiRunner) {
	t.Helper()
	now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
	store := &memStore{}
	_ = store.Save(makeTestCreds(t, "http://127.0.0.1:13773", false, now.Add(time.Hour)))
	ui := newUIRunner()
	var dials atomic.Int32
	sess := New(Options{
		Store: store,
		Post:  ui.Post,
		Clock: newFakeClock(now),
		Dial: func(ctx context.Context, auth t3rpc.AuthConfig) (Conn, error) {
			if dials.Add(1) == 1 {
				return conn, nil
			}
			return nil, errors.New("offline")
		},
	})
	t.Cleanup(sess.Close)
	sess.Start()
	ui.WaitUntil(t, func() bool { return sess.Status() == StatusConnected })
	return sess, ui
}

func loadThread(t *testing.T, sess *Session, ui *uiRunner, conn *fakeConn, id string, items ...t3rpc.ThreadStreamItem) {
	t.Helper()
	sess.SelectThread(id)
	sub := waitRecv(t, conn.threadSubs, "thread sub "+id)
	sub.Stream.Push(t3rpc.ThreadStreamItem{
		Kind:             "snapshot",
		SnapshotSequence: 1,
		Projection:       &t3rpc.ThreadProjection{Thread: t3rpc.ThreadSummary{ID: id}, VisibleTurnItems: []t3rpc.ProjectedTurnItem{}},
	})
	sub.Stream.Push(items...)
	ui.WaitUntil(t, func() bool { return sess.Thread().Loaded && sess.Thread().Sequence == int64(1+len(items)) })
}

func blockCommands(conn *fakeConn) chan struct{} {
	block := make(chan struct{})
	conn.mu.Lock()
	conn.blockCmd = block
	conn.mu.Unlock()
	return block
}

func TestRespondApprovalHoldsTheRequestUntilTheServerReplies(t *testing.T) {
	conn := newFakeConn()
	sess, ui := connectedSession(t, conn)
	loadThread(t, sess, ui, conn, "th-1")
	block := blockCommands(conn)

	sess.RespondApproval("req-1", "accept")
	if !sess.IsApprovalResponding("req-1") {
		t.Fatal("an answer in flight is not held")
	}
	sess.RespondApproval("req-1", "decline")
	sess.SelectThread("th-2")
	if !sess.IsApprovalResponding("req-1") {
		t.Fatal("switching threads dropped the answer in flight")
	}

	close(block)
	cmd := waitRecv(t, conn.commands, "runtime-request.respond").(t3rpc.RuntimeRequestRespondCommand)
	if cmd.RequestID != "req-1" || cmd.Decision != "accept" {
		t.Fatalf("unexpected answer: %+v", cmd)
	}
	ui.WaitUntil(t, func() bool { return !sess.IsApprovalResponding("req-1") })
	sess.Close() // waits for every command in flight
	select {
	case extra := <-conn.commands:
		t.Fatalf("a second answer to an answered request went out: %+v", extra)
	default:
	}
}

func TestRespondApprovalLetsGoWhenTheCallFails(t *testing.T) {
	conn := newFakeConn()
	sess, ui := connectedSession(t, conn)
	loadThread(t, sess, ui, conn, "th-1")
	conn.mu.Lock()
	conn.dispatchErr = errors.New("rejected")
	conn.mu.Unlock()

	sess.RespondApproval("req-1", "accept")
	ui.WaitUntil(t, func() bool { return !sess.IsApprovalResponding("req-1") && sess.ActionError() != nil })
}

func TestRespondApprovalLetsGoWhenTheConnectionDrops(t *testing.T) {
	conn := newFakeConn()
	sess, ui := connectedSession(t, conn)
	loadThread(t, sess, ui, conn, "th-1")
	blockCommands(conn)

	sess.RespondApproval("req-1", "accept")
	conn.Drop(errors.New("socket dropped"))
	ui.WaitUntil(t, func() bool { return !sess.IsApprovalResponding("req-1") })
	ui.WaitUntil(t, func() bool { return sess.Status() == StatusReconnecting })

	sess.RespondApproval("req-2", "accept")
	if sess.IsApprovalResponding("req-2") {
		t.Fatal("an answer without a connection is held")
	}
	ui.WaitUntil(t, func() bool { return errors.Is(sess.ActionError(), ErrNotConnected) })
}

func TestRespondApprovalIsForgottenOnAnotherServer(t *testing.T) {
	now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
	store := &memStore{}
	_ = store.Save(makeTestCreds(t, "http://127.0.0.1:13773", false, now.Add(time.Hour)))
	ui := newUIRunner()
	conn1, conn2 := newFakeConn(), newFakeConn()
	httpClient := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		return jsonResponse(http.StatusOK, t3rpc.AccessTokenResponse{
			AccessToken:     makeSessionToken(false, now.Add(2*time.Hour)),
			IssuedTokenType: t3rpc.AccessTokenType,
			TokenType:       "DPoP",
			ExpiresIn:       3600,
		}), nil
	})}
	sess := New(Options{
		Store: store, Post: ui.Post, Clock: newFakeClock(now), HTTPClient: httpClient,
		Dial: func(ctx context.Context, auth t3rpc.AuthConfig) (Conn, error) {
			if auth.BaseURL == "http://127.0.0.1:13773" {
				return conn1, nil
			}
			return conn2, nil
		},
	})
	defer sess.Close()
	sess.Start()
	ui.WaitUntil(t, func() bool { return sess.Status() == StatusConnected })
	loadThread(t, sess, ui, conn1, "th-1")
	blockCommands(conn1)
	sess.RespondApproval("req-1", "accept")

	sess.Pair("http://127.0.0.1:14000/pair#token=new-server")
	ui.WaitUntil(t, func() bool { return sess.BaseURL() == "http://127.0.0.1:14000" })
	if sess.IsApprovalResponding("req-1") {
		t.Fatal("an answer to the old server is still held")
	}
}

func TestNewerPairCancelsTheOlderAndDropsItsFailure(t *testing.T) {
	now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
	ui := newUIRunner()
	conn := newFakeConn()
	firstCancelled := make(chan struct{})
	releaseFirst, releaseSecond := make(chan struct{}), make(chan struct{})
	httpClient := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if r.URL.Host == "127.0.0.1:13773" {
			<-r.Context().Done()
			close(firstCancelled)
			<-releaseFirst
			return jsonResponse(http.StatusUnauthorized, map[string]string{"error": "invalid_grant"}), nil
		}
		<-releaseSecond
		return jsonResponse(http.StatusOK, t3rpc.AccessTokenResponse{
			AccessToken:     makeSessionToken(true, now.Add(time.Hour)),
			IssuedTokenType: t3rpc.AccessTokenType,
			TokenType:       "DPoP",
			ExpiresIn:       3600,
		}), nil
	})}
	sess := New(Options{
		Store: &memStore{}, Post: ui.Post, Clock: newFakeClock(now), HTTPClient: httpClient,
		Dial: func(ctx context.Context, auth t3rpc.AuthConfig) (Conn, error) { return conn, nil },
	})

	sess.Pair("http://127.0.0.1:13773/pair#token=first")
	sess.Pair("http://127.0.0.1:14000/pair#token=second")
	waitRecv(t, firstCancelled, "first exchange cancelled")
	close(releaseSecond)
	ui.WaitUntil(t, func() bool { return sess.Status() == StatusConnected && sess.PairCount() == 1 })

	// The older exchange fails after the newer one paired; Close waits for it to end.
	close(releaseFirst)
	sess.Close()
	ui.Drain()
	if err := sess.PairError(); err != nil {
		t.Errorf("the cancelled pairing reported %v", err)
	}
	if sess.BaseURL() != "http://127.0.0.1:14000" {
		t.Errorf("paired with %q, want the newer link's server", sess.BaseURL())
	}
}

func TestPairErrorLeavesActionErrorAlone(t *testing.T) {
	conn := newFakeConn()
	sess, ui := connectedSession(t, conn)
	sess.Stop() // no thread: an action error
	ui.WaitUntil(t, func() bool { return sess.ActionError() != nil })

	sess.Pair("not a pairing link")
	if sess.PairError() == nil {
		t.Fatal("a bad link reports no pairing error")
	}
	if !errors.Is(sess.ActionError(), ErrNoThread) {
		t.Errorf("pairing replaced the action error with %v", sess.ActionError())
	}
}

func TestSendQueuesWhenTheActiveRunCannotSteer(t *testing.T) {
	conn := newFakeConn()
	sess, ui := connectedSession(t, conn)
	loadThread(t, sess, ui, conn, "th-1",
		t3rpc.ThreadStreamItem{Kind: "event", Sequence: 2, Event: &t3rpc.ThreadDomainEvent{
			ThreadID: "th-1",
			Type:     "provider-session.attached",
			Payload:  json.RawMessage(`{"id":"ps-1","status":"running","capabilities":{"turns":{"supportsActiveSteering":false,"supportsInterrupt":false}}}`),
		}},
		t3rpc.ThreadStreamItem{Kind: "event", Sequence: 3, Event: &t3rpc.ThreadDomainEvent{
			ThreadID: "th-1",
			Type:     "run.created",
			Payload:  json.RawMessage(`{"id":"r1","threadId":"th-1","ordinal":1,"status":"running"}`),
		}},
	)
	if !sess.Thread().IsRunning() || sess.Thread().CanSteer() {
		t.Fatalf("thread running %v, can steer %v; want running without steering", sess.Thread().IsRunning(), sess.Thread().CanSteer())
	}
	if !sess.Send("after this", false) {
		t.Fatal("Send reported a message that went out as not sent")
	}
	cmd := waitRecv(t, conn.commands, "queued Send").(t3rpc.MessageDispatchCommand)
	if cmd.DispatchMode.Type != t3rpc.DispatchModeQueueAfterActive || cmd.DeliveryIntent != "" {
		t.Fatalf("Enter on a run that cannot steer sent %+v, want queue_after_active without deliveryIntent", cmd)
	}
}

func TestSendReportsAMessageThatDidNotGoOut(t *testing.T) {
	conn := newFakeConn()
	sess, ui := connectedSession(t, conn)
	if sess.Send("no thread", false) {
		t.Error("Send without a thread reported the message sent")
	}
	loadThread(t, sess, ui, conn, "th-1")
	conn.Drop(errors.New("socket dropped"))
	ui.WaitUntil(t, func() bool { return sess.Status() == StatusReconnecting })
	if sess.Send("offline", false) {
		t.Error("Send without a connection reported the message sent")
	}
}

func TestCreateThreadInAProjectSkipsTheScratchProject(t *testing.T) {
	conn := newFakeConn()
	sess, ui := connectedSession(t, conn)
	threadID := sess.CreateThread("p-1", "codex", "gpt-5")
	cmd := waitRecv(t, conn.commands, "thread.create").(t3rpc.ThreadCreateCommand)
	if cmd.ProjectID != "p-1" || conn.scratchCalls.Load() != 0 {
		t.Fatalf("project %q with %d scratch calls; want p-1 and none", cmd.ProjectID, conn.scratchCalls.Load())
	}
	ui.WaitUntil(t, func() bool { return sess.SelectedThreadID() == threadID })
}

func TestCreateThreadReportsAScratchFailureAndSelectsNothing(t *testing.T) {
	conn := newFakeConn()
	conn.scratchErr = errors.New("threads without a project are off")
	sess, ui := connectedSession(t, conn)
	sess.CreateThread("", "codex", "gpt-5")
	ui.WaitUntil(t, func() bool { return sess.ActionError() != nil })
	if !errors.Is(sess.ActionError(), conn.scratchErr) {
		t.Errorf("ActionError = %v, want the scratch failure", sess.ActionError())
	}
	if sess.SelectedThreadID() != "" {
		t.Errorf("a thread that was not created is selected: %q", sess.SelectedThreadID())
	}
	select {
	case cmd := <-conn.commands:
		t.Errorf("thread.create went out without a project: %+v", cmd)
	default:
	}
}

// A pairing a newer Pair replaced reports nothing, even if its failure comes late.
func TestPairErrorOnlyComesFromTheLatestPairing(t *testing.T) {
	ui := newUIRunner()
	block := make(chan struct{})
	httpClient := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		<-block
		return nil, r.Context().Err()
	})}
	sess := New(Options{Store: &memStore{}, Post: ui.Post, HTTPClient: httpClient})
	defer sess.Close()
	defer close(block) // first: Close waits for the exchanges it holds

	sess.Pair("http://127.0.0.1:13773/pair#token=first")
	staleGen := sess.pairGen
	sess.Pair("http://127.0.0.1:13773/pair#token=second")
	sess.postPairError(staleGen, errors.New("stale"))
	ui.Drain()
	if err := sess.PairError(); err != nil {
		t.Fatalf("a replaced pairing reported %v", err)
	}
	sess.postPairError(sess.pairGen, errors.New("current"))
	ui.WaitUntil(t, func() bool { return sess.PairError() != nil })
}

func TestRefusedPairingIsAPairError(t *testing.T) {
	ui := newUIRunner()
	httpClient := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		return jsonResponse(http.StatusUnauthorized, map[string]string{"error": "invalid_grant"}), nil
	})}
	sess := New(Options{Store: &memStore{}, Post: ui.Post, HTTPClient: httpClient})
	defer sess.Close()

	sess.Pair("http://127.0.0.1:13773/pair#token=used")
	ui.WaitUntil(t, func() bool { return sess.PairError() != nil })
	if sess.ActionError() != nil {
		t.Errorf("a refused pairing also set ActionError %v", sess.ActionError())
	}
}
