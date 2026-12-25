// Trial for QUIC as a second transport (PLANUNG QU4): a program of its own, no dependency of the
// library, the command or the app.
module alligator.is/quic-spike

go 1.27

require (
	alligator.is/go v0.0.0
	github.com/quic-go/quic-go v0.67.0
	golang.org/x/crypto v0.62.0
)

require (
	filippo.io/edwards25519 v1.2.0 // indirect
	github.com/alecthomas/participle/v2 v2.1.4 // indirect
	github.com/eclipse-biscuit/biscuit-go/v2 v2.2.3 // indirect
	github.com/flynn/noise v1.1.0 // indirect
	golang.org/x/net v0.65.0 // indirect
	golang.org/x/sys v0.51.0 // indirect
	google.golang.org/protobuf v1.36.12 // indirect
)

replace alligator.is/go => ../../../go
