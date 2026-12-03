package t3rpc

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestFrameEncodeDecode(t *testing.T) {
	req := NewRequestFrame("1", MethodServerProbe, struct{}{})
	raw, err := EncodeClientFrame(req)
	if err != nil {
		t.Fatalf("encode request: %v", err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal encoded request: %v", err)
	}
	if decoded["_tag"] != "Request" || decoded["id"] != "1" || decoded["tag"] != MethodServerProbe {
		t.Fatalf("unexpected encoded request: %s", raw)
	}
	headers, ok := decoded["headers"].([]any)
	if !ok || len(headers) != 0 {
		t.Fatalf("headers must encode as empty JSON array [], got %s", raw)
	}

	// Single frame with numeric requestId.
	chunkJSON := `{"_tag":"Chunk","requestId":42,"values":[{"kind":"synchronized"}]}`
	frames, err := DecodeServerFrames([]byte(chunkJSON))
	if err != nil {
		t.Fatalf("decode chunk: %v", err)
	}
	if len(frames) != 1 || frames[0].Tag != "Chunk" || frames[0].RequestID != "42" || len(frames[0].Values) != 1 {
		t.Fatalf("unexpected decoded chunk: %+v", frames)
	}

	// Array batch containing Pong, Exit Failure, and unknown tag.
	batchJSON := `[
		{"_tag":"Pong"},
		{"_tag":"Exit","requestId":"7","exit":{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"Denied"}}]}},
		{"_tag":"FutureFrame","extra":123}
	]`
	frames, err = DecodeServerFrames([]byte(batchJSON))
	if err != nil {
		t.Fatalf("decode batch: %v", err)
	}
	if len(frames) != 3 {
		t.Fatalf("expected 3 frames, got %d", len(frames))
	}
	if frames[0].Tag != "Pong" {
		t.Fatalf("frame 0 = %q, want Pong", frames[0].Tag)
	}
	if frames[1].Tag != "Exit" || frames[1].RequestID != "7" || frames[1].Exit == nil || frames[1].Exit.Tag != "Failure" {
		t.Fatalf("unexpected frame 1: %+v", frames[1])
	}
	if frames[2].Tag != "FutureFrame" {
		t.Fatalf("frame 2 = %q, want FutureFrame", frames[2].Tag)
	}
}

func TestDialAuthFlowAndUnaryCall(t *testing.T) {
	bearerToken := makeTestSessionToken(map[string]any{"exp": int64(1796000000000)})
	var gotGrant, gotSubjectToken, gotAuthHeader, gotProtocol, gotTicket string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/oauth/token":
			if err := r.ParseForm(); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			gotGrant = r.Form.Get("grant_type")
			gotSubjectToken = r.Form.Get("subject_token")
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(AccessTokenResponse{
				AccessToken:     bearerToken,
				IssuedTokenType: AccessTokenType,
				TokenType:       "Bearer",
				ExpiresIn:       3600,
				Scope:           "orchestration:read",
			})
		case "/api/auth/websocket-ticket/rpc":
			gotAuthHeader = r.Header.Get("Authorization")
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(WebSocketTicketResponse{
				Ticket:    "ws-ticket-123",
				ExpiresAt: "2026-12-01T00:00:00Z",
			})
		case "/ws":
			gotProtocol = r.URL.Query().Get("orchestrationProtocol")
			gotTicket = r.URL.Query().Get("wsTicket")
			if r.URL.Query().Has("frameParts") {
				http.Error(w, "frameParts must not be sent", http.StatusBadRequest)
				return
			}
			conn, err := websocket.Accept(w, r, nil)
			if err != nil {
				return
			}
			defer conn.CloseNow()
			for {
				_, data, err := conn.Read(r.Context())
				if err != nil {
					return
				}
				var msg map[string]any
				_ = json.Unmarshal(data, &msg)
				switch msg["_tag"] {
				case "Request":
					resp := map[string]any{
						"_tag":      "Exit",
						"requestId": msg["id"],
						"exit": map[string]any{
							"_tag":  "Success",
							"value": map[string]any{"serverTime": "2026-11-29T12:00:00Z"},
						},
					}
					out, _ := json.Marshal(resp)
					_ = conn.Write(r.Context(), websocket.MessageText, out)
				case "Ping":
					_ = conn.Write(r.Context(), websocket.MessageText, []byte(`{"_tag":"Pong"}`))
				case "Eof":
					return
				}
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	authClient := AuthClient{HTTP: srv.Client(), BaseURL: srv.URL}
	tokRes, err := authClient.ExchangePairing(ctx, "dev-secret-credential", "test-client")
	if err != nil {
		t.Fatalf("ExchangePairing failed: %v", err)
	}

	client, err := Dial(ctx, AuthConfig{
		BaseURL:     srv.URL,
		AccessToken: tokRes.AccessToken,
	}, ClientOptions{
		PingInterval: time.Second,
		PingTimeout:  3 * time.Second,
		HTTPClient:   srv.Client(),
	})
	if err != nil {
		t.Fatalf("Dial failed: %v", err)
	}
	defer client.Close()

	probe, err := client.Probe(ctx)
	if err != nil {
		t.Fatalf("Probe failed: %v", err)
	}
	if probe.ServerTime != "2026-11-29T12:00:00Z" {
		t.Fatalf("unexpected serverTime: %q", probe.ServerTime)
	}
	if gotGrant != TokenExchangeGrantType || gotSubjectToken != "dev-secret-credential" {
		t.Fatalf("unexpected token exchange params: grant=%q subject=%q", gotGrant, gotSubjectToken)
	}
	if gotAuthHeader != "Bearer "+bearerToken {
		t.Fatalf("unexpected Authorization header: %q", gotAuthHeader)
	}
	if gotProtocol != "2" || gotTicket != "ws-ticket-123" {
		t.Fatalf("unexpected /ws query: protocol=%q ticket=%q", gotProtocol, gotTicket)
	}
}

func TestStreamBackpressureAndAckWindow(t *testing.T) {
	const (
		windowSize  = 8
		totalChunks = 12
	)
	var sentChunks atomic.Int64
	var totalAcks atomic.Int64
	windowFullCh := make(chan struct{}, 1)
	ninthSentCh := make(chan struct{}, 1)
	serverErrCh := make(chan error, 1)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.CloseNow()

		ackCh := make(chan RequestID, totalChunks)
		reqCh := make(chan RequestID, 1)

		go func() {
			for {
				_, data, err := conn.Read(r.Context())
				if err != nil {
					return
				}
				var msg struct {
					Tag       string    `json:"_tag"`
					ID        RequestID `json:"id"`
					RequestID RequestID `json:"requestId"`
				}
				if err := json.Unmarshal(data, &msg); err != nil {
					return
				}
				switch msg.Tag {
				case "Request":
					reqCh <- msg.ID
				case "Ack":
					totalAcks.Add(1)
					ackCh <- msg.RequestID
				case "Ping":
					_ = conn.Write(r.Context(), websocket.MessageText, []byte(`{"_tag":"Pong"}`))
				case "Eof":
					return
				}
			}
		}()

		var reqID RequestID
		select {
		case reqID = <-reqCh:
		case <-r.Context().Done():
			return
		}

		// Enforce the same 8-chunk unacked window as OutputProtocol.ts.
		pending := 0
		for i := 1; i <= totalChunks; i++ {
			for pending >= windowSize {
				select {
				case windowFullCh <- struct{}{}:
				default:
				}
				select {
				case ackID := <-ackCh:
					if ackID != reqID {
						serverErrCh <- errors.New("ack requestId mismatch")
						return
					}
					pending--
				case <-time.After(3 * time.Second):
					serverErrCh <- errors.New("timed out waiting for Ack before 9th chunk")
					return
				}
			}
			chunk, _ := json.Marshal(map[string]any{
				"_tag":      "Chunk",
				"requestId": reqID,
				"values":    []any{map[string]any{"seq": i}},
			})
			if err := conn.Write(r.Context(), websocket.MessageText, chunk); err != nil {
				serverErrCh <- err
				return
			}
			sentChunks.Add(1)
			if i == windowSize+1 {
				select {
				case ninthSentCh <- struct{}{}:
				default:
				}
			}
			pending++
		}
		for pending > 0 {
			select {
			case <-ackCh:
				pending--
			case <-time.After(3 * time.Second):
				serverErrCh <- errors.New("timed out waiting for final Acks")
				return
			}
		}
		exitFrame, _ := json.Marshal(map[string]any{
			"_tag":      "Exit",
			"requestId": reqID,
			"exit":      map[string]any{"_tag": "Success", "value": nil},
		})
		_ = conn.Write(r.Context(), websocket.MessageText, exitFrame)
		serverErrCh <- nil
	}))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	client, err := DialURL(ctx, wsURL, ClientOptions{
		PingInterval: time.Second,
		PingTimeout:  3 * time.Second,
	})
	if err != nil {
		t.Fatalf("DialURL: %v", err)
	}
	defer client.Close()

	stream, err := client.Subscribe(ctx, MethodSubscribeShell, SubscribeShellInput{})
	if err != nil {
		t.Fatalf("Subscribe: %v", err)
	}

	// Pause consumer before calling Next: the server must hit the 8-chunk window and stop.
	select {
	case <-windowFullCh:
	case <-time.After(2 * time.Second):
		t.Fatalf("server did not reach 8-chunk window")
	}
	if got := sentChunks.Load(); got != windowSize {
		t.Fatalf("server sent %d chunks while consumer paused, want %d", got, windowSize)
	}
	if got := totalAcks.Load(); got != 0 {
		t.Fatalf("client sent %d Acks while consumer paused, want 0", got)
	}

	// Resume consuming: first Next must Ack chunk 1 and unblock chunk 9.
	raw, err := stream.Next(ctx)
	if err != nil {
		t.Fatalf("stream.Next(1): %v", err)
	}
	var first struct {
		Seq int `json:"seq"`
	}
	if err := json.Unmarshal(raw, &first); err != nil || first.Seq != 1 {
		t.Fatalf("unexpected first item: %s (%v)", raw, err)
	}
	select {
	case <-ninthSentCh:
	case <-time.After(2 * time.Second):
		t.Fatalf("server did not resume sending 9th chunk after consumer resumed")
	}

	// Drain remaining chunks through clean EOF.
	received := 1
	for {
		raw, err := stream.Next(ctx)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatalf("stream.Next: %v", err)
		}
		var item struct {
			Seq int `json:"seq"`
		}
		if err := json.Unmarshal(raw, &item); err != nil {
			t.Fatalf("unmarshal item: %v", err)
		}
		received++
		if item.Seq != received {
			t.Fatalf("out-of-order seq: got %d want %d", item.Seq, received)
		}
	}
	if err := <-serverErrCh; err != nil {
		t.Fatalf("server window check failed: %v", err)
	}
	if received != totalChunks {
		t.Fatalf("received %d chunks, want %d", received, totalChunks)
	}
	if totalAcks.Load() != totalChunks {
		t.Fatalf("expected %d total Acks, got %d", totalChunks, totalAcks.Load())
	}
}

