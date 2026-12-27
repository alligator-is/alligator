package alligator

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"reflect"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"
)

// Same tests as in js/src/portmap.test.ts: a fake gateway on 127.0.0.1; the search goes there
// instead of to the multicast group, so the router of this machine is never asked.

const (
	testIP2  = "urn:schemas-upnp-org:service:WANIPConnection:2"
	testIP1  = "urn:schemas-upnp-org:service:WANIPConnection:1"
	testPPP  = "urn:schemas-upnp-org:service:WANPPPConnection:1"
	testIGD1 = "urn:schemas-upnp-org:device:InternetGatewayDevice:1"
)

func igdService(typ, control string) string {
	return "<service><serviceType>" + typ + "</serviceType><serviceId>x</serviceId><SCPDURL>/scpd.xml</SCPDURL><controlURL>" + control + "</controlURL><eventSubURL>/evt</eventSubURL></service>"
}

func igdDescription(services, base string) string {
	return `<?xml version="1.0"?>
<root xmlns="urn:schemas-upnp-org:device-1-0">` + base + "<device><deviceType>" + testIGD1 + "</deviceType><serviceList>" + igdService("urn:schemas-upnp-org:service:Layer3Forwarding:1", "/l3f") + `</serviceList>
<deviceList><device><deviceList><device><serviceList>` + services + "</serviceList></device></deviceList></device></deviceList></device></root>"
}

func soapEnvelope(body string) string {
	return `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>` + body + "</s:Body></s:Envelope>"
}

func soapFault(code int) string {
	return soapEnvelope(fmt.Sprintf("<s:Fault><faultcode>s:Client</faultcode><detail><UPnPError><errorCode>%d</errorCode></UPnPError></detail></s:Fault>", code))
}

func ssdpFound(location, st string) string {
	return "HTTP/1.1 200 OK\r\nCACHE-CONTROL: max-age=120\r\nST: " + st + "\r\nUSN: uuid:1::" + st + "\r\nEXT:\r\nLOCATION: " + location + "\r\n\r\n"
}

type soapSeen struct {
	action, header string
	args           map[string]string
}

// fakeIGD: the fields before mu say how it behaves; zero is a gateway that does everything asked.
type fakeIGD struct {
	answers  func(port int, target string) []string                  // to a search
	get      http.HandlerFunc                                        // description
	soap     func(c soapSeen) (status int, body string, silent bool) // status 0: success
	external string

	mu       sync.Mutex
	searches int
	paths    []string
	calls    []soapSeen
	port     int
	test     portMapTest
}

func (g *fakeIGD) of(action string) (out []soapSeen) {
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, c := range g.calls {
		if c.action == action {
			out = append(out, c)
		}
	}
	return out
}

func (g *fakeIGD) count(path string) (n int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, p := range g.paths {
		if p == path {
			n++
		}
	}
	return n
}

func (g *fakeIGD) seenPaths() []string {
	g.mu.Lock()
	defer g.mu.Unlock()
	return append([]string{}, g.paths...)
}

func (g *fakeIGD) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	g.paths = append(g.paths, r.Method+" "+r.URL.String())
	g.mu.Unlock()
	if r.Method == http.MethodGet {
		if g.get != nil {
			g.get(w, r)
			return
		}
		io.WriteString(w, igdDescription(igdService(testIP1, "/ctl"), ""))
		return
	}
	body, _ := io.ReadAll(r.Body)
	c := soapSeen{header: r.Header.Get("SOAPAction"), args: map[string]string{}}
	c.action = strings.TrimSuffix(c.header[strings.Index(c.header, "#")+1:], `"`)
	for _, t := range xmlTags(string(body)) {
		if !t.end && strings.HasPrefix(t.name, "New") {
			c.args[t.name] = t.text
		}
	}
	g.mu.Lock()
	g.calls = append(g.calls, c)
	g.mu.Unlock()
	if g.soap != nil {
		status, text, silent := g.soap(c)
		if silent {
			<-r.Context().Done()
			return
		}
		if status != 0 {
			w.WriteHeader(status)
			io.WriteString(w, text)
			return
		}
	}
	inner := ""
	if c.action == "GetExternalIPAddress" {
		inner = "<NewExternalIPAddress>" + g.external + "</NewExternalIPAddress>"
	}
	io.WriteString(w, soapEnvelope(fmt.Sprintf(`<u:%sResponse xmlns:u="%s">%s</u:%sResponse>`, c.action, testIP1, inner, c.action)))
}

