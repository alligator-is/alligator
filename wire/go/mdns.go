package wire

// mDNS im LAN mit verdeckter ID (SPEC 2, PLANUNG 4.6), ohne Bibliothek. Gleich wie
// js/src/mdns.ts und rust/src/mdns.rs, geprüft mit vectors/mdns.json.
//
//   - Netzschlüssel k_net und verdeckte ID bid (täglich neu) aus Peer-ID und appKey.
//   - Wer sucht, fragt per Multicast (224.0.0.251:5353) von einem beliebigen Port nach dem
//     SRV-Eintrag <bid>._alligator._tcp.local für heute und die beiden Nachbartage.
//   - Wer gesucht wird, antwortet per Unicast an den Absender (wie „legacy unicast“,
//     RFC 6762 6.7): SRV mit dem TCP-Port und A/AAAA für <bid>.local, TTL 10 s.

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"math/rand/v2"
	"net"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/blake2s"
)

const (
	MDNSGroup       = "224.0.0.251"
	MDNSPort        = 5353
	MDNSService     = "_alligator._tcp.local"
	MDNSTTL         = 10
	MDNSMaxMessage  = 9000
	MDNSMaxAddrs    = 16
	MDNSRepliesPerS = 20

	DNSTypeA    = 1
	DNSTypeTXT  = 16
	DNSTypeAAAA = 28
	DNSTypeSRV  = 33
	DNSTypeANY  = 255

	dnsClassIN = 1
	dnsQU      = 0x8000
)

// NetKey ist k_net = BLAKE2s-256(key = "alligator-wire/2 net", appKey) (SPEC 2).
func NetKey(appKey string) []byte {
	h, _ := blake2s.New256([]byte("alligator-wire/2 net"))
	h.Write([]byte(appKey))
	return h.Sum(nil)
}

// MDNSDay ist der Tag für die verdeckte ID: ganze Tage seit 1970 (UTC).
func MDNSDay(nowMs int64) uint32 { return uint32(nowMs / 86_400_000) }

// BlindedID ist bid = base32(BLAKE2s-128(key = k_net, "mdns" ‖ peer-id ‖ uint32be(Tag))).
func BlindedID(kNet []byte, peer PeerID, day uint32) string {
	h, err := blake2s.New128(kNet)
	if err != nil {
		panic(err)
	}
	h.Write([]byte("mdns"))
	h.Write([]byte(peer))
	h.Write(binary.BigEndian.AppendUint32(nil, day))
	return strings.ToLower(b32.EncodeToString(h.Sum(nil)))
}

func MDNSInstance(bid string) string { return bid + "." + MDNSService }
func MDNSHost(bid string) string     { return bid + ".local" }

// DNSQuestion, DNSRecord und DNSMessage: nur was mDNS hier braucht (RFC 1035).
type DNSQuestion struct {
	Name      string
	Type, Cls uint16
}

type DNSSrv struct {
	Priority, Weight, Port uint16
	Target                 string
}

type DNSRecord struct {
	Name      string
	Type, Cls uint16
	TTL       uint32
	Data      []byte
	Srv       *DNSSrv
}

type DNSMessage struct {
	ID, Flags                         uint16
	Questions                         []DNSQuestion
	Answers, Authorities, Additionals []DNSRecord
}

// SameName vergleicht Namen nach ASCII ohne Groß-/Kleinschreibung (RFC 1035 2.3.3).
func SameName(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := 0; i < len(a); i++ {
		x, y := a[i], b[i]
		if 'A' <= x && x <= 'Z' {
			x += 32
		}
		if 'A' <= y && y <= 'Z' {
			y += 32
		}
		if x != y {
			return false
		}
	}
	return true
}

func encodeName(out []byte, name string) ([]byte, error) {
	start := len(out)
	for _, l := range strings.Split(name, ".") {
		if len(l) < 1 || len(l) > 63 {
			return nil, errors.New("DNS-Label ungültig: " + name)
		}
		out = append(append(out, byte(len(l))), l...)
	}
	out = append(out, 0)
	if len(out)-start > 255 {
		return nil, errors.New("DNS-Name zu lang: " + name)
	}
	return out, nil
}