func TestPingPongAndTimeoutDisconnect(t *testing.T) {
	t.Run("stays alive with Pong", func(t *testing.T) {
		pongSentCh := make(chan struct{}, 16)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			conn, err := websocket.Accept(w, r, nil)
			if err != nil {
				return
			}
			defer conn.CloseNow()
			for {
				_, data, err := conn.Read(r.Context())
				if err != nil {
					return
				}
				var msg struct {
					Tag string    `json:"_tag"`
					ID  RequestID `json:"id"`
				}
				_ = json.Unmarshal(data, &msg)
				switch msg.Tag {
				case "Ping":
					_ = conn.Write(r.Context(), websocket.MessageText, []byte(`{"_tag":"Pong"}`))
					select {
					case pongSentCh <- struct{}{}:
					default:
					}
				case "Request":
					resp, _ := json.Marshal(map[string]any{
						"_tag":      "Exit",
						"requestId": msg.ID,
						"exit":      map[string]any{"_tag": "Success", "value": map[string]any{}},
					})
					_ = conn.Write(r.Context(), websocket.MessageText, resp)
				}
			}
		}))
		defer srv.Close()

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
		client, err := DialURL(ctx, wsURL, ClientOptions{
			PingInterval: 20 * time.Millisecond,
			PingTimeout:  60 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("DialURL: %v", err)
		}
		defer client.Close()

		for i := range 3 {
			select {
			case <-pongSentCh:
			case <-time.After(2 * time.Second):
				t.Fatalf("timed out waiting for Pong #%d", i+1)
			}
		}
		if _, err := client.Probe(ctx); err != nil {
			t.Fatalf("connection unusable after Pong exchanges: %v", err)
		}
	})

	t.Run("disconnects on ping timeout", func(t *testing.T) {
		var pings atomic.Int64
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			conn, err := websocket.Accept(w, r, nil)
			if err != nil {
				return
			}
			defer conn.CloseNow()
			for {
				_, data, err := conn.Read(r.Context())
				if err != nil {
					return
				}
				var msg struct {
					Tag string `json:"_tag"`
				}
				_ = json.Unmarshal(data, &msg)
				if msg.Tag == "Ping" {
					pings.Add(1)
					// Intentionally drop Pong to trigger timeout.
				}
			}
		}))
		defer srv.Close()

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
		client, err := DialURL(ctx, wsURL, ClientOptions{
			PingInterval: 25 * time.Millisecond,
			PingTimeout:  60 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("DialURL: %v", err)
		}
		defer client.Close()

		select {
		case <-client.Done():
		case <-time.After(2 * time.Second):
			t.Fatalf("client did not disconnect on ping timeout")
		}
		if !errors.Is(client.Err(), ErrPingTimeout) {
			t.Fatalf("client.Err() = %v, want ErrPingTimeout", client.Err())
		}
		if pings.Load() < 1 {
			t.Fatalf("expected at least 1 ping before timeout, got %d", pings.Load())
		}
	})
}