func startIGD(t *testing.T, g *fakeIGD) *fakeIGD {
	t.Helper()
	srv := httptest.NewServer(g) // on 127.0.0.1
	t.Cleanup(func() { srv.CloseClientConnections(); srv.Close() })
	g.port = srv.Listener.Addr().(*net.TCPAddr).Port
	udp, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { udp.Close() })
	st := regexp.MustCompile(`\r\nST: (.*)\r\n`)
	go func() {
		buf := make([]byte, 2048)
		for {
			n, from, err := udp.ReadFrom(buf)
			if err != nil {
				return
			}
			target := st.FindStringSubmatch(string(buf[:n]))[1]
			var answers []string
			if g.answers != nil {
				answers = g.answers(g.port, target)
			} else if target == testIGD1 {
				answers = []string{ssdpFound(fmt.Sprintf("http://127.0.0.1:%d/desc.xml", g.port), target)}
			}
			if target == testIGD1 {
				g.mu.Lock()
				g.searches++
				g.mu.Unlock()
			}
			for _, a := range answers {
				udp.WriteTo([]byte(a), from)
			}
		}
	}()
	g.test.search = igdSearch{locals: []netip.Addr{netip.MustParseAddr("127.0.0.1")}, to: udp.LocalAddr().String()}
	return g
}

// startMapper runs the loop; stop ends it and waits until the forwardings are deleted.
func startMapper(t *testing.T, ports []uint16, test portMapTest, udp ...uint16) (m *portMapper, stop func()) {
	ctx, cancel := context.WithCancel(context.Background())
	m = &portMapper{done: make(chan struct{}), test: test}
	go portMapLoop(ctx, m, ports, nil, udp)
	stop = func() { cancel(); <-m.done }
	t.Cleanup(stop)
	return m, stop
}

func mappedTexts(m *portMapper) []string {
	out := []string{}
	for _, a := range m.mapped() {
		s, _ := MultiaddrText(a)
		out = append(out, s)
	}
	return out
}

func untilOK(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for end := time.Now().Add(5 * time.Second); !ok(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("not in time: %s", what)
		}
	}
}

func portsOf(calls []soapSeen) []string {
	out := []string{}
	for _, c := range calls {
		out = append(out, c.args["NewExternalPort"])
	}
	return out
}

func wantEqual(t *testing.T, what string, got, want any) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Errorf("%s: got %v, want %v", what, got, want)
	}
}

const testExternal = "203.0.113.2"

func TestPortMapMapsAndDeletes(t *testing.T) {
	wantEqual(t, "times (D7)", []time.Duration{PortMapLease, PortMapRenew, PortMapRetry, PortMapTimeout}, []time.Duration{time.Hour, 30 * time.Minute, 5 * time.Minute, 5 * time.Second})
	g := startIGD(t, &fakeIGD{external: testExternal})
	m, stop := startMapper(t, []uint16{4100, 4101}, g.test)
	untilOK(t, "mapped", func() bool { return len(m.mapped()) == 2 })
	wantEqual(t, "addresses", mappedTexts(m), []string{"/ip4/203.0.113.2/tcp/4100", "/ip4/203.0.113.2/tcp/4101"})
	adds := g.of("AddPortMapping")
	wantEqual(t, "requests", portsOf(adds), []string{"4100", "4101"})
	wantEqual(t, "SOAPAction", adds[0].header, `"`+testIP1+`#AddPortMapping"`)
	wantEqual(t, "arguments", adds[0].args, map[string]string{
		"NewRemoteHost": "", "NewExternalPort": "4100", "NewProtocol": "TCP", "NewInternalPort": "4100", "NewInternalClient": "127.0.0.1",
		"NewEnabled": "1", "NewPortMappingDescription": "alligator", "NewLeaseDuration": "3600",
	})
	wantEqual(t, "deleted before the end", len(g.of("DeletePortMapping")), 0)
	stop()
	wantEqual(t, "addresses after the end", len(m.mapped()), 0)
	del := g.of("DeletePortMapping")
	wantEqual(t, "deleted", portsOf(del), []string{"4100", "4101"})
	wantEqual(t, "arguments of the deletion", del[0].args, map[string]string{"NewRemoteHost": "", "NewExternalPort": "4100", "NewProtocol": "TCP"})
}

