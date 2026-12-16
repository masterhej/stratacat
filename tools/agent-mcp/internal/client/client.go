// Package client connects to Stratacat's authenticated local JSON-RPC socket.
package client

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"sync"
	"time"

	"brandbrowser-agent/internal/protocol"
)

type reply struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      uint64          `json:"id"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params"`
	Result  json.RawMessage `json:"result"`
	Error   *protocol.Error `json:"error"`
}

type notification struct {
	method string
	params json.RawMessage
}

type Client struct {
	conn       net.Conn
	profileDir string
	// One writer owns the socket's write deadline for the duration of a frame.
	writer chan struct{}
	done   chan struct{}

	// Notifications are funneled through one bounded, FIFO channel into one
	// dispatcher goroutine. The reader is the only sender and closes
	// notificationsReadDone when it exits so the dispatcher can drain queued
	// frames exactly once, in socket order, without per-frame goroutine races.
	notifications          chan notification
	notificationsReadDone  chan struct{}
	notificationsDrainDone chan struct{}
	handlerReady           chan struct{}

	mu         sync.Mutex
	nextID     uint64
	pending    map[uint64]chan reply
	onNotify   func(method string, params json.RawMessage)
	handlerSet bool
	err        error
}

func Connect(ctx context.Context, target Target, sessionToken string) (*Client, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	d, err := target.Resolve()
	if err != nil {
		return nil, err
	}
	token := sessionToken
	if token == "" {
		token = d.AuthToken
	}
	if token == "" {
		return nil, errors.New("no agent auth token found; use discovery or --token")
	}
	return connectDiscovery(ctx, d, token)
}

func connectDiscovery(ctx context.Context, d Discovery, token string) (*Client, error) {
	conn, err := d.dial(ctx)
	if err != nil {
		return nil, fmt.Errorf("connect to Stratacat agent: %w", err)
	}
	c, err := authenticate(ctx, conn, token)
	if err != nil {
		return nil, err
	}
	c.profileDir = d.EffectiveProfileDir()
	return c, nil
}

func (d Discovery) dial(ctx context.Context) (net.Conn, error) {
	network := "unix"
	if d.Transport == "tcp" {
		if !IsLoopbackEndpoint(d.Endpoint) {
			return nil, errors.New("agent TCP endpoint must use IPv4 loopback")
		}
		network = "tcp4"
	}
	conn, err := (&net.Dialer{}).DialContext(ctx, network, d.Address())
	if err != nil {
		return nil, err
	}
	if network == "unix" {
		if err := verifyPeer(conn.(*net.UnixConn), d.PID); err != nil {
			conn.Close()
			return nil, err
		}
	}
	return conn, nil
}

func authenticate(ctx context.Context, conn net.Conn, token string) (*Client, error) {
	c := &Client{
		conn: conn, writer: make(chan struct{}, 1), done: make(chan struct{}),
		pending:                make(map[uint64]chan reply),
		notifications:          make(chan notification, 64),
		notificationsReadDone:  make(chan struct{}),
		notificationsDrainDone: make(chan struct{}),
		handlerReady:           make(chan struct{}),
	}
	go c.dispatchNotifications()
	go c.read()
	authParams := map[string]string{"token": token}
	if name := os.Getenv("STRATACAT_CLIENT_NAME"); name != "" {
		authParams["client_name"] = name
	}
	if cid := os.Getenv("STRATACAT_CLIENT_ID"); cid != "" {
		authParams["client_id"] = cid
	}
	var auth struct {
		OK bool `json:"ok"`
	}
	if err := c.Call(ctx, "auth", authParams, &auth); err != nil || !auth.OK {
		c.Close()
		if err != nil {
			return nil, fmt.Errorf("agent authentication failed: %w", err)
		}
		return nil, errors.New("agent authentication rejected")
	}
	return c, nil
}

// SetNotificationHandler registers a callback invoked on incoming browser
// JSON-RPC notifications (such as agent.event). Early notifications arriving
// right after auth remain queued in FIFO order until a handler is installed.
func (c *Client) SetNotificationHandler(fn func(method string, params json.RawMessage)) {
	c.mu.Lock()
	c.onNotify = fn
	if !c.handlerSet {
		c.handlerSet = true
		close(c.handlerReady)
	}
	c.mu.Unlock()
}

func (c *Client) Done() <-chan struct{} { return c.done }

