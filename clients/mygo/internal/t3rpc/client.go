package t3rpc

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
)

const (
	DefaultPingInterval = 5 * time.Second
	DefaultPingTimeout  = 15 * time.Second
	// Snapshots from subscribeServerConfig / subscribeShell / subscribeThread can exceed
	// coder/websocket's 32 KiB default read limit.
	DefaultReadLimit int64 = 32 << 20
)

var (
	ErrPingTimeout = errors.New("t3rpc: ping timeout")
	ErrClosed      = errors.New("t3rpc: client closed")
)

// ClientOptions configures keepalive timing and transport limits.
type ClientOptions struct {
	PingInterval time.Duration
	PingTimeout  time.Duration
	ReadLimit    int64
	HTTPClient   *http.Client
	DialOptions  *websocket.DialOptions
	OnRawFrame   func(direction string, payload []byte)
	Now          func() time.Time
}

func (o ClientOptions) withDefaults() ClientOptions {
	if o.PingInterval <= 0 {
		o.PingInterval = DefaultPingInterval
	}
	if o.PingTimeout <= 0 {
		o.PingTimeout = DefaultPingTimeout
	}
	if o.ReadLimit <= 0 {
		o.ReadLimit = DefaultReadLimit
	}
	return o
}

type pendingRequest struct {
	method string
	unary  chan unaryResult
	stream *Stream
}

type unaryResult struct {
	exit *ExitEnvelope
	err  error
}

// Client is a single-connection Effect RPC WebSocket client for T3 Code.
type Client struct {
	conn         *websocket.Conn
	opts         ClientOptions
	ctx          context.Context
	cancel       context.CancelFunc
	writeMu      sync.Mutex
	mu           sync.Mutex
	pending      map[RequestID]*pendingRequest
	closed       bool
	closeErr     error
	nextID       atomic.Uint64
	lastFrame    atomic.Int64
	awaitingPong atomic.Bool
	wg           sync.WaitGroup
}

// Dial mints a WebSocket ticket with an already-exchanged AccessToken and opens /ws.
func Dial(ctx context.Context, auth AuthConfig, opts ClientOptions) (*Client, error) {
	opts = opts.withDefaults()
	if auth.AccessToken == "" {
		return nil, errors.New("t3rpc: dial requires AccessToken")
	}
	authClient := AuthClient{
		HTTP:    opts.HTTPClient,
		BaseURL: auth.BaseURL,
		Key:     auth.DPoPKey,
		Now:     opts.Now,
	}

	ticketResp, err := authClient.IssueTicket(ctx, auth.AccessToken)
	if err != nil {
		return nil, err
	}
	wsURL, err := BuildWebSocketURL(auth.BaseURL, ticketResp.Ticket)
	if err != nil {
		return nil, err
	}
	if auth.DPoPKey == nil {
		return DialURL(ctx, wsURL, opts)
	}

	upgradeProof, err := authClient.SignUpgradeProof(ticketResp.Ticket)
	if err != nil {
		return nil, err
	}
	dpopOpts := opts
	var dialOpts websocket.DialOptions
	if opts.DialOptions != nil {
		dialOpts = *opts.DialOptions
	}
	headers := dialOpts.HTTPHeader.Clone()
	if headers == nil {
		headers = make(http.Header, 1)
	}
	headers.Set("DPoP", upgradeProof)
	dialOpts.HTTPHeader = headers
	dpopOpts.DialOptions = &dialOpts
	return DialURL(ctx, wsURL, dpopOpts)
}

// DialURL connects directly to a prepared /ws URL.
func DialURL(ctx context.Context, wsURL string, opts ClientOptions) (*Client, error) {
	opts = opts.withDefaults()
	var dialOpts *websocket.DialOptions
	if opts.DialOptions != nil {
		copied := *opts.DialOptions
		dialOpts = &copied
	} else {
		dialOpts = &websocket.DialOptions{}
	}
	if dialOpts.HTTPClient == nil && opts.HTTPClient != nil {
		dialOpts.HTTPClient = opts.HTTPClient
	}

	conn, resp, err := websocket.Dial(ctx, wsURL, dialOpts)
	if err != nil {
		if resp != nil && resp.StatusCode == http.StatusUnauthorized {
			var body []byte
			if resp.Body != nil {
				body, _ = io.ReadAll(io.LimitReader(resp.Body, 1<<20))
				_ = resp.Body.Close()
			}
			return nil, parseAuthError("/ws", resp.StatusCode, body)
		}
		return nil, fmt.Errorf("dial websocket: %w", err)
	}
	conn.SetReadLimit(opts.ReadLimit)

	runCtx, cancel := context.WithCancel(context.Background())
	c := &Client{
		conn:    conn,
		opts:    opts,
		ctx:     runCtx,
		cancel:  cancel,
		pending: make(map[RequestID]*pendingRequest),
	}
	c.lastFrame.Store(time.Now().UnixNano())

	c.wg.Add(2)
	go c.readLoop()
	go c.pingLoop()
	return c, nil
}

