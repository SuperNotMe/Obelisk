package t3rpc

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
)

// RequestID matches Effect RPC's `string | number` request identifier on the wire.
type RequestID string

func (id RequestID) MarshalJSON() ([]byte, error) {
	return json.Marshal(string(id))
}

func (id *RequestID) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		*id = ""
		return nil
	}
	if trimmed[0] == '"' {
		var s string
		if err := json.Unmarshal(trimmed, &s); err != nil {
			return err
		}
		*id = RequestID(s)
		return nil
	}
	var num json.Number
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	if err := dec.Decode(&num); err != nil {
		return fmt.Errorf("invalid requestId %q: %w", string(trimmed), err)
	}
	*id = RequestID(num.String())
	return nil
}

// HeaderPair is a single [key, value] tuple in an Effect RPC Request frame.
type HeaderPair [2]string

// RequestFrame is a client-to-server RPC request envelope.
type RequestFrame struct {
	Tag     string       `json:"_tag"`
	ID      RequestID    `json:"id"`
	Method  string       `json:"tag"`
	Payload any          `json:"payload"`
	Headers []HeaderPair `json:"headers"`
}

// NewRequestFrame constructs a Request frame with a non-nil headers slice.
// RpcServer.ts concatenates request.headers onto HTTP upgrade headers, so headers must be [].
func NewRequestFrame(id RequestID, method string, payload any) RequestFrame {
	if payload == nil {
		payload = struct{}{}
	}
	return RequestFrame{
		Tag:     "Request",
		ID:      id,
		Method:  method,
		Payload: payload,
		Headers: []HeaderPair{},
	}
}

// AckFrame acknowledges a received Chunk frame for a streaming RPC.
type AckFrame struct {
	Tag       string    `json:"_tag"`
	RequestID RequestID `json:"requestId"`
}

// InterruptFrame cancels an in-flight RPC request or stream on the server.
type InterruptFrame struct {
	Tag       string    `json:"_tag"`
	RequestID RequestID `json:"requestId"`
}

// PingFrame is a client-to-server keepalive probe.
type PingFrame struct {
	Tag string `json:"_tag"`
}

// EofFrame signals graceful client shutdown before closing the socket.
type EofFrame struct {
	Tag string `json:"_tag"`
}

// CauseEntry represents one failure cause inside an Effect RPC Exit envelope.
type CauseEntry struct {
	Tag     string          `json:"_tag"`
	Error   json.RawMessage `json:"error,omitempty"`
	Defect  json.RawMessage `json:"defect,omitempty"`
	FiberID *int64          `json:"fiberId,omitempty"`
}

// ExitEnvelope is the terminal Success or Failure result in an Exit frame.
type ExitEnvelope struct {
	Tag   string          `json:"_tag"`
	Value json.RawMessage `json:"value,omitempty"`
	Cause []CauseEntry    `json:"cause,omitempty"`
}

// ServerFrame is a decoded server-to-client Effect RPC JSON frame.
type ServerFrame struct {
	Tag       string            `json:"_tag"`
	RequestID RequestID         `json:"requestId,omitempty"`
	Values    []json.RawMessage `json:"values,omitempty"`
	Exit      *ExitEnvelope     `json:"exit,omitempty"`
	Defect    json.RawMessage   `json:"defect,omitempty"`
}

// RPCError is returned when the server terminates a request with an Exit Failure.
type RPCError struct {
	Method    string
	RequestID RequestID
	Cause     []CauseEntry
}

func (e *RPCError) Error() string {
	if len(e.Cause) == 0 {
		return fmt.Sprintf("rpc %s (id=%s) failed", e.Method, e.RequestID)
	}
	parts := make([]string, 0, len(e.Cause))
	for _, c := range e.Cause {
		switch c.Tag {
		case "Fail":
			parts = append(parts, fmt.Sprintf("Fail(%s)", compactJSON(c.Error)))
		case "Die":
			parts = append(parts, fmt.Sprintf("Die(%s)", compactJSON(c.Defect)))
		case "Interrupt":
			parts = append(parts, "Interrupt")
		default:
			parts = append(parts, c.Tag)
		}
	}
	return fmt.Sprintf("rpc %s (id=%s) failed: %s", e.Method, e.RequestID, strings.Join(parts, "; "))
}

// Message returns the server's message for the first failure, for people to read, or "" without one.
func (e *RPCError) Message() string {
	if e == nil {
		return ""
	}
	for _, c := range e.Cause {
		if c.Tag != "Fail" {
			continue
		}
		var failure struct {
			Message string `json:"message"`
		}
		if json.Unmarshal(c.Error, &failure) == nil && failure.Message != "" {
			return failure.Message
		}
	}
	return ""
}

func compactJSON(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return ""
	}
	var buf bytes.Buffer
	if err := json.Compact(&buf, trimmed); err != nil {
		return string(trimmed)
	}
	return buf.String()
}

// EncodeClientFrame encodes a client-to-server frame as JSON.
func EncodeClientFrame(frame any) ([]byte, error) {
	return json.Marshal(frame)
}

// DecodeServerFrames decodes a WebSocket text/binary payload into one or more ServerFrames.
// Effect's JSON serializer accepts both a single JSON object and a JSON array of frames.
func DecodeServerFrames(data []byte) ([]ServerFrame, error) {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 {
		return nil, fmt.Errorf("empty rpc frame")
	}
	if trimmed[0] == '[' {
		var rawFrames []json.RawMessage
		if err := json.Unmarshal(trimmed, &rawFrames); err != nil {
			return nil, fmt.Errorf("decode rpc frame batch: %w", err)
		}
		frames := make([]ServerFrame, 0, len(rawFrames))
		for _, raw := range rawFrames {
			frame, err := decodeSingleServerFrame(raw)
			if err != nil {
				return nil, err
			}
			frames = append(frames, frame)
		}
		return frames, nil
	}
	frame, err := decodeSingleServerFrame(trimmed)
	if err != nil {
		return nil, err
	}
	return []ServerFrame{frame}, nil
}

func decodeSingleServerFrame(raw []byte) (ServerFrame, error) {
	var frame ServerFrame
	if err := json.Unmarshal(raw, &frame); err != nil {
		return ServerFrame{}, fmt.Errorf("decode rpc frame: %w", err)
	}
	if frame.Tag == "" {
		return ServerFrame{}, fmt.Errorf("rpc frame missing _tag")
	}
	return frame, nil
}
