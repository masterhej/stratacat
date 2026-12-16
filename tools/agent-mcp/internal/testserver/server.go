// Package testserver provides a mock browser socket for integration tests.
package testserver

import (
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"sync"
	"syscall"
	"testing"

	"brandbrowser-agent/internal/protocol"
)

type Request struct {
	ID     json.RawMessage            `json:"id"`
	Method string                     `json:"method"`
	Params map[string]json.RawMessage `json:"params"`
}

func (r Request) String(key string) string {
	var value string
	json.Unmarshal(r.Params[key], &value)
	return value
}

type Handler func(Request) (any, *protocol.Error)

// Runtime returns a short absolute alias for a private test directory so
// discovery tests work even in checkouts with long paths.
func Runtime(t *testing.T) string {
	t.Helper()
	t.Setenv("BRANDBROWSER_AGENT_SOCK", "")
	t.Setenv("STRATACAT_AGENT_SOCK", "")
	t.Setenv("STRATACAT_AGENT_SOCKET_DIR", "")
	t.Setenv("STRATACAT_INSTANCE", "")
	t.Setenv("STRATACAT_CLIENT_NAME", "")
	t.Setenv("STRATACAT_CLIENT_ID", "")
	t.Setenv("XDG_STATE_HOME", t.TempDir())
	switch runtime.GOOS {
	case "windows":
		dir := t.TempDir()
		if err := os.Mkdir(filepath.Join(dir, "bb"), 0700); err != nil {
			t.Fatal(err)
		}
		t.Setenv("LocalAppData", dir)
		t.Setenv("XDG_RUNTIME_DIR", "")
		return dir
	case "darwin":
		dir, err := os.MkdirTemp("/private/tmp", "sc-ts-*")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(dir, 0700); err != nil {
			os.RemoveAll(dir)
			t.Fatal(err)
		}
		t.Cleanup(func() { os.RemoveAll(dir) })
		if err := os.Mkdir(filepath.Join(dir, "bb"), 0700); err != nil {
			t.Fatal(err)
		}
		t.Setenv("XDG_RUNTIME_DIR", dir)
		return dir
	default:
		dir, err := os.Open(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { dir.Close() })
		runtimeDir := "/proc/self/fd/" + strconv.FormatUint(uint64(dir.Fd()), 10)
		if err := os.Mkdir(filepath.Join(runtimeDir, "bb"), 0700); err != nil {
			t.Fatal(err)
		}
		t.Setenv("XDG_RUNTIME_DIR", runtimeDir)
		return runtimeDir
	}
}

func Start(t *testing.T, runtimeDir, hash, profile string, handler Handler) string {
	t.Helper()
	stem := filepath.Join(runtimeDir, "bb", hash+"-"+strconv.Itoa(os.Getpid()))
	profileDir := filepath.Join(runtimeDir, "profiles", hash)
	if err := os.MkdirAll(profileDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(profileDir, 0700); err != nil {
		t.Fatal(err)
	}
	var ln net.Listener
	var endpoint string
	var record map[string]any
	if runtime.GOOS == "windows" {
		tcpLn, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		ln = tcpLn
		endpoint = tcpLn.Addr().String()
		record = map[string]any{
			"version": 1, "pid": os.Getpid(), "profile_hash": hash, "profile_name": profile,
			"profile_path": profileDir, "transport": "tcp", "endpoint": endpoint, "socket_path": "",
			"auth_token": "bootstrap-token", "started_at": "2025-11-25T00:00:00Z",
		}
	} else {
		socket := stem + ".sock"
		unixLn, err := net.ListenUnix("unix", &net.UnixAddr{Name: socket, Net: "unix"})
		if errors.Is(err, syscall.EPERM) {
			t.Skipf("Unix socket listeners are prohibited in this environment: %v", err)
		}
		if err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(socket, 0600); err != nil {
			unixLn.Close()
			t.Fatal(err)
		}
		ln = unixLn
		endpoint = socket
		record = map[string]any{
			"version": 1, "pid": os.Getpid(), "profile_hash": hash, "profile_name": profile,
			"profile_path": profileDir, "socket_path": socket,
			"auth_token": "bootstrap-token", "started_at": "2025-11-25T00:00:00Z",
		}
	}

	var workers sync.WaitGroup
	done := make(chan struct{})
	var connections sync.Map
	go func() {
		defer close(done)
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			connections.Store(conn, true)
			workers.Add(1)
			go func() {
				defer workers.Done()
				defer conn.Close()
				defer connections.Delete(conn)
				serve(conn, handler)
			}()
		}
	}()
	t.Cleanup(func() {
		ln.Close()
		<-done
		connections.Range(func(key, _ any) bool {
			key.(net.Conn).Close()
			return true
		})
		workers.Wait()
	})

	data, err := json.Marshal(record)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(stem+".json", data, 0600); err != nil {
		t.Fatal(err)
	}
	return endpoint
}

func serve(conn net.Conn, handler Handler) {
	scanner := protocol.Scanner(conn)
	var write sync.Mutex
	var pending sync.WaitGroup
	defer pending.Wait()
	for scanner.Scan() {
		var req Request
		if err := json.Unmarshal(scanner.Bytes(), &req); err != nil {
			return
		}
		pending.Add(1)
		go func() {
			defer pending.Done()
			result, rpcError := handler(req)
			response := map[string]any{"jsonrpc": "2.0", "id": req.ID}
			if rpcError != nil {
				response["error"] = rpcError
			} else {
				response["result"] = result
			}
			write.Lock()
			defer write.Unlock()
			json.NewEncoder(conn).Encode(response)
		}()
	}
}