func TestPortMapDHT(t *testing.T) { // the UDP port of the DHT is forwarded too, but is no address (DU11)
	kinds := func(calls []soapSeen) []string {
		out := []string{}
		for _, c := range calls {
			out = append(out, c.args["NewProtocol"]+" "+c.args["NewExternalPort"])
		}
		return out
	}
	g := startIGD(t, &fakeIGD{external: testExternal})
	m, stop := startMapper(t, []uint16{4100}, g.test, 4100)
	untilOK(t, "mapped", func() bool { return len(g.of("AddPortMapping")) == 2 && len(m.mapped()) > 0 })
	wantEqual(t, "requests", kinds(g.of("AddPortMapping")), []string{"TCP 4100", "UDP 4100"})
	wantEqual(t, "addresses", mappedTexts(m), []string{"/ip4/203.0.113.2/tcp/4100"})
	stop()
	wantEqual(t, "deleted", kinds(g.of("DeletePortMapping")), []string{"TCP 4100", "UDP 4100"})

	// only UDP: forwarded once, not again and again as after a failure
	only := startIGD(t, &fakeIGD{external: testExternal})
	only.test.retry = 20 * time.Millisecond
	startMapper(t, nil, only.test, 4101)
	untilOK(t, "mapped", func() bool { return len(only.of("AddPortMapping")) == 1 })
	time.Sleep(150 * time.Millisecond)
	wantEqual(t, "requests with only UDP", len(only.of("AddPortMapping")), 1)
}

func TestPortMapRenews(t *testing.T) {
	g := startIGD(t, &fakeIGD{external: testExternal})
	g.test.renew = 30 * time.Millisecond
	m, stop := startMapper(t, []uint16{4100}, g.test)
	untilOK(t, "three rounds", func() bool { return len(g.of("AddPortMapping")) >= 3 })
	wantEqual(t, "addresses", mappedTexts(m), []string{"/ip4/203.0.113.2/tcp/4100"})
	wantEqual(t, "searches", g.count("GET /desc.xml"), 1)
	stop()
	n := len(g.seenPaths())
	time.Sleep(100 * time.Millisecond)
	wantEqual(t, "requests after the end", len(g.seenPaths()), n)
	wantEqual(t, "deleted", len(g.of("DeletePortMapping")), 1)
}

func TestPortMapRefused(t *testing.T) {
	var mu sync.Mutex
	refuse := true
	g := startIGD(t, &fakeIGD{external: testExternal, soap: func(c soapSeen) (int, string, bool) {
		mu.Lock()
		defer mu.Unlock()
		if refuse && c.action == "AddPortMapping" && c.args["NewExternalPort"] == "4100" {
			return 500, soapFault(718), false
		}
		return 0, "", false
	}})
	one, stop := startMapper(t, []uint16{4100, 4101}, g.test)
	untilOK(t, "one of two", func() bool { return len(one.mapped()) == 1 })
	wantEqual(t, "addresses", mappedTexts(one), []string{"/ip4/203.0.113.2/tcp/4101"})
	stop()
	// 4100 belongs to another machine: deleting it would take its forwarding away
	wantEqual(t, "deleted", portsOf(g.of("DeletePortMapping")), []string{"4101"})

	test := g.test
	test.retry = 30 * time.Millisecond
	all, stopAll := startMapper(t, []uint16{4100}, test)
	untilOK(t, "looks again", func() bool { return g.count("GET /desc.xml") >= 3 })
	wantEqual(t, "refused", len(all.mapped()), 0)
	mu.Lock()
	refuse = false
	mu.Unlock()
	untilOK(t, "later granted", func() bool { return len(all.mapped()) == 1 })
	stopAll()
	wantEqual(t, "deletions", len(g.of("DeletePortMapping")), 2)
}

