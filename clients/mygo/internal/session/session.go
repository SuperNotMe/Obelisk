package session

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"sync"
	"time"

	"obelisk/clients/mygo/internal/creds"
	"obelisk/clients/mygo/internal/state"
	"obelisk/clients/mygo/internal/t3rpc"
)

const (
	defaultClientLabel = "T3 Code (mygo)"
	renewLeadTime      = 60 * time.Second
	requestTimeout     = 15 * time.Second
)

// Phase 1 defaults for new threads and active-run Enter behavior.
// Future settings replace reads of this struct without changing call sites.
var threadDefaults = struct {
	runtimeMode      string
	interactionMode  string
	followUpBehavior state.FollowUpBehavior
}{
	runtimeMode:      "approval-required",
	interactionMode:  "default",
	followUpBehavior: state.DefaultFollowUpBehavior,
}

type Status string

const (
	StatusUnpaired     Status = "unpaired"
	StatusConnecting   Status = "connecting"
	StatusConnected    Status = "connected"
	StatusReconnecting Status = "reconnecting"
	StatusAuthExpired  Status = "auth_expired"
)

type Options struct {
	Store       creds.CredentialStore
	Post        func(func())
	Clock       Clock
	Dial        DialFunc
	HTTPClient  *http.Client
	ClientLabel string
	OnChange    func()
}

// Session manages the server connection, DPoP token lifecycle, and stream subscriptions.
//
// Threading rules:
//   - UI-thread only (no locking): all getters (Status, BaseURL, TokenExpiresAt, TokenRenewable,
//     LastError, ActionError, PairError, NextRetryAt, SelectedThreadID, PairCount,
//     IsApprovalResponding, Shell, Config, Thread, Sidebar, SelectableProviders, QueuedMessages,
//     PendingApprovals) and UI actions (Pair, SelectThread, Send, Stop, RespondApproval, CreateThread).
//   - Safe from any goroutine: Start, Close, RetryNow.
type Session struct {
	store       creds.CredentialStore
	post        func(func())
	clock       Clock
	dial        DialFunc
	httpClient  *http.Client
	clientLabel string
	onChange    func()

	rootCtx    context.Context
	rootCancel context.CancelFunc
	wg         sync.WaitGroup
	retryCh    chan struct{}

	// UI-thread-only fields: read and written exclusively on the UI thread / inside post.
	status              Status
	baseURL             string
	tokenExpiresAt      time.Time
	tokenRenewable      bool
	lastError           error
	actionError         error
	pairError           error
	nextRetryAt         time.Time
	selectedThreadID    string
	pairCount           uint64
	threadGen           uint64
	shell               state.ShellState
	config              state.ConfigState
	thread              state.ThreadState
	sidebar             []state.SidebarProject
	selectableProviders []state.SelectableProvider
	queuedMessages      []state.QueuedMessage
	pendingApprovals    []state.PendingApproval
	respondingApprovals map[string]struct{}

	// Shared coordination state between UI actions and network goroutines.
	mu              sync.Mutex
	closed          bool
	creds           creds.Credentials
	hasCreds        bool
	dpopKey         *t3rpc.DPoPKey
	pairGen         uint64
	pairCancel      context.CancelFunc
	supCancel       context.CancelFunc
	supDone         chan struct{}
	conn            Conn
	connCtx         context.Context
	connWG          *sync.WaitGroup
	netShellSeq     int64
	netShellHasSeq  bool
	netThreadID     string
	netThreadGen    uint64
	netThreadSeq    int64
	netThreadHasSeq bool
	threadCancel    context.CancelFunc
}

func New(opts Options) *Session {
	if opts.Post == nil {
		panic("session: Options.Post is required")
	}
	store := opts.Store
	if store == nil {
		store = creds.NewDefaultStore()
	}
	clock := opts.Clock
	if clock == nil {
		clock = realClock{}
	}
	dial := opts.Dial
	if dial == nil {
		dial = newDefaultDial(opts.HTTPClient, clock)
	}
	label := opts.ClientLabel
	if label == "" {
		label = defaultClientLabel
	}
	rootCtx, rootCancel := context.WithCancel(context.Background())
	return &Session{
		store:       store,
		post:        opts.Post,
		clock:       clock,
		dial:        dial,
		httpClient:  opts.HTTPClient,
		clientLabel: label,
		onChange:    opts.OnChange,
		rootCtx:     rootCtx,
		rootCancel:  rootCancel,
		retryCh:     make(chan struct{}, 1),
		// Start loads the credentials before the session knows it is unpaired,
		// so the first frame does not open the pairing window for a paired user.
		status: StatusConnecting,
	}
}

