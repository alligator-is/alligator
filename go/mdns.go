package alligator

// mDNS in the LAN with a blinded ID (SPEC 2, PLANUNG 4.6), without a library. Same as
// js/src/mdns.ts and rust/src/mdns.rs, checked with vectors/mdns.json.
//
//   - Network key k_net and blinded ID bid (new every day) from peer ID and appKey.
//   - The searcher asks via multicast (224.0.0.251:5353) from an arbitrary port for the
//     SRV record <bid>._alligator._tcp.local for today, around midnight (UTC) also for the neighbouring day.
//   - The peer searched for answers via unicast to the sender (like "legacy unicast",
//     RFC 6762 6.7): SRV with the TCP port and A/AAAA for <bid>.local, TTL 10 s.

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"math/rand/v2"
	"net"
	"slices"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/blake2s"
)

const (
	// MDNSGroup is the IPv4 multicast address that mDNS questions go to.
	MDNSGroup = "224.0.0.251"
	// MDNSPort is the UDP port of mDNS.
	MDNSPort = 5353
	// MDNSService is the service under which a node answers: <bid>._alligator._tcp.local.
	MDNSService = "_alligator._tcp.local"
	// MDNSTTL is the TTL of the answers in seconds (legacy unicast: at most 10).
	MDNSTTL = 10
	// MDNSMaxMessage is the largest message that is read, in bytes (RFC 6762 17).
	MDNSMaxMessage = 9000
	// MDNSMaxAddrs is the most addresses in an answer (as in the address record, SPEC 2).
	MDNSMaxAddrs = 16
	// MDNSRepliesPerS is the most answers a responder sends per second.
	MDNSRepliesPerS = 20
	// MDNSRepliesPerIP is the most of these to one IP, so that one that repeats a question does not
	// use up all.
	MDNSRepliesPerIP = 5
	// MDNSAnswers: a search takes the answers of so many senders.
	MDNSAnswers = 4

	// DNSTypeA is the record type A: an IPv4 address.
	DNSTypeA = 1
	// DNSTypeTXT is the record type TXT: text, as used by pkarr.
	DNSTypeTXT = 16
	// DNSTypeAAAA is the record type AAAA: an IPv6 address.
	DNSTypeAAAA = 28
	// DNSTypeSRV is the record type SRV: port and target host of a service.
	DNSTypeSRV = 33
	// DNSTypeANY is the question type ANY: all records of a name.
	DNSTypeANY = 255

	dnsClassIN = 1
	dnsQU      = 0x8000
)

// NetKey is k_net = BLAKE2s-256(key = "alligator/2 net", appKey) (SPEC 2).
func NetKey(appKey string) []byte {
	h, _ := blake2s.New256([]byte("alligator/2 net"))
	h.Write([]byte(appKey))
	return h.Sum(nil)
}

// MDNSDay is the day for the blinded ID: whole days since 1970 (UTC).
func MDNSDay(nowMs int64) uint32 { return uint32(nowMs / 86_400_000) }

// BlindedID is bid = base32(BLAKE2s-128(key = k_net, "mdns" ‖ peer-id ‖ uint32be(day))).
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

// MDNSInstance is the SRV name of a blinded ID: <bid>._alligator._tcp.local.
func MDNSInstance(bid string) string { return bid + "." + MDNSService }

// MDNSHost is the host name of a blinded ID, the target of its SRV record: <bid>.local.
func MDNSHost(bid string) string { return bid + ".local" }

// DNSQuestion, DNSRecord and DNSMessage: only what mDNS needs here (RFC 1035).
type DNSQuestion struct {
	Name      string
	Type, Cls uint16
}

// DNSSrv is the content of an SRV record: priority, weight, port and target host.
type DNSSrv struct {
	Priority, Weight, Port uint16
	Target                 string
}

// DNSRecord is a resource record. Data holds the raw RDATA; for SRV, Srv holds the decoded content
// and is written instead of Data.
type DNSRecord struct {
	Name      string
	Type, Cls uint16
	TTL       uint32
	Data      []byte
	Srv       *DNSSrv
}