// EncodeDNS codiert ohne Namenskompression (immer dieselben Bytes).
func EncodeDNS(m DNSMessage) ([]byte, error) {
	out := binary.BigEndian.AppendUint16(nil, m.ID)
	for _, n := range []int{int(m.Flags), len(m.Questions), len(m.Answers), len(m.Authorities), len(m.Additionals)} {
		out = binary.BigEndian.AppendUint16(out, uint16(n))
	}
	var err error
	for _, q := range m.Questions {
		if out, err = encodeName(out, q.Name); err != nil {
			return nil, err
		}
		out = binary.BigEndian.AppendUint16(binary.BigEndian.AppendUint16(out, q.Type), q.Cls)
	}
	for _, list := range [][]DNSRecord{m.Answers, m.Authorities, m.Additionals} {
		for _, r := range list {
			data := r.Data
			if r.Srv != nil {
				data = binary.BigEndian.AppendUint16(binary.BigEndian.AppendUint16(binary.BigEndian.AppendUint16(nil, r.Srv.Priority), r.Srv.Weight), r.Srv.Port)
				if data, err = encodeName(data, r.Srv.Target); err != nil {
					return nil, err
				}
			}
			if out, err = encodeName(out, r.Name); err != nil {
				return nil, err
			}
			out = binary.BigEndian.AppendUint16(binary.BigEndian.AppendUint16(out, r.Type), r.Cls)
			out = binary.BigEndian.AppendUint16(binary.BigEndian.AppendUint32(out, r.TTL), uint16(len(data)))
			out = append(out, data...)
		}
	}
	return out, nil
}

// decodeName liest einen Namen ab off, auch komprimiert (Zeiger nur rückwärts).
func decodeName(b []byte, off int) (string, int, bool) {
	var labels []string
	pos, next, total, limit := off, -1, 0, off
	for {
		if pos >= len(b) {
			return "", 0, false
		}
		n := int(b[pos])
		if n == 0 {
			if next < 0 {
				next = pos + 1
			}
			break
		}
		if n&0xc0 == 0xc0 {
			if pos+1 >= len(b) {
				return "", 0, false
			}
			target := (n&0x3f)<<8 | int(b[pos+1])
			if target >= limit {
				return "", 0, false
			}
			if next < 0 {
				next = pos + 2
			}
			limit, pos = target, target
			continue
		}
		if n&0xc0 != 0 || pos+1+n > len(b) {
			return "", 0, false
		}
		total += n + 1
		if total > 254 {
			return "", 0, false
		}
		labels = append(labels, latin1(b[pos+1:pos+1+n]))
		pos += 1 + n
	}
	return strings.Join(labels, "."), next, true
}

// latin1 macht aus jedem Byte ein Zeichen (wie String.fromCharCode in TS).
func latin1(b []byte) string {
	r := make([]rune, len(b))
	for i, x := range b {
		r[i] = rune(x)
	}
	return string(r)
}

// DecodeDNS liest eine DNS-Nachricht; false bei jedem Fehler (zu lang, abgeschnitten,
// Zeiger vorwärts, Label-Typen 0x40/0x80, Rest am Ende, SRV/A/AAAA mit falscher Länge).
func DecodeDNS(b []byte) (DNSMessage, bool) {
	var m DNSMessage
	if len(b) < 12 || len(b) > MDNSMaxMessage {
		return m, false
	}
	u16 := func(i int) uint16 { return binary.BigEndian.Uint16(b[i:]) }
	m.ID, m.Flags = u16(0), u16(2)
	off := 12
	for range u16(4) {
		name, next, ok := decodeName(b, off)
		if !ok || next+4 > len(b) {
			return m, false
		}
		m.Questions = append(m.Questions, DNSQuestion{name, u16(next), u16(next + 2)})
		off = next + 4
	}
	for k, list := range []*[]DNSRecord{&m.Answers, &m.Authorities, &m.Additionals} {
		for range u16(6 + 2*k) {
			name, next, ok := decodeName(b, off)
			if !ok || next+10 > len(b) {
				return m, false
			}
			typ, n, start := u16(next), int(u16(next+8)), next+10
			if start+n > len(b) {
				return m, false
			}
			r := DNSRecord{Name: name, Type: typ, Cls: u16(next + 2), TTL: binary.BigEndian.Uint32(b[next+4:]), Data: bytes.Clone(b[start : start+n])}
			if (typ == DNSTypeA && n != 4) || (typ == DNSTypeAAAA && n != 16) {
				return m, false
			}
			if typ == DNSTypeSRV {
				if n < 7 {
					return m, false
				}
				t, tn, ok := decodeName(b, start+6)
				if !ok || tn > start+n {
					return m, false
				}
				r.Srv = &DNSSrv{u16(start), u16(start + 2), u16(start + 4), t}
			}
			*list = append(*list, r)
			off = start + n
		}
	}
	return m, off == len(b)
}

