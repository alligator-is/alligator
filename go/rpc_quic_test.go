package alligator

import (
	"context"
	"testing"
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