func TestInterruptStreamAndCall(t *testing.T) {
	interruptCh := make(chan RequestID, 8)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.CloseNow()
		for {
			_, data, err := conn.Read(r.Context())
			if err != nil {
				return
			}
			var msg struct {
				Tag       string    `json:"_tag"`
				ID        RequestID `json:"id"`
				Method    string    `json:"tag"`
				RequestID RequestID `json:"requestId"`
			}
			_ = json.Unmarshal(data, &msg)
			switch msg.Tag {
			case "Request":
				if msg.Method == "ok.probe" {
					resp, _ := json.Marshal(map[string]any{
						"_tag":      "Exit",
						"requestId": msg.ID,
						"exit":      map[string]any{"_tag": "Success", "value": map[string]any{}},
					})
					_ = conn.Write(r.Context(), websocket.MessageText, resp)
				}
			case "Interrupt":
				interruptCh <- msg.RequestID
			case "Ping":
				_ = conn.Write(r.Context(), websocket.MessageText, []byte(`{"_tag":"Pong"}`))
			case "Eof":
				return
			}
		}
	}))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	client, err := DialURL(ctx, wsURL, ClientOptions{
		PingInterval: time.Second,
		PingTimeout:  3 * time.Second,
	})
	if err != nil {
		t.Fatalf("DialURL: %v", err)
	}
	defer client.Close()

	// Explicit stream Close must send Interrupt once and stay idempotent.
	stream, err := client.Subscribe(ctx, MethodSubscribeThread, SubscribeThreadInput{ThreadID: "thread-1"})
	if err != nil {
		t.Fatalf("Subscribe: %v", err)
	}
	if err := stream.Close(); err != nil {
		t.Fatalf("stream.Close: %v", err)
	}
	if err := stream.Close(); err != nil {
		t.Fatalf("second stream.Close: %v", err)
	}
	select {
	case gotID := <-interruptCh:
		if gotID != stream.ID() {
			t.Fatalf("server got Interrupt for %q, want %q", gotID, stream.ID())
		}
	case <-time.After(time.Second):
		t.Fatalf("server did not receive stream Interrupt")
	}

	// Cancelling Subscribe ctx must automatically Interrupt and end the stream locally.
	subCtx, subCancel := context.WithCancel(ctx)
	ctxStream, err := client.Subscribe(subCtx, MethodSubscribeThread, SubscribeThreadInput{ThreadID: "thread-2"})
	if err != nil {
		t.Fatalf("Subscribe(subCtx): %v", err)
	}
	subCancel()
	if _, err := ctxStream.Next(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("ctxStream.Next err = %v, want context.Canceled", err)
	}
	select {
	case gotID := <-interruptCh:
		if gotID != ctxStream.ID() {
			t.Fatalf("server got Interrupt for %q, want %q", gotID, ctxStream.ID())
		}
	case <-time.After(time.Second):
		t.Fatalf("server did not receive ctx-cancel Interrupt")
	}

	// Cancelling a unary Call ctx must send Interrupt without closing the connection.
	callCtx, callCancel := context.WithTimeout(ctx, 40*time.Millisecond)
	defer callCancel()
	if err := client.Call(callCtx, MethodServerProbe, struct{}{}, nil); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Call err = %v, want DeadlineExceeded", err)
	}
	select {
	case gotID := <-interruptCh:
		if gotID == "" || gotID == stream.ID() || gotID == ctxStream.ID() {
			t.Fatalf("unexpected Interrupt id for unary call: %q", gotID)
		}
	case <-time.After(time.Second):
		t.Fatalf("server did not receive unary call Interrupt")
	}

	// Connection must remain healthy after caller context cancellations.
	if err := client.Call(ctx, "ok.probe", struct{}{}, nil); err != nil {
		t.Fatalf("connection closed after caller ctx cancellation: %v", err)
	}
}

