package session

import (
	"context"
	"net/http"

	"obelisk/clients/mygo/internal/t3rpc"
)

type Stream[T any] interface {
	Next(ctx context.Context) (T, error)
	TryNext() (T, bool, error)
	Close() error
}

type Conn interface {
	SubscribeServerConfig(ctx context.Context) (Stream[t3rpc.ServerConfigStreamEvent], error)
	SubscribeShell(ctx context.Context, input t3rpc.SubscribeShellInput) (Stream[t3rpc.ShellStreamItem], error)
	SubscribeThread(ctx context.Context, input t3rpc.SubscribeThreadInput) (Stream[t3rpc.ThreadStreamItem], error)
	DispatchCommand(ctx context.Context, command any) (t3rpc.DispatchCommandResult, error)
	EnsureScratchProject(ctx context.Context) (t3rpc.EnsureScratchProjectResult, error)
	Done() <-chan struct{}
	Err() error
	Close() error
}

type DialFunc func(ctx context.Context, auth t3rpc.AuthConfig) (Conn, error)

func newDefaultDial(httpClient *http.Client, clock Clock) DialFunc {
	return func(ctx context.Context, auth t3rpc.AuthConfig) (Conn, error) {
		client, err := t3rpc.Dial(ctx, auth, t3rpc.ClientOptions{
			HTTPClient: httpClient,
			Now:        clock.Now,
		})
		if err != nil {
			return nil, err
		}
		return rpcConn{client: client}, nil
	}
}

type rpcConn struct {
	client *t3rpc.Client
}

func (c rpcConn) SubscribeServerConfig(ctx context.Context) (Stream[t3rpc.ServerConfigStreamEvent], error) {
	return c.client.SubscribeServerConfig(ctx)
}

func (c rpcConn) SubscribeShell(ctx context.Context, input t3rpc.SubscribeShellInput) (Stream[t3rpc.ShellStreamItem], error) {
	return c.client.SubscribeShell(ctx, input)
}

func (c rpcConn) SubscribeThread(ctx context.Context, input t3rpc.SubscribeThreadInput) (Stream[t3rpc.ThreadStreamItem], error) {
	return c.client.SubscribeThread(ctx, input)
}

func (c rpcConn) DispatchCommand(ctx context.Context, command any) (t3rpc.DispatchCommandResult, error) {
	return c.client.DispatchCommand(ctx, command)
}

func (c rpcConn) EnsureScratchProject(ctx context.Context) (t3rpc.EnsureScratchProjectResult, error) {
	return c.client.EnsureScratchProject(ctx)
}

func (c rpcConn) Done() <-chan struct{} {
	return c.client.Done()
}

func (c rpcConn) Err() error {
	return c.client.Err()
}

func (c rpcConn) Close() error {
	return c.client.Close()
}