func TestPortMapLostSearch(t *testing.T) { // UDP may lose a search: it goes out three times
	seen := 0
	g := startIGD(t, &fakeIGD{external: testExternal, answers: func(port int, target string) []string {
		if target != testIGD1 {
			return nil
		}
		if seen++; seen < 3 {
			return nil
		}
		return []string{ssdpFound(fmt.Sprintf("http://127.0.0.1:%d/desc.xml", port), target)}
	}})
	m, stop := startMapper(t, []uint16{4100}, g.test)
	untilOK(t, "mapped", func() bool { return len(m.mapped()) == 1 })
	g.mu.Lock()
	wantEqual(t, "searches", g.searches, 3)
	g.mu.Unlock()
	stop()
}

func TestPortMapNoGateway(t *testing.T) {
	g := startIGD(t, &fakeIGD{answers: func(int, string) []string { return nil }})
	test := g.test
	test.deadline, test.retry = 100*time.Millisecond, 20*time.Millisecond
	m, stop := startMapper(t, []uint16{4100}, test)
	untilOK(t, "searches again", func() bool { g.mu.Lock(); defer g.mu.Unlock(); return g.searches >= 3 })
	wantEqual(t, "addresses", len(m.mapped()), 0)
	stop()
	_, stopLong := startMapper(t, []uint16{4100}, g.test)
	time.Sleep(50 * time.Millisecond)
	t0 := time.Now()
	stopLong()
	if d := time.Since(t0); d > time.Second {
		t.Errorf("the end waits for the deadline: %v", d)
	}
	wantEqual(t, "requests", len(g.seenPaths()), 0)
	// a machine without a private IPv4 address does not search
	if _, ok := findIGD(t.Context(), igdSearch{to: g.test.search.to}); ok {
		t.Error("found without an own address")
	}
}

func TestPortMapNoAnswer(t *testing.T) {
	silent := func(action string) func(soapSeen) (int, string, bool) {
		return func(c soapSeen) (int, string, bool) { return 0, "", c.action == action }
	}
	g := startIGD(t, &fakeIGD{external: testExternal, soap: silent("AddPortMapping")})
	test := g.test
	test.deadline = 500 * time.Millisecond
	m, stop := startMapper(t, []uint16{4100}, test)
	untilOK(t, "asked", func() bool { return len(g.of("AddPortMapping")) == 1 })
	time.Sleep(600 * time.Millisecond)
	wantEqual(t, "addresses", len(m.mapped()), 0)
	stop()
	wantEqual(t, "a forwarding that may exist is deleted", portsOf(g.of("DeletePortMapping")), []string{"4100"})
	// the same when the end comes in the middle of the request
	_, stopMid := startMapper(t, []uint16{4102}, g.test)
	untilOK(t, "asked", func() bool { return len(g.of("AddPortMapping")) == 2 })
	stopMid()
	wantEqual(t, "deleted", portsOf(g.of("DeletePortMapping")), []string{"4100", "4102"})

	// no answer to the deletion: one deadline for all ports
	d := startIGD(t, &fakeIGD{external: testExternal, soap: silent("DeletePortMapping")})
	d.test.deadline = 500 * time.Millisecond
	dm, stopDel := startMapper(t, []uint16{4100, 4101, 4102}, d.test)
	untilOK(t, "mapped", func() bool { return len(dm.mapped()) == 3 })
	t0 := time.Now()
	stopDel()
	if took := time.Since(t0); took > 1400*time.Millisecond {
		t.Errorf("the end took %v", took)
	}
}