// Start loads the stored credentials off the UI thread, as a keychain prompt can block it, then connects.
func (s *Session) Start() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	gen := s.pairGen
	s.wg.Add(1)
	s.mu.Unlock()

	s.setStatus(StatusConnecting, nil, time.Time{})
	go func() {
		defer s.wg.Done()
		loaded, key, err := s.loadCreds()

		s.mu.Lock()
		if s.closed || s.pairGen != gen {
			s.mu.Unlock()
			return
		}
		if loaded == nil {
			s.mu.Unlock()
			s.setStatus(StatusUnpaired, err, time.Time{})
			return
		}
		s.creds = *loaded
		s.hasCreds = true
		s.dpopKey = key
		s.mu.Unlock()

		s.postUI(func() {
			s.status = StatusConnecting
			s.baseURL = loaded.BaseURL
			s.tokenExpiresAt = loaded.ExpiresAt
			s.tokenRenewable = loaded.Renewable
			s.lastError = nil
			s.nextRetryAt = time.Time{}
			s.notifyChange()
		})

		s.mu.Lock()
		if !s.closed && s.pairGen == gen {
			s.startSupervisorLocked()
		}
		s.mu.Unlock()
	}()
}

// loadCreds returns nil credentials when the session must pair, with the reason if it is an error.
func (s *Session) loadCreds() (*creds.Credentials, *t3rpc.DPoPKey, error) {
	loaded, err := s.store.Load()
	if errors.Is(err, creds.ErrNotFound) {
		return nil, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	if loaded.BaseURL == "" || loaded.AccessToken == "" {
		return nil, nil, nil
	}
	var key *t3rpc.DPoPKey
	if len(loaded.DPoPKeyJWK) > 0 {
		key, err = t3rpc.ParseDPoPKeyJWK(loaded.DPoPKeyJWK)
		if err != nil {
			return nil, nil, fmt.Errorf("parse stored DPoP key: %w", err)
		}
	}
	return &loaded, key, nil
}

func (s *Session) Close() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	s.mu.Unlock()

	s.rootCancel()
	s.wg.Wait()
}