func TestExitFailureReturnsRPCError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.CloseNow()
		for {
			_, data, err := conn.Read(r.Context())
			if err != nil {
				return
			}
			var msg struct {
				Tag string    `json:"_tag"`
				ID  RequestID `json:"id"`
			}
			_ = json.Unmarshal(data, &msg)
			if msg.Tag == "Request" {
				resp, _ := json.Marshal(map[string]any{
					"_tag":      "Exit",
					"requestId": msg.ID,
					"exit": map[string]any{
						"_tag": "Failure",
						"cause": []any{
							map[string]any{"_tag": "Fail", "error": map[string]any{"_tag": "Forbidden", "message": "denied"}},
						},
					},
				})
				_ = conn.Write(r.Context(), websocket.MessageText, resp)
			}
		}
	}))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	client, err := DialURL(ctx, wsURL, ClientOptions{PingInterval: time.Second, PingTimeout: 3 * time.Second})
	if err != nil {
		t.Fatalf("DialURL: %v", err)
	}
	defer client.Close()

	err = client.Call(ctx, MethodServerProbe, struct{}{}, nil)
	var rpcErr *RPCError
	if !errors.As(err, &rpcErr) {
		t.Fatalf("Call err = %T (%v), want *RPCError", err, err)
	}
	if rpcErr.Method != MethodServerProbe || len(rpcErr.Cause) != 1 || rpcErr.Cause[0].Tag != "Fail" {
		t.Fatalf("unexpected RPCError: %+v", rpcErr)
	}

	stream, err := client.SubscribeShell(ctx, SubscribeShellInput{})
	if err != nil {
		t.Fatalf("SubscribeShell: %v", err)
	}
	_, err = stream.Next(ctx)
	var streamRPCErr *RPCError
	if !errors.As(err, &streamRPCErr) {
		t.Fatalf("stream.Next err = %T (%v), want *RPCError", err, err)
	}
	if streamRPCErr.Method != MethodSubscribeShell {
		t.Fatalf("unexpected stream RPCError method: %q", streamRPCErr.Method)
	}
}