// Found again, it is still known what the gateway forwards, also before it is asked again.
func TestPortMapFoundAgain(t *testing.T) {
	g := &fakeIGD{external: "0.0.0.0"}
	g.soap = func(c soapSeen) (int, string, bool) {
		return 0, "", c.action == "GetExternalIPAddress" && len(g.of(c.action)) == 2
	}
	startIGD(t, g)
	g.test.retry = 20 * time.Millisecond
	_, stop := startMapper(t, []uint16{4100, 4101}, g.test)
	untilOK(t, "asked again", func() bool { return len(g.of("GetExternalIPAddress")) == 2 })
	stop()
	wantEqual(t, "requests", len(g.of("AddPortMapping")), 2)
	wantEqual(t, "deleted", portsOf(g.of("DeletePortMapping")), []string{"4100", "4101"})
}

func TestPortMapExternalAddress(t *testing.T) {
	for _, external := range []string{"0.0.0.0", "127.0.0.1", "224.0.0.1", "255.255.255.255", "", "203.0.113", "router.example", "203.0.113.2/tcp/1", "2001:db8::1", "::ffff:0.0.0.0", "fe80::1%eth0"} {
		g := startIGD(t, &fakeIGD{external: external})
		g.test.retry = 20 * time.Millisecond
		m, stop := startMapper(t, []uint16{4100}, g.test)
		// without a usable address it looks for a gateway again
		untilOK(t, "second search after "+external, func() bool { return len(g.of("AddPortMapping")) >= 2 && g.count("GET /desc.xml") >= 2 })
		wantEqual(t, external, len(m.mapped()), 0)
		stop()
		wantEqual(t, external+" deleted", len(g.of("DeletePortMapping")), 1)
	}
	g := startIGD(t, &fakeIGD{external: "::ffff:203.0.113.9"})
	m, _ := startMapper(t, []uint16{4100}, g.test)
	untilOK(t, "mapped", func() bool { return len(m.mapped()) == 1 })
	wantEqual(t, "addresses", mappedTexts(m), []string{"/ip4/203.0.113.9/tcp/4100"})
}

// noIGD: the search finds nothing within one second.
func noIGD(t *testing.T, g *fakeIGD) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	if f, ok := findIGD(ctx, g.test.search); ok {
		t.Errorf("found %v", f.control)
	}
}

func TestIGDBadAnswers(t *testing.T) {
	good := igdDescription(igdService(testIP1, "/ctl"), "")
	for what, answer := range map[string]http.HandlerFunc{
		"too long": func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, good+strings.Repeat(" ", igdMaxBody)) },
		"without end": func(w http.ResponseWriter, _ *http.Request) {
			for {
				if _, err := io.WriteString(w, strings.Repeat("x", 16384)); err != nil {
					return
				}
			}
		},
		"broken off": func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Length", "5000")
			io.WriteString(w, good)
			panic(http.ErrAbortHandler)
		},
		"cut XML": func(w http.ResponseWriter, _ *http.Request) {
			io.WriteString(w, good[:strings.Index(good, "</controlURL>")])
		},
		"no service":             func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, igdDescription("", "")) },
		"no XML":                 func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, "\x00\x01<<<>>>&&&<!--<!--") },
		"empty":                  func(http.ResponseWriter, *http.Request) {},
		"404 with a description": func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(404); io.WriteString(w, good) },
		"redirect":               func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "/other.xml", http.StatusFound) },
	} {
		t.Run(what, func(t *testing.T) {
			t.Parallel()
			g := startIGD(t, &fakeIGD{get: func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/desc.xml" {
					answer(w, r)
				} else {
					io.WriteString(w, good)
				}
			}})
			noIGD(t, g)
			wantEqual(t, "requests", g.seenPaths(), []string{"GET /desc.xml"})
		})
	}
	// answers to AddPortMapping: too long, not XML, success without the response element
	for i, body := range []string{strings.Repeat("x", igdMaxBody+1), "\x00<", soapEnvelope(""), soapFault(501)} {
		t.Run(fmt.Sprintf("soap %d", i), func(t *testing.T) {
			t.Parallel()
			g := startIGD(t, &fakeIGD{external: testExternal, soap: func(c soapSeen) (int, string, bool) {
				if c.action == "AddPortMapping" {
					return 200, body, false
				}
				return 0, "", false
			}})
			g.test.retry = 20 * time.Millisecond
			m, _ := startMapper(t, []uint16{4100}, g.test)
			untilOK(t, "second search", func() bool { return g.count("GET /desc.xml") >= 2 })
			wantEqual(t, "addresses", len(m.mapped()), 0)
		})
	}
}