// Pair exchanges a pairing link for credentials. A newer call cancels an older one, whose
// late failure is dropped, so PairError only reports the pairing the user waits for.
func (s *Session) Pair(pairingURL string) {
	target, err := t3rpc.ParsePairingURL(pairingURL)

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.pairGen++
	gen := s.pairGen
	if s.pairCancel != nil {
		s.pairCancel()
		s.pairCancel = nil
	}
	if err != nil {
		s.mu.Unlock()
		s.pairError = err
		s.notifyChange()
		return
	}
	pairCtx, pairCancel := context.WithCancel(s.rootCtx)
	s.pairCancel = pairCancel
	s.wg.Add(1)
	s.mu.Unlock()

	s.pairError = nil
	s.notifyChange()
	go func() {
		defer s.wg.Done()
		defer pairCancel()
		fail := func(err error) {
			if s.rootCtx.Err() == nil {
				s.postPairError(gen, err)
			}
		}
		key, err := t3rpc.GenerateDPoPKey()
		if err != nil {
			fail(err)
			return
		}
		authClient := t3rpc.AuthClient{
			HTTP:    s.httpClient,
			BaseURL: target.BaseURL,
			Key:     key,
			Now:     s.clock.Now,
		}
		exchCtx, exchCancel := context.WithTimeout(pairCtx, requestTimeout)
		tok, err := authClient.ExchangePairing(exchCtx, target.Credential, s.clientLabel)
		exchCancel()
		if err != nil {
			fail(err)
			return
		}
		jwk, err := key.MarshalJWK()
		if err != nil {
			fail(err)
			return
		}
		nextCreds := creds.Credentials{
			BaseURL:     target.BaseURL,
			AccessToken: tok.AccessToken,
			ExpiresAt:   tok.ExpiresAt,
			Renewable:   tok.Renewable,
			DPoPKeyJWK:  jwk,
		}

		s.mu.Lock()
		if s.closed || s.pairGen != gen {
			s.mu.Unlock()
			return
		}
		oldCancel := s.supCancel
		oldDone := s.supDone
		oldBaseURL := s.creds.BaseURL
		s.mu.Unlock()

		if oldCancel != nil {
			oldCancel()
		}
		if oldDone != nil {
			select {
			case <-oldDone:
			case <-pairCtx.Done():
				return
			}
		}

		baseChanged := oldBaseURL != "" && oldBaseURL != nextCreds.BaseURL

		s.mu.Lock()
		if s.closed || s.pairGen != gen {
			s.mu.Unlock()
			return
		}
		s.creds = nextCreds
		s.hasCreds = true
		s.dpopKey = key
		s.netShellHasSeq = false
		s.netShellSeq = 0
		s.netThreadHasSeq = false
		s.netThreadSeq = 0
		if baseChanged {
			s.netThreadID = ""
		}
		s.mu.Unlock()

		saveErr := s.store.Save(nextCreds)

		s.postUI(func() {
			s.status = StatusConnecting
			s.baseURL = nextCreds.BaseURL
			s.tokenExpiresAt = nextCreds.ExpiresAt
			s.tokenRenewable = nextCreds.Renewable
			s.lastError = nil
			// Pairing worked; the dialog closes, and the composer tells that it will not last a restart.
			s.actionError = saveErr
			s.nextRetryAt = time.Time{}
			s.pairCount++
			if baseChanged {
				s.shell = state.ShellState{}
				s.config = state.ConfigState{}
				s.thread = state.ThreadState{}
				s.sidebar = nil
				s.selectableProviders = nil
				s.queuedMessages = nil
				s.pendingApprovals = nil
				s.respondingApprovals = nil
				s.selectedThreadID = ""
				s.threadGen++
			}
			s.notifyChange()
		})

		s.mu.Lock()
		if !s.closed && s.pairGen == gen {
			s.startSupervisorLocked()
		}
		s.mu.Unlock()
	}()
}

func (s *Session) RetryNow() {
	select {
	case s.retryCh <- struct{}{}:
	default:
	}
}

func (s *Session) Status() Status                                  { return s.status }
func (s *Session) BaseURL() string                                 { return s.baseURL }
func (s *Session) TokenExpiresAt() time.Time                       { return s.tokenExpiresAt }
func (s *Session) TokenRenewable() bool                            { return s.tokenRenewable }
func (s *Session) LastError() error                                { return s.lastError }
func (s *Session) ActionError() error                              { return s.actionError }
func (s *Session) PairError() error                                { return s.pairError }
func (s *Session) NextRetryAt() time.Time                          { return s.nextRetryAt }
func (s *Session) SelectedThreadID() string                        { return s.selectedThreadID }
func (s *Session) PairCount() uint64                               { return s.pairCount }
func (s *Session) Shell() *state.ShellState                        { return &s.shell }
func (s *Session) Config() *state.ConfigState                      { return &s.config }
func (s *Session) Thread() *state.ThreadState                      { return &s.thread }
func (s *Session) Sidebar() []state.SidebarProject                 { return s.sidebar }
func (s *Session) SelectableProviders() []state.SelectableProvider { return s.selectableProviders }
func (s *Session) QueuedMessages() []state.QueuedMessage           { return s.queuedMessages }
func (s *Session) PendingApprovals() []state.PendingApproval       { return s.pendingApprovals }

func (s *Session) startSupervisorLocked() {
	supCtx, supCancel := context.WithCancel(s.rootCtx)
	done := make(chan struct{})
	s.supCancel = supCancel
	s.supDone = done
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		defer close(done)
		s.runSupervisor(supCtx)
	}()
}

