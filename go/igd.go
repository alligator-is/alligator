package alligator

// UPnP-IGD without a library (SPEC 13.2, PLANUNG 67 step 4b.6, D7): only what port mapping needs.
// Same as js/src/igd.ts.
//
//   - Search per SSDP: M-SEARCH to 239.255.255.250:1900 from every private IPv4 address of this
//     machine, for Internet Gateway Devices v1 and v2 and their WAN connection services.
//   - The device description names the control URL; the requests are SOAP over HTTP/1.1. No
//     general XML parser: xmlTags reads the few elements needed.
//   - Every answer comes from the local network and is not trusted: time and size are limited, the
//     URLs of the description and of the control must name the private address that answered,
//     redirects are not followed. A bad answer counts as none.

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	ssdpAddr        = "239.255.255.250:1900"
	ssdpMaxMessage  = 2048 // longest answer to a search that is read
	ssdpSends       = 3    // the search goes out this often, once per second (UDP may lose it)
	igdMaxLocations = 16   // device descriptions fetched per search
	igdMaxPerHost   = 4    // of them per address that answered
	igdMaxBody      = 64 * 1024
)

// igdServices are the services that forward ports, best first.
var igdServices = []string{"urn:schemas-upnp-org:service:WANIPConnection:2", "urn:schemas-upnp-org:service:WANIPConnection:1", "urn:schemas-upnp-org:service:WANPPPConnection:1"}

var igdTargets = append([]string{"urn:schemas-upnp-org:device:InternetGatewayDevice:2", "urn:schemas-upnp-org:device:InternetGatewayDevice:1"}, igdServices...)

// igdGateway: where the WAN connection service takes requests, its type and the own IPv4
// address towards it.
type igdGateway struct {
	control *url.URL
	service string
	local   netip.Addr
}

// igdSearch: where to search. Testing only: other own addresses than the private ones, another
// target than the multicast group.
type igdSearch struct {
	locals []netip.Addr
	to     string
}

func ipv4Scope(ip netip.Addr) string {
	b := ip.As4()
	return ip4Scope(b[:])
}

// ---------- Reading (untrusted input) ----------

// xmlTag is a start tag with the text directly after it, or an end tag; the name without
// namespace prefix.
type xmlTag struct {
	name string
	end  bool
	text string
}

var (
	xmlName     = regexp.MustCompile(`^(/?)(?:[^\s:/]+:)?([^\s:/]+)`)
	xmlEntities = strings.NewReplacer("&amp;", "&", "&lt;", "<", "&gt;", ">", "&quot;", `"`, "&apos;", "'")
)

// xmlTags are the tags of an XML document in order, without comments; time grows only linearly
// with the length.
func xmlTags(xml string) []xmlTag {
	var out []xmlTag
	for {
		i := strings.IndexByte(xml, '<')
		if i < 0 {
			return out
		}
		xml = xml[i+1:]
		if strings.HasPrefix(xml, "!--") {
			_, rest, ok := strings.Cut(xml, "-->")
			if !ok {
				return out
			}
			xml = rest
			continue
		}
		tag, rest, ok := strings.Cut(xml, ">")
		if !ok {
			return out
		}
		xml = rest
		if m := xmlName.FindStringSubmatch(tag); m != nil {
			text, _, _ := strings.Cut(xml, "<")
			out = append(out, xmlTag{m[2], m[1] != "", xmlEntities.Replace(strings.TrimSpace(text))})
		}
	}
}

// urlAt is an http URL without user and password whose host is the IPv4 address host, relative
// ones against base; nil otherwise.
func urlAt(text, host string, base *url.URL) *url.URL {
	if text == "" {
		return nil
	}
	if base == nil {
		base = &url.URL{}
	}
	u, err := base.Parse(text)
	if err != nil || u.Scheme != "http" || u.Hostname() != host || u.Port() == "0" || u.User != nil {
		return nil
	}
	return u
}

// ssdpLocation is the URL of the device description from an answer to the search, nil if it does
// not count: not 200, another search target, longer than 2048 bytes, or the URL names another
// host than from. from must be private or link-local, loopback only for a search over loopback.
func ssdpLocation(answer string, from netip.Addr, viaLoopback bool) *url.URL {
	want := ScopeLAN
	if viaLoopback {
		want = ScopeLoopback
	}
	if len(answer) > ssdpMaxMessage || !from.Is4() || ipv4Scope(from) != want {
		return nil
	}
	lines := strings.Split(answer, "\n")
	status := strings.Fields(lines[0])
	if len(status) < 2 || (status[0] != "HTTP/1.1" && status[0] != "HTTP/1.0") || status[1] != "200" {
		return nil
	}
	header := func(name string) string {
		for _, l := range lines[1:] {
			if k, v, ok := strings.Cut(l, ":"); ok && strings.EqualFold(k, name) {
				return strings.TrimSpace(v)
			}
		}
		return ""
	}
	if !slices.Contains(igdTargets, header("ST")) {
		return nil
	}
	return urlAt(header("LOCATION"), from.String(), nil)
}

