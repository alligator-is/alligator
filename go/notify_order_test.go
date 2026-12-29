package alligator

import (
	"context"
	"testing"
	"time"
)

// The handlers of the NOTIFYs of a connection run one after the other, in the order of arrival (PLANUNG NO4).
func TestNotifiesRunInOrder(t *testing.T) {
	overAllWays(t, func(t *testing.T, n *fastNode, c, _ *RPCConn) {
		ctx := quicContext(t)
		if err := Notify(ctx, c, "note", uint64(0)); err != nil { // still over the connection
			t.Fatal(err)
		}
		<-n.notes
		waitFor(t, "no $fast", knowsFast(c, 23))
		late, newest := 0, uint64(0)
		for i := uint64(1); i <= 1200; i++ {
			if err := Notify(ctx, c, "note", i); err != nil {
				t.Fatal(err)
			}
			if i%20 != 0 { // no more at once than the other side takes
				continue
			}
			for range 20 {
				select {
				case v := <-n.notes:
					if v.(uint64) < newest {
						late++
					}
					newest = max(newest, v.(uint64))
				case <-time.After(5 * time.Second):
					t.Fatal("nothing came")
				}
			}
		}
		if late > 0 {
			t.Errorf("%d of 1200 were overtaken", late)
		}
	})
}

// orderService: say reports its argument, stuck does not end before `release` and does not listen to its
// context, node.nat.sync does the same as a method of the node itself.
func orderService(t *testing.T, got chan any, release chan struct{}) *Service {
	stuck := func(context.Context, Request) (any, error) {
		got <- "stuck"
		<-release
		return nil, nil
	}
	return mustService(t, []ServiceMethod{
		{Name: "say", ID: 30, Kind: KindNotify, Handler: func(_ context.Context, r Request) (any, error) {
			time.Sleep(time.Millisecond)
			got <- r.Args[0]
			return nil, nil
		}},
		{Name: "stuck", ID: 31, Kind: KindNotify, Handler: stuck},
		{Name: "node.nat.sync", ID: PunchIDs.Sync, Kind: KindNotify, Handler: stuck},
	})
}

func expectNext(t *testing.T, got chan any, want any) {
	t.Helper()
	select {
	case v := <-got:
		if v != want {
			t.Fatalf("%v instead of %v", v, want)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("%v is missing", want)
	}
}

// A slow handler holds up those of its own connection, but no longer than it may run; those that wait count
// as open. A method of the node itself holds up nobody.
func TestSlowNotifyHoldsUpItsConnection(t *testing.T) {
	const limit = 500 * time.Millisecond
	got, release := make(chan any, 64), make(chan struct{})
	defer close(release)
	svc := orderService(t, got, release)
	n := startNode(t, svc, RPCConfig{HandlerTimeout: limit}, Limits{})
	c, other := dialNode(t, n, svc, RPCConfig{}), dialNode(t, n, svc, RPCConfig{})
	send := func(c *RPCConn, m string, args ...any) {
		t.Helper()
		if err := Notify(context.Background(), c, m, args...); err != nil {
			t.Fatal(err)
		}
	}
	send(c, "node.nat.sync")
	expectNext(t, got, "stuck")
	send(c, "say", "beside")
	expectNext(t, got, "beside")

	began := time.Now()
	send(c, "stuck")
	expectNext(t, got, "stuck")
	send(c, "say", "first")
	send(c, "say", "second")
	send(other, "say", "other")
	expectNext(t, got, "other")
	s := accepted(n, c)
	waitFor(t, "those that wait count", func() bool { return OpenCalls(s) >= 3 })
	expectNext(t, got, "first")
	if d := time.Since(began); d < limit*9/10 {
		t.Errorf("already after %v", d)
	}
	expectNext(t, got, "second")
	waitFor(t, "their places are free again", func() bool { return OpenCalls(s) == 0 })
}

// A handler that does not listen holds nothing of a connection that is gone (PLANUNG NO6).
func TestNotifiesAreDroppedAfterTheEnd(t *testing.T) {
	got, release := make(chan any, 64), make(chan struct{})
	svc := orderService(t, got, release)
	n := startNode(t, svc, RPCConfig{}, Limits{})
	c := dialNode(t, n, svc, RPCConfig{})
	for _, m := range []string{"stuck", "say", "say", "say"} {
		if err := Notify(context.Background(), c, m, "late"); err != nil {
			t.Fatal(err)
		}
	}
	expectNext(t, got, "stuck")
	s := accepted(n, c)
	waitFor(t, "all have arrived", func() bool { return OpenCalls(s) == 4 })
	CloseRPC(s)
	waitFor(t, "those that wait are dropped", func() bool { return OpenCalls(s) == 1 })
	close(release)
	waitFor(t, "the last one is over", func() bool { return OpenCalls(s) == 0 })
	select {
	case v := <-got:
		t.Error("still handled:", v)
	case <-time.After(50 * time.Millisecond):
	}
}

// What has arrived is still handled after the other side has hung up, also in a node.
func TestNotifiesAfterTheEnd(t *testing.T) {
	got := make(chan any, 64)
	slot := newNodeSlot()
	var methods []ServiceMethod
	for _, m := range orderService(t, got, nil).handlers {
		methods = append(methods, methodWithNode(m, slot))
	}
	setNode(slot, nil)
	n := startNode(t, mustService(t, methods), RPCConfig{}, Limits{})
	c := dialNode(t, n, mustService(t, nil), RPCConfig{})
	for i := range uint64(40) {
		if err := Notify(context.Background(), c, "say", i); err != nil {
			t.Fatal(err)
		}
	}
	expectNext(t, got, uint64(0))
	s := accepted(n, c)
	waitFor(t, "all have arrived", func() bool { return OpenCalls(s) > 20 })
	time.Sleep(5 * time.Millisecond)
	CloseRPC(s)
	for i := uint64(1); i < 40; i++ {
		expectNext(t, got, i)
	}
}
