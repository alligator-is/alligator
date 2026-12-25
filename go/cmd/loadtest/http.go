package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"os"
	"strconv"
	"time"
)

// writeCert writes a certificate for localhost, signed by itself, valid for one day.
func writeCert(cert, key string) error {
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return err
	}
	t := &x509.Certificate{
		SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: "localhost"}, DNSNames: []string{"localhost"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour), IsCA: true, BasicConstraintsValid: true,
		KeyUsage: x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	c, err := x509.CreateCertificate(rand.Reader, t, t, &k.PublicKey, k)
	if err != nil {
		return err
	}
	raw, err := x509.MarshalPKCS8PrivateKey(k)
	if err != nil {
		return err
	}
	return errors.Join(
		os.WriteFile(cert, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: c}), 0o600),
		os.WriteFile(key, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: raw}), 0o600),
	)
}

// httpServe is HTTPS for comparison: /echo returns the body, /data?n=<count> that many blocks of
// 60 KiB; HTTP/2 and HTTP/1.1; prints {"port"}.
func httpServe(cert, key string) error {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/echo", func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		w.Write(b)
	})
	mux.HandleFunc("/data", func(w http.ResponseWriter, r *http.Request) {
		n, _ := strconv.Atoi(r.URL.Query().Get("n"))
		b := make([]byte, block)
		for range n {
			if _, err := w.Write(b); err != nil {
				return
			}
		}
	})
	s := &http.Server{Handler: mux, TLSConfig: &tls.Config{MinVersion: tls.VersionTLS13}, ReadHeaderTimeout: 10 * time.Second}
	go s.ServeTLS(l, cert, key)
	emit(map[string]any{"port": l.Addr().(*net.TCPAddr).Port})
	io.Copy(io.Discard, os.Stdin)
	return s.Close()
}

// httpRun makes the same measurements over HTTP/1.1 (as many connections as calls) or HTTP/2 (one
// connection).
func httpRun(cert, port, version, what string, d time.Duration) error {
	ca, err := os.ReadFile(cert)
	if err != nil {
		return err
	}
	pool := x509.NewCertPool()
	pool.AppendCertsFromPEM(ca)
	open := func() *http.Client {
		p := new(http.Protocols)
		p.SetHTTP1(version == "1")
		p.SetHTTP2(version == "2")
		return &http.Client{Transport: &http.Transport{
			TLSClientConfig: &tls.Config{RootCAs: pool, ServerName: "localhost"}, Protocols: p, MaxIdleConnsPerHost: atOnce,
		}}
	}
	base := "https://127.0.0.1:" + port
	echo := func(c *http.Client) error {
		res, err := c.Post(base+"/echo", "application/octet-stream", bytes.NewReader(small()))
		if err != nil {
			return err
		}
		defer res.Body.Close()
		b, err := io.ReadAll(res.Body)
		if err == nil && len(b) != len(small()) {
			err = fmt.Errorf("echo returned %d bytes", len(b))
		}
		return err
	}
	c := open()
	if err := echo(c); err != nil {
		return err
	}
	switch what {
	case "one":
		return measure(d, 1, func() error { return echo(c) })
	case "many":
		return measure(d, atOnce, func() error { return echo(c) })
	case "data":
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		req, _ := http.NewRequestWithContext(ctx, "GET", base+"/data?n=1000000", nil)
		res, err := c.Do(req)
		if err != nil {
			return err
		}
		defer res.Body.Close()
		buf := make([]byte, block)
		return measureData(d, func(yield func(int, error) bool) {
			for {
				n, err := res.Body.Read(buf)
				if !yield(n, err) || err != nil {
					return
				}
			}
		})
	case "dial":
		return measure(d, 1, func() error {
			c := open()
			err := echo(c)
			c.CloseIdleConnections()
			return err
		})
	}
	return fmt.Errorf("unknown measurement %s", what)
}