func (s *Session) runSupervisor(ctx context.Context) {
	attempt := 0
	for {
		if ctx.Err() != nil {
			return
		}

		c, key, ok := s.currentCreds()
		if !ok {
			s.setStatus(StatusUnpaired, nil, time.Time{})
			return
		}

		renewedThisAttempt := false
		if c.Renewable && key != nil && !c.ExpiresAt.IsZero() && !s.clock.Now().Before(c.ExpiresAt.Add(-renewLeadTime)) {
			updated, err := s.renewAndSave(ctx, c, key)
			if err != nil {
				if ctx.Err() != nil {
					return
				}
				if t3rpc.IsAuthError(err) {
					s.setStatus(StatusAuthExpired, err, time.Time{})
					return
				}
				if !s.waitBackoff(ctx, attempt, err) {
					return
				}
				attempt++
				continue
			}
			c = updated
			renewedThisAttempt = true
		}

		conn, err := s.dialWithTimeout(ctx, t3rpc.AuthConfig{
			BaseURL:     c.BaseURL,
			AccessToken: c.AccessToken,
			DPoPKey:     key,
		})
		if err != nil && t3rpc.IsAuthError(err) && c.Renewable && key != nil && !renewedThisAttempt {
			updated, renewErr := s.renewAndSave(ctx, c, key)
			if renewErr == nil {
				c = updated
				conn, err = s.dialWithTimeout(ctx, t3rpc.AuthConfig{
					BaseURL:     c.BaseURL,
					AccessToken: c.AccessToken,
					DPoPKey:     key,
				})
			} else if ctx.Err() != nil {
				return
			} else if t3rpc.IsAuthError(renewErr) {
				s.setStatus(StatusAuthExpired, renewErr, time.Time{})
				return
			} else {
				err = renewErr
			}
		}

		if err != nil {
			if ctx.Err() != nil {
				return
			}
			if t3rpc.IsAuthError(err) {
				s.setStatus(StatusAuthExpired, err, time.Time{})
				return
			}
			if !s.waitBackoff(ctx, attempt, err) {
				return
			}
			attempt++
			continue
		}

		attempt = 0
		connErr := s.runConnection(ctx, conn, c, key)
		if ctx.Err() != nil {
			return
		}
		if t3rpc.IsAuthError(connErr) {
			s.setStatus(StatusAuthExpired, connErr, time.Time{})
			return
		}
		if !s.waitBackoff(ctx, attempt, connErr) {
			return
		}
		attempt++
	}
}

func (s *Session) dialWithTimeout(ctx context.Context, auth t3rpc.AuthConfig) (Conn, error) {
	dialCtx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	return s.dial(dialCtx, auth)
}

func (s *Session) runConnection(ctx context.Context, conn Conn, c creds.Credentials, key *t3rpc.DPoPKey) error {
	connCtx, connCancel := context.WithCancel(ctx)
	var connWG sync.WaitGroup

	var (
		authErrMu sync.Mutex
		authErr   error
	)
	recordAuthErr := func(err error) {
		authErrMu.Lock()
		if authErr == nil {
			authErr = err
		}
		authErrMu.Unlock()
		_ = conn.Close()
	}

	s.mu.Lock()
	s.conn = conn
	s.connCtx = connCtx
	s.connWG = &connWG
	threadID := s.netThreadID
	threadGen := s.netThreadGen
	var threadCtx context.Context
	if threadID != "" {
		var threadCancel context.CancelFunc
		threadCtx, threadCancel = context.WithCancel(connCtx)
		s.threadCancel = threadCancel
		connWG.Add(1)
	}
	connWG.Add(2)
	if c.Renewable && key != nil && !c.ExpiresAt.IsZero() {
		connWG.Add(1)
	}
	s.mu.Unlock()

	s.setStatus(StatusConnected, nil, time.Time{})

	go func() {
		defer connWG.Done()
		s.runConfigSubscription(connCtx, conn)
	}()
	go func() {
		defer connWG.Done()
		s.runShellSubscription(connCtx, conn)
	}()
	if threadID != "" {
		go func() {
			defer connWG.Done()
			s.runThreadSubscription(threadCtx, conn, threadID, threadGen)
		}()
	}
	if c.Renewable && key != nil && !c.ExpiresAt.IsZero() {
		go func() {
			defer connWG.Done()
			s.runTokenRenewalLoop(connCtx, c, key, recordAuthErr)
		}()
	}

	select {
	case <-conn.Done():
	case <-ctx.Done():
		_ = conn.Close()
	}

	s.mu.Lock()
	s.conn = nil
	s.connCtx = nil
	s.connWG = nil
	oldThreadCancel := s.threadCancel
	s.threadCancel = nil
	s.mu.Unlock()

	if oldThreadCancel != nil {
		oldThreadCancel()
	}
	connCancel()
	connWG.Wait()

	authErrMu.Lock()
	err := authErr
	authErrMu.Unlock()
	if err != nil {
		return err
	}
	return conn.Err()
}

