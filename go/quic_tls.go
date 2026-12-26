package alligator

// TLS 1.3 as the shell of QUIC (SPEC 3.2, PLANUNG QU4a, QU4c): QUIC does not go without. Nobody checks
// the certificate and nothing relies on this encryption; who the other side is and what stays secret
// comes from Noise, inside every stream (SPEC 5.5).

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"math/big"
	"time"
)

// QUICALPN is the name of the protocol inside QUIC (ALPN).
const QUICALPN = "alligator/2"

// throwawayCertificate is a new certificate that says nothing: ECDSA P-256, signed by itself, serial
// number 1, no name, the same dates for every node.
func throwawayCertificate() (tls.Certificate, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, err
	}
	c := &x509.Certificate{
		SerialNumber:       big.NewInt(1),
		NotBefore:          time.Date(2000, 1, 1, 0, 0, 0, 0, time.UTC),
		NotAfter:           time.Date(9999, 12, 31, 23, 59, 59, 0, time.UTC),
		SignatureAlgorithm: x509.ECDSAWithSHA256,
	}
	cert, err := x509.CreateCertificate(rand.Reader, c, c, &key.PublicKey, key)
	return tls.Certificate{Certificate: [][]byte{cert}, PrivateKey: key}, err
}

// quicTLS is the TLS of both sides, with a certificate of its own for each start. No resumption and so
// no 0-RTT, whose data could be repeated. X25519 in both profiles: pq comes from Noise, a second
// ML-KEM here would only cost bytes.
func quicTLS() (*tls.Config, error) {
	cert, err := throwawayCertificate()
	return &tls.Config{
		Certificates:           []tls.Certificate{cert},
		InsecureSkipVerify:     true, // the identity comes from Noise
		NextProtos:             []string{QUICALPN},
		MinVersion:             tls.VersionTLS13,
		CurvePreferences:       []tls.CurveID{tls.X25519},
		SessionTicketsDisabled: true,
	}, err
}
