"""Independent model of renewing the network key (SPEC 2.6, PLANUNG GS), separate from Go, TS and
Rust. Only the standard library. Generates vectors/renewal.json:
python spec/vectors/renewal.py spec/vectors/renewal.json
A number after it: so many rounds with a thief instead of 4.

The model keeps every renewal a node has ever taken over, in `heard`. An exclusion counts whatever has
become of the one it is from, everything else only as long as the renewal is one of `notes`: it leaves them
if somebody it rests on is excluded, or if there are too many. The implementations also drop what newer
ones of the same signer say as well, and keep the exclusions of all they drop; the results must agree."""
import collections, hashlib, itertools, json, random, struct, sys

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
renewal_id = lambda note: blake(b"alligator/2 renewal id", note)[:16].hex()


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


def add(name, note, valid, parsed=None, token=None):
    renewals.append({"name": name, "note": note.hex(), "valid": valid, **({"token": cbor(token).hex()} if token else {}), **({"id": renewal_id(note), "renewal": parsed} if valid else {})})


def good(name, s, at, keys, marks, token=None):
    add(name, s.cose(payload(s, at, keys, marks), aad=AAD + cbor(token) if token else AAD), True, {
        "signer": s.id.hex(), "at": at,
        "keys": [{"id": i.hex(), "seq": q, "from": f} for i, q, f in keys],
        "marks": [{"who": w.hex(), "at": a, "out": o > 0, "own": o != 1} for w, a, o in marks],
    }, token)