// DNSMessage is a DNS message: ID and flags of the header and the four sections.
type DNSMessage struct {
	ID, Flags                         uint16
	Questions                         []DNSQuestion
	Answers, Authorities, Additionals []DNSRecord
}

// SameName compares names by ASCII, case-insensitively (RFC 1035 2.3.3).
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
			return nil, errors.New("invalid DNS label: " + name)
		}
		out = append(append(out, byte(len(l))), l...)
	}
	out = append(out, 0)
	if len(out)-start > 255 {
		return nil, errors.New("DNS name too long: " + name)
	}
	return out, nil
}

// EncodeDNS encodes without name compression (always the same bytes).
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

// decodeName reads a name starting at off, also compressed (pointers only backwards).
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

// latin1 turns every byte into a character (like String.fromCharCode in TS).
func latin1(b []byte) string {
	r := make([]rune, len(b))
	for i, x := range b {
		r[i] = rune(x)
	}
	return string(r)
}

// DecodeDNS reads a DNS message; false on any error (too long, truncated, forward
// pointer, label types 0x40/0x80, trailing bytes, SRV/A/AAAA with wrong length).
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

// MDNSDays are the days a question names: today, in the first hour (UTC) also yesterday, in the last
// one tomorrow, for clocks that differ a little. Not always all three: a listener could follow the
// same peer from day to day.
func MDNSDays(nowMs int64) []uint32 {
	day := MDNSDay(nowMs)
	switch nowMs/3_600_000 - int64(day)*24 {
	case 0:
		return []uint32{day, day - 1}
	case 23:
		return []uint32{day, day + 1}
	}
	return []uint32{day}
}