func TestDisconnectFailsPendingCallsAndStreams(t *testing.T) {
	seenReqs := make(chan struct{}, 2)
	dropNow := make(chan struct{})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.CloseNow()
		go func() {
			<-dropNow
			_ = conn.CloseNow()
		}()
		for {
			_, data, err := conn.Read(r.Context())
			if err != nil {
				return
			}
			var msg struct {
				Tag string `json:"_tag"`
			}
			_ = json.Unmarshal(data, &msg)
			if msg.Tag == "Request" {
				seenReqs <- struct{}{}
			}
		}
	}))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	client, err := DialURL(ctx, wsURL, ClientOptions{PingInterval: time.Second, PingTimeout: 3 * time.Second})
	if err != nil {
		t.Fatalf("DialURL: %v", err)
	}
	defer client.Close()

	stream, err := client.SubscribeShell(ctx, SubscribeShellInput{})
	if err != nil {
		t.Fatalf("SubscribeShell: %v", err)
	}

	callErrCh := make(chan error, 1)
	go func() {
		callErrCh <- client.Call(ctx, MethodServerProbe, struct{}{}, nil)
	}()

	for range 2 {
		select {
		case <-seenReqs:
		case <-time.After(2 * time.Second):
			t.Fatalf("server did not receive both pending requests")
		}
	}

	close(dropNow)

	select {
	case err := <-callErrCh:
		if err == nil {
			t.Fatalf("pending Call succeeded after disconnect")
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("pending Call did not fail after disconnect")
	}

	if _, err := stream.Next(ctx); err == nil || errors.Is(err, io.EOF) {
		t.Fatalf("pending Stream.Next = %v, want non-EOF disconnect error", err)
	}
}

