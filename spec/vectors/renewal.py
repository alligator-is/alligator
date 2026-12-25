"""Independent model of renewing the network key (SPEC 2.6, PLANUNG GS), separate from Go, TS and
Rust. Only the standard library. Generates vectors/renewal.json:
python spec/vectors/renewal.py spec/vectors/renewal.json

The model never drops a renewal: it keeps every one a node has taken over and works out from all of
them what applies. The implementations drop what newer ones say as well; the results must agree."""
import hashlib, itertools, json, random, struct, sys

from mainline import B, L, add as plus, clamp, num, pack, sha512

HOUR = 3_600_000
DAY = 24 * HOUR
SPREAD, FAST, GRACE, WAIT, AHEAD = 7 * DAY, HOUR, 90 * DAY, 30 * DAY, 5 * 60_000
MAX_KEYS, MAX_MARKS, MARK_KEEP, MAX_RENEWALS = 16, 1000, 365 * DAY, 16
MAX_INT = 2**53 - 1
T0 = 1_800_000_000_000
rnd = random.Random(20261225)

blake = lambda key, b: hashlib.blake2s(b, key=key).digest()
key_id = lambda k: blake(b"alligator/2 key id", k.encode())[:16]
who = lambda i: blake(b"alligator/2 out", i)[:16]


# --- Ed25519 (RFC 8032): only multiples of the base point, so its doublings are worked out once ---------

DOUBLES = [B]
while len(DOUBLES) < 256:
    DOUBLES.append(plus(DOUBLES[-1], DOUBLES[-1]))


def times_base(n):
    out = (0, 1)
    for i, d in enumerate(DOUBLES):
        if n >> i & 1:
            out = plus(out, d)
    return out


def sign(scalar, prefix, public, msg):
    r = num(sha512(prefix, msg)) % L
    R = pack(times_base(r))
    return R + ((r + num(sha512(R, public, msg)) * scalar) % L).to_bytes(32, "little")


# --- CBOR (RFC 8949), always the shortest form -------------------------------------------------------

def head(major, n):
    for size, info in ((1, 24), (2, 25), (4, 26), (8, 27)):
        if n < 24:
            return bytes([major << 5 | n])
        if n < 1 << 8 * size:
            return bytes([major << 5 | info]) + n.to_bytes(size, "big")
    raise ValueError(n)


class Raw(bytes):
    """Bytes that go in as they are."""


def cbor(v):
    if isinstance(v, Raw):
        return bytes(v)
    if v is None or isinstance(v, bool):
        return {None: b"\xf6", True: b"\xf5", False: b"\xf4"}[v]
    if isinstance(v, int):
        return head(0, v) if v >= 0 else head(1, -1 - v)
    if isinstance(v, bytes):
        return head(2, len(v)) + v
    if isinstance(v, str):
        return head(3, len(v.encode())) + v.encode()
    if isinstance(v, dict):
        return head(5, len(v)) + b"".join(cbor(k) + cbor(x) for k, x in v.items())
    return head(4, len(v)) + b"".join(map(cbor, v))


# --- signers ----------------------------------------------------------------------------------------

EDDSA = cbor({1: -8})
AAD = b"alligator/2 renew"


class Signer:
    """A classic root or peer (the same form of ID) or, with `rest`, a peer of profile pq."""

    def __init__(self, fill, rest=None):
        d = sha512(bytes([fill]) * 32)
        self.seed, self.a, self.prefix = bytes([fill]) * 32, num(clamp(d[:32])), d[32:]
        self.ed = pack(times_base(self.a))
        self.id = b"\xed\x01" + self.ed if rest is None else b"\x81\x80\xc0\x01" + self.ed + rest

    def cose(self, payload, aad=AAD, prot=EDDSA, unprot=None, sealed=None):
        sig = sign(self.a, self.prefix, self.ed, cbor(["Signature1", prot, aad, payload]))
        return cbor([prot, {} if unprot is None else unprot, payload if sealed is None else sealed, sig])


ROOT, SERVER, OTHER = Signer(7), Signer(9), Signer(8)
PHONE = Signer(10, hashlib.blake2s(b"any ML-KEM key").digest())
payload = lambda s, at, keys, marks: cbor([s.id, at, keys, marks])