func TestIGDSearchAnswers(t *testing.T) {
	t.Run("the gateway behind bad answers is found", func(t *testing.T) {
		t.Parallel()
		g := startIGD(t, &fakeIGD{answers: func(port int, target string) []string {
			if target != testIGD1 {
				return nil
			}
			u := fmt.Sprintf("http://127.0.0.1:%d/desc.xml", port)
			return []string{"", "\x00\xff\r\n", "HTTP/1.1 200 OK", ssdpFound("::::", target), ssdpFound(u, "upnp:rootdevice"), ssdpFound("http://127.0.0.1:0/", target), ssdpFound("http://127.0.0.1:1/closed", target), ssdpFound(u, target) + strings.Repeat(" ", 4000), ssdpFound(u, target)}
		}})
		f, ok := findIGD(t.Context(), g.test.search)
		if !ok || f.service != testIP1 || f.control.String() != fmt.Sprintf("http://127.0.0.1:%d/ctl", g.port) {
			t.Errorf("found %v %+v", ok, f)
		}
	})
	t.Run("a description on another host is not requested", func(t *testing.T) {
		t.Parallel()
		// localhost would lead to the same server: only the check keeps the node from asking
		g := startIGD(t, &fakeIGD{answers: func(port int, target string) []string {
			at := fmt.Sprintf("127.0.0.1:%d/desc.xml", port)
			return []string{ssdpFound(fmt.Sprintf("http://localhost:%d/desc.xml", port), target), ssdpFound("https://"+at, target), ssdpFound("http://a@"+at, target)}
		}})
		noIGD(t, g)
		wantEqual(t, "requests", len(g.seenPaths()), 0)
	})
	t.Run("a control URL on another host does not count", func(t *testing.T) {
		t.Parallel()
		g := &fakeIGD{}
		g.get = func(w http.ResponseWriter, _ *http.Request) {
			io.WriteString(w, igdDescription(igdService(testIP1, fmt.Sprintf("http://localhost:%d/ctl", g.port)), ""))
		}
		noIGD(t, startIGD(t, g))
		wantEqual(t, "requests", g.seenPaths(), []string{"GET /desc.xml"})
	})
	t.Run("one address gets only a few descriptions fetched", func(t *testing.T) {
		t.Parallel()
		g := startIGD(t, &fakeIGD{get: func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, "<root/>") }, answers: func(port int, target string) (out []string) {
			for i := range 10 {
				out = append(out, ssdpFound(fmt.Sprintf("http://127.0.0.1:%d/%d", port, i), target))
			}
			return out
		}})
		noIGD(t, g)
		wantEqual(t, "requests", len(g.seenPaths()), igdMaxPerHost)
	})
}