func TestDefectFailsInFlightRequestsKeepsConnection(t *testing.T) {
	seenReqs := make(chan struct{}, 2)
	sendDefect := make(chan struct{})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.CloseNow()

		go func() {
			<-sendDefect
			_ = conn.Write(r.Context(), websocket.MessageText, []byte(`{"_tag":"Defect","defect":"protocol glitch"}`))
		}()

		for {
			_, data, err := conn.Read(r.Context())
			if err != nil {
				return
			}
			var msg struct {
				Tag    string    `json:"_tag"`
				ID     RequestID `json:"id"`
				Method string    `json:"tag"`
			}
			_ = json.Unmarshal(data, &msg)
			switch msg.Tag {
			case "Request":
				if msg.Method == "after.defect" {
					resp, _ := json.Marshal(map[string]any{
						"_tag":      "Exit",
						"requestId": msg.ID,
						"exit":      map[string]any{"_tag": "Success", "value": map[string]any{"serverTime": "ok"}},
					})
					_ = conn.Write(r.Context(), websocket.MessageText, resp)
				} else {
					seenReqs <- struct{}{}
				}
			case "Ping":
				_ = conn.Write(r.Context(), websocket.MessageText, []byte(`{"_tag":"Pong"}`))
			case "Eof":
				return
			}
		}
	}))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	client, err := DialURL(ctx, wsURL, ClientOptions{PingInterval: time.Second, PingTimeout: 3 * time.Second})
	if err != nil {
		t.Fatalf("DialURL: %v", err)
	}
	defer client.Close()

	stream, err := client.SubscribeShell(ctx, SubscribeShellInput{})
	if err != nil {
		t.Fatalf("SubscribeShell: %v", err)
	}
	callErrCh := make(chan error, 1)
	go func() {
		callErrCh <- client.Call(ctx, MethodServerProbe, struct{}{}, nil)
	}()

	for range 2 {
		select {
		case <-seenReqs:
		case <-time.After(2 * time.Second):
			t.Fatalf("server did not receive both pending requests")
		}
	}

	close(sendDefect)

	select {
	case err := <-callErrCh:
		if err == nil || !strings.Contains(err.Error(), "server defect") {
			t.Fatalf("Call err = %v, want server defect", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("Call did not fail on Defect")
	}

	if _, err := stream.Next(ctx); err == nil || !strings.Contains(err.Error(), "server defect") {
		t.Fatalf("stream.Next err = %v, want server defect", err)
	}

	// Connection must remain open and accept new requests after Defect.
	var probe ServerProbeResult
	if err := client.Call(ctx, "after.defect", struct{}{}, &probe); err != nil {
		t.Fatalf("Call after Defect failed: %v", err)
	}
	if probe.ServerTime != "ok" {
		t.Fatalf("unexpected probe result after Defect: %+v", probe)
	}
}

func TestRPCErrorMessageIsTheServersFirstFailureMessage(t *testing.T) {
	err := &RPCError{Method: "projects.ensureScratch", RequestID: "3", Cause: []CauseEntry{
		{Tag: "Interrupt"},
		{Tag: "Fail", Error: json.RawMessage(`{"_tag":"OrchestrationDispatchCommandError","message":"Threads without a project are off"}`)},
	}}
	if got := err.Message(); got != "Threads without a project are off" {
		t.Errorf("Message() = %q", got)
	}
	if !strings.Contains(err.Error(), "OrchestrationDispatchCommandError") {
		t.Errorf("Error() lost the failure details: %q", err.Error())
	}
	if got := (&RPCError{Cause: []CauseEntry{{Tag: "Die", Defect: json.RawMessage(`"boom"`)}}}).Message(); got != "" {
		t.Errorf("Message() without a failure message = %q, want empty", got)
	}
}

func TestRPCErrorMessageSkipsFailuresWithoutOne(t *testing.T) {
	var nilErr *RPCError
	if got := nilErr.Message(); got != "" {
		t.Errorf("nil Message() = %q, want empty", got)
	}
	err := &RPCError{Cause: []CauseEntry{
		{Tag: "Fail", Error: json.RawMessage(`{"_tag":"Unknown"}`)},
		{Tag: "Fail", Error: json.RawMessage(`{"_tag":"OrchestrationDispatchCommandError","message":"Thread is archived"}`)},
	}}
	if got := err.Message(); got != "Thread is archived" {
		t.Errorf("Message() = %q, want the later failure's message", got)
	}
}
