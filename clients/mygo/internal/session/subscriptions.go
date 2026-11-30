package session

import (
	"context"
	"encoding/json"
	"errors"

	"obelisk/clients/mygo/internal/state"
	"obelisk/clients/mygo/internal/t3rpc"
)

const maxReadBatch = 64

var errStaleGeneration = errors.New("stale thread generation")

type subscriptionSpec[T any] struct {
	subscribe  func(ctx context.Context) (Stream[T], error)
	applyBatch func(batch []T) error
	resetState func() bool
}

func readBatch[T any](ctx context.Context, stream Stream[T]) ([]T, error) {
	first, err := stream.Next(ctx)
	if err != nil {
		return nil, err
	}
	batch := make([]T, 1, 8)
	batch[0] = first
	for len(batch) < maxReadBatch {
		item, ok, err := stream.TryNext()
		if ok {
			batch = append(batch, item)
			continue
		}
		if err != nil {
			if isJSONDecodeError(err) {
				return nil, err
			}
			return batch, nil
		}
		break
	}
	return batch, nil
}

func isJSONDecodeError(err error) bool {
	var syntaxErr *json.SyntaxError
	var typeErr *json.UnmarshalTypeError
	return errors.As(err, &syntaxErr) || errors.As(err, &typeErr)
}

func isConnClosed(conn Conn) bool {
	select {
	case <-conn.Done():
		return true
	default:
		return false
	}
}

func runSubscription[T any](s *Session, ctx context.Context, conn Conn, spec subscriptionSpec[T]) {
	failures := 0
	for ctx.Err() == nil && !isConnClosed(conn) {
		stream, err := spec.subscribe(ctx)
		if err != nil {
			if ctx.Err() != nil || isConnClosed(conn) {
				return
			}
			if !s.waitSubBackoff(ctx, conn, failures) {
				return
			}
			failures++
			continue
		}

		for ctx.Err() == nil && !isConnClosed(conn) {
			batch, err := readBatch(ctx, stream)
			if err != nil {
				_ = stream.Close()
				if ctx.Err() != nil || isConnClosed(conn) {
					return
				}
				if isJSONDecodeError(err) {
					if !s.postReset(ctx, spec.resetState) {
						return
					}
				}
				if !s.waitSubBackoff(ctx, conn, failures) {
					return
				}
				failures++
				break
			}

			done := make(chan error, 1)
			s.postUI(func() {
				done <- spec.applyBatch(batch)
			})
			var applyErr error
			select {
			case applyErr = <-done:
			case <-ctx.Done():
				_ = stream.Close()
				return
			}
			if errors.Is(applyErr, errStaleGeneration) {
				_ = stream.Close()
				return
			}
			if applyErr != nil {
				_ = stream.Close()
				if ctx.Err() != nil || isConnClosed(conn) {
					return
				}
				if !s.waitSubBackoff(ctx, conn, failures) {
					return
				}
				failures++
				break
			}
			failures = 0
		}
	}
}

func (s *Session) postReset(ctx context.Context, reset func() bool) bool {
	done := make(chan bool, 1)
	s.postUI(func() {
		done <- reset()
	})
	select {
	case ok := <-done:
		return ok
	case <-ctx.Done():
		return false
	}
}

func (s *Session) waitSubBackoff(ctx context.Context, conn Conn, failures int) bool {
	timer := s.clock.NewTimer(reconnectDelay(failures))
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-conn.Done():
		return false
	case <-timer.C():
		return true
	}
}

func (s *Session) runConfigSubscription(ctx context.Context, conn Conn) {
	reset := func() bool {
		s.config = state.ConfigState{}
		s.selectableProviders = nil
		s.notifyChange()
		return true
	}
	runSubscription(s, ctx, conn, subscriptionSpec[t3rpc.ServerConfigStreamEvent]{
		subscribe: func(subCtx context.Context) (Stream[t3rpc.ServerConfigStreamEvent], error) {
			return conn.SubscribeServerConfig(subCtx)
		},
		applyBatch: func(batch []t3rpc.ServerConfigStreamEvent) error {
			changed := false
			for _, ev := range batch {
				ok, err := s.config.Apply(ev)
				if err != nil {
					reset()
					return err
				}
				if ok {
					changed = true
				}
			}
			if changed {
				s.selectableProviders = s.config.SelectableProviders()
				s.notifyChange()
			}
			return nil
		},
		resetState: reset,
	})
}

