package session

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sync"

	"obelisk/clients/mygo/internal/state"
	"obelisk/clients/mygo/internal/t3rpc"
)

var (
	ErrNotConnected    = errors.New("session: not connected")
	ErrNoThread        = errors.New("session: no thread selected")
	ErrThreadNotLoaded = errors.New("session: thread not loaded")
)

func (s *Session) SelectThread(id string) {
	if id == s.selectedThreadID {
		return
	}
	s.selectedThreadID = id
	s.threadGen++
	gen := s.threadGen
	s.thread = state.ThreadState{}
	s.queuedMessages = nil
	s.pendingApprovals = nil
	s.notifyChange()

	s.mu.Lock()
	oldCancel := s.threadCancel
	s.threadCancel = nil
	s.netThreadID = id
	s.netThreadGen = gen
	s.netThreadHasSeq = false
	s.netThreadSeq = 0

	var (
		conn      Conn
		threadCtx context.Context
		connWG    *sync.WaitGroup
	)
	if id != "" && !s.closed && s.conn != nil && s.connCtx != nil && s.connWG != nil {
		conn = s.conn
		connWG = s.connWG
		var cancel context.CancelFunc
		threadCtx, cancel = context.WithCancel(s.connCtx)
		s.threadCancel = cancel
		connWG.Add(1)
	}
	s.mu.Unlock()

	if oldCancel != nil {
		oldCancel()
	}
	if conn != nil {
		go func() {
			defer connWG.Done()
			s.runThreadSubscription(threadCtx, conn, id, gen)
		}()
	}
}

func (s *Session) Send(text string, cmd bool) {
	if s.selectedThreadID == "" {
		s.postActionError(ErrNoThread)
		return
	}
	if !s.thread.Loaded {
		s.postActionError(ErrThreadNotLoaded)
		return
	}
	decision := state.ResolveMessageDispatch(
		s.thread.IsRunning(),
		cmd,
		s.thread.CanSteer(),
		threadDefaults.followUpBehavior,
	)
	command := t3rpc.MessageDispatchCommand{
		Type:           t3rpc.CommandMessageDispatch,
		CreatedBy:      "user",
		CreationSource: "web",
		CommandID:      newID("cmd"),
		ThreadID:       s.selectedThreadID,
		MessageID:      newID("msg"),
		Text:           text,
		Attachments:    []json.RawMessage{},
		DeliveryIntent: decision.DeliveryIntent,
		DispatchMode:   decision.DispatchMode,
	}
	s.actionError = nil
	s.dispatchCommand(command)
}

func (s *Session) Stop() {
	if s.selectedThreadID == "" {
		s.postActionError(ErrNoThread)
		return
	}
	command := t3rpc.ThreadStopCommand{
		Type:      t3rpc.CommandThreadStop,
		CommandID: newID("cmd"),
		ThreadID:  s.selectedThreadID,
	}
	s.actionError = nil
	s.dispatchCommand(command)
}

func (s *Session) RespondApproval(requestID, decision string) {
	if s.selectedThreadID == "" {
		s.postActionError(ErrNoThread)
		return
	}
	command := t3rpc.RuntimeRequestRespondCommand{
		Type:      t3rpc.CommandRuntimeRequestRespond,
		CommandID: newID("cmd"),
		ThreadID:  s.selectedThreadID,
		RequestID: requestID,
		Decision:  decision,
	}
	s.actionError = nil
	s.dispatchCommand(command)
}

func (s *Session) CreateThread(projectID, instanceID, model string) string {
	threadID := newID("thread")
	conn, connCtx, connWG := s.acquireActionConn()
	if conn == nil {
		s.postActionError(ErrNotConnected)
		return ""
	}
	s.actionError = nil

	go func() {
		defer connWG.Done()
		pid := projectID
		if pid == "" {
			res, err := conn.EnsureScratchProject(connCtx)
			if err != nil {
				if s.rootCtx.Err() == nil {
					s.postActionError(err)
				}
				return
			}
			pid = res.ProjectID
		}
		command := t3rpc.ThreadCreateCommand{
			Type:           t3rpc.CommandThreadCreate,
			CreatedBy:      "user",
			CreationSource: "web",
			CommandID:      newID("cmd"),
			ThreadID:       threadID,
			ProjectID:      pid,
			Title:          "New thread",
			ModelSelection: t3rpc.ModelSelection{
				InstanceID: instanceID,
				Model:      model,
			},
			RuntimeMode:     threadDefaults.runtimeMode,
			InteractionMode: threadDefaults.interactionMode,
			Branch:          nil,
			WorktreePath:    nil,
		}
		if _, err := conn.DispatchCommand(connCtx, command); err != nil {
			if s.rootCtx.Err() == nil {
				s.postActionError(err)
			}
			return
		}
		s.postUI(func() {
			s.SelectThread(threadID)
		})
	}()
	return threadID
}

func (s *Session) dispatchCommand(command any) {
	conn, connCtx, connWG := s.acquireActionConn()
	if conn == nil {
		s.postActionError(ErrNotConnected)
		return
	}
	go func() {
		defer connWG.Done()
		if _, err := conn.DispatchCommand(connCtx, command); err != nil {
			if s.rootCtx.Err() == nil {
				s.postActionError(err)
			}
		}
	}()
}

func (s *Session) acquireActionConn() (Conn, context.Context, *sync.WaitGroup) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.conn == nil || s.connCtx == nil || s.connWG == nil {
		return nil, nil, nil
	}
	s.connWG.Add(1)
	return s.conn, s.connCtx, s.connWG
}

func newID(prefix string) string {
	var buf [8]byte
	if _, err := rand.Read(buf[:]); err != nil {
		panic(fmt.Sprintf("session: crypto/rand failed: %v", err))
	}
	return prefix + "-" + hex.EncodeToString(buf[:])
}
