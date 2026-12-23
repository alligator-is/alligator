package alligator

// The own DHT of a running node (SPEC 2.3, 11.4, PLANUNG DH2, DH3): what "dht" in node.json means
// for the UDP service in dht_service.go: role, addresses, port and limits. Part of run.go. Same
// rules as js/src/dht-node.ts and rust/src/dht_node.rs.

import (
	"errors"
	"net/netip"
)

// startNodeDHT starts the DHT of the node: bound are its TCP addresses (not WebSocket), reach its
// reachability (13.2). nil with "dht": false: then there is no UDP socket.
//
//   - client: any port. server and auto: port, by default the number of the first TCP address; if
//     that one is not available for UDP, any (PortTaken).
//   - auto is server while the node is reachable from outside, with "scope": "lan" always. It
//     keeps its port in both roles. Without a port it stays client.
func startNodeDHT(c *NodeConfigFile, id Identity, bound []netip.AddrPort, reach func() string) (*DHTService, error) {
	d := c.DHT
	if !d.On {
		return nil, nil
	}
	if d.Verify {
		return nil, errors.New(`DHT: "dht.verify" is not available yet; without it the node would take contacts that have shown no token`)
	}
	var tcpPort uint16
	var ips []string
	for _, a := range bound {
		ips = append(ips, a.Addr().String())
	}
	if len(bound) > 0 {
		tcpPort = bound[0].Port()
	}
	port := tcpPort
	if d.Port != nil {
		port = uint16(*d.Port)
	}
	if d.Mode == "client" {
		port = 0
	}
	if d.Mode == "server" && port == 0 {
		return nil, errors.New(`DHT: a server needs a UDP port: set "dht.port" or a TCP address in "listen"`)
	}
	always := d.Mode == "server" || d.Scope == "lan"
	entries := int(c.Limits.DHTEntries)
	return StartDHT(DHTServiceOptions{
		Identity:      id,
		KNet:          NetKey(c.AppKey),
		IPs:           DHTListenIPs(ips),
		Port:          port,
		OrAnyPort:     d.Port == nil,
		Server:        func() bool { return port != 0 && (always || reach() == ReachPublic) },
		TCPPort:       tcpPort,
		LAN:           d.Scope == "lan",
		PerSubnet:     d.PerSubnet,
		RequestsPerIP: int(c.Limits.DHTRequestsPerIP),
		StoresPerIP:   int(c.Limits.DHTStoresPerIP),
		Entries:       &entries,
	})
}