// Err returns the terminal error that closed the connection, if any.
func (c *Client) Err() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.closeErr
}

// Done returns a channel that is closed when the connection shuts down.
func (c *Client) Done() <-chan struct{} {
	return c.ctx.Done()
}

// Close sends Eof (best effort), closes the WebSocket, and stops background loops.
func (c *Client) Close() error {
	c.mu.Lock()
	alreadyClosed := c.closed
	c.mu.Unlock()

	if !alreadyClosed {
		_ = c.writeFrame(EofFrame{Tag: "Eof"})
	}

	c.fail(ErrClosed)
	c.wg.Wait()
	return nil
}

// Call invokes a unary RPC and decodes the Success value into out (if non-nil).
func (c *Client) Call(ctx context.Context, method string, payload any, out any) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	id := c.allocID()
	resCh := make(chan unaryResult, 1)
	if err := c.registerPending(id, &pendingRequest{method: method, unary: resCh}); err != nil {
		return err
	}

	if err := c.writeFrame(NewRequestFrame(id, method, payload)); err != nil {
		c.deletePending(id)
		return err
	}

	select {
	case res := <-resCh:
		if res.err != nil {
			return res.err
		}
		if res.exit == nil {
			return fmt.Errorf("rpc %s (id=%s): empty exit envelope", method, id)
		}
		if res.exit.Tag == "Failure" {
			return &RPCError{Method: method, RequestID: id, Cause: res.exit.Cause}
		}
		if out != nil && len(res.exit.Value) > 0 && string(res.exit.Value) != "null" {
			if err := json.Unmarshal(res.exit.Value, out); err != nil {
				return fmt.Errorf("decode rpc %s response: %w", method, err)
			}
		}
		return nil
	case <-ctx.Done():
		c.deletePending(id)
		_ = c.writeFrame(InterruptFrame{Tag: "Interrupt", RequestID: id})
		return ctx.Err()
	}
}

// Subscribe opens a streaming RPC bound to ctx.
// Cancelling ctx automatically sends Interrupt for this stream and ends it locally.
func (c *Client) Subscribe(ctx context.Context, method string, payload any) (*Stream, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	id := c.allocID()
	s := newStream(c, id, method)
	if err := c.registerPending(id, &pendingRequest{method: method, stream: s}); err != nil {
		return nil, err
	}
	if err := c.writeFrame(NewRequestFrame(id, method, payload)); err != nil {
		c.deletePending(id)
		return nil, err
	}
	if ctx.Done() != nil {
		stop := context.AfterFunc(ctx, func() {
			s.cancelByContext(ctx.Err())
		})
		s.setStopWatch(stop)
	}
	return s, nil
}

func (c *Client) allocID() RequestID {
	return RequestID(strconv.FormatUint(c.nextID.Add(1), 10))
}

func (c *Client) registerPending(id RequestID, req *pendingRequest) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		if c.closeErr != nil {
			return c.closeErr
		}
		return ErrClosed
	}
	c.pending[id] = req
	return nil
}

func (c *Client) deletePending(id RequestID) {
	c.mu.Lock()
	delete(c.pending, id)
	c.mu.Unlock()
}

func (c *Client) lookupPending(id RequestID) *pendingRequest {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.pending[id]
}

func (c *Client) takePending(id RequestID) *pendingRequest {
	c.mu.Lock()
	defer c.mu.Unlock()
	req := c.pending[id]
	delete(c.pending, id)
	return req
}

// writeFrame always writes with the connection ctx: coder/websocket closes the whole
// connection whenever a Write ctx is cancelled, so caller contexts never reach Write.
func (c *Client) writeFrame(frame any) error {
	data, err := EncodeClientFrame(frame)
	if err != nil {
		return err
	}
	if c.opts.OnRawFrame != nil {
		c.opts.OnRawFrame("out", data)
	}
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	return c.conn.Write(c.ctx, websocket.MessageText, data)
}