// MDNSQuery is the question for peer: SRV for each of these days (MDNSDays), with QU bit.
func MDNSQuery(kNet []byte, peer PeerID, days []uint32, id uint16) ([]byte, []string) {
	names := []string{}
	m := DNSMessage{ID: id}
	for _, d := range days {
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

// MDNSAddrs filters addresses for a reply or from a reply: without unspecified,
// multicast and IPv6 link-local; loopback only via loopback. No duplicates, at most 16.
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

// sameNet: the same /24 (IPv4) or /64 (IPv6)?
func sameNet(a, b []byte) bool {
	n := 3
	if len(a) == net.IPv6len {
		n = 8
	}
	return len(a) == len(b) && bytes.Equal(a[:n], b[:n])
}

// MDNSNear: does an IP belong to the LAN: a private address, or one next to an address of this node
// (own)? mDNS is only for the LAN, so nobody outside gets an answer, and an answer names nobody
// outside.
func MDNSNear(ip []byte, own [][]byte) bool {
	scope := AddrScope(IPTCPMultiaddr(ip, 1))
	return scope == ScopeLAN || scope == ScopeLoopback || slices.ContainsFunc(own, func(o []byte) bool { return sameNet(o, ip) })
}

// MDNSReply is the reply to a question for the own name (today's bid) with
// type SRV or ANY and class IN; nil otherwise (also without a usable address).
func MDNSReply(query []byte, bid string, port uint16, ips func() [][]byte, viaLoopback bool) []byte {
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
	if hit == nil {
		return nil
	}
	addrs := MDNSAddrs(ips(), viaLoopback)
	if len(addrs) == 0 {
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

// IPTCPMultiaddr is /ip4|ip6/…/tcp/<port> from IP bytes.
func IPTCPMultiaddr(ip []byte, port uint16) []byte {
	code := byte(0x04)
	if len(ip) == 16 {
		code = 0x29
	}
	return binary.BigEndian.AppendUint16(append(append([]byte{code}, ip...), 0x06), port)
}

// MDNSResult reads the addresses from a reply to the own question (same ID, SRV
// for one of the names, A/AAAA for the target). ok=false if it does not match.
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

// IPBytes reads IPv4 (4 bytes) or IPv6 without zone (16 bytes).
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

// LocalIPs are the own IPs to announce: the address from listen, for 0.0.0.0 or
// :: all of the interfaces.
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

// udpIP returns the IP of a sender as 4 or 16 bytes.
func udpIP(a net.Addr) []byte {
	u, ok := a.(*net.UDPAddr)
	if !ok {
		return nil
	}
	if v4 := u.IP.To4(); v4 != nil {
		return v4
	}
	return u.IP.To16()
}

func isLoopbackAddr(a net.Addr) bool {
	u, ok := a.(*net.UDPAddr)
	return ok && u.IP.IsLoopback()
}

// MDNSServeOptions: Bind only for testing (unicast on this address instead of multicast).
type MDNSServeOptions struct {
	// KNets: keys the node is found under at the moment: one, around a renewal of the appKey
	// (2.6) both.
	KNets   func() [][]byte
	Peer    PeerID
	TCPPort uint16
	IPs     func() [][]byte
	Bind    string
	Now     func() time.Time
}

// MDNSResponder answers questions for the own blinded ID.
type MDNSResponder struct {
	in, out net.PacketConn
	once    sync.Once
}

// Addr is the address on which the responder reads questions.
func (r *MDNSResponder) Addr() net.Addr { return r.in.LocalAddr() }

// CloseMDNS stops the responder.
func CloseMDNS(r *MDNSResponder) {
	r.once.Do(func() {
		r.in.Close()
		if r.out != r.in {
			r.out.Close()
		}
	})
}

// ServeMDNS listens on 224.0.0.251:5353 (or Bind) and answers via unicast.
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
		// Replies from a separate unicast socket (the multicast socket has the group as its
		// address).
		if r.out, err = net.ListenPacket("udp4", ":0"); err != nil {
			r.in.Close()
			return nil, err
		}
	}
	go func() {
		buf := make([]byte, MDNSMaxMessage+1)
		var window int64
		count := 0
		perIP := map[string]int{}
		for {
			n, from, err := r.in.ReadFrom(buf)
			if err != nil {
				return
			}
			t := now()
			if s := t.Unix(); s != window {
				window, count = s, 0
				clear(perIP)
			}
			ip := udpIP(from)
			if ip == nil || count >= MDNSRepliesPerS || perIP[string(ip)] >= MDNSRepliesPerIP {
				continue
			}
			for _, kNet := range o.KNets() {
				bid := BlindedID(kNet, o.Peer, MDNSDay(t.UnixMilli()))
				if rep := MDNSReply(buf[:n], bid, o.TCPPort, o.IPs, isLoopbackAddr(from)); rep != nil {
					if !MDNSNear(ip, LocalIPs("")) {
						break
					}
					count++
					perIP[string(ip)]++
					r.out.WriteTo(rep, from)
					break
				}
			}
		}
	}()
	return r, nil
}

// MDNSFindOptions: To only for testing (question via unicast instead of to 224.0.0.251:5353).
type MDNSFindOptions struct {
	KNet    []byte
	Peer    PeerID
	To      string
	Timeout time.Duration
	Now     func() time.Time
	// Found gets the addresses of each answer at once (optional).
	Found func(addrs [][]byte)
}

// FindMDNS looks for peer in the LAN: question immediately and, without an answer, again after 1 s.
// Whoever sees the question can answer it, so the first answer does not decide: until timeout
// (default 3 s) it takes one from each of the first 4 senders, and only addresses of the LAN. Returns
// all of them.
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
	query, names := MDNSQuery(o.KNet, o.Peer, MDNSDays(now().UnixMilli()), id)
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
	found, senders := [][]byte{}, map[string]bool{}
	for len(senders) < MDNSAnswers {
		n, from, err := c.ReadFrom(buf)
		if err != nil {
			if ctx.Err() != nil {
				return found, nil
			}
			return nil, err
		}
		r, ok := MDNSResult(buf[:n], id, names, isLoopbackAddr(from))
		if !ok || senders[from.String()] {
			continue
		}
		own, news := LocalIPs(""), [][]byte{}
		for _, a := range r {
			if cs, err := MultiaddrComponents(a); err == nil && MDNSNear(cs[0].Value, own) && !containsAddr(found, a) {
				news = append(news, a)
			}
		}
		if len(news) == 0 {
			continue
		}
		again.Stop()
		senders[from.String()] = true
		found = append(found, news...)
		if o.Found != nil {
			o.Found(news)
		}
	}
	return found, nil
}
