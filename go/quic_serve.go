package alligator

import "context"

// ServeQUIC accepts connections at an endpoint that listens, as ServeListener does over TCP: with the
// limits of 9.2, the exchange of HELLOs and the call layer. Ends when ctx ends or the endpoint
// closes; it does not close the endpoint, which also dials and carries the DHT.
func ServeQUIC(ctx context.Context, e *QUICEndpoint, svc *Service, cfg NodeConfig) error {
	return serveQUICWith(ctx, e, newTCPServer(svc, cfg))
}

func serveQUICWith(ctx context.Context, e *QUICEndpoint, s *tcpServer) error {
	defer sweepListener(ctx, s.g)()
	for {
		i, err := AcceptQUIC(ctx, e)
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		remote := i.conn.RemoteAddr()
		if a, ok := s.admit(i, remote); ok {
			go s.serveAdmitted(remote, overQUIC(i), a, s.cfg.Accept)
		}
	}
}

func overQUIC(i *QUICIncoming) helloFunc {
	return func(cfg AcceptConfig, local Hello, check func(Hello) error, refsFor func(PeerID) [][]byte) (*SecureConn, error) {
		c, err := AcceptQUICHello(i, cfg, local, check, refsFor)
		if err != nil {
			return nil, err
		}
		return c.Control, nil
	}
}