func (s *Session) runTokenRenewalLoop(
	ctx context.Context,
	c creds.Credentials,
	key *t3rpc.DPoPKey,
	onAuthError func(error),
) {
	renewAttempt := 0
	for {
		if ctx.Err() != nil {
			return
		}
		var wait time.Duration
		if renewAttempt == 0 {
			wait = c.ExpiresAt.Add(-renewLeadTime).Sub(s.clock.Now())
			if wait < 0 {
				wait = 0
			}
		} else {
			wait = reconnectDelay(renewAttempt - 1)
		}

		timer := s.clock.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C():
		}

		updated, err := s.renewAndSave(ctx, c, key)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			if t3rpc.IsAuthError(err) {
				onAuthError(err)
				return
			}
			renewAttempt++
			continue
		}
		c = updated
		renewAttempt = 0
		if !c.Renewable || c.ExpiresAt.IsZero() {
			return
		}
	}
}

func (s *Session) renewAndSave(ctx context.Context, c creds.Credentials, key *t3rpc.DPoPKey) (creds.Credentials, error) {
	authClient := t3rpc.AuthClient{
		HTTP:    s.httpClient,
		BaseURL: c.BaseURL,
		Key:     key,
		Now:     s.clock.Now,
	}
	renewCtx, cancel := context.WithTimeout(ctx, requestTimeout)
	tok, err := authClient.Renew(renewCtx, c.AccessToken)
	cancel()
	if err != nil {
		return creds.Credentials{}, err
	}
	updated := c
	updated.AccessToken = tok.AccessToken
	updated.ExpiresAt = tok.ExpiresAt
	updated.Renewable = tok.Renewable

	s.mu.Lock()
	if s.hasCreds && s.creds.BaseURL == updated.BaseURL {
		s.creds = updated
	}
	s.mu.Unlock()

	saveErr := s.store.Save(updated)

	s.postUI(func() {
		s.tokenExpiresAt = updated.ExpiresAt
		s.tokenRenewable = updated.Renewable
		if saveErr != nil {
			s.lastError = saveErr
		}
		s.notifyChange()
	})
	return updated, nil
}

func (s *Session) waitBackoff(ctx context.Context, attempt int, cause error) bool {
	delay := reconnectDelay(attempt)
	nextAt := s.clock.Now().Add(delay)
	s.setStatus(StatusReconnecting, cause, nextAt)

	// Drain stale RetryNow signals queued before backoff began.
	select {
	case <-s.retryCh:
	default:
	}

	timer := s.clock.NewTimer(delay)
	defer timer.Stop()

	select {
	case <-ctx.Done():
		return false
	case <-timer.C():
		return true
	case <-s.retryCh:
		return true
	}
}

func reconnectDelay(attempt int) time.Duration {
	delays := [...]time.Duration{
		500 * time.Millisecond,
		1 * time.Second,
		2 * time.Second,
		4 * time.Second,
		8 * time.Second,
		15 * time.Second,
	}
	if attempt < 0 {
		attempt = 0
	}
	if attempt >= len(delays) {
		return delays[len(delays)-1]
	}
	return delays[attempt]
}

func (s *Session) currentCreds() (creds.Credentials, *t3rpc.DPoPKey, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.creds, s.dpopKey, s.hasCreds
}

func (s *Session) setStatus(status Status, lastErr error, nextRetryAt time.Time) {
	s.postUI(func() {
		s.status = status
		s.lastError = lastErr
		s.nextRetryAt = nextRetryAt
		s.notifyChange()
	})
}

// postPairError reports a failure of pairing gen unless a newer Pair took its place.
func (s *Session) postPairError(gen uint64, err error) {
	s.postUI(func() {
		s.mu.Lock()
		current := s.pairGen == gen
		s.mu.Unlock()
		if current {
			s.pairError = err
			s.notifyChange()
		}
	})
}

func (s *Session) postActionError(err error) {
	s.postUI(func() {
		s.actionError = err
		s.notifyChange()
	})
}

func (s *Session) postUI(fn func()) {
	s.post(fn)
}

func (s *Session) notifyChange() {
	if s.onChange != nil {
		s.onChange()
	}
}