// MDNSQuery ist die Frage nach peer: SRV für heute, gestern und morgen, mit QU-Bit.
func MDNSQuery(kNet []byte, peer PeerID, day uint32, id uint16) ([]byte, []string) {
	names := []string{}
	m := DNSMessage{ID: id}
	for _, d := range []uint32{day, day - 1, day + 1} {
		n := MDNSInstance(BlindedID(kNet, peer, d))
		names = append(names, n)
		m.Questions = append(m.Questions, DNSQuestion{n, DNSTypeSRV, dnsClassIN | dnsQU})
	}
	b, _ := EncodeDNS(m)
	return b, names
}

func isMapped(ip []byte) bool {
	return len(ip) == 16 && bytes.Equal(ip[:10], make([]byte, 10)) && ip[10] == 0xff && ip[11] == 0xff
}

// MDNSAddrs filtert Adressen für eine Antwort bzw. aus einer Antwort: ohne unspezifizierte,
// Multicast und IPv6 Link-local; Loopback nur über Loopback. Ohne doppelte, höchstens 16.
func MDNSAddrs(ips [][]byte, viaLoopback bool) [][]byte {
	out := [][]byte{}
	seen := map[string]bool{}
	for _, ip := range ips {
		if len(ip) != 4 && len(ip) != 16 {
			continue
		}
		v4 := ip
		if len(ip) == 16 {
			v4 = nil
			if isMapped(ip) {
				v4 = ip[12:]
			}
		}
		if v4 != nil && (v4[0] == 0 || v4[0] >= 224) {
			continue
		}
		if v4 == nil && (bytes.Equal(ip, make([]byte, 16)) || ip[0] == 0xff || (ip[0] == 0xfe && ip[1]&0xc0 == 0x80)) {
			continue
		}
		loop := (v4 != nil && v4[0] == 127) || (v4 == nil && bytes.Equal(ip[:15], make([]byte, 15)) && ip[15] == 1)
		if loop && !viaLoopback {
			continue
		}
		if seen[string(ip)] {
			continue
		}
		seen[string(ip)] = true
		out = append(out, bytes.Clone(ip))
		if len(out) == MDNSMaxAddrs {
			break
		}
	}
	return out
}

// MDNSReply ist die Antwort auf eine Frage nach dem eigenen Namen (bid von heute) mit
// Typ SRV oder ANY und Klasse IN; nil sonst (auch ohne nutzbare Adresse).
func MDNSReply(query []byte, bid string, port uint16, ips [][]byte, viaLoopback bool) []byte {
	q, ok := DecodeDNS(query)
	if !ok || q.Flags&0xfa00 != 0 {
		return nil
	}
	name := MDNSInstance(bid)
	var hit *DNSQuestion
	for i, x := range q.Questions {
		if SameName(x.Name, name) && (x.Type == DNSTypeSRV || x.Type == DNSTypeANY) && x.Cls&0x7fff == dnsClassIN {
			hit = &q.Questions[i]
			break
		}
	}
	addrs := MDNSAddrs(ips, viaLoopback)
	if hit == nil || len(addrs) == 0 {
		return nil
	}
	host := MDNSHost(bid)
	m := DNSMessage{
		ID: q.ID, Flags: 0x8400,
		Questions: []DNSQuestion{{name, hit.Type, hit.Cls}},
		Answers:   []DNSRecord{{Name: name, Type: DNSTypeSRV, Cls: dnsClassIN, TTL: MDNSTTL, Srv: &DNSSrv{0, 0, port, host}}},
	}
	for _, ip := range addrs {
		t := uint16(DNSTypeA)
		if len(ip) == 16 {
			t = DNSTypeAAAA
		}
		m.Additionals = append(m.Additionals, DNSRecord{Name: host, Type: t, Cls: dnsClassIN, TTL: MDNSTTL, Data: ip})
	}
	b, err := EncodeDNS(m)
	if err != nil {
		return nil
	}
	return b
}

