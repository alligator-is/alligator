package wire

// Auskunft und Löschung (SPEC 14.4, PLANUNG 3b.6): admin.privacy.export und
// admin.privacy.delete. Ein Knoten speichert zu einer Peer-ID: Tokens im Speicher tokens/
// (und dieselben im Authorizer), Einträge im Audit-Log (als Pseudonym, 14.3), den
// statischen ML-KEM-Schlüssel im Cache und offene Verbindungen. Gleich in JS (privacy.ts)
// und Rust (privacy.rs).

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"sort"
)

// AdminPrivacyMethodIDs sind die IDs von admin.privacy.export und .delete.
type AdminPrivacyMethodIDs struct{ Export, Delete uint64 }

// DefaultAdminPrivacyIDs: nach 40–54.
var DefaultAdminPrivacyIDs = AdminPrivacyMethodIDs{Export: 55, Delete: 56}

// TokenRevocationIDs liefert die Revocation-IDs (8.8) direkt aus dem Protobuf: die
// Signatur jedes Blocks, Authority zuerst. Ohne Prüfung der Signaturen.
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
				return nil, errors.New("SignedBlock ohne Signatur")
			}
			out = append(out, append([]byte{}, sig...))
		}
	}
	return out, nil
}

// StoreEntries liefert alle lesbaren Tokens im Speicher mit ihrer Ref, ohne die
// Reihenfolge der Benutzung zu ändern (Auskunft, 14.4).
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

// StoreRemove entfernt ein Token aus dem Speicher (Löschung, 14.4); false, wenn es fehlte.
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

// KeyCacheOf ist der Cache, den Handshakes mit dieser Konfiguration benutzen.
func KeyCacheOf(cfg HandshakeConfig) *KeyCache { return keyCache(cfg) }

// ForgetStaticKey entfernt den statischen Schlüssel eines Peers (Löschung, 14.4).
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

// tokensOf: Tokens im Speicher, deren Holder der Peer ist, aufsteigend nach token-ref.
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

// logOf: Einträge des Audit-Logs zu diesem Peer, Pseudonym mit jedem vorhandenen log-key.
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
// verbindungen: [* peer-info], schluessel: [* bstr]} (Anhang C, privacy-export).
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
	return map[string]any{"peer-id": append([]byte{}, peer...), "tokens": tokens, "log": log, "verbindungen": conns, "schluessel": keys}
}

func peekStaticKey(c *KeyCache, p PeerID) []byte {
	c.mu.Lock()
	defer c.mu.Unlock()
	if e := c.keys[p]; e != nil {
		return append([]byte{}, e.ek...)
	}
	return nil
}

// PrivacyDelete: Tokens (Speicher und Authorizer) und der statische Schlüssel gehen
// sofort. Bis zum Ende ihrer Frist (14.3) bleiben die Einträge im Audit-Log und die
// Widerrufe, die Tokens des Peers betreffen; offene Verbindungen bleiben, ohne Tokens.
func PrivacyDelete(n *NodeSetup, s *AdminState, peer []byte) map[string]any {
	tokens := tokensOf(n, peer)
	revoked := map[string]bool{}
	if n.RPC.Revocations != nil {
		for _, id := range RevokedIDs(n.RPC.Revocations) {
			revoked[string(id)] = true
		}
	}
	widerrufe := uint64(0)
	for _, t := range tokens {
		ids, _ := TokenRevocationIDs(t.bundle.Token)
		for _, id := range ids {
			if revoked[string(id)] {
				widerrufe++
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
	var bis any
	if len(log) > 0 {
		last := log[0].Time
		for _, e := range log {
			last = max(last, e.Time)
		}
		bis = uint64(last + AuditKeep.Milliseconds())
	}
	return map[string]any{
		"geloescht": map[string]any{"tokens": deleted, "schluessel": key},
		"bleibt": map[string]any{
			"log":          uint64(len(log)),
			"log-bis":      bis,
			"widerrufe":    widerrufe,
			"verbindungen": uint64(len(connsOf(s, peer))),
		},
	}
}

// AdminPrivacyMethods sind die beiden Methoden für einen Knoten aus node.json.
func AdminPrivacyMethods(n *NodeSetup, s *AdminState, ids AdminPrivacyMethodIDs) []ServiceMethod {
	method := func(name string, id uint64, f func(*NodeSetup, *AdminState, []byte) map[string]any) ServiceMethod {
		return ServiceMethod{Name: name, ID: id, Describe: AdminDescribe[name], Handler: func(_ context.Context, r Request) (any, error) {
			if len(r.Args) != 1 {
				return nil, badRequest("[peer-id]")
			}
			p, ok := r.Args[0].([]byte)
			if !ok {
				return nil, badRequest("peer-id muss bstr sein")
			}
			if _, err := ParsePeerID(p); err != nil {
				return nil, badRequest("keine gültige Peer-ID")
			}
			return f(n, s, p), nil
		}}
	}
	return []ServiceMethod{
		method("admin.privacy.export", ids.Export, PrivacyExport),
		method("admin.privacy.delete", ids.Delete, PrivacyDelete),
	}
}