func (s *Session) runShellSubscription(ctx context.Context, conn Conn) {
	reset := func() bool {
		s.clearShellResumeSeq()
		s.shell = state.ShellState{}
		s.sidebar = nil
		s.notifyChange()
		return true
	}
	runSubscription(s, ctx, conn, subscriptionSpec[t3rpc.ShellStreamItem]{
		subscribe: func(subCtx context.Context) (Stream[t3rpc.ShellStreamItem], error) {
			return conn.SubscribeShell(subCtx, t3rpc.SubscribeShellInput{
				AfterSequence: s.shellResumeSeq(),
			})
		},
		applyBatch: func(batch []t3rpc.ShellStreamItem) error {
			changed := false
			for _, item := range batch {
				if s.shell.Apply(item) {
					changed = true
				}
			}
			if changed {
				s.sidebar = s.shell.Sidebar()
				s.notifyChange()
			}
			if s.shell.Sequence > 0 {
				s.setShellResumeSeq(s.shell.Sequence)
			}
			return nil
		},
		resetState: reset,
	})
}

func (s *Session) runThreadSubscription(ctx context.Context, conn Conn, threadID string, gen uint64) {
	reset := func() bool {
		if gen != s.threadGen {
			return false
		}
		s.clearThreadResumeSeq(threadID)
		s.thread = state.ThreadState{}
		s.queuedMessages = nil
		s.pendingApprovals = nil
		s.notifyChange()
		return true
	}
	runSubscription(s, ctx, conn, subscriptionSpec[t3rpc.ThreadStreamItem]{
		subscribe: func(subCtx context.Context) (Stream[t3rpc.ThreadStreamItem], error) {
			return conn.SubscribeThread(subCtx, t3rpc.SubscribeThreadInput{
				ThreadID:      threadID,
				AfterSequence: s.threadResumeSeq(threadID),
			})
		},
		applyBatch: func(batch []t3rpc.ThreadStreamItem) error {
			if gen != s.threadGen {
				return errStaleGeneration
			}
			changed := false
			for _, item := range batch {
				ok, err := s.thread.Apply(item)
				if err != nil {
					reset()
					return err
				}
				if ok {
					changed = true
				}
			}
			if changed {
				s.queuedMessages = s.thread.QueuedMessages()
				s.pendingApprovals = s.thread.PendingApprovals()
				s.notifyChange()
			}
			if s.thread.Loaded {
				s.setThreadResumeSeq(threadID, s.thread.Sequence)
			}
			return nil
		},
		resetState: reset,
	})
}

func (s *Session) shellResumeSeq() *int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.netShellHasSeq {
		return nil
	}
	seq := s.netShellSeq
	return &seq
}

func (s *Session) setShellResumeSeq(seq int64) {
	s.mu.Lock()
	s.netShellSeq = seq
	s.netShellHasSeq = true
	s.mu.Unlock()
}

func (s *Session) clearShellResumeSeq() {
	s.mu.Lock()
	s.netShellHasSeq = false
	s.netShellSeq = 0
	s.mu.Unlock()
}

func (s *Session) threadResumeSeq(threadID string) *int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.netThreadHasSeq || s.netThreadID != threadID {
		return nil
	}
	seq := s.netThreadSeq
	return &seq
}

func (s *Session) setThreadResumeSeq(threadID string, seq int64) {
	s.mu.Lock()
	if s.netThreadID == threadID {
		s.netThreadSeq = seq
		s.netThreadHasSeq = true
	}
	s.mu.Unlock()
}

func (s *Session) clearThreadResumeSeq(threadID string) {
	s.mu.Lock()
	if s.netThreadID == threadID {
		s.netThreadHasSeq = false
		s.netThreadSeq = 0
	}
	s.mu.Unlock()
}