// IPTCPMultiaddr ist /ip4|ip6/…/tcp/<port> aus IP-Bytes.
func IPTCPMultiaddr(ip []byte, port uint16) []byte {
	code := byte(0x04)
	if len(ip) == 16 {
		code = 0x29
	}
	return binary.BigEndian.AppendUint16(append(append([]byte{code}, ip...), 0x06), port)
}

// MDNSResult liest die Adressen aus einer Antwort auf die eigene Frage (gleiche ID, SRV
// zu einem der Namen, A/AAAA zum Ziel). ok=false, wenn sie nicht passt.
func MDNSResult(response []byte, id uint16, names []string, viaLoopback bool) ([][]byte, bool) {
	m, ok := DecodeDNS(response)
	if !ok || m.Flags&0xf80f != 0x8000 || m.ID != id {
		return nil, false
	}
	var srv *DNSSrv
	for _, r := range m.Answers {
		if r.Srv == nil || r.Cls&0x7fff != dnsClassIN {
			continue
		}
		for _, n := range names {
			if SameName(n, r.Name) {
				srv = r.Srv
				break
			}
		}
		if srv != nil {
			break
		}
	}
	if srv == nil {
		return nil, false
	}
	var ips [][]byte
	for _, r := range append(append([]DNSRecord{}, m.Answers...), m.Additionals...) {
		if (r.Type == DNSTypeA || r.Type == DNSTypeAAAA) && r.Cls&0x7fff == dnsClassIN && SameName(r.Name, srv.Target) {
			ips = append(ips, r.Data)
		}
	}
	out := [][]byte{}
	for _, ip := range MDNSAddrs(ips, viaLoopback) {
		out = append(out, IPTCPMultiaddr(ip, srv.Port))
	}
	return out, true
}

// IPBytes liest IPv4 (4 Byte) oder IPv6 ohne Zone (16 Byte).
func IPBytes(s string) []byte {
	ip := net.ParseIP(s)
	if ip == nil || strings.Contains(s, "%") {
		return nil
	}
	if v4 := ip.To4(); v4 != nil && !strings.Contains(s, ":") {
		return v4
	}
	return ip.To16()
}

// LocalIPs sind die eigenen IPs zum Ankündigen: die Adresse aus listen, bei 0.0.0.0 bzw.
// :: alle der Schnittstellen.
func LocalIPs(listenHost string) [][]byte {
	h := strings.Trim(listenHost, "[]")
	if h != "" && h != "0.0.0.0" && h != "::" {
		if b := IPBytes(h); b != nil {
			return [][]byte{b}
		}
		return nil
	}
	var out [][]byte
	addrs, _ := net.InterfaceAddrs()
	for _, a := range addrs {
		if n, ok := a.(*net.IPNet); ok {
			if v4 := n.IP.To4(); v4 != nil {
				out = append(out, v4)
			} else {
				out = append(out, n.IP.To16())
			}
		}
	}
	return out
}

func isLoopbackAddr(a net.Addr) bool {
	u, ok := a.(*net.UDPAddr)
	return ok && u.IP.IsLoopback()
}

// MDNSServeOptions: Bind nur zum Testen (Unicast an dieser Adresse statt Multicast).
type MDNSServeOptions struct {
	KNet    []byte
	Peer    PeerID
	TCPPort uint16
	IPs     func() [][]byte
	Bind    string
	Now     func() time.Time
}

// MDNSResponder beantwortet Fragen nach der eigenen verdeckten ID.
type MDNSResponder struct {
	in, out net.PacketConn
	once    sync.Once
}