# --- single renewals --------------------------------------------------------------------------------

renewals = []


def add(name, note, valid, parsed=None):
    renewals.append({"name": name, "note": note.hex(), "valid": valid, **({"renewal": parsed} if valid else {})})


def good(name, s, at, keys, marks):
    add(name, s.cose(payload(s, at, keys, marks)), True, {
        "signer": s.id.hex(), "at": at,
        "keys": [{"id": i.hex(), "seq": q, "from": f} for i, q, f in keys],
        "marks": [{"who": w.hex(), "at": a, "out": o} for w, a, o in marks],
    })


K = [key_id(f"key {i}") for i in range(20)]
W = sorted(who(bytes([i % 256, i // 256])) for i in range(1100))
new, old = [K[1], T0, T0 + SPREAD], [K[0], 0, 0]
marks = [[W[0], T0, True], [W[1], T0 - 5, False]]
up, down = sorted([K[2], K[3]])
good("a root", ROOT, T0, [new, old], marks)
good("a server", SERVER, T0, [new, old], [])
good("a peer of profile pq", PHONE, T0, [new, old], marks)
good("signed later than its keys", ROOT, T0 + 40 * DAY, [new, old], marks)
good("a single key", ROOT, T0, [new], [])
good("only the start key, time 0", ROOT, 0, [old], [])
good("takes over at once", ROOT, T0, [[K[1], T0, T0], old], [])
good("takes over after 30 days", ROOT, T0, [[K[1], T0, T0 + WAIT], old], [])
good("two keys of the same time, the higher ID first", ROOT, T0, [[down, T0, T0], [up, T0, T0]], [])
good("16 keys", ROOT, T0, [[K[i], T0 - i, T0 - i] for i in range(16)], [])
good("1000 marks", ROOT, T0, [new, old], [[w, T0, True] for w in W[:1000]])
good("the largest time", ROOT, MAX_INT, [[K[1], MAX_INT, MAX_INT], old], [])

ok = payload(ROOT, T0, [new, old], marks)
bad = lambda name, *a: add(name, ROOT.cose(payload(ROOT, *a)), False)
raw = lambda name, p: add(name, ROOT.cose(p), False)
add("external_aad of a revocation", ROOT.cose(ok, aad=b"alligator/2 revoke"), False)
add("without external_aad", ROOT.cose(ok, aad=b""), False)
add("signed by somebody else", OTHER.cose(ok), False)
add("payload changed after signing", ROOT.cose(ok, sealed=payload(ROOT, T0, [new, old], marks[:1])), False)
add("signer changed after signing", ROOT.cose(ok, sealed=payload(OTHER, T0, [new, old], marks)), False)
note = ROOT.cose(ok)
add("signature changed", note[:-1] + bytes([note[-1] ^ 1]), False)
add("signature cut", note[: -66] + cbor(note[-64:-1]), False)
add("another algorithm", ROOT.cose(ok, prot=cbor({1: -7})), False)
add("unprotected header not empty", ROOT.cose(ok, unprot={4: b"x"}), False)
add("a byte after the end", note + b"\0", False)
add("array head too long", b"\x98\x04" + note[1:], False)
add("empty", b"", False)
raw("payload is not an array", cbor({1: 2}))
raw("an element more", cbor([ROOT.id, T0, [new, old], marks, 0]))
raw("an element less", cbor([ROOT.id, T0, [new, old]]))
raw("signer with an unknown prefix", cbor([b"\xee\x01" + ROOT.ed, T0, [new, old], []]))
raw("signer cut", cbor([ROOT.id[:-1], T0, [new, old], []]))
raw("signer with a key of small order", cbor([b"\xed\x01\x01" + bytes(31), T0, [new, old], []]))
raw("time as a float", cbor([ROOT.id, Raw(b"\xfb" + struct.pack(">d", T0)), [new, old], []]))
raw("time encoded too long", cbor([ROOT.id, 0, Raw(b"\x81" + cbor([K[0], Raw(b"\x18\x00"), 0])), []]))
bad("negative time", -1, [old], [])
bad("time too large", MAX_INT + 1, [new, old], [])
bad("no key", T0, [], [])
bad("17 keys", T0, [[K[i], T0 - i, T0 - i] for i in range(17)], [])
bad("ID of a key too short", T0, [[K[1][:15], T0, T0]], [])
bad("ID of a key as text", T0, [["0123456789abcdef", T0, T0]], [])
bad("a key with an element more", T0, [new + [0]], [])
bad("a key newer than the renewal", T0, [[K[1], T0 + 1, T0 + 1], old], [])
bad("a key takes over before it was made", T0, [[K[1], T0, T0 - 1], old], [])
bad("takes over after more than 30 days", T0, [[K[1], T0, T0 + WAIT + 1], old], [])
bad("the older key first", T0, [old, new], [])
bad("two keys of the same time, the lower ID first", T0, [[up, T0, T0], [down, T0, T0]], [])
bad("the same key twice", T0, [new, [K[1], 0, 0]], [])
bad("marks not in order", T0, [new, old], [[W[1], T0, True], [W[0], T0, True]])
bad("the same mark twice", T0, [new, old], [[W[0], T0, True], [W[0], T0 - 1, True]])
bad("mark later than the renewal", T0, [new, old], [[W[0], T0 + 1, True]])
bad("mark too long", T0, [new, old], [[W[0] + b"\0", T0, True]])
bad("mark with a number instead of true", T0, [new, old], [[W[0], T0, 1]])
bad("1001 marks", T0, [new, old], [[w, T0, True] for w in W[:1001]])


# --- rings ------------------------------------------------------------------------------------------

class Ring:
    """Everything one node was ever given."""

    def __init__(self, start):
        self.start, self.notes, self.keys = start, {}, {key_id(start): start}

    def named(self, notes=None):
        """ID -> (seq, from); for one ID the highest counts."""
        out = {}
        for at, keys, _ in self.notes.values() if notes is None else notes:
            for i, seq, frm in keys:
                out[i] = max(out.get(i, (-1, -1)), (seq, frm))
        return out if self.notes else {key_id(self.start): (0, 0)}

    def order(self):
        n = self.named()
        return sorted(n, key=lambda i: (n[i][0], i), reverse=True)

    def live(self, now):
        n, o = self.named(), self.order()
        return [i for k, i in enumerate(o) if all(now < n[j][1] + GRACE for j in o[:k])]

    def at(self, now):
        n = self.named()
        have = [i for i in self.live(now) if i in self.keys]
        running = [i for i in have if n[i][1] <= now]
        active = running[0] if running else have[0]
        coming = [i for i in have[: have.index(active)] if n[i][1] > now]
        nxt = min(coming, key=lambda i: (n[i][1], have.index(i))) if coming else None
        return {"active": self.keys[active], "accept": [self.keys[i] for i in have],
                "next": nxt and {"key": self.keys[nxt], "from": n[nxt][1]}}

    def marks(self):
        out = {}
        for _, _, ms in self.notes.values():
            for w, at, o in ms:
                out[w] = max(out.get(w, (-1, False)), (at, o))
        return out

    def out(self, peer):
        return self.marks().get(who(peer), (0, False))[1]

    def kept(self, now):
        """The renewals that say something the newer ones do not, newest first."""
        live, seen, out = set(self.live(now)), {}, []
        for note in sorted(self.notes, key=lambda b: (self.notes[b][0], b), reverse=True):
            _, keys, ms = self.notes[note]
            says = {("key", i): (s, f) for i, s, f in keys if i in live} | {("mark", w): (a, o) for w, a, o in ms}
            if any(k not in seen or v > seen[k] for k, v in says.items()):
                out.append(note)
                seen |= {k: max(v, seen.get(k, v)) for k, v in says.items()}
        return out[:MAX_RENEWALS]

    def take(self, note, said, keys, now, trusted):
        at, named, _ = said
        ids = [i for i, _, _ in named]
        have = {key_id(k): k for k in keys if key_id(k) in ids}
        if at > now + AHEAD:
            return "time"
        if not trusted:
            return "signer"
        if not any(i in self.keys and (i == key_id(self.start) or i in self.live(now) or not self.notes) for i in ids):
            return "network"
        if ids[0] not in self.keys and ids[0] not in have:
            return "key"
        before, keys_before = self.kept(now) if self.notes else [], {i for i in self.keys}
        self.notes[note] = said
        self.keys |= have
        fresh = {i for i in have if i not in keys_before and i in self.live(now)}
        return "ok" if fresh or set(self.kept(now)) - set(before) else "known"

    def make(self, signer, now, key=None, fast=False, out=(), back=()):
        n = self.named()
        at = max([now] + [t + 1 for t, _, _ in self.notes.values()])
        named = [[i, *n[i]] for i in self.live(now)]
        if key:
            named = [[key_id(key), at, at + (FAST if fast else SPREAD)]] + named
        ms = {w: v for w, v in self.marks().items() if v[0] > now - MARK_KEEP}
        ms |= {who(p): (at, False) for p in back} | {who(p): (at, True) for p in out}
        newest = sorted(ms, key=lambda w: (-ms[w][0], w))[:MAX_MARKS]
        said = (at, named[:MAX_KEYS], [[w, *ms[w]] for w in sorted(newest)])
        return signer.cose(payload(signer, *said)), said

    def file(self, now):
        names = [i for i in self.order() if i in self.live(now)]
        return cbor([1, key_id(self.start), [[n, None, None] for n in self.kept(now)], [self.keys[i] for i in names if i in self.keys]])


rings, SAID = [], {}


class Run:
    """A ring with the steps that were done with it."""

    def __init__(self, name, start):
        self.ring, self.steps = Ring(start), []
        rings.append({"name": name, "start": start, "steps": self.steps})

    def take(self, note, keys, now, trusted=True, want=None):
        r = self.ring.take(note, SAID[note], keys, now, trusted)
        assert want in (None, r), (want, r)
        self.steps.append({"take": note.hex(), "keys": keys, "now": now, "trusted": trusted, "expect": r, "kept": [n.hex() for n in self.ring.kept(now)] if self.ring.notes else []})
        return r

    def make(self, signer, now, key, fast=False, out=(), back=(), take=True):
        note, said = self.ring.make(signer, now, key, fast, out, back)
        SAID[note] = said
        self.steps.append({"make": key, "seed": signer.seed.hex(), "now": now, "fast": fast, "out": [p.hex() for p in out], "back": [p.hex() for p in back], "expect": note.hex()})
        if take:
            self.take(note, [key], now, want="ok")
        return note

    def resign(self, signer, now):
        note, said = self.ring.make(signer, now)
        SAID[note] = said
        self.steps.append({"resign": signer.seed.hex(), "now": now, "expect": note.hex()})
        return note

    def look(self, *times):
        for t in times:
            self.steps.append({"at": t, "expect": self.ring.at(t)})

    def out(self, *peers):
        for p in peers:
            self.steps.append({"excluded": p.hex(), "expect": self.ring.out(p)})

    def file(self, now):
        self.steps.append({"file": self.ring.file(now).hex()})


ANNA, BEN, CARL = (Signer(i).id for i in (21, 22, 23))
around = lambda t: (t - 1, t)

r = Run("no renewal", "chat")
r.look(0, T0)
r.out(ANNA)
r.file(T0)

r = Run("one renewal: 7 days to spread, then the old key opens for 90 days", "start")
n1 = r.make(ROOT, T0, "one", out=[ANNA])
r.look(T0, *around(T0 + SPREAD), *around(T0 + SPREAD + GRACE))
r.out(ANNA, BEN)
r.file(T0)
r.take(n1, ["one"], T0, want="known")

r = Run("after a theft: 1 hour, before a slower one that was under way", "start")
r.make(ROOT, T0, "slow", out=[ANNA])
r.make(ROOT, T0 + DAY, "fast", fast=True, out=[BEN])
F = T0 + DAY + FAST
r.look(T0 + DAY, *around(F), T0 + SPREAD, *around(F + GRACE))
r.out(ANNA, BEN, CARL)
r.file(T0 + DAY)

r = Run("a fast one after a slow one that takes over first", "start")
r.make(ROOT, T0, "slow")
r.make(ROOT, T0 + SPREAD - 1000, "fast", fast=True)
r.look(T0 + SPREAD - 1, T0 + SPREAD, *around(T0 + SPREAD - 1000 + FAST))

r = Run("excluded, readmitted, excluded again", "start")
r.make(ROOT, T0, "one", out=[ANNA, BEN])
r.make(ROOT, T0 + 8 * DAY, "two", back=[ANNA])
r.out(ANNA, BEN)
r.make(ROOT, T0 + 16 * DAY, "three", out=[ANNA], back=[ANNA])
r.out(ANNA, BEN)

r = Run("an exclusion stays for a year in new renewals", "start")
r.make(ROOT, T0, "one", out=[ANNA])
r.make(ROOT, T0 + 300 * DAY, "two", out=[BEN])
r.out(ANNA, BEN)
r.make(ROOT, T0 + 366 * DAY, "three")
r.file(T0 + 366 * DAY)

r = Run("the clock of the signer goes back by 4 minutes", "start")
r.make(ROOT, T0, "one")
r.make(ROOT, T0 - 4 * 60_000, "two")
r.look(T0, T0 + SPREAD, T0 + SPREAD + 1)

r = Run("signed again: the newer note replaces the older one", "start")
n = r.make(SERVER, T0, "one", out=[ANNA])
again = r.resign(ROOT, T0 + 60 * DAY)
r.take(again, [], T0 + 60 * DAY, want="ok")
r.take(n, ["one"], T0 + 60 * DAY, want="known")
r.look(T0 + 60 * DAY)
r.out(ANNA)

r = Run("20 renewals in a row: 16 keys", "start")
for i in range(20):
    r.make(ROOT, T0 + i * 1000, f"many {i}", fast=True)
r.look(T0 + 20_000, T0 + HOUR + 9000, T0 + DAY)
r.file(T0 + 20_000)

r = Run("reasons to refuse", "start")
o = Run("the other network", "foreign")
foreign = o.make(ROOT, T0, "foreign one")
s = Run("the sender", "start")
n = s.make(ROOT, T0, "one", out=[ANNA])
m = s.make(ROOT, T0 + 8 * DAY, "two")
r.take(foreign, ["foreign one"], T0, want="network")
r.take(foreign, ["foreign one", "foreign", "start"], T0, want="network")
r.take(n, [], T0, want="key")
r.take(n, ["two", "start"], T0, want="key")
r.take(n, ["one"], T0, trusted=False, want="signer")
r.take(n, ["one"], T0 - AHEAD - 1, want="time")
r.look(T0 + 10 * DAY)
r.take(n, ["one"], T0 - AHEAD, want="ok")
r.take(m, ["two", "foreign"], T0 + 8 * DAY, want="ok")
r.look(T0 + 8 * DAY, T0 + 15 * DAY)

r = Run("away for long: missed one, and then learns its key", "start")
r.take(m, ["two"], T0 + 20 * DAY, want="ok")
r.look(T0 + 20 * DAY)
r.out(ANNA)
r.take(m, ["two", "one"], T0 + 20 * DAY, want="ok")
r.look(T0 + 20 * DAY, *around(T0 + SPREAD + GRACE))
r.take(m, ["one"], T0 + 20 * DAY, want="known")

r = Run("back before the next key applies, without the one in between", "start")
r.take(m, ["two"], T0 + 9 * DAY, want="ok")
r.look(T0 + 9 * DAY, T0 + 15 * DAY)

r = Run("came with a later key", "one")
r.take(m, ["two", "one", "start"], T0 + 9 * DAY, want="ok")
r.look(T0 + 9 * DAY)
r.file(T0 + 9 * DAY)

r = Run("the same key with another time: the later one counts", "start")
odd = [[key_id("one"), T0, T0 + 2 * DAY], [key_id("start"), 0, 0]]
for frm in (T0 + 5 * DAY, T0 + 2 * DAY):
    said = (T0 + frm % 7, [[key_id("one"), T0, frm], [key_id("start"), 0, 0]], [])
    note = ROOT.cose(payload(ROOT, *said))
    SAID[note] = said
    r.take(note, ["one"], T0)
r.look(T0 + 3 * DAY, T0 + 5 * DAY)

# two renewals at the same time in a split network: every order must end the same
orders = []


def order(name, start, notes, now, times, peers):
    end = None
    for p in itertools.permutations(notes):
        ring = Ring(start)
        # a node that is offered a renewal it cannot place yet is offered it again
        for _ in p:
            for note, keys in p:
                ring.take(note, SAID[note], keys, now, True)
        got = [ring.at(t) for t in times], [ring.out(x) for x in peers], [n.hex() for n in ring.kept(now)]
        assert end in (None, got), name
        end = got
    orders.append({"name": name, "start": start, "renewals": [{"note": n.hex(), "keys": k} for n, k in notes], "now": now,
                   "at": [{"now": t, "expect": e} for t, e in zip(times, end[0])],
                   "excluded": [{"id": x.hex(), "expect": e} for x, e in zip(peers, end[1])], "kept": end[2]})


a, b = Run("one half", "start"), Run("the other half", "start")
na = a.make(ROOT, T0, "half a", out=[ANNA])
nb = b.make(SERVER, T0 + 5, "half b", out=[BEN])
times = [T0 + 10, T0 + SPREAD, T0 + SPREAD + 5, T0 + 60 * DAY, T0 + SPREAD + GRACE + 5]
order("two at once", "start", [(na, ["half a"]), (nb, ["half b"])], T0 + 10, times, [ANNA, BEN, CARL])
a.take(nb, ["half b"], T0 + 10, want="ok")
nc = a.make(ROOT, T0 + DAY, "both", out=[CARL])
order("two at once and one that knows both", "start", [(na, ["half a"]), (nb, ["half b"]), (nc, ["both"])], T0 + DAY, times, [ANNA, BEN, CARL])
c = Run("two in the same millisecond", "start")
nd = c.make(SERVER, T0, "half c", back=[ANNA], take=False)
c.take(na, ["half a"], T0)
c.take(nd, ["half c"], T0)
c.look(T0 + SPREAD)
c.out(ANNA)
order("in the same millisecond, one excludes and one readmits", "start", [(na, ["half a"]), (nd, ["half c"])], T0, times, [ANNA])

# by chance: three nodes that make renewals, pass them on now and then and are asked what applies
for round in range(12):
    runs = [Run(f"by chance {round}, node {i}", "start") for i in range(3)]
    now, made = T0, []
    for step in range(14):
        now += rnd.choice([1, 1000, HOUR, DAY, 5 * DAY, 20 * DAY])
        x = rnd.choice(runs)
        if rnd.random() < 0.4:
            key = f"chance {round}.{step}"
            peers = rnd.sample([ANNA, BEN, CARL], rnd.randrange(3))
            made.append((x.make(rnd.choice([ROOT, SERVER]), now, key, rnd.random() < 0.3, [p for p in peers if rnd.random() < 0.7], [p for p in peers if rnd.random() < 0.3]), key))
        elif made:
            note, key = rnd.choice(made)
            x.take(note, [key] + [k for _, k in made if rnd.random() < 0.5], now)
        x.look(now, now + rnd.randrange(100) * DAY)
        x.out(rnd.choice([ANNA, BEN, CARL]))
    for x in runs:
        x.file(now)

out = {
    "comment": ["Alligator v2, SPEC 2.6: renewing the network key. Generated by vectors/renewal.py, an independent model.",
                "Bytes as hex, times in ms since 1970. renewal-pq.json holds renewals signed by roots of profile pq."],
    "keyIds": [{"appKey": k, "id": key_id(k).hex()} for k in ("chat", "start", "zürich", "a" * 256)],
    "marks": [{"id": i.hex(), "who": who(i).hex()} for i in (ANNA, PHONE.id)],
    "renewals": renewals, "rings": rings, "orders": orders,
}
with open(sys.argv[1], "w", encoding="utf-8", newline="\n") as f:
    json.dump(out, f, ensure_ascii=False, indent=1)
    f.write("\n")
print(len(renewals), "renewals,", len(rings), "rings with", sum(len(x["steps"]) for x in rings), "steps,", len(orders), "sets in every order")