func (c *Client) readLoop() {
	defer c.wg.Done()
	for {
		_, data, err := c.conn.Read(c.ctx)
		if err != nil {
			// Avoid leaking raw io.EOF to stream consumers, where io.EOF means clean Exit.
			if errors.Is(err, io.EOF) {
				c.fail(fmt.Errorf("read websocket (%w): %v", io.ErrUnexpectedEOF, err))
			} else {
				c.fail(fmt.Errorf("read websocket: %w", err))
			}
			return
		}
		if c.opts.OnRawFrame != nil {
			c.opts.OnRawFrame("in", data)
		}
		frames, err := DecodeServerFrames(data)
		if err != nil {
			c.fail(err)
			return
		}
		// Effect's RpcClient treats any decoded server frame (not only Pong) as liveness.
		c.lastFrame.Store(time.Now().UnixNano())
		c.awaitingPong.Store(false)

		for _, frame := range frames {
			c.handleFrame(frame)
		}
	}
}

func (c *Client) handleFrame(frame ServerFrame) {
	switch frame.Tag {
	case "Pong":
		return
	case "Chunk":
		req := c.lookupPending(frame.RequestID)
		if req == nil || req.stream == nil {
			return
		}
		// Queue by chunk without blocking readLoop. Ack is sent when the consumer
		// dequeues the chunk in Next, preserving per-stream backpressure against
		// the server's 8-chunk window (apps/server/src/terminal/OutputProtocol.ts).
		req.stream.pushChunk(frame.Values)
	case "Exit":
		req := c.takePending(frame.RequestID)
		if req == nil {
			return
		}
		if req.unary != nil {
			req.unary <- unaryResult{exit: frame.Exit}
			return
		}
		if req.stream != nil {
			if frame.Exit != nil && frame.Exit.Tag == "Failure" {
				req.stream.finish(&RPCError{
					Method:    req.method,
					RequestID: frame.RequestID,
					Cause:     frame.Exit.Cause,
				})
			} else {
				req.stream.finish(io.EOF)
			}
		}
	case "Defect":
		// Matches Effect RpcClient clearEntries: fail in-flight requests, keep socket open.
		c.failPending(fmt.Errorf("server defect: %s", compactJSON(frame.Defect)))
	default:
		// Ignore unknown or unsupported server frame tags to stay forward-compatible.
	}
}

// pingLoop mirrors Effect's makePinger (RpcClient.ts:1448-1479): send Ping every
// PingInterval and close the socket if no server frame arrives within PingTimeout.
func (c *Client) pingLoop() {
	defer c.wg.Done()
	ticker := time.NewTicker(c.opts.PingInterval)
	defer ticker.Stop()

	for {
		select {
		case <-c.ctx.Done():
			return
		case <-ticker.C:
			lastSeen := time.Unix(0, c.lastFrame.Load())
			if c.awaitingPong.Load() && time.Since(lastSeen) > c.opts.PingTimeout {
				c.fail(ErrPingTimeout)
				return
			}
			c.awaitingPong.Store(true)
			if err := c.writeFrame(PingFrame{Tag: "Ping"}); err != nil {
				c.fail(fmt.Errorf("send ping: %w", err))
				return
			}
		}
	}
}

func (c *Client) failPending(err error) {
	c.mu.Lock()
	pending := c.pending
	c.pending = make(map[RequestID]*pendingRequest)
	c.mu.Unlock()

	for _, req := range pending {
		if req.unary != nil {
			req.unary <- unaryResult{err: err}
		}
		if req.stream != nil {
			req.stream.finish(err)
		}
	}
}

func (c *Client) fail(err error) {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.closed = true
	c.closeErr = err
	pending := c.pending
	c.pending = make(map[RequestID]*pendingRequest)
	c.mu.Unlock()

	c.cancel()
	_ = c.conn.CloseNow()

	for _, req := range pending {
		if req.unary != nil {
			req.unary <- unaryResult{err: err}
		}
		if req.stream != nil {
			req.stream.finish(err)
		}
	}
}

// Stream reads raw JSON items emitted by a streaming Effect RPC call.
type Stream struct {
	client *Client
	id     RequestID
	method string

	mu        sync.Mutex
	current   []json.RawMessage
	chunks    [][]json.RawMessage
	done      bool
	err       error
	stopWatch func() bool
	notify    chan struct{}
}

func newStream(client *Client, id RequestID, method string) *Stream {
	return &Stream{
		client: client,
		id:     id,
		method: method,
		notify: make(chan struct{}, 1),
	}
}

// ID returns the wire RequestID for this stream.
func (s *Stream) ID() RequestID {
	return s.id
}

func (s *Stream) setStopWatch(stop func() bool) {
	s.mu.Lock()
	if s.done {
		s.mu.Unlock()
		stop()
		return
	}
	s.stopWatch = stop
	s.mu.Unlock()
}

func (s *Stream) pushChunk(values []json.RawMessage) {
	s.mu.Lock()
	if s.done {
		s.mu.Unlock()
		return
	}
	s.chunks = append(s.chunks, values)
	s.mu.Unlock()
	s.signal()
}

