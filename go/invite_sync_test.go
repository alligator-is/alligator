package alligator

import (
	"context"
	"testing"
)

// A message to a contact waits when the connection to it is ending, and takes another one that is open
// (PLANUNG CI39): 421 is no refusal. Before, the contact never heard that a device was lost.
func TestSyncInvitesOverAnEndingConnection(t *testing.T) {
	ctx := context.Background()
	got, refuse, release := make(chan any, 4), make(chan bool, 1), make(chan struct{})
	defer close(release)
	svc, err := NewService([]ServiceMethod{
		{Name: "node.invite.gone", ID: MethodInviteGone, Handler: func(_ context.Context, c Request) (any, error) {
			select {
			case <-refuse:
				return nil, NewCallError(CodeGoingAway, "")
			default:
				got <- c.Args[0]
				return nil, nil
			}
		}},
		{Name: "wait", ID: 32, Handler: func(ctx context.Context, _ Request) (any, error) {
			select {
			case <-release:
			case <-ctx.Done():
			}
			return nil, nil
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	contact := startNode(t, svc, RPCConfig{}, Limits{})
	hc, _ := cfgs(t)
	dial := func() *RPCConn {
		sc, err := dialTest(ctx, contact, hc, Hello{})
		if err != nil {
			t.Fatal(err)
		}
		none, _ := NewService(nil)
		c := ServeRPC(sc, none, RPCConfig{})
		t.Cleanup(func() { CloseRPC(c) })
		return c
	}
	lost, _ := NewIdentity(seedOf(7), ProfileClassic)
	dir := devicesDir(t, 1, "classic")
	node := runOrFail(t, dir, RunOptions{})
	if err := saveInviteDevices(dir, InviteDevices{Gone: []DeviceGone{{Contact: []byte(hc.Remote), Lost: []byte(lost.PeerID)}}}); err != nil {
		t.Fatal(err)
	}
	waiting := func() int { return len(LoadInviteDevices(dir).Gone) }

	old, fresh := dial(), dial()
	refuse <- true // the $goaway of the contact crosses the message
	wantEqual(t, "answered with 421", []int{SyncInvites(ctx, node.Setup, []*RPCConn{old}), waiting()}, []int{0, 1})

	go func() { _, _ = Invoke(ctx, old, 32, nil) }() // keeps it open
	waitUntil(t, "the call runs", func() bool { return OpenCalls(old) == 1 })
	SendGoaway(old, GoawayDuplicate)
	wantEqual(t, "only one that ends", []int{SyncInvites(ctx, node.Setup, []*RPCConn{old}), waiting()}, []int{0, 1})
	if Closed(old) {
		t.Fatal("the old one is still open")
	}
	wantEqual(t, "over the other one", []int{SyncInvites(ctx, node.Setup, []*RPCConn{old, fresh}), waiting()}, []int{1, 0})
	select {
	case v := <-got:
		wantEqual(t, "the lost device", v, any([]byte(lost.PeerID)))
	default:
		t.Fatal("the contact heard nothing")
	}
}