// igdControl finds the best WAN connection service of a device description and its control URL,
// which must stay on the host of the description (URLBase counts only there, too).
func igdControl(description string, location *url.URL) (*url.URL, string, bool) {
	found := map[string]string{}
	base, host := location, location.Hostname()
	var typ, control string
	inside := false
	for _, t := range xmlTags(description) {
		switch {
		case t.name == "service":
			if _, seen := found[typ]; t.end && inside && typ != "" && control != "" && !seen {
				found[typ] = control
			}
			inside, typ, control = !t.end, "", ""
		case t.end:
		case inside && t.name == "serviceType":
			typ = t.text
		case inside && t.name == "controlURL":
			control = t.text
		case !inside && t.name == "URLBase":
			if u := urlAt(t.text, host, nil); u != nil {
				base = u
			}
		}
	}
	for _, s := range igdServices {
		if u := urlAt(found[s], host, base); u != nil {
			return u, s, true
		}
	}
	return nil, "", false
}

// ---------- Network ----------

// igdHTTP sends one HTTP request from the own address local: no redirects, no proxy, at most
// 64 KiB. With an action it is a POST of body.
func igdHTTP(ctx context.Context, u *url.URL, local netip.Addr, action, body string) (int, string, error) {
	method := http.MethodGet
	if action != "" {
		method = http.MethodPost
	}
	req, err := http.NewRequestWithContext(ctx, method, u.String(), strings.NewReader(body))
	if err != nil {
		return 0, "", err
	}
	req.Header.Set("User-Agent", "") // sends none
	if action != "" {
		req.Header.Set("Content-Type", `text/xml; charset="utf-8"`)
		req.Header["SOAPAction"] = []string{`"` + action + `"`} // some routers want this spelling
	}
	d := net.Dialer{LocalAddr: net.TCPAddrFromAddrPort(netip.AddrPortFrom(local, 0))}
	c := http.Client{
		Transport:     &http.Transport{DialContext: d.DialContext, DisableKeepAlives: true, DisableCompression: true, MaxResponseHeaderBytes: 8192},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	res, err := c.Do(req)
	if err != nil {
		return 0, "", err
	}
	defer res.Body.Close()
	b, err := io.ReadAll(io.LimitReader(res.Body, igdMaxBody+1))
	if err != nil {
		return 0, "", err
	}
	if len(b) > igdMaxBody {
		return 0, "", fmt.Errorf("answer longer than %d bytes", igdMaxBody)
	}
	return res.StatusCode, string(b), nil
}

// privateIPs are the own private or link-local IPv4 addresses: the networks in which a home
// router can be.
func privateIPs() []netip.Addr {
	var out []netip.Addr
	for _, b := range LocalIPs("") {
		if ip, ok := netip.AddrFromSlice(b); ok && ip.Is4() && ipv4Scope(ip) == ScopeLAN {
			out = append(out, ip)
		}
	}
	return out
}

// ssdpAnswer is a usable answer: the URL of a description, who sent it and the own address it
// came to.
type ssdpAnswer struct {
	location    *url.URL
	from, local netip.Addr
}

// ssdpSearch sends the search from one own address and passes on the usable answers until ctx
// ends. An address that does not work (e.g. gone meanwhile) ends only this search.
func ssdpSearch(ctx context.Context, local netip.Addr, to string, out chan<- ssdpAnswer) {
	dst, err := net.ResolveUDPAddr("udp4", to)
	if err != nil {
		return
	}
	lc := multicastFrom(local.As4())
	c, err := lc.ListenPacket(ctx, "udp4", netip.AddrPortFrom(local, 0).String())
	if err != nil {
		return
	}
	defer c.Close()
	defer context.AfterFunc(ctx, func() { c.Close() })()
	var sending sync.WaitGroup
	defer sending.Wait()
	sending.Go(func() {
		for range ssdpSends {
			for _, t := range igdTargets {
				c.WriteTo(fmt.Appendf(nil, "M-SEARCH * HTTP/1.1\r\nHOST: %s\r\nMAN: \"ssdp:discover\"\r\nMX: 2\r\nST: %s\r\n\r\n", ssdpAddr, t), dst)
			}
			select {
			case <-ctx.Done():
				return
			case <-time.After(time.Second):
			}
		}
	})
	buf := make([]byte, 65536) // a longer message than the buffer is an error on Windows
	for {
		n, from, err := c.ReadFrom(buf)
		if err != nil {
			return
		}
		ip := from.(*net.UDPAddr).AddrPort().Addr().Unmap()
		if u := ssdpLocation(string(buf[:n]), ip, local.IsLoopback()); u != nil {
			select {
			case out <- ssdpAnswer{u, ip, local}:
			case <-ctx.Done():
				return
			}
		}
	}
}

// findIGD searches a gateway until ctx ends: the first one whose description has a WAN
// connection service wins.
func findIGD(ctx context.Context, o igdSearch) (igdGateway, bool) {
	locals, to := o.locals, o.to
	if to == "" {
		locals, to = privateIPs(), ssdpAddr
	}
	if len(locals) == 0 {
		return igdGateway{}, false
	}
	var running sync.WaitGroup
	defer running.Wait()
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	answers := make(chan ssdpAnswer)
	found := make(chan igdGateway, igdMaxLocations)
	for _, l := range locals {
		running.Go(func() { ssdpSearch(ctx, l, to, answers) })
	}
	seen := map[string]bool{}
	perHost := map[netip.Addr]int{}
	for {
		select {
		case <-ctx.Done():
			return igdGateway{}, false
		case g := <-found:
			return g, true
		case a := <-answers:
			if seen[a.location.String()] || len(seen) >= igdMaxLocations || perHost[a.from] >= igdMaxPerHost {
				continue
			}
			seen[a.location.String()] = true
			perHost[a.from]++
			running.Go(func() {
				status, text, err := igdHTTP(ctx, a.location, a.local, "", "")
				if err != nil || status != http.StatusOK {
					return
				}
				if control, service, ok := igdControl(text, a.location); ok {
					found <- igdGateway{control, service, a.local}
				}
			})
		}
	}
}

// errIGDRefused: the gateway answered, but did not do what was asked.
var errIGDRefused = errors.New("refused by the gateway")

// soapCall is one SOAP request with arguments as name, value, name, value …; errIGDRefused if
// the gateway refused it, another error without a complete answer.
func soapCall(ctx context.Context, g igdGateway, action string, args ...string) ([]xmlTag, error) {
	var fields strings.Builder
	for i := 0; i < len(args); i += 2 {
		fmt.Fprintf(&fields, "<%s>%s</%s>", args[i], args[i+1], args[i])
	}
	body := fmt.Sprintf("<?xml version=\"1.0\"?>\r\n"+`<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:%s xmlns:u="%s">%s</u:%s></s:Body></s:Envelope>`+"\r\n", action, g.service, fields.String(), action)
	status, text, err := igdHTTP(ctx, g.control, g.local, g.service+"#"+action, body)
	if err != nil {
		return nil, err
	}
	if tags := xmlTags(text); status == http.StatusOK && slices.ContainsFunc(tags, func(t xmlTag) bool { return t.name == action+"Response" }) {
		return tags, nil
	}
	return nil, errIGDRefused
}

// igdExternalIP is the external IPv4 address; an error if the gateway names none that can be one
// (0.0.0.0 without a connection, loopback, multicast, not an IPv4 address).
func igdExternalIP(ctx context.Context, g igdGateway) (netip.Addr, error) {
	tags, err := soapCall(ctx, g, "GetExternalIPAddress")
	if err != nil {
		return netip.Addr{}, err
	}
	for _, t := range tags {
		if t.name != "NewExternalIPAddress" || t.end {
			continue
		}
		ip, err := netip.ParseAddr(t.text)
		if ip = ip.Unmap(); err == nil && ip.Is4() && slices.Contains([]string{ScopePublic, ScopeLAN}, ipv4Scope(ip)) {
			return ip, nil
		}
		break
	}
	return netip.Addr{}, errors.New("no usable external address")
}

// igdPort is a port to forward; protocol is "TCP" or "UDP".
type igdPort struct {
	protocol string
	port     uint16
}

// igdAddPort asks for a forwarding of port to the same port of the own address; errIGDRefused if
// refused.
func igdAddPort(ctx context.Context, g igdGateway, port igdPort, lease time.Duration, description string) error {
	p := fmt.Sprint(port.port)
	_, err := soapCall(ctx, g, "AddPortMapping",
		"NewRemoteHost", "", "NewExternalPort", p, "NewProtocol", port.protocol, "NewInternalPort", p, "NewInternalClient", g.local.String(),
		"NewEnabled", "1", "NewPortMappingDescription", description, "NewLeaseDuration", fmt.Sprint(int(lease/time.Second)))
	return err
}

// igdDeletePort deletes the forwarding of port.
func igdDeletePort(ctx context.Context, g igdGateway, port igdPort) error {
	_, err := soapCall(ctx, g, "DeletePortMapping", "NewRemoteHost", "", "NewExternalPort", fmt.Sprint(port.port), "NewProtocol", port.protocol)
	return err
}
