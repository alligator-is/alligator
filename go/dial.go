package alligator

// Dialing the addresses of a peer (SPEC 2, 3.1, 3.2, 12.3): one attempt per address, directly or over a
// relay, and the race of several. How a node finds the addresses is in discover.go.

import (
	"context"
	"net"
	"time"
)

// DialOptions are settings for DialAddrsWith.
type DialOptions struct {
	// Delay between two attempts (Happy Eyeballs); 0 means HappyEyeballsDelay.
	Delay time.Duration
	// Tokens presented to a relay (node.relay.connect, 12.3); without them the token refs
	// of the HELLO.
	Tokens []TokenBundle
	// TokensFor, if set, gives the tokens for the relay by its peer ID and replaces Tokens:
	// the relay gets its own choice, not that for the target (SPEC 8.7, PLANUNG EL26).
	TokensFor func(PeerID) []TokenBundle
	// Proxy as `proxy` in node.json (3.1): nil = from the environment, false = none, a
	// string = that URL.
	Proxy any
	// Relay gives a connection to a relay for an address over it (PLANUNG VM6c), e.g. an
	// open one of the node; release runs when the inner connection ends or the attempt
	// fails. Without it every attempt opens its own connection to the relay.
	Relay func(ctx context.Context, base []byte, relay PeerID) (conn *RPCConn, release func(), err error)
	// QUIC, if set, also dials quic-v1 addresses; otherwise they are skipped.
	QUIC *QUICDialing
}

// DialAddrs connects to cfg.Remote over a list of multiaddrs: attempt i starts
// 250 ms after attempt i−1, or immediately if all earlier ones have failed.
// The first complete handshake (with HELLO) wins, the others are closed.
// Non-dialable addresses are skipped; addresses over a relay come after the direct ones
// (PLANUNG U7).
func DialAddrs(ctx context.Context, addrs [][]byte, cfg HandshakeConfig, local Hello) (*SecureConn, error) {
	return DialAddrsWith(ctx, addrs, cfg, local, DialOptions{})
}

func dialAddrs(ctx context.Context, addrs [][]byte, cfg HandshakeConfig, local Hello, delay time.Duration) (*SecureConn, error) {
	return DialAddrsWith(ctx, addrs, cfg, local, DialOptions{Delay: delay})
}

// addrDialerVia says how a direct multiaddr is opened: TCP, the local transport or WebSocket (SPEC 2,
// 3.1), with a proxy setting for TCP and WebSocket; an error if it is not dialable.
func addrDialerVia(b []byte, proxy any) (dialFunc, error) {
	if t, err := WebSocketTarget(b); err == nil {
		return func(ctx context.Context) (net.Conn, error) { return DialWS(ctx, t, WSDialOptions{Proxy: proxy}) }, nil
	}
	network, address, err := DialTarget(b)
	if err != nil {
		return nil, err
	}
	if network == "unix" {
		return func(ctx context.Context) (net.Conn, error) { return DialLocal(ctx, address) }, nil
	}
	return func(ctx context.Context) (net.Conn, error) {
		return dialTCPVia(ctx, proxy, network, address, false)
	}, nil
}

// DialHelloAddr is DialHello to a direct multiaddr: TCP, local transport or WebSocket.
func DialHelloAddr(ctx context.Context, b []byte, cfg HandshakeConfig, local Hello) (*SecureConn, error) {
	return DialHelloAddrVia(ctx, b, cfg, local, nil)
}

// DialHelloAddrVia is DialHelloAddr with a proxy setting as in DialOptions.
func DialHelloAddrVia(ctx context.Context, b []byte, cfg HandshakeConfig, local Hello, proxy any) (*SecureConn, error) {
	dial, err := addrDialerVia(b, proxy)
	if err != nil {
		return nil, err
	}
	return dialHelloWith(ctx, dial, cfg, local)
}

// dialRelay connects over a relay: own connection to it with the tokens for it, then
// node.relay.connect and the inner handshake.
func dialRelay(ctx context.Context, base []byte, relay PeerID, cfg HandshakeConfig, local Hello, opts DialOptions) (*SecureConn, error) {
	toRelay := cfg
	toRelay.Remote = relay
	tokens := opts.Tokens
	hello := Hello{Features: local.Features, TokenRefs: local.TokenRefs}
	if opts.TokensFor != nil {
		// the own tokens for the relay, also when there are none (PLANUNG EL26)
		tokens = opts.TokensFor(relay)
		hello.TokenRefs = TokenRefsOf(tokens)
	} else if len(tokens) > 0 {
		hello.TokenRefs = TokenRefsOf(tokens)
	}
	dial, err := directAttempt(base, toRelay, hello, opts)
	if err != nil {
		return nil, err
	}
	sc, err := dial(ctx)
	if err != nil {
		return nil, err
	}
	return RelayConnectOwned(ctx, ServeRPC(sc, nil, RPCConfig{Tokens: tokens}), cfg, local)
}

