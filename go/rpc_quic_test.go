package alligator

import (
	"context"
	"testing"
	"time"
)

// testOverQUIC: startNode listens over QUIC, and dialTest dials there.
var testOverQUIC bool

func startQUICNode(t *testing.T, svc *Service, cfg NodeConfig) *testNode {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	n := &testNode{quic: openTestQUIC(t, QUICOptions{Listen: true}), from: openTestQUIC(t, QUICOptions{}), conns: make(chan *RPCConn, 16), stop: cancel}
	cfg.OnConn = func(c *RPCConn) { n.conns <- c }
	go ServeQUIC(ctx, n.quic, svc, cfg)
	t.Cleanup(cancel)
	return n
}

// dialTest dials a test node over the transport it listens at.
func dialTest(ctx context.Context, n *testNode, cfg HandshakeConfig, local Hello) (*SecureConn, error) {
	if n.quic == nil {
		return DialHello(ctx, "tcp", n.addr, cfg, local)
	}
	c, err := DialQUIC(ctx, n.from, n.quic.Addr, cfg, local)
	if err != nil {
		return nil, err
	}
	return c.Control, nil
}

// The tests of the calls once more over QUIC (SPEC 5.6). Not among them: those that write frames
// by hand or look at a transport of their own; quic_calls_test.go has the like for QUIC.
func TestCallsOverQUIC(t *testing.T) {
	testOverQUIC = true
	defer func() { testOverQUIC = false }()
	for name, test := range map[string]func(*testing.T){
		"EchoAndManifest": TestRPCEchoAndManifest, "ErrorCodes": TestRPCErrorCodes, "TooManyInbound": TestRPCTooManyInbound,
		"Cancel": TestRPCCancel, "IdleTimeout": TestRPCIdleTimeout, "OutboundLimit": TestRPCOutboundLimit, "PerPeerLimit": TestListenerPerPeerLimit,
		"StreamSourceSinkDuplex": TestStreamSourceSinkDuplex, "StreamBackpressure": TestStreamBackpressure,
		"GoawayReceivedRunningCallsFinish": TestGoawayReceivedRunningCallsFinish, "GoawayIdleAndGracefulClose": TestGoawayIdleAndGracefulClose, "CloseBalancerWaitsForRunningCall": TestCloseBalancerWaitsForRunningCall,
		"PingAnswersNull": TestPingAnswersNull, "LivingPeerWithQuietCallStaysConnected": TestLivingPeerWithQuietCallStaysConnected,
		"HandlerTooLongEndsWith504": TestHandlerTooLongEndsWith504, "TimeoutSFromDescribeWins": TestTimeoutSFromDescribeWins, "ReaderWithoutCredits": TestReaderWithoutCreditsEndsWith504OnlyWithTimeoutS,
		"APICallNotify": TestAPICallNotify, "APISource": TestAPISource, "APISinkDuplex": TestAPISinkDuplex, "APIOnHandlerError": TestAPIOnHandlerError,
		"AccessHelloTokenAndStore": TestAccessHelloTokenAndStore, "AccessClosedModeDefersCalls": TestAccessClosedModeDefersCalls, "AccessGoawayKeepsDeferredCalls": TestAccessGoawayKeepsDeferredCalls,
		"AccessGoawayOfAStranger": TestAccessGoawayOfAStranger, "AccessDeferredStream": TestAccessDeferredStream,
		"AccessClosedWithoutValidToken": TestAccessClosedWithoutValidToken, "AccessOwnConnectionStaysOpen": TestAccessOwnConnectionStaysOpen, "AccessOpenMode": TestAccessOpenMode, "AccessRevoke": TestAccessRevoke,
		"AccessTokensShown": TestAccessTokensShown, "AccessTokensShownToTheDialed": TestAccessTokensShownToTheDialed,
	} {
		t.Run(name, test)
	}
}

// longQuiet makes a connection believe that everything went out long ago.
func longQuiet(c *RPCConn) {
	for o := &c.outbox; ; time.Sleep(time.Millisecond) {
		o.mu.Lock()
		if o.waiting == 0 {
			o.since = time.Now().Add(-2 * quicLinger)
			o.mu.Unlock()
			return
		}
		o.mu.Unlock()
	}
}

// Both sides have said $goaway, and all before it went out long ago: the end does not wait for a
// confirmation that quic-go does not tell (PLANUNG QU4zq).
func TestQUICQuietConnectionEndsAtOnce(t *testing.T) {
	block := make(chan struct{})
	started := make(chan struct{}, 1)
	svc := testService(t, block, started)
	testOverQUIC = true
	defer func() { testOverQUIC = false }()
	n := startNode(t, svc, RPCConfig{}, Limits{})
	ctx := quicContext(t)
	c := dialNode(t, n, svc, RPCConfig{})
	if _, err := InvokeName(ctx, c, "echo", []any{"a"}); err != nil {
		t.Fatal(err)
	}
	s := <-n.conns
	longQuiet(c)
	longQuiet(s)
	CloseRPCGracefully(c, 10*time.Second)
	select {
	case <-c.SC.Streams.conn.Context().Done():
	case <-time.After(quicLinger / 2): // if the other side was first, quic-go ends the streams just before the connection (CI41)
		t.Fatal("the connection waits although nothing is on its way")
	}
	<-RPCDone(s)

	// an answer after the $goaway needs its time again
	c = dialNode(t, n, svc, RPCConfig{})
	answer := make(chan error, 1)
	go func() {
		_, err := InvokeName(ctx, c, "block", nil)
		answer <- err
	}()
	<-started
	s = <-n.conns
	longQuiet(s)
	GoawayRPC(s, GoawayEnd, 0, 0)
	close(block)
	if err := <-answer; err != nil {
		t.Fatal(err)
	}
	<-RPCDone(s)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.settled {
		t.Fatal("the answer went out only now")
	}
}

func TestQuietOutbox(t *testing.T) {
	long := time.Now().Add(-2 * quicLinger)
	if !quietOutbox(&outbox{since: long}) {
		t.Error("everything went out long ago")
	}
	if quietOutbox(&outbox{since: time.Now().Add(time.Hour)}) || quietOutbox(&outbox{since: long, waiting: 1}) {
		t.Error("something may still be on its way")
	}
}
