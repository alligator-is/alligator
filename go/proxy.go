package alligator

// HTTP proxy for outgoing connections (SPEC 3.1, PLANUNG WS.7b): CONNECT host:port, then the
// tunnel carries TCP, /ws or /tls/ws as if it were the direct connection. No sign-in at the
// proxy.

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

// ProxyError: the proxy refused CONNECT (Status, e.g. 403) or gave no valid answer
// (Status 0); dialing does not wait any longer.
type ProxyError struct {
	Proxy  string
	Status int
}

// Error names the proxy and the status it refused CONNECT with, or says it gave no valid answer.
func (e *ProxyError) Error() string {
	if e.Status == 0 {
		return fmt.Sprintf("alligator: proxy %s: no valid answer to CONNECT", e.Proxy)
	}
	return fmt.Sprintf("alligator: proxy %s refused CONNECT with %d", e.Proxy, e.Status)
}

// envAny: the first variable that is set, upper case before lower case.
func envAny(names ...string) string {
	for _, n := range names {
		if v := os.Getenv(n); v != "" {
			return v
		}
	}
	return ""
}

// proxyHostPort reads a proxy URL from the environment: "http://host[:port]" or
// "host[:port]", port 80 if missing; anything else (https://, user, path) counts as no proxy.
func proxyHostPort(v string) string {
	if !strings.Contains(v, "://") {
		v = "http://" + v
	}
	u, err := url.Parse(v)
	if err != nil || u.Scheme != "http" || u.User != nil || (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Hostname() == "" {
		return ""
	}
	port := u.Port()
	if port == "" {
		port = "80"
	}
	return net.JoinHostPort(u.Hostname(), port)
}

// isLoopbackHost: localhost and loopback addresses never go through a proxy.
func isLoopbackHost(host string) bool {
	if strings.EqualFold(host, "localhost") || strings.HasSuffix(strings.ToLower(host), ".localhost") {
		return true
	}
	a, err := netip.ParseAddr(host)
	return err == nil && a.Unmap().IsLoopback()
}

// NoProxyMatch says whether NO_PROXY exempts host:port: "*" exempts all; an entry is an IP,
// an IP prefix (a.b.c.d/n), a name ("example.com" also matches its subdomains, ".example.com"
// only them), each optionally with ":port"; case does not matter.
func NoProxyMatch(noProxy, host string, port int) bool {
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	ip, ipErr := netip.ParseAddr(host)
	for _, e := range strings.FieldsFunc(noProxy, func(r rune) bool { return r == ',' || r == ' ' }) {
		e = strings.ToLower(e)
		if e == "*" {
			return true
		}
		if p, err := netip.ParsePrefix(e); err == nil {
			if ipErr == nil && p.Contains(ip.Unmap()) {
				return true
			}
			continue
		}
		name := e
		if h, ps, err := net.SplitHostPort(e); err == nil {
			if ps != strconv.Itoa(port) {
				continue
			}
			name = h
		}
		name = strings.Trim(name, "[]")
		if a, err := netip.ParseAddr(name); err == nil {
			if ipErr == nil && a.Unmap() == ip.Unmap() {
				return true
			}
			continue
		}
		if strings.HasPrefix(name, ".") {
			if strings.HasSuffix(host, name) {
				return true
			}
		} else if host == name || strings.HasSuffix(host, "."+name) {
			return true
		}
	}
	return false
}

// ProxyFor answers through which proxy ("host:port") a connection to host:port goes, "" =
// directly. setting is `proxy` from node.json: nil = from the environment (HTTPS_PROXY for
// /tls/ws and TCP, HTTP_PROXY for /ws, both with NO_PROXY), false = none, a string = that
// URL. Loopback is always direct.
func ProxyFor(setting any, host string, port int, plainWS bool) string {
	if isLoopbackHost(host) {
		return ""
	}
	switch s := setting.(type) {
	case bool:
		return ""
	case string:
		return proxyHostPort(s)
	}
	var v string
	if plainWS {
		v = envAny("HTTP_PROXY", "http_proxy")
	} else {
		v = envAny("HTTPS_PROXY", "https_proxy")
	}
	if v == "" || NoProxyMatch(envAny("NO_PROXY", "no_proxy"), host, port) {
		return ""
	}
	return proxyHostPort(v)
}

// DialProxy opens a TCP connection to host:port through the proxy with CONNECT. An answer
// other than 2xx, or none within the context, is an error; the connection is then closed.
func DialProxy(ctx context.Context, proxy, host string, port int) (net.Conn, error) {
	var d net.Dialer
	conn, err := d.DialContext(ctx, "tcp", proxy)
	if err != nil {
		return nil, err
	}
	tuneTCP(conn)
	deadline := time.Now().Add(HandshakeTimeout)
	if dl, ok := ctx.Deadline(); ok && dl.Before(deadline) {
		deadline = dl
	}
	conn.SetDeadline(deadline)
	stop := context.AfterFunc(ctx, func() { conn.SetDeadline(time.Unix(1, 0)) })
	defer stop()
	target := net.JoinHostPort(host, strconv.Itoa(port))
	if _, err := conn.Write([]byte("CONNECT " + target + " HTTP/1.1\r\nHost: " + target + "\r\n\r\n")); err != nil {
		conn.Close()
		return nil, err
	}
	h, err := readWSHead(conn)
	if err != nil {
		conn.Close()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, &ProxyError{Proxy: proxy, Status: 0}
	}
	status := 0
	if parts := strings.SplitN(h.line, " ", 3); len(parts) >= 2 && strings.HasPrefix(parts[0], "HTTP/1.") {
		status, _ = strconv.Atoi(parts[1])
	}
	if status < 200 || status > 299 || len(h.rest) > 0 {
		conn.Close()
		if len(h.rest) > 0 && status >= 200 && status <= 299 {
			status = 0 // bytes behind the answer before we sent anything
		}
		return nil, &ProxyError{Proxy: proxy, Status: status}
	}
	conn.SetDeadline(time.Time{})
	return conn, nil
}

// dialTCPVia dials network/address directly or through the proxy for setting.
func dialTCPVia(ctx context.Context, setting any, network, address string, plainWS bool) (net.Conn, error) {
	host, ps, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	port, _ := strconv.Atoi(ps)
	if p := ProxyFor(setting, host, port, plainWS); p != "" {
		return DialProxy(ctx, p, host, port)
	}
	var d net.Dialer
	return d.DialContext(ctx, network, address)
}

// IsProxyError reports whether err comes from a proxy that refused or did not answer.
func IsProxyError(err error) bool {
	var p *ProxyError
	return errors.As(err, &p)
}