// Addr ist die Adresse, an der der Responder Fragen liest.
func (r *MDNSResponder) Addr() net.Addr { return r.in.LocalAddr() }

// CloseMDNS beendet den Responder.
func CloseMDNS(r *MDNSResponder) {
	r.once.Do(func() {
		r.in.Close()
		if r.out != r.in {
			r.out.Close()
		}
	})
}

// ServeMDNS lauscht auf 224.0.0.251:5353 (bzw. Bind) und antwortet per Unicast.
func ServeMDNS(o MDNSServeOptions) (*MDNSResponder, error) {
	now := o.Now
	if now == nil {
		now = time.Now
	}
	r := &MDNSResponder{}
	var err error
	if o.Bind != "" {
		if r.in, err = net.ListenPacket("udp4", o.Bind); err != nil {
			return nil, err
		}
		r.out = r.in
	} else {
		if r.in, err = net.ListenMulticastUDP("udp4", nil, &net.UDPAddr{IP: net.ParseIP(MDNSGroup), Port: MDNSPort}); err != nil {
			return nil, err
		}
		// Antworten von einem eigenen Unicast-Socket (der Multicast-Socket hat als Adresse
		// die Gruppe).
		if r.out, err = net.ListenPacket("udp4", ":0"); err != nil {
			r.in.Close()
			return nil, err
		}
	}
	go func() {
		buf := make([]byte, MDNSMaxMessage+1)
		var window int64
		count := 0
		for {
			n, from, err := r.in.ReadFrom(buf)
			if err != nil {
				return
			}
			t := now()
			if s := t.Unix(); s != window {
				window, count = s, 0
			}
			if count >= MDNSRepliesPerS {
				continue
			}
			bid := BlindedID(o.KNet, o.Peer, MDNSDay(t.UnixMilli()))
			if rep := MDNSReply(buf[:n], bid, o.TCPPort, o.IPs(), isLoopbackAddr(from)); rep != nil {
				count++
				r.out.WriteTo(rep, from)
			}
		}
	}()
	return r, nil
}

// MDNSFindOptions: To nur zum Testen (Frage per Unicast statt an 224.0.0.251:5353).
type MDNSFindOptions struct {
	KNet    []byte
	Peer    PeerID
	To      string
	Timeout time.Duration
	Now     func() time.Time
}

// FindMDNS sucht peer im LAN: Frage sofort und nach 1 s noch einmal; die erste Antwort
// mit Adressen gewinnt. Ohne Antwort bis Timeout (Standard 3 s): leere Liste.
func FindMDNS(ctx context.Context, o MDNSFindOptions) ([][]byte, error) {
	now := o.Now
	if now == nil {
		now = time.Now
	}
	timeout := o.Timeout
	if timeout == 0 {
		timeout = 3 * time.Second
	}
	id := uint16(rand.IntN(0x10000))
	query, names := MDNSQuery(o.KNet, o.Peer, MDNSDay(now().UnixMilli()), id)
	to := o.To
	if to == "" {
		to = net.JoinHostPort(MDNSGroup, "5353")
	}
	dst, err := net.ResolveUDPAddr("udp4", to)
	if err != nil {
		return nil, err
	}
	bind := ":0"
	if dst.IP.IsLoopback() {
		bind = "127.0.0.1:0"
	}
	c, err := net.ListenPacket("udp4", bind)
	if err != nil {
		return nil, err
	}
	defer c.Close()
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	go func() {
		<-ctx.Done()
		c.SetReadDeadline(time.Now())
	}()
	if _, err := c.WriteTo(query, dst); err != nil {
		return nil, err
	}
	again := time.AfterFunc(time.Second, func() { c.WriteTo(query, dst) })
	defer again.Stop()
	buf := make([]byte, MDNSMaxMessage+1)
	for {
		n, from, err := c.ReadFrom(buf)
		if err != nil {
			if ctx.Err() != nil {
				return [][]byte{}, nil
			}
			return nil, err
		}
		if r, ok := MDNSResult(buf[:n], id, names, isLoopbackAddr(from)); ok && len(r) > 0 {
			return r, nil
		}
	}
}