// dialRelayVia: over a connection to the relay that get gives (VM6c); it stays when the inner
// one ends.
func dialRelayVia(ctx context.Context, get func(context.Context, []byte, PeerID) (*RPCConn, func(), error), base []byte, relay PeerID, cfg HandshakeConfig, local Hello) (*SecureConn, error) {
	conn, release, err := get(ctx, base, relay)
	if err != nil {
		return nil, err
	}
	return relayConnectThen(ctx, conn, cfg, local, release)
}

// attempt dials up to the handshake with HELLO.
type attempt func(context.Context) (*SecureConn, error)

// directAttempt is an attempt for a direct address: TCP, WebSocket, QUIC or the local transport.
func directAttempt(a []byte, cfg HandshakeConfig, local Hello, opts DialOptions) (attempt, error) {
	if network, address, err := QUICTarget(a); err == nil {
		if err := quicFault(address, opts); err != nil {
			return nil, err
		}
		return func(ctx context.Context) (*SecureConn, error) {
			return dialQUICAddr(ctx, opts.QUIC, network, address, cfg, local)
		}, nil
	}
	dial, err := addrDialerVia(a, opts.Proxy)
	if err != nil {
		return nil, err
	}
	return func(ctx context.Context) (*SecureConn, error) { return dialHelloWith(ctx, dial, cfg, local) }, nil
}

// dialAttempt is one attempt for an address: direct up to the handshake with HELLO, or over
// a relay (with opts.Relay over a connection the node gives). An error for an address that
// cannot be dialed.
func dialAttempt(a []byte, cfg HandshakeConfig, local Hello, opts DialOptions) (attempt, error) {
	base, relay, ok := RelayBase(a)
	if !ok {
		return directAttempt(a, cfg, local, opts)
	}
	if err := dialFault(base, opts); err != nil {
		return nil, err
	}
	if opts.Relay != nil {
		return func(ctx context.Context) (*SecureConn, error) {
			return dialRelayVia(ctx, opts.Relay, base, relay, cfg, local)
		}, nil
	}
	return func(ctx context.Context) (*SecureConn, error) {
		return dialRelay(ctx, base, relay, cfg, local, opts)
	}, nil
}

// DialAddrsWith is DialAddrs with settings, e.g. the tokens for relays.
func DialAddrsWith(ctx context.Context, addrs [][]byte, cfg HandshakeConfig, local Hello, opts DialOptions) (*SecureConn, error) {
	delay := opts.Delay
	if delay == 0 {
		delay = HappyEyeballsDelay
	}
	var direct, relayed [][]byte
	for _, a := range addrs {
		if _, _, ok := RelayBase(a); ok {
			relayed = placeAddr(relayed, a, opts.QUIC)
		} else {
			direct = placeAddr(direct, a, opts.QUIC)
		}
	}
	var ts []attempt
	var tried [][]byte
	var firstErr error
	for _, a := range append(direct, relayed...) { // direct addresses first
		at, err := dialAttempt(a, cfg, local, opts)
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		ts, tried = append(ts, at), append(tried, a)
	}
	if len(ts) == 0 {
		if firstErr == nil {
			firstErr = maErr("no address")
		}
		return nil, firstErr
	}
	sc, i, err := raceAttempts(ctx, ts, delay)
	if err == nil {
		quicWon(opts.QUIC, tried[:i], tried[i])
	}
	return sc, err
}

// raceAttempts starts the attempts in their order, each one delay after the one before, or at once if
// all earlier ones have failed. The first success wins, with its index; later ones are closed.
func raceAttempts(ctx context.Context, ts []attempt, delay time.Duration) (*SecureConn, int, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	type result struct {
		sc    *SecureConn
		index int
		err   error
	}
	results := make(chan result, len(ts))
	next, running := 0, 0
	timer := time.NewTimer(0)
	defer timer.Stop()
	var lastErr error
	for {
		select {
		case <-timer.C:
			if next < len(ts) {
				i := next
				go func() {
					sc, err := ts[i](ctx)
					results <- result{sc, i, err}
				}()
				next++
				running++
				timer.Reset(delay)
			}
		case r := <-results:
			running--
			if r.err == nil {
				cancel()
				// close later winners
				go func(n int) {
					for range n {
						if x := <-results; x.err == nil {
							x.sc.Conn.Close()
						}
					}
				}(running)
				return r.sc, r.index, nil
			}
			lastErr = tellingError(lastErr, r.err)
			if next < len(ts) {
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
				timer.Reset(0)
			} else if running == 0 {
				return nil, 0, lastErr
			}
		case <-ctx.Done():
			return nil, 0, ctx.Err()
		}
	}
}