func TestSSDPLocation(t *testing.T) {
	answer := func(host string) string { return ssdpFound("http://"+host+":5000/d.xml", testIGD1) }
	private := netip.MustParseAddr("192.168.1.1")
	for _, s := range []string{"192.168.1.1", "10.0.0.1", "172.16.0.1", "169.254.1.1"} {
		ip := netip.MustParseAddr(s)
		if u := ssdpLocation(answer(s), ip, false); u == nil || u.String() != "http://"+s+":5000/d.xml" {
			t.Errorf("%s: %v", s, u)
		}
		if ssdpLocation(answer("192.168.1.2"), ip, false) != nil || ssdpLocation(answer(s), ip, true) != nil {
			t.Errorf("%s: another host or a search over loopback accepted", s)
		}
	}
	for _, s := range []string{"203.0.113.1", "127.0.0.1", "0.0.0.0", "224.0.0.1", "172.32.0.1"} {
		if ssdpLocation(answer(s), netip.MustParseAddr(s), false) != nil {
			t.Errorf("%s accepted", s)
		}
	}
	good := answer("192.168.1.1")
	if ssdpLocation(strings.Replace(good, "200 OK", "404 Not Found", 1), private, false) != nil || ssdpLocation(good+strings.Repeat(" ", ssdpMaxMessage), private, false) != nil {
		t.Error("404 or a too long answer accepted")
	}
	// header names in any case, line ends without CR
	if ssdpLocation(strings.ReplaceAll(strings.Replace(good, "LOCATION", "Location", 1), "\r\n", "\n"), private, false) == nil {
		t.Error("other spelling refused")
	}
}

func TestIGDControl(t *testing.T) {
	at, _ := url.Parse("http://192.168.1.1:5000/a/desc.xml")
	check := func(services, base, service, control string) {
		t.Helper()
		u, s, ok := igdControl(igdDescription(services, base), at)
		// Printing a nil *url.URL faults, and fmt hides it; on Windows with large vector registers the
		// report of the fault may not fit on the stack of a goroutine, and the runtime gives up.
		got := ""
		if u != nil {
			got = u.String()
		}
		if ok != (service != "") || s != service || got != control {
			t.Errorf("%s %s: got %v %s %s", services, base, ok, s, got)
		}
	}
	check(igdService(testIP1, "/c1"), "", testIP1, "http://192.168.1.1:5000/c1")
	check(igdService(testPPP, "/p")+igdService(testIP1, "/c1")+igdService(testIP2, "/c2"), "", testIP2, "http://192.168.1.1:5000/c2")
	check(igdService(testPPP, "ctl?a=1&amp;b=2"), "", testPPP, "http://192.168.1.1:5000/a/ctl?a=1&b=2")
	check(igdService(testIP1, "http://192.168.1.1:49000/c"), "", testIP1, "http://192.168.1.1:49000/c")
	check(igdService(testIP1, "c"), "<URLBase>http://192.168.1.1:80/b/</URLBase>", testIP1, "http://192.168.1.1:80/b/c")
	check(igdService(testIP1, "/c"), "<URLBase>http://203.0.113.5/</URLBase>", testIP1, "http://192.168.1.1:5000/c") // URLBase of another host is ignored
	for _, bad := range []string{"", "http://203.0.113.5/c", "//203.0.113.5/c", "file:///c", "http://[::1]/c"} {
		check(igdService(testIP1, bad), "", "", "")
	}
	// a comment does not count, a namespace prefix does not disturb
	check("<!-- "+igdService(testIP1, "/c")+" -->", "", "", "")
	check(regexp.MustCompile(`<(/?)`).ReplaceAllString(igdService(testIP1, "/c"), "<${1}d:"), "", testIP1, "http://192.168.1.1:5000/c")
}

func TestXMLTagsLinear(t *testing.T) {
	t0 := time.Now()
	for _, s := range []string{"<", "<a", "<!--", "<a:", "<service>", "</", "<a ", "&amp", "<a>&"} {
		xmlTags(strings.Repeat(s, igdMaxBody/len(s)))
	}
	if d := time.Since(t0); d > 2*time.Second {
		t.Errorf("took %v", d)
	}
}