K = [key_id(f"key {i}") for i in range(20)]
W = sorted(who(bytes([i % 256, i // 256])) for i in range(1100))
new, old = [K[1], T0, T0 + SPREAD], [K[0], 0, 0]
marks = [[W[0], T0, 2], [W[1], T0 - 5, 0], [W[2], T0 - 9, 1]]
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
good("1000 marks", ROOT, T0, [new, old], [[w, T0, 1] for w in W[:1000]])
good("the largest time", ROOT, MAX_INT, [[K[1], MAX_INT, MAX_INT], old], [])
# the signature covers the token next to it (only its bytes: whether it is valid is not asked here)
TOKEN = [b"any token", b"its seal".ljust(3309, b"."), b"the key of its root".ljust(1952, b".")]  # sizes as in 8.11
good("a server with a token", SERVER, T0, [new, old], [], TOKEN[:1])
good("a peer of profile pq with a token, its seal and key", PHONE, T0, [new, old], marks, TOKEN)

ok = payload(ROOT, T0, [new, old], marks)
bad = lambda name, *a: add(name, ROOT.cose(payload(ROOT, *a)), False)
raw = lambda name, p: add(name, ROOT.cose(p), False)
add("external_aad of a revocation", ROOT.cose(ok, aad=b"alligator/2 revoke"), False)
add("without external_aad", ROOT.cose(ok, aad=b""), False)
mine = payload(SERVER, T0, [new, old], marks)
bound = lambda t: SERVER.cose(mine, aad=AAD + cbor(t))
add("another token than the signed one", bound(TOKEN[:1]), False, token=[b"any token, limited"])
add("the seal of the token added after signing", bound(TOKEN[:1]), False, token=TOKEN[:2])
add("the token removed after signing", bound(TOKEN[:1]), False)
add("a token added after signing", SERVER.cose(mine), False, token=TOKEN[:1])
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
bad("marks not in order", T0, [new, old], [[W[1], T0, 1], [W[0], T0, 1]])
bad("the same mark twice", T0, [new, old], [[W[0], T0, 1], [W[0], T0 - 1, 1]])
bad("mark later than the renewal", T0, [new, old], [[W[0], T0 + 1, 1]])
bad("mark too long", T0, [new, old], [[W[0] + b"\0", T0, 1]])
bad("mark with true instead of a number", T0, [new, old], [[W[0], T0, True]])
bad("mark with 3", T0, [new, old], [[W[0], T0, 3]])
bad("negative mark", T0, [new, old], [[W[0], T0, -1]])
bad("1001 marks", T0, [new, old], [[w, T0, 1] for w in W[:1001]])


# --- rings ------------------------------------------------------------------------------------------

class Ring:
    """Everything one node was ever given and that still counts."""

    def __init__(self, start):
        self.start, self.notes, self.keys, self.last = start, {}, {key_id(start): start}, 0
        self.by, self.heard, self.firm = {}, {}, set()
        # when each key came here; the key that was in use before and that no renewal names now: (ID, seq, from)
        self.since_when, self.spare = {key_id(start): 0}, None

    def named(self, notes=None):
        """ID -> (seq, from); for one ID the highest counts."""
        out = {}
        for at, keys, _ in self.notes.values() if notes is None else notes:
            for i, seq, frm in keys:
                out[i] = max(out.get(i, (-1, -1)), (seq, frm))
        return out if self.notes else {key_id(self.start): (0, 0)}

    def all(self):
        """The same with the spare key."""
        n = self.named()
        return n if self.spare is None or self.spare[0] in n else n | {self.spare[0]: self.spare[1:]}

    def order(self, n=None):
        n = self.named() if n is None else n
        return sorted(n, key=lambda i: (n[i][0], i), reverse=True)

    def live(self, now):
        """The keys that are here until 90 days after a newer one that is here has taken over, not before it came."""
        n = self.all()
        o = [i for i in self.order(n) if i in self.keys]
        return [i for k, i in enumerate(o) if all(now < max(n[j][1], self.since_when[j]) + GRACE for j in o[:k])]

    def used(self, now):
        named, n, have = self.named(), self.all(), self.live(now)
        running = [i for i in have if i in named and n[i][1] <= now]
        return running[0] if running else self.spare[0] if self.spare else have[0]

    def at(self, now):
        n, have, active = self.all(), self.live(now), self.used(now)
        spare = self.spare is not None and active == self.spare[0]
        coming = [i for k, i in enumerate(have) if n[i][1] > now and i != active and (spare or k < have.index(active))]
        nxt = min(coming, key=lambda i: (n[i][1], have.index(i))) if coming else None
        return {"active": self.keys[active], "accept": [self.keys[i] for i in have],
                "next": nxt and {"key": self.keys[nxt], "from": n[nxt][1]}}

    def since(self):
        """Older marks the newest renewal of all would leave out."""
        return max(at for at, _, _ in self.notes.values()) - MARK_KEEP

    def excludes(self, more=()):
        """Everybody somebody has ever excluded -> when at the latest."""
        said = [(w, at) for _, _, ms in self.heard.values() for w, at, o in ms if o and w not in self.firm] if self.notes else []
        # what still stands somewhere counts for those too who are excluded in vain
        said += [(w, at) for _, _, ms in self.notes.values() for w, at, o in ms if o]
        out = {}
        for w, at in [*(x for x in said if x[1] > self.since()), *more]:
            out[w] = max(out.get(w, -1), at)
        return out

    def readmits(self, notes):
        out = {}
        for n in notes:
            for w, at, o in self.notes[n][2]:
                if not o and at > self.since():
                    out[w] = max(out.get(w, -1), at)
        return out

    def marks(self):
        back, out = self.readmits(self.notes), self.excludes()
        return {w: (t, False) for w, t in back.items() if t > out.get(w, -1)} | {w: (t, True) for w, t in out.items() if t >= back.get(w, -1)}

    def out(self, peer):
        return self.marks().get(who(peer), (0, False))[1]

    def kept(self, now, most=MAX_RENEWALS):
        """The renewals that say something the newer ones of the same signer do not, newest first. Of too many the
        one on whose word the most are here gives one up, of these the next one on the path, down to the signer:
        one that says nothing no newer one says, or the oldest."""
        live = set(self.live(now))
        row = sorted(self.notes, key=lambda b: (self.notes[b][0], b), reverse=True)
        since = self.since() if self.notes else 0
        says = lambda n: {("key", i): (s, f) for i, s, f in self.notes[n][1] if i in live} | {("mark", w): (a, o > 0) for w, a, o in self.notes[n][2] if a > since}
        new = lambda n, before: any(all(says(x).get(k, (-1, -1)) < v for x in before) for k, v in says(n).items())
        alone = {n for k, n in enumerate(row) if new(n, row[:k])}
        rest = [n for k, n in enumerate(row) if new(n, [x for x in row[:k] if SIGNED[x] == SIGNED[n]])]
        while len(rest) > most:
            row, depth = rest, 0
            while any(len(self.path(n)) > depth for n in row):
                depth += 1
                size = collections.Counter(self.path(n)[:depth] for n in row)
                row = [n for n in row if size[self.path(n)[:depth]] == max(size.values())]
            rest.remove(max(row, key=lambda n: (n not in alone, row.index(n))))
        return rest

    def path(self, n):
        """Those on whose word a renewal is here, the nearest one first, the signer last."""
        return (*self.by[n], who(SIGNED[n]))

    def words(self, notes):
        """on whose word -> who -> (when, own word of the signer or not): whom these renewals exclude, the latest of each."""
        out = {}
        for n in notes:
            for w, t, o in self.heard[n][2]:
                if o:
                    mine = out.setdefault(self.path(n)[0], {})
                    mine[w] = max(mine.get(w, (-1, False)), (t, o == 2))
        return out

    def left(self, now):
        """on whose word -> who -> (when, own): what those renewals exclude that are gone, unless one that is kept says
        so too on the word of the same one."""
        said, out = self.words(self.kept(now)), {}
        for s, mine in self.words(self.heard).items():
            mine = {w: x for w, x in mine.items() if x[0] > self.since() and x > said.get(s, {}).get(w, (-1, False)) and w not in self.firm}
            if mine:
                out[s] = mine
        assert all(len(x) <= MAX_MARKS for x in out.values()) and sum(map(len, out.values())) <= 16 * MAX_MARKS, "not modelled"
        return out

    def in_turn(self, excl):
        """Whom a renewal names first: the first one on account of each one, then the second one of each ...; for each
        one first the own words of the signers, then the copies, the latest first."""
        turn = {}
        for mine in self.words(self.heard).values():
            for k, w in enumerate(sorted((w for w in mine if w in excl), key=lambda w: (not mine[w][1], -mine[w][0], w))):
                turn[w] = min(turn.get(w, k), k)
        return sorted(excl, key=lambda w: (turn.get(w, MAX_INT), -excl[w], w))

    def counting(self, out, firm):
        """The renewals whose word counts: those that rest on nobody excluded, then those whose people one of these
        has readmitted later, and so on."""
        firm = {who(i) for i in firm}
        rests = {n: {w for w in [who(SIGNED[n]), *self.by[n]] if w in out and w not in firm} for n in self.notes}
        good, before = set(), None
        while good != before:
            before, back = good, self.readmits(good)
            good = {n for n in self.notes if all(back.get(w, -1) > out[w] for w in rests[n])}
        return good

    def keep(self, notes):
        self.notes = {n: v for n, v in self.notes.items() if n in notes}
        self.keys = {i: k for i, k in self.keys.items() if i in self.all() or k == self.start}

    def refuses(self, note, by, firm):
        """As a node does: nothing that rests on somebody excluded."""
        ms = self.marks()
        return SIGNED[note] not in firm and any(ms.get(w, (0, False))[1] for w in [who(SIGNED[note]), *by])

    def take(self, note, said, keys, now, trusted, by=(), firm=()):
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
        self.last = now
        before, keys_before, grown = self.kept(now) if self.notes else [], {i for i in self.keys}, False
        used = self.used(now)
        self.spare = (used, *self.all()[used])
        self.since_when |= {i: now for i in have if i not in self.keys}
        self.keys |= have
        if note not in self.notes:
            grown = self.excludes()
            self.notes[note], self.by[note], self.heard[note] = said, by, said
            self.firm = {who(i) for i in firm}
            self.keep(self.counting(self.excludes(), firm) | {note})
            # only what is too much is gone for good
            if len(self.kept(now, 10**6)) > MAX_RENEWALS:
                self.keep(self.kept(now))
            grown = any(t > grown.get(w, -1) for w, t in self.excludes().items())
        fresh = {i for i in have if i not in keys_before and i in self.live(now)}
        kept = self.kept(now)
        named = self.named([self.notes[n] for n in kept])
        if any(i in named and named[i][1] <= now for i in self.live(now)):
            self.spare = None
        return "ok" if fresh or grown or set(kept) != set(before) else "known"

    def missing(self, now):
        """Does a renewal that names the newest key that is live lack an exclusion the ring knows? A full one only counts if a new one
        would name it, and nobody else says so or one whose own key it does not name."""
        kept = [self.notes[n] for n in self.kept(self.last)] if self.notes else []
        out = {w: t for w, (t, o) in self.marks().items() if o and t > now - MARK_KEEP}
        newest, usual = self.live(now)[0], self.fitting(now, MAX_KEYS)
        for _, keys, ms in kept:
            names = [k[0] for k in keys]
            lacks = set(out) - {w for w, _, o in ms if o}
            if len(ms) == MAX_MARKS:
                said = {w for _, _, xs in kept for w, _, o in xs if o}
                unknown = {w for _, ks, xs in kept if ks[0][0] in usual and ks[0][0] not in names for w, _, o in xs if o}
                lacks &= set(self.in_turn(out)[:MAX_MARKS]) & (unknown | set(out) - said)
            if newest in names and lacks:
                return True
        return False

    def fitting(self, now, most):
        """The newest ones, but the key in use is always among them."""
        live = self.live(now)
        used = live.index(self.used(now))
        return live[:most] if used < most else live[: most - 1] + [live[used]]

    def make(self, signer, now, key=None, fast=False, out=(), back=(), firm=()):
        n = self.all()
        at = max([now] + ([self.spare[1] + 1] if self.spare else []) + [t + 1 for t, _, _ in self.notes.values()] + [t + 1 for ms in (self.left(now) if self.notes else {}).values() for t, _ in ms.values()])
        if at > now + AHEAD:
            return None, None
        named = [[i, *n[i]] for i in self.fitting(now, MAX_KEYS - 1 if key else MAX_KEYS)]
        if key:
            named = [[key_id(key), at, at + (FAST if fast else SPREAD)]] + named
        # every exclusion is passed on, a readmission only by the one who has said it; the readmissions of
        # whoever is excluded now no longer count
        more = {who(signer.id): (at, 0)} if self.notes and self.out(signer.id) else {}
        more |= {who(p): (at, 0) for p in back} | {who(p): (at, 2) for p in out}
        excl = self.excludes([(w, t) for w, (t, o) in more.items() if o]) if self.notes else {}
        good = self.counting(excl, [signer.id, *firm]) if out else set(self.notes)
        back = self.readmits(good) if self.notes else {}
        own = self.readmits(n for n in good if SIGNED[n] == signer.id) if self.notes else {}
        mine = self.words(self.heard).get(who(signer.id), {})
        itself = {w for w, (t, o) in mine.items() if o and t >= own.get(w, -1)}
        excl = {w: t for w, t in excl.items() if t >= back.get(w, -1) and t > now - MARK_KEEP and w not in more}
        own = {w: t for w, t in own.items() if t > self.excludes().get(w, -1) and t > now - MARK_KEEP and w not in more and w not in excl}
        row = [*more, *self.in_turn(excl), *sorted(own, key=lambda w: (-own[w], w))][:MAX_MARKS]
        ms = {w: (t, 2 if w in itself else 1) for w, t in excl.items()} | {w: (t, 0) for w, t in own.items()}
        ms |= more
        said = (at, named, [[w, *ms[w]] for w in sorted(row)])
        return signer.cose(payload(signer, *said)), said

    def file(self, now):
        # the start key also when it no longer opens anything: it is in the settings anyway
        said = self.named([self.notes[n] for n in self.kept(now)])
        names = [i for i in self.order(self.all()) if i in self.live(now) or (i == key_id(self.start) and i in said)]
        return cbor([2, key_id(self.start), [[[n, None, None], list(self.by[n])] for n in self.kept(now)], [[self.keys[i], self.since_when[i]] for i in names if i in self.keys],
                     [[w, [[x, t, o] for x, (t, o) in sorted(ms.items())]] for w, ms in sorted(self.left(now).items())] if self.notes else [], list(self.spare) if self.spare else None])


rings, SAID, SIGNED = [], {}, {}


class Run:
    """A ring with the steps that were done with it."""

    def __init__(self, name, start):
        self.ring, self.steps = Ring(start), []
        rings.append({"name": name, "start": start, "steps": self.steps})

    def take(self, note, keys, now, trusted=True, want=None, by=(), firm=()):
        r = self.ring.take(note, SAID[note], keys, now, trusted, by, firm)
        assert want in (None, r), (want, r)
        self.steps.append({"take": note.hex(), "keys": keys, "now": now, "trusted": trusted, "by": [w.hex() for w in by], "firm": [i.hex() for i in firm], "expect": r, "kept": [renewal_id(n) for n in self.ring.kept(now)] if self.ring.notes else []})
        return r

    def make(self, signer, now, key, fast=False, out=(), back=(), take=True, firm=()):
        note, said = self.ring.make(signer, now, key, fast, out, back, firm)
        if note is None:
            self.steps.append({"make": key, "seed": signer.seed.hex(), "now": now, "fast": fast, "out": [], "back": [], "firm": [], "expect": None})
            return None
        SAID[note], SIGNED[note] = said, signer.id
        self.steps.append({"make": key, "seed": signer.seed.hex(), "now": now, "fast": fast, "out": [p.hex() for p in out], "back": [p.hex() for p in back], "firm": [i.hex() for i in firm], "expect": note.hex()})
        if take:
            self.take(note, [key], now, want="ok", firm=firm)
        return note

    def resign(self, signer, now, take=False):
        note, said = self.ring.make(signer, now)
        SAID[note], SIGNED[note] = said, signer.id
        self.steps.append({"resign": signer.seed.hex(), "now": now, "expect": note.hex()})
        if take:
            self.take(note, [], now, want="ok")
        return note

    def look(self, *times):
        for t in times:
            self.steps.append({"at": t, "expect": self.ring.at(t), "missing": bool(self.ring.missing(t))})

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
r.make(SERVER, T0 + 365 * DAY - 1, "still")
r.out(ANNA)
r.make(ROOT, T0 + 366 * DAY, "three")
r.out(ANNA, BEN)
r.file(T0 + 366 * DAY)

r = Run("the clock of the signer goes back by 4 minutes", "start")
r.make(ROOT, T0, "one")
r.make(ROOT, T0 - 4 * 60_000, "two")
r.look(T0, T0 + SPREAD, T0 + SPREAD + 1)

r = Run("signed again: the newer note replaces the older one of the same signer", "start")
n = r.make(ROOT, T0, "one", out=[ANNA])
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
again = r.resign(ROOT, T0 + 21_000)

last = Run("only the last of 20 in a row: the key in use is among its 16", "start")
last.take(r.make(ROOT, T0 + 22_000, "many 20", fast=True), ["many 20"], T0 + 22_000, want="ok")
last.look(T0 + 22_000, T0 + 22_000 + HOUR)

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
    SAID[note], SIGNED[note] = said, ROOT.id
    r.take(note, ["one"], T0)
r.look(T0 + 3 * DAY, T0 + 5 * DAY)

r = Run("signed again by another one: both stay, the second may be excluded one day", "start")
n = r.make(SERVER, T0, "one", out=[ANNA])
r.resign(ROOT, T0 + 60 * DAY, take=True)
r.file(T0 + 60 * DAY)
r.make(ROOT, T0 + 61 * DAY, "two", out=[SERVER.id])
r.out(ANNA, SERVER.id)
r.look(T0 + 61 * DAY)
r.file(T0 + 61 * DAY)

r = Run("more than 16: those that only repeat others go first", "start")
for i in range(10):
    r.make(Signer(40 + i), T0 + i * 1000, f"first {i}", out=[bytes([i]) * 34])
for i in range(9):
    r.resign(Signer(40 + i), T0 + 20_000 + i * 1000, take=True)
r.file(T0 + 30_000)

o = Run("in another part of the network", "start")
apart = o.make(SERVER, T0, "apart", out=[BEN])
r = Run("more than 16: what only an old one says stays", "start")
r.make(ROOT, T0 + 1000, "main", out=[ANNA])
for i in range(16):
    r.resign(Signer(40 + i), T0 + 2000 + i, take=True)
r.take(apart, ["apart"], T0 + 3000, want="ok")
r.out(ANNA, BEN)
r.file(T0 + 3000)

# a thief with a device of the owner: PEER and its invitation root HERS; STRANGER is known to nobody
PEER, HERS, STRANGER = Signer(24), Signer(25), Signer(26)
owner = Run("a lost device: what the owner says", "start")
n0 = owner.make(ROOT, T0, "before", out=[ANNA])
theft = T0 + 10 * DAY
nt = Run("the thief readmits itself in advance", "start")
nt.take(n0, ["before"], T0)
ahead = theft + AHEAD - 10
y1 = nt.make(HERS, ahead, "thief 1", fast=True, back=[PEER.id])
y2 = nt.make(PEER, ahead, "thief 2", fast=True, back=[HERS.id])
y3 = nt.make(STRANGER, ahead, "thief 3", fast=True, back=[PEER.id, HERS.id])
loss = owner.make(ROOT, theft, "after", fast=True, out=[PEER.id, HERS.id])
VIA = [who(PEER.id)]
for name, by in (("handed over by it", VIA), ("handed over by it to an honest node, and by that one", [who(CARL)] + VIA)):
    r = Run(f"the loss comes after what the thief has signed in advance, {name}", "start")
    r.take(n0, ["before"], theft)
    r.take(y1, ["thief 1"], theft, want="ok")
    r.take(y2, ["thief 2", "thief 1"], theft, want="ok")
    r.take(y3, ["thief 3", "thief 2", "thief 1"], theft, want="ok", by=by)
    r.file(theft)
    r.look(theft + HOUR + AHEAD + 10)
    r.take(loss, ["after"], theft, want="ok")
    r.out(PEER.id, HERS.id, ANNA)
    r.look(theft, theft + HOUR, theft + HOUR + AHEAD + 10)
    r.file(theft)

# the same, but an honest node has renewed in between
r = Run("an honest node does not pass on that a thief has readmitted itself", "start")
r.take(n0, ["before"], theft)
r.take(y1, ["thief 1"], theft, want="ok")
r.take(y2, ["thief 2"], theft, want="ok")
r.take(y3, ["thief 3"], theft, want="ok", by=VIA)
honest = r.make(SERVER, theft, "honest", fast=True)
again = r.resign(SERVER, theft + 1, take=True)
r.take(loss, ["after"], theft + 1, want="ok")
r.out(PEER.id, HERS.id, ANNA)
assert r.ring.out(PEER.id) and r.ring.out(HERS.id)
r.file(theft + 1)
r = Run("and nobody hears of it through the honest node", "start")
r.take(n0, ["before"], theft)
r.take(loss, ["after"], theft)
r.take(honest, ["honest"], theft)
r.take(again, [], theft + 1)
r.out(PEER.id, HERS.id, ANNA)
assert r.ring.out(PEER.id) and r.ring.out(HERS.id)
r.look(theft + 1, theft + 2 * HOUR)
r.file(theft + 1)

r = Run("a readmission counts as long as the word of the one who said it", "start")
r.make(ROOT, T0, "one", out=[ANNA, BEN])
r.make(SERVER, T0 + DAY, "two", back=[ANNA])
r.make(ROOT, T0 + 2 * DAY, "three")
r.out(ANNA, BEN)
r.make(SERVER, T0 + 3 * DAY, "four")
r.out(ANNA, BEN)
r.make(ROOT, T0 + 4 * DAY, "five", out=[SERVER.id])
r.out(ANNA, BEN)
r.look(T0 + 4 * DAY)
r.make(ROOT, T0 + 5 * DAY, "six", back=[ANNA])
r.resign(ROOT, T0 + 6 * DAY, take=True)
r.out(ANNA, BEN)
r.file(T0 + 6 * DAY)

r = Run("whom an excluded one had excluded stays out, also for those who hear of it only now", "start")
r.make(SERVER, T0, "one", out=[ANNA, BEN])
r.make(SERVER, T0 + DAY, "two", back=[BEN], out=[CARL])
n = r.make(ROOT, T0 + 2 * DAY, "three", out=[SERVER.id])
r.out(ANNA, BEN, CARL)
r.file(T0 + 2 * DAY)
r = Run("and here", "start")
r.take(n, ["three"], T0 + 2 * DAY, want="ok")
r.out(ANNA, BEN, CARL, SERVER.id)
assert [r.ring.out(p) for p in (ANNA, BEN, CARL)] == [True, True, True]

# whoever is excluded: what others have excluded, and what it has excluded itself, stays
A1, A2, T1, T2 = (Signer(i) for i in (31, 32, 33, 34))
u = Run("one admin excludes somebody", "start")
u1 = u.make(A2, T0, "admin 2", out=[ANNA])
u = Run("another one has not heard of it and excludes that admin", "start")
u2 = u.make(A1, T0 + 60_000, "admin 1", out=[A2.id])
for name, first, then in (("one after the other", u1, u2), ("the other way round", u2, u1)):
    r = Run(f"whoever hears of both keeps both exclusions, {name}", "start")
    for n, k in ((first, "admin 1"), (then, "admin 2")):
        if not r.ring.notes or not r.ring.refuses(n, (), ()):
            r.take(n, ["admin 1", "admin 2"], T0 + 120_000, want="ok")
    r.out(ANNA, A2.id)
    r.look(T0 + 120_000)
    r.file(T0 + 120_000)
    r.make(A1, T0 + HOUR, "admin 1 again")
    r.look(T0 + HOUR)
    r.out(ANNA, A2.id)
    r.file(T0 + HOUR)
    r.make(A1, T0 + 2 * HOUR, "and readmitted", back=[ANNA])
    r.out(ANNA, A2.id)
    r.file(T0 + 2 * HOUR)

# two thieves readmit each other in advance, and two admins each hear only of one of them
soon = T0 + 4 * 60_000
of = lambda s, at, key, **c: (Run(f"alone: {key}", "start").make(s, at, key, **c), key)
e1, e2 = of(T1, soon, "thief 1 alone", back=[T1.id, T2.id]), of(T2, soon, "thief 2 alone", back=[T1.id, T2.id])
x1, x2 = of(A1, T0 + 60_000, "admin 1 alone", out=[T1.id]), of(A2, T0 + 60_000, "admin 2 alone", out=[T2.id])
for k, row in enumerate(([e1, e2, x1, x2], [x1, e2, e1, x2], [e1, e2, x2, x1], [x1, x2, e1, e2], [e2, x2, e1, x1])):
    r = Run(f"two thieves who readmit each other do not count, order {k}", "start")
    for n, key in row:
        r.take(n, [key], T0 + 120_000, trusted=not r.ring.notes or not r.ring.refuses(n, (), ()))
    r.out(T1.id, T2.id)
    assert r.ring.out(T1.id) and r.ring.out(T2.id)
    r.file(T0 + 120_000)
    r.make(A1, T0 + HOUR, "later")
    r.look(T0 + HOUR)
    r.out(T1.id, T2.id)

r = Run("whoever excludes the one who has readmitted it does not count itself any more, but the key stays", "start")
r.make(A1, T0, "one", out=[T1.id])
r.make(A2, T0 + DAY, "two", back=[T1.id])
r.make(T1, T0 + 2 * DAY, "three", out=[A2.id, BEN])
r.out(T1.id, A2.id, BEN)
r.look(T0 + 2 * DAY)
r.file(T0 + 2 * DAY)
r.make(A1, T0 + 3 * DAY, "four")
r.out(T1.id, A2.id, BEN)
r.look(T0 + 3 * DAY)
r.file(T0 + 3 * DAY)

r = Run("readmitted and excluded again: what it has said in between goes", "start")
r.make(A1, T0, "one", out=[T1.id])
r.make(A1, T0 + DAY, "two", back=[T1.id])
r.make(T1, T0 + 2 * DAY, "three", back=[ANNA], out=[BEN])
r.make(A2, T0 + 3 * DAY, "four", out=[T1.id, ANNA])
r.out(T1.id, ANNA, BEN)
r.file(T0 + 3 * DAY)

u = Run("excluded and readmitted by the same signer", "start")
u1 = u.make(A2, T0, "first", out=[BEN])
u2 = u.make(A2, T0 + DAY, "then", back=[BEN])
r = Run("the older one comes last: only its exclusion is new, and that only once", "start")
r.take(u2, ["then", "first"], T0 + DAY, want="ok")
r.take(u1, ["first"], T0 + DAY, want="ok")
r.take(u1, ["first"], T0 + DAY, want="known")
r.out(BEN)
r.file(T0 + DAY)
r.make(A1, T0 + 2 * DAY, "without the signer", out=[A2.id])
r.out(BEN)
r.file(T0 + 2 * DAY)

r = Run("whoever is excluded and signs counts again in its own renewal", "start")
r.make(A1, T0, "one", firm=[A1.id])
r.make(T1, T0 + 1000, "two", out=[A1.id, BEN], firm=[A1.id])
r.out(A1.id, BEN)
r.resign(A1, T0 + 2000)
r.make(A1, T0 + 3000, "three", out=[T1.id], firm=[A1.id])
r.out(A1.id, BEN, T1.id)
r.file(T0 + 3000)

r = Run("a thief signs 20 renewals: it pushes out only its own", "start")
r.make(A1, T0, "one", out=[ANNA])
r.make(A2, T0 + 1000, "two", out=[BEN])
for i in range(20):
    n, key = of(T1, T0 + 2000 + i, f"flood {i}", fast=True, out=[bytes([i]) * 34])
    r.take(n, [key], T0 + 3000, want="ok")
r.file(T0 + 3000)
r.make(A1, T0 + 4000, "three", fast=True, out=[T1.id])
r.out(ANNA, BEN, T1.id, bytes([0]) * 34, bytes([19]) * 34)
r.look(T0 + 4000)
r.file(T0 + 4000)

# a thief excludes 1000 invented ones, a little ahead
r = Run("1000 invented exclusions do not push out those of the others", "start")
r.make(A1, T0, "one", out=[ANNA, BEN])
r.make(A2, T0 + 1000, "two", out=[CARL])
n, key = of(T1, soon, "a thousand", out=[i.to_bytes(2, "big") * 17 for i in range(1000)])
r.take(n, [key], T0 + 2000, want="ok")
full = r.make(A2, T0 + 3000, "full")
assert {who(p) for p in (ANNA, BEN, CARL)} <= {m[0] for m in SAID[full][2]} and len(SAID[full][2]) == 1000
r.look(T0 + 3000)
o = Run("somebody else excludes the thief meanwhile", "start")
n = o.make(A1, T0 + 60_000, "against the thief", fast=True, out=[T1.id])
r.take(n, ["against the thief"], T0 + 60_000, want="ok")
r.look(T0 + 60_000)
assert r.ring.missing(T0 + 60_000)
r.make(A2, T0 + 120_000, "made up for")
r.look(T0 + 120_000)
assert not r.ring.missing(T0 + 120_000)
r.out(ANNA, BEN, CARL, T1.id)
r.file(T0 + 120_000)

def fresh(signer, now, key, **more):
    """A renewal of somebody who knows nothing but the first key."""
    x = Run(f"alone: {key}", "start")
    rings.remove({"name": f"alone: {key}", "start": "start", "steps": x.steps})
    return x.make(signer, now, key, take=False, **more)

INVENTED, ANOTHER = [Signer(200 + i) for i in range(20)], Signer(35)
THIEF, HONEST = who(T1.id), who(A2.id)
nobody = lambda i, n=1: [bytes([i, k // 256, k % 256]) * 12 for k in range(n)]
r = Run("20 invented signers push out only what is here on the word of the thief", "start")
r.make(A1, T0, "one", out=[ANNA, BEN])
r.make(A1, T0 + 1, "two", out=[CARL])
for i, s in enumerate(INVENTED):
    r.take(fresh(s, T0 + 10 + i, f"invented {i}", out=nobody(i)), [f"invented {i}"], T0 + 30, want="ok", by=[THIEF])
r.make(A2, T0 + 40, "without the first", out=[A1.id])
r.make(A2, T0 + 50, "and without the thief", out=[T1.id])
r.out(ANNA, BEN, CARL, A1.id, T1.id)
r.file(T0 + 50)

r = Run("20 invented signers behind an honest one push out only each other", "start")
for i in range(2):
    r.take(fresh(A1, T0 + i, f"honest {i}", out=nobody(100 + i), fast=i > 0), [f"honest {i}"], T0 + 30, want="ok", by=[HONEST])
r.take(fresh(ANOTHER, T0 + 5, "another one", out=[ANNA]), ["another one"], T0 + 30, want="ok", by=[HONEST, who(BEN)])
for i, s in enumerate(INVENTED):
    r.take(fresh(s, T0 + 10 + i, f"invented {i}", out=nobody(i)), [f"invented {i}"], T0 + 30, by=[HONEST, THIEF])
r.out(ANNA, nobody(100)[0], nobody(101)[0])
r.file(T0 + 30)

r = Run("the time of a new renewal is later than every exclusion that is left", "start")
r.take(fresh(T1, T0 + 4 * 60_000, "ahead", out=[ANNA]), ["ahead"], T0, want="ok")
r.take(fresh(A1, T0 + 1, "without the thief", out=[T1.id]), ["without the thief"], T0 + 1, want="ok")
r.make(A1, T0 + 2, "readmits", back=[ANNA])
r.out(ANNA, T1.id)
r.file(T0 + 2)

r = Run("1000 known exclusions and one more: the oldest one of an honest admin stays in", "start")
r.make(A1, T0, "honest", out=[ANNA])
r.take(fresh(T1, T0 + 1, "a lot", out=nobody(1, 999)), ["a lot"], T0 + 1, want="ok")
r.make(A2, T0 + 2, "without the thief", out=[T1.id])
r.look(T0 + 2)
r.out(ANNA, T1.id)
r.file(T0 + 2)

full = fresh(A2, T0 + 3, "full", out=[T1.id, A1.id, *nobody(1, 998)])
r = Run("full, and its signer did not know of somebody who is only named by what is left", "start")
r.make(A1, T0, "honest", out=[ANNA])
r.take(fresh(ANOTHER, T0 + 1, "without the honest one", out=[A1.id]), ["without the honest one"], T0 + 1, want="ok")
r.look(T0 + 1)
r.take(full, ["full"], T0 + 3, want="ok")
r.look(T0 + 3)
r.make(A2, T0 + 4, "makes up for it")
r.look(T0 + 4)
r.out(ANNA, A1.id, T1.id)
r.file(T0 + 4)

u = Run("one admin excludes somebody, another one the admin", "start")
u.make(A1, T0, "first", out=[ANNA])
copied = u.make(A2, T0 + 1, "copied", out=[A1.id])
r = Run("only a copy is here, and a thief excludes the one it is from and 999 more", "start")
r.take(copied, ["copied"], T0 + 1, want="ok")
r.take(fresh(T1, T0 + 2, "a flood", out=[A2.id, *nobody(2, 999)]), ["a flood"], T0 + 2, want="ok")
only = r.make(ANOTHER, T0 + 3, "without the thief", out=[T1.id])
r.look(T0 + 3)
r.out(ANNA, A1.id, A2.id, T1.id)
r.file(T0 + 3)
r = Run("and whoever joins now hears of it", "start")
r.take(only, ["without the thief"], T0 + 4, want="ok")
r.out(ANNA, A1.id, A2.id, T1.id)
r.file(T0 + 4)

t = Run("a thief names a real exclusion, too, at the end of its row", "start")
t.make(T1, T0, "a real one", out=[ANNA])
flood = t.make(T1, T0 + 1, "and 999 invented", out=nobody(4, 999))
r = Run("with that it does not push out what others have said", "start")
r.take(flood, ["and 999 invented"], T0 + 1, want="ok")
r.take(fresh(A1, T0 + 2, "an honest one", out=[ANNA]), ["an honest one"], T0 + 2, want="ok")
only = r.make(A2, T0 + 3, "without the thief", out=[T1.id, *nobody(5, 500)])
r = Run("so whoever only gets the next renewal hears of it", "start")
r.take(only, ["without the thief"], T0 + 3, want="ok")
r.out(ANNA, T1.id)

r = Run("whom a signer has readmitted, it only copies if somebody else excludes them again", "start")
r.make(A1, T0, "out", out=[BEN])
r.make(A1, T0 + 1, "back", back=[BEN])
r.take(fresh(A2, T0 + 2, "out again", out=[BEN]), ["out again"], T0 + 2, want="ok")
r.make(A1, T0 + 3, "copied")
r.out(BEN)
r.file(T0 + 3)

b = Run("restored from a backup: a signer no longer knows that it has said so itself", "start")
b.take(fresh(A2, T0, "both at once", out=[ANNA]), ["both at once"], T0, want="ok")
later = b.make(A1, T0 + 5, "as a copy")
r = Run("the own word stays, also if the same signer says it only as a copy later", "start")
r.take(fresh(A1, T0, "own", out=[ANNA]), ["own"], T0, want="ok")
r.take(later, ["as a copy", "both at once"], T0 + 5, want="ok")
r.out(ANNA)
r.file(T0 + 5)

for name, known in ("the node itself", ()), ("those its settings name", [A1.id]):
    r = Run(f"whoever excludes a thief that has excluded it keeps its own readmission: {name}", "start")
    r.make(A1, T0, "out", out=[BEN])
    r.make(A1, T0 + 1, "and back", back=[BEN])
    r.take(fresh(T1, T0 + 2, "the thief", out=[A1.id]), ["the thief"], T0 + 2, want="ok", firm=[A1.id])
    r.make(A1, T0 + 3, "without the thief", out=[T1.id], firm=known)
    r.out(BEN, A1.id, T1.id)
    r.file(T0 + 3)
r = Run("a root of the settings has readmitted somebody, a thief excludes the root, an admin the thief", "start")
r.make(A2, T0, "out", out=[BEN])
r.make(ROOT, T0 + 1, "the root", back=[BEN])
r.take(fresh(T1, T0 + 2, "the thief", out=[ROOT.id]), ["the thief"], T0 + 2, want="ok", firm=[ROOT.id])
r.make(A1, T0 + 3, "without the thief", out=[T1.id], firm=[ROOT.id])
r.out(BEN, ROOT.id, T1.id)
r.file(T0 + 3)

r = Run("without the exclusion of those who handed it over it stays", "start")
r.take(y3, ["thief 3"], theft, want="ok", by=[who(BEN)])
r.take(loss, ["after"], theft, want="ok")
r.out(PEER.id)

r = Run("a thief excludes the roots of the settings: their word stays", "start")
r.take(n0, ["before"], theft, firm=[ROOT.id])
r.make(PEER, theft, "thief", fast=True, out=[ROOT.id, SERVER.id], firm=[ROOT.id])
r.take(loss, ["after"], theft, want="ok", firm=[ROOT.id])
r.out(PEER.id)
r.look(theft + 2 * HOUR)
r.file(theft)

r = Run("excluded, readmitted, and an old exclusion comes once more", "start")
r.make(PEER, T0, "zero")
n = r.make(ROOT, T0 + DAY, "one", out=[PEER.id])
r.file(T0 + DAY)
r.make(ROOT, T0 + 2 * DAY, "two", back=[PEER.id])
r.make(PEER, T0 + 3 * DAY, "three")
r.take(n, ["one"], T0 + 3 * DAY, want="known")
r.out(PEER.id)
r.look(T0 + 10 * DAY)
r.file(T0 + 3 * DAY)

r = Run("the same after more than a year: the old exclusion does not count any more", "start")
n = r.make(ROOT, T0, "one", out=[PEER.id])
r.make(ROOT, T0 + DAY, "two", back=[PEER.id])
r.make(PEER, T0 + 380 * DAY, "three")
r.take(n, ["one"], T0 + 380 * DAY)
r.out(PEER.id)
r.look(T0 + 380 * DAY)
r.file(T0 + 380 * DAY)

r = Run("one half hears only after a year whom the other half has excluded: that does not count any more", "start")
n = r.make(ROOT, T0, "one")
o = Run("the other half has excluded", "start")
o.take(n, ["one"], T0)
n = o.make(SERVER, T0 + DAY, "without", out=[PEER.id])
r.make(PEER, T0 + 380 * DAY, "with")
r.take(n, ["without"], T0 + 380 * DAY, want="ok")
r.out(PEER.id)
r.look(T0 + 380 * DAY, T0 + 388 * DAY)
r.file(T0 + 380 * DAY)

r = Run("signed with a clock that is 100 days slow: the key before it opens for 90 days all the same", "start")
n = r.make(ROOT, T0 - 100 * DAY, "slow", take=False)
r.take(n, ["slow"], T0, want="ok")
r.look(T0, *around(T0 + GRACE))
r.file(T0)

r = Run("a key that is not here replaces none", "start")
o = Run("the others meanwhile", "start")
o.make(ROOT, T0, "one")
n = o.make(ROOT, T0 + 90 * DAY, "two")
r.take(n, ["two"], T0 + 91 * DAY, want="ok")
r.look(T0 + 91 * DAY, *around(T0 + 97 * DAY), *around(T0 + 97 * DAY + GRACE))
r.file(T0 + 91 * DAY)
r.take(n, ["one"], T0 + 92 * DAY, want="ok")
r.look(T0 + 92 * DAY, *around(T0 + 97 * DAY), *around(T0 + 97 * DAY + GRACE))

r = Run("whoever made the key in use is excluded, and the one before is long over: it stays in use", "start")
far = fresh(ROOT, T0 + 100 * DAY, "far away", out=[SERVER.id])
r.make(SERVER, T0, "in use")
r.look(T0 + 99 * DAY)
r.take(far, ["far away"], T0 + 100 * DAY, want="ok")
r.look(T0 + 100 * DAY, *around(T0 + 107 * DAY), *around(T0 + 107 * DAY + GRACE))
r.file(T0 + 100 * DAY)
r.resign(ROOT, T0 + 101 * DAY)
r.take(far, ["far away"], T0 + 101 * DAY, want="known")
r.file(T0 + 101 * DAY)
r.make(ROOT, T0 + 110 * DAY, "later")
r.look(T0 + 110 * DAY, T0 + 118 * DAY)
r.file(T0 + 110 * DAY)

r = Run("the same, but the one before still opens: back to that one", "start")
r.make(SERVER, T0, "in use", fast=True)
r.take(fresh(ROOT, T0 + 50 * DAY, "far away", out=[SERVER.id]), ["far away"], T0 + 50 * DAY, want="ok")
r.look(T0 + 50 * DAY, *around(T0 + 57 * DAY))
r.file(T0 + 50 * DAY)

r = Run("on the word of the one it excludes: gone with the next one, but its key stays in use", "start")
n = r.make(A1, T0, "first", out=[ANNA])
r.take(fresh(A2, T0 + DAY, "without that one", out=[BEN]), ["without that one"], T0 + DAY, want="ok", by=[who(BEN)])
r.out(ANNA, BEN)
r.take(fresh(ROOT, T0 + 99 * DAY, "a third"), [], T0 + 99 * DAY, want="key")
r.take(fresh(ROOT, T0 + 60_000, "an old one"), ["an old one"], T0 + 100 * DAY, want="ok")
r.look(T0 + 100 * DAY)
r.file(T0 + 100 * DAY)
r = Run("the same with only one that says nothing new: the ring has changed all the same", "start")
r.make(A1, T0, "first", out=[ANNA])
r.take(fresh(A2, T0 + DAY, "without that one", out=[BEN]), ["without that one"], T0 + DAY, want="ok", by=[who(BEN)])
r.look(T0 + 100 * DAY)
n = r.resign(A1, T0 + 100 * DAY)
r.take(n, [], T0 + 100 * DAY, want="ok")
r.look(T0 + 100 * DAY)
r.file(T0 + 100 * DAY)

r = Run("the clock was 10 days fast when it renewed: until then no other one", "start")
r.make(ROOT, T0 + 10 * DAY, "too early")
assert r.make(ROOT, T0, "refused") is None
assert r.make(ROOT, T0 + 10 * DAY - AHEAD, "still refused") is None
r.make(ROOT, T0 + 10 * DAY - AHEAD + 1, "again")
r.look(T0 + 20 * DAY)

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
        got = [ring.at(t) for t in times], [ring.out(x) for x in peers], [renewal_id(n) for n in ring.kept(now)]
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
c.make(ROOT, T0 + 1, "after both")
c.make(OTHER, T0 + 2, "and by another one")
c.file(T0 + 2)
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

# the same with signers who are excluded and readmitted themselves, and one who counts only because of another
SIGNERS = [ROOT, SERVER, PEER, STRANGER]
MORE = int(sys.argv[2]) if len(sys.argv) > 2 else 4
way = lambda s: VIA if s is STRANGER else []
for round in range(MORE):
    runs = [Run(f"with a thief {round}, node {i}", "start") for i in range(3)]
    firm = [ROOT.id] if round % 2 else []
    now, made = T0, []
    for step in range(16):
        now += rnd.choice([1, 1000, HOUR, DAY, 5 * DAY])
        x = rnd.choice(runs)
        s = rnd.choice(SIGNERS)
        if rnd.random() < 0.5:
            key = f"thief {round}.{step}"
            peers = rnd.sample([ANNA, *(p.id for p in SIGNERS if p is not s)], rnd.randrange(3))
            note = x.make(s, now, key, rnd.random() < 0.3, [p for p in peers if rnd.random() < 0.7], [p for p in peers if rnd.random() < 0.3], take=False)
            made.append((note, key, s))
        elif made:
            note, key, s = rnd.choice(made)
        else:
            continue
        x.take(note, [key] + [k for _, k, _ in made if rnd.random() < 0.5], now, trusted=not x.ring.refuses(note, way(s), firm), by=way(s), firm=firm)
        x.look(now, now + rnd.randrange(100) * DAY)
        x.out(rnd.choice([ANNA, PEER.id, STRANGER.id, ROOT.id]))
    for x in runs:
        x.file(now)

# renewals.todo: whether the node is a guest or one that never becomes a guest, and whom it excludes.
# The form before 0.163 (`old`) is still read, never written.
todos = []


def todo(name, value, ok=True, raw=None):
    old = ok and value[0] == 1
    guest, founder, peers = (None, None, []) if not ok else (value[1], False, value[2]) if old else value[1:]
    said = {"guest": guest, "founder": founder, "peers": [{"peer": p.hex(), "since": t, "state": s} for p, t, s in peers]} | ({"old": True} if old else {})
    todos.append({"name": name, "hex": (raw or cbor(value)).hex(), "valid": ok} | (said if ok else {}))


todo("nobody", [2, False, False, []])
todo("a guest", [2, True, False, []])
todo("a founder", [2, False, True, []])
todo("one of each", [2, False, True, [[ANNA, T0, 0], [BEN, T0 + 1, 1], [CARL, 0, 2]]])
todo("before 0.163: nobody", [1, False, []])
todo("before 0.163: a guest", [1, True, []])
todo("before 0.163: one of each", [1, False, [[ANNA, T0, 0], [BEN, T0 + 1, 1], [CARL, 0, 2]]])
todo("guest and founder", [2, True, True, []], False)
todo("version 3", [3, False, False, []], False)
todo("version 1 with founder", [1, False, False, []], False)
todo("version 2 without founder", [2, False, []], False)
todo("guest is a number", [2, 0, False, []], False)
todo("founder is a number", [2, False, 0, []], False)
todo("too short", [2, False, False], False)
todo("too long", [2, False, False, [], 0], False)
todo("unknown state", [2, False, False, [[ANNA, T0, 3]]], False)
todo("negative time", [2, False, False, [[ANNA, -1, 0]]], False)
todo("no peer ID", [2, False, False, [[ANNA[:5], T0, 0]]], False)
todo("entry too short", [2, False, False, [[ANNA, T0]]], False)
todo("1001 entries", [2, False, False, [[ANNA, T0, 0]] * 1001], False)
todo("not CBOR", None, False, b"\xff")

out = {
    "comment": ["Alligator v2, SPEC 2.6: renewing the network key. Generated by vectors/renewal.py, an independent model.",
                "Bytes as hex, times in ms since 1970. renewal-pq.json holds renewals signed by roots of profile pq."],
    "keyIds": [{"appKey": k, "id": key_id(k).hex()} for k in ("chat", "start", "zürich", "a" * 256)],
    "marks": [{"id": i.hex(), "who": who(i).hex()} for i in (ANNA, PHONE.id)],
    "renewals": renewals, "rings": rings, "orders": orders, "todos": todos,
}
with open(sys.argv[1], "w", encoding="utf-8", newline="\n") as f:
    json.dump(out, f, ensure_ascii=False, indent=1)
    f.write("\n")
print(len(renewals), "renewals,", len(rings), "rings with", sum(len(x["steps"]) for x in rings), "steps,", len(orders), "sets in every order,", len(todos), "renewals.todo,", sum(s.get("missing", False) for x in rings for s in x["steps"]), "times an exclusion is missing")