func (s *Stream) finish(err error) {
	s.mu.Lock()
	if s.done {
		s.mu.Unlock()
		return
	}
	s.done = true
	s.err = err
	stop := s.stopWatch
	s.stopWatch = nil
	s.mu.Unlock()

	if stop != nil {
		stop()
	}
	s.signal()
}

func (s *Stream) cancelByContext(err error) {
	wasPending := s.client.takePending(s.id) != nil
	s.finish(err)
	if wasPending {
		_ = s.client.writeFrame(InterruptFrame{Tag: "Interrupt", RequestID: s.id})
	}
}

func (s *Stream) signal() {
	select {
	case s.notify <- struct{}{}:
	default:
	}
}

func (s *Stream) pop() (json.RawMessage, bool, bool, error) {
	for {
		var (
			item     json.RawMessage
			hasItem  bool
			ackCount int
		)
		s.mu.Lock()
		for len(s.current) == 0 && len(s.chunks) > 0 {
			chunk := s.chunks[0]
			s.chunks[0] = nil
			s.chunks = s.chunks[1:]
			if len(s.chunks) == 0 {
				s.chunks = nil
			}
			ackCount++
			if len(chunk) > 0 {
				s.current = chunk
				break
			}
		}
		if len(s.current) > 0 {
			item = s.current[0]
			s.current[0] = nil
			s.current = s.current[1:]
			if len(s.current) == 0 {
				s.current = nil
			}
			hasItem = true
		} else if ackCount == 0 && s.done {
			err := s.err
			s.mu.Unlock()
			if err == nil {
				return nil, false, true, io.EOF
			}
			return nil, false, true, err
		}
		s.mu.Unlock()

		// Only ack while the stream is still active on the server; an exited or
		// interrupted stream has already torn down its server-side window.
		if ackCount > 0 && s.client.lookupPending(s.id) != nil {
			for range ackCount {
				_ = s.client.writeFrame(AckFrame{Tag: "Ack", RequestID: s.id})
			}
		}
		if hasItem {
			return item, true, false, nil
		}
		if ackCount > 0 {
			continue
		}
		return nil, false, false, nil
	}
}

// Next returns the next raw JSON value from the stream, or io.EOF on clean completion.
// An Ack frame is sent when Next dequeues a server chunk, driving per-stream backpressure.
func (s *Stream) Next(ctx context.Context) (json.RawMessage, error) {
	for {
		item, ok, done, err := s.pop()
		if ok {
			return item, nil
		}
		if done {
			return nil, err
		}
		select {
		case <-s.notify:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

// TryNext returns an already-buffered item without blocking.
// ok is false when no buffered item is available; err is non-nil only if the stream has ended.
func (s *Stream) TryNext() (json.RawMessage, bool, error) {
	item, ok, done, err := s.pop()
	if ok {
		return item, true, nil
	}
	if done {
		return nil, false, err
	}
	return nil, false, nil
}

// Close tells the server to stop this stream and ends it locally.
// Calling Close more than once, or after the stream has exited, is a no-op.
func (s *Stream) Close() error {
	wasPending := s.client.takePending(s.id) != nil
	s.finish(io.EOF)
	if !wasPending {
		return nil
	}
	return s.client.writeFrame(InterruptFrame{Tag: "Interrupt", RequestID: s.id})
}

// TypedStream wraps a Stream and decodes each item into T.
type TypedStream[T any] struct {
	stream *Stream
}

// ID returns the wire RequestID for this stream.
func (s *TypedStream[T]) ID() RequestID {
	return s.stream.ID()
}

// Next returns the next decoded item from the stream, or io.EOF on clean completion.
func (s *TypedStream[T]) Next(ctx context.Context) (T, error) {
	var zero T
	raw, err := s.stream.Next(ctx)
	if err != nil {
		return zero, err
	}
	var item T
	if err := json.Unmarshal(raw, &item); err != nil {
		return zero, fmt.Errorf("decode %s item: %w", s.stream.method, err)
	}
	return item, nil
}

// TryNext returns an already-buffered decoded item without blocking.
func (s *TypedStream[T]) TryNext() (T, bool, error) {
	var zero T
	raw, ok, err := s.stream.TryNext()
	if !ok {
		return zero, false, err
	}
	var item T
	if err := json.Unmarshal(raw, &item); err != nil {
		return zero, false, fmt.Errorf("decode %s item: %w", s.stream.method, err)
	}
	return item, true, nil
}

// Close tells the server to stop this stream and ends it locally.
func (s *TypedStream[T]) Close() error {
	return s.stream.Close()
}