// dispatchNotifications is the sole notification consumer. It preserves the
// exact order in which frames were read from the socket and, once the reader
// terminates, drains every queued notification before exiting.
func (c *Client) dispatchNotifications() {
	defer close(c.notificationsDrainDone)
	select {
	case <-c.handlerReady:
	case <-c.done:
	}
	for {
		select {
		case note := <-c.notifications:
			c.invokeNotification(note)
		case <-c.notificationsReadDone:
			for {
				select {
				case note := <-c.notifications:
					c.invokeNotification(note)
				default:
					return
				}
			}
		}
	}
}

func (c *Client) invokeNotification(note notification) {
	c.mu.Lock()
	handler := c.onNotify
	c.mu.Unlock()
	if handler != nil {
		handler(note.method, note.params)
	}
}

func (c *Client) SocketPath() string { return c.conn.RemoteAddr().String() }

// ProfileDir returns the connected instance profile directory advertised in
// discovery, or an empty string when the peer did not publish one.
func (c *Client) ProfileDir() string {
	if c == nil {
		return ""
	}
	return c.profileDir
}

func (c *Client) Close() {
	c.finish(net.ErrClosed)
}

func (c *Client) finish(err error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.err == nil {
		c.err = err
		close(c.done)
		c.conn.Close()
	}
}

func (c *Client) read() {
	defer close(c.notificationsReadDone)
	scanner := protocol.Scanner(c.conn)
	for scanner.Scan() {
		var response reply
		if err := json.Unmarshal(scanner.Bytes(), &response); err != nil || response.JSONRPC != "2.0" {
			c.finish(errors.New("invalid agent JSON-RPC frame"))
			return
		}
		if response.Method != "" && response.ID == 0 {
			paramsCopy := append(json.RawMessage(nil), response.Params...)
			select {
			case c.notifications <- notification{method: response.Method, params: paramsCopy}:
			case <-c.done:
				return
			}
			continue
		}
		if response.ID == 0 || response.Method != "" || (response.Result == nil) == (response.Error == nil) {
			c.finish(errors.New("invalid agent JSON-RPC response"))
			return
		}
		c.mu.Lock()
		ch := c.pending[response.ID]
		delete(c.pending, response.ID)
		c.mu.Unlock()
		if ch != nil {
			ch <- response
		}
	}
	err := scanner.Err()
	if err == nil {
		err = io.EOF
	}
	c.finish(fmt.Errorf("read agent response: %w", err))
}

func (c *Client) Call(ctx context.Context, method string, params, result any) error {
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, 60*time.Second)
		defer cancel()
	}
	ch := make(chan reply, 1)
	c.mu.Lock()
	c.nextID++
	id := c.nextID
	c.pending[id] = ch
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		delete(c.pending, id)
		c.mu.Unlock()
	}()

	if params == nil {
		params = struct{}{}
	}
	frame, err := json.Marshal(struct {
		JSONRPC string `json:"jsonrpc"`
		ID      uint64 `json:"id"`
		Method  string `json:"method"`
		Params  any    `json:"params"`
	}{"2.0", id, method, params})
	if err != nil {
		return err
	}
	if len(frame) > protocol.MaxRequestBytes {
		return errors.New("agent request exceeds frame size limit")
	}
	if err := c.write(ctx, append(frame, '\n')); err != nil {
		return err
	}

	var response reply
	select {
	case response = <-ch:
	case <-ctx.Done():
		return ctx.Err()
	case <-c.done:
		// The peer can close immediately after sending a complete response.
		select {
		case response = <-ch:
		default:
			return c.closeError()
		}
	}
	if response.Error != nil {
		return response.Error
	}
	if result == nil {
		return nil
	}
	return json.Unmarshal(response.Result, result)
}

func (c *Client) closeError() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.err
}

func (c *Client) write(ctx context.Context, frame []byte) error {
	select {
	case c.writer <- struct{}{}:
		defer func() { <-c.writer }()
	case <-ctx.Done():
		return ctx.Err()
	case <-c.done:
		return c.closeError()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	select {
	case <-c.done:
		return c.closeError()
	default:
	}
	deadline, _ := ctx.Deadline()
	if err := c.conn.SetWriteDeadline(deadline); err != nil {
		return err
	}
	// Cancel a blocked write even when the context has no deadline.
	cancelDone := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		c.conn.SetWriteDeadline(time.Now())
		close(cancelDone)
	})
	_, err := c.conn.Write(frame)
	if !stop() {
		<-cancelDone
	}
	if err != nil {
		c.finish(err)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fmt.Errorf("write agent request: %w", err)
	}
	return nil
}
