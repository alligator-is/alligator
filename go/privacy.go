package alligator

// Data access and erasure (SPEC 14.4, PLANUNG 3b.6): admin.privacy.export and
// admin.privacy.delete. A node stores for a peer ID: tokens in the store tokens/
// (and the same ones in the authorizer), entries in the audit log (as pseudonym, 14.3), the
// static ML-KEM key in the cache, open connections and, with the DHT on, its address as contact
// there (2.4). Same in JS (privacy.ts) and Rust (privacy.rs).

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"net"
	"os"
	"path/filepath"
	"sort"
)

// AdminPrivacyMethodIDs are the IDs of admin.privacy.export and .delete.
type AdminPrivacyMethodIDs struct{ Export, Delete uint64 }

// DefaultAdminPrivacyIDs: after 40–54.
var DefaultAdminPrivacyIDs = AdminPrivacyMethodIDs{Export: 55, Delete: 56}

// TokenRevocationIDs returns the revocation IDs (8.8) directly from the protobuf: the
// signature of each block, authority first. Without checking the signatures.
func TokenRevocationIDs(token []byte) ([][]byte, error) {
	top, err := protoFields(token)
	if err != nil {
		return nil, err
	}
	var out [][]byte
	for _, no := range []uint64{2, 3} {
		for _, f := range top {
			if f.no != no || !f.isLen {
				continue
			}
			signed, err := protoFields(f.bytes)
			if err != nil {
				return nil, err
			}
			sig := firstBytes(signed, 3)
			if sig == nil {
				return nil, errors.New("SignedBlock without signature")
			}
			out = append(out, append([]byte{}, sig...))
		}
	}
	return out, nil
}

// StoreEntries returns all readable tokens in the store with their ref, without
// changing the order of use (data access, 14.4).
func StoreEntries(s *TokenStore) [][2]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out [][2]any
	for e := s.order.Front(); e != nil; e = e.Next() {
		key := e.Value.(string)
		raw := s.mem[key]
		if s.dir != "" {
			raw, _ = os.ReadFile(filepath.Join(s.dir, key))
		}
		ref, _ := hex.DecodeString(key)
		if v, err := DecodeValue(raw); err == nil {
			if b, ok := BundleFromValue(v); ok && bytes.Equal(TokenRef(b.Token), ref) {
				out = append(out, [2]any{ref, b})
			}
		}
	}
	return out
}

// StoreRemove removes a token from the store (erasure, 14.4); false if it was missing.
func StoreRemove(s *TokenStore, ref []byte) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	key := hex.EncodeToString(ref)
	if _, ok := s.index[key]; !ok {
		return false
	}
	s.drop(key)
	return true
}

// KeyCacheOf is the cache that handshakes with this configuration use.
func KeyCacheOf(cfg HandshakeConfig) *KeyCache { return keyCache(cfg) }

// ForgetStaticKey removes the static key of a peer (erasure, 14.4).
func ForgetStaticKey(c *KeyCache, p PeerID) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	_, ok := c.keys[p]
	delete(c.keys, p)
	return ok
}

type heldToken struct {
	ref    []byte
	bundle TokenBundle
}

// tokensOf: tokens in the store whose holder is the peer, ascending by token-ref.
func tokensOf(n *NodeSetup, peer []byte) []heldToken {
	if n.RPC.Access == nil || n.RPC.Access.Store == nil {
		return nil
	}
	var out []heldToken
	for _, e := range StoreEntries(n.RPC.Access.Store) {
		b := e[1].(TokenBundle)
		holders, err := TokenHolders(b.Token)
		if err != nil {
			continue
		}
		for _, h := range holders {
			if bytes.Equal(h, peer) {
				out = append(out, heldToken{e[0].([]byte), b})
				break
			}
		}
	}
	sort.Slice(out, func(i, j int) bool { return bytes.Compare(out[i].ref, out[j].ref) < 0 })
	return out
}

// logOf: entries of the audit log for this peer, pseudonym with every existing log-key.
func logOf(n *NodeSetup, peer []byte) []AuditEntry {
	l := n.RPC.Audit
	if l == nil {
		return nil
	}
	l.mu.Lock()
	names := map[string]bool{}
	for _, k := range l.keys {
		names[string(AuditPseudonym(k.key, peer))] = true
	}
	entries := l.read(0)
	l.mu.Unlock()
	var out []AuditEntry
	for _, e := range entries {
		if e.Peer != nil && names[string(e.Peer)] {
			out = append(out, e)
		}
	}
	return out
}

func connsOf(s *AdminState, peer []byte) []*PeerRecord {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []*PeerRecord
	for _, r := range s.conns {
		if string(r.Peer) == string(peer) {
			out = append(out, r)
		}
	}
	return out
}

