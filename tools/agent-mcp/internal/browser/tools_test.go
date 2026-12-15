package browser

import (
	"context"
	"encoding/json"
	"testing"
	"time"
)

func TestBatchDeadline(t *testing.T) {
	for _, ms := range []int64{100, 60000, 120000} {
		args := map[string]json.RawMessage{}
		if ms != 60000 {
			args["timeout_ms"], _ = json.Marshal(ms)
		}
		start := time.Now()
		ctx, cancel := PrepareCall(context.Background(), "input.batch", args)
		transport, ok := ctx.Deadline()
		cancel()
		var deadline int64
		if err := json.Unmarshal(args["deadline_ms"], &deadline); err != nil {
			t.Fatal(err)
		}
		if deadline < start.UnixMilli()+ms || deadline > time.Now().UnixMilli()+ms ||
			!ok || transport.UnixMilli()-deadline != 5000 {
			t.Fatalf("timeout %d: browser deadline %d, transport %v", ms, deadline, transport)
		}
	}
}

func TestBatchWithShortParentDeadline(t *testing.T) {
	start := time.Now()
	parentDeadline := start.Add(2 * time.Second)
	parent, cancelParent := context.WithDeadline(context.Background(), parentDeadline)
	defer cancelParent()
	args := map[string]json.RawMessage{}
	ctx, cancel := PrepareCall(parent, "input.batch", args)
	defer cancel()
	var ms int64
	if err := json.Unmarshal(args["deadline_ms"], &ms); err != nil {
		t.Fatal(err)
	}
	if ms <= start.UnixMilli() || ms >= parentDeadline.UnixMilli() {
		t.Fatalf("browser deadline %d outside (%v, %v)", ms, start, parentDeadline)
	}
	if transport, ok := ctx.Deadline(); !ok || !transport.Equal(parentDeadline) {
		t.Fatalf("transport deadline = %v, want %v", transport, parentDeadline)
	}
}

func TestHandoffWaitDefaultTimeout(t *testing.T) {
	args := map[string]json.RawMessage{}
	ctx, cancel := PrepareCall(context.Background(), "handoff.wait", args)
	defer cancel()
	deadline, ok := ctx.Deadline()
	if !ok {
		t.Fatal("handoff.wait has no transport deadline")
	}
	remaining := time.Until(deadline)
	if remaining < 314*time.Second || remaining > 315*time.Second+500*time.Millisecond {
		t.Fatalf("handoff.wait default transport timeout = %v, want about 315s", remaining)
	}
}