// PrivacyExport: {peer-id, tokens: [* token-bundle], log: [* audit-entry],
// connections: [* peer-info], keys: [* bstr], invites: [* {id, label, time, until, sas}],
// ? dht: [? {address, seen}]} (Appendix C, privacy-export; invites since PLANUNG EL19).
func PrivacyExport(n *NodeSetup, s *AdminState, peer []byte) map[string]any {
	tokens := []any{}
	for _, t := range tokensOf(n, peer) {
		tokens = append(tokens, BundleValue(t.bundle))
	}
	log := []any{}
	for _, e := range logOf(n, peer) {
		log = append(log, AuditEntryValue(e))
	}
	conns := []any{}
	for _, r := range connsOf(s, peer) {
		conns = append(conns, PeerValue(r, 0))
	}
	keys := []any{}
	if ek := peekStaticKey(KeyCacheOf(n.Handshake), PeerID(peer)); ek != nil {
		keys = append(keys, ek)
	}
	n.mu.Lock()
	invites := inviteRedemptionsOf(filepath.Dir(n.Path), peer)
	n.mu.Unlock()
	out := map[string]any{"peer-id": append([]byte{}, peer...), "tokens": tokens, "log": log, "connections": conns, "keys": keys, "invites": invites}
	if r := adminDHT(s); r != nil {
		contacts := []any{}
		if c, ok := DHTKnownPeer(r, PeerID(peer)); ok {
			contacts = append(contacts, map[string]any{"address": AddressText(&net.TCPAddr{IP: c.IP, Port: int(c.Port)}), "seen": c.Seen})
		}
		out["dht"] = contacts
	}
	return out
}

func peekStaticKey(c *KeyCache, p PeerID) []byte {
	c.mu.Lock()
	defer c.mu.Unlock()
	if e := c.keys[p]; e != nil {
		return append([]byte{}, e.ek...)
	}
	return nil
}

// PrivacyDelete: tokens (store and authorizer), the static key, the peer's redemptions of
// invitations (after revoking their tokens, EL19) and its contact in the DHT go immediately.
// Until the end of their retention period (14.3) the entries in the audit log and the
// revocations concerning the peer's tokens stay; open connections stay, without tokens.
func PrivacyDelete(n *NodeSetup, s *AdminState, peer []byte) (map[string]any, error) {
	// first, so the revocations of their tokens count below
	n.mu.Lock()
	invites, err := forgetInviteRedemptions(n, peer)
	n.mu.Unlock()
	if err != nil {
		return nil, err
	}
	tokens := tokensOf(n, peer)
	revoked := map[string]bool{}
	if n.RPC.Revocations != nil {
		for _, id := range RevokedIDs(n.RPC.Revocations) {
			revoked[string(id)] = true
		}
	}
	revokedCount := uint64(0)
	for _, t := range tokens {
		ids, _ := TokenRevocationIDs(t.bundle.Token)
		for _, id := range ids {
			if revoked[string(id)] {
				revokedCount++
			}
		}
	}
	deleted := uint64(0)
	for _, t := range tokens {
		if StoreRemove(n.RPC.Access.Store, t.ref) {
			deleted++
		}
	}
	if n.Authorizer != nil {
		RemovePeer(n.Authorizer, peer)
	}
	key := uint64(0)
	if ForgetStaticKey(KeyCacheOf(n.Handshake), PeerID(peer)) {
		key = 1
	}
	log := logOf(n, peer)
	var until any
	if len(log) > 0 {
		last := log[0].Time
		for _, e := range log {
			last = max(last, e.Time)
		}
		until = uint64(last + AuditKeep.Milliseconds())
	}
	gone := map[string]any{"tokens": deleted, "keys": key, "invites": uint64(invites)}
	if r := adminDHT(s); r != nil {
		gone["dht"] = uint64(0)
		if DHTForgetPeer(r, PeerID(peer)) {
			gone["dht"] = uint64(1)
		}
	}
	return map[string]any{
		"deleted": gone,
		"retained": map[string]any{
			"log":         uint64(len(log)),
			"log-until":   until,
			"revocations": revokedCount,
			"connections": uint64(len(connsOf(s, peer))),
		},
	}, nil
}

// AdminPrivacyMethods are the two methods for a node from node.json.
func AdminPrivacyMethods(n *NodeSetup, s *AdminState, ids AdminPrivacyMethodIDs) []ServiceMethod {
	method := func(name string, id uint64, f func(*NodeSetup, *AdminState, []byte) (map[string]any, error)) ServiceMethod {
		return ServiceMethod{Name: name, ID: id, Describe: AdminDescribe[name], Handler: func(_ context.Context, r Request) (any, error) {
			if len(r.Args) != 1 {
				return nil, badRequest("[peer-id]")
			}
			p, ok := r.Args[0].([]byte)
			if !ok {
				return nil, badRequest("peer-id must be bstr")
			}
			if _, err := ParsePeerID(p); err != nil {
				return nil, badRequest("not a valid peer ID")
			}
			return f(n, s, p)
		}}
	}
	return []ServiceMethod{
		method("admin.privacy.export", ids.Export, func(n *NodeSetup, s *AdminState, p []byte) (map[string]any, error) {
			return PrivacyExport(n, s, p), nil
		}),
		method("admin.privacy.delete", ids.Delete, PrivacyDelete),
	}
}
