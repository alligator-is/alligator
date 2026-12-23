"""Independent model of the search in the DHT, the times of publishing and dht.cache (SPEC 2.4,
PLANUNG 69: DH13, DH16, DH17, DB11), separate from Go, TS and Rust. Generates
vectors/dht-search.json: python vectors/dht-search.py vectors/dht-search.json"""
import json, random, sys

ALPHA, WIDTH, MAX_REQUESTS = 3, 8, 100
MIN, HOUR, DAY = 60_000, 3_600_000, 86_400_000
T0 = 20_834 * DAY  # a midnight (UTC)
rnd = random.Random(20260404)
hx = lambda n: f"{n:08x}"


# --- search: IDs of 4 bytes; everything follows from three sets --------------------------------

class Search:
    def __init__(self, target, me, start):
        self.target, self.me = target, me
        self.known, self.state, self.count = set(), {}, 0
        self.learn(start)

    def learn(self, ids):
        self.known |= {i for i in ids if i != self.me}

    def front(self):
        alive = [i for i in self.known if self.state.get(i) != "failed"]
        return sorted(alive, key=lambda i: i ^ self.target)[:WIDTH]

    def open(self):
        return [i for i, s in self.state.items() if s == "asked"]

    def next(self):
        out = []
        for i in self.front():
            if i not in self.state and len(self.open()) < ALPHA and self.count < MAX_REQUESTS:
                self.state[i] = "asked"
                self.count += 1
                out.append(i)
        return out

    def done(self):
        if all(self.state.get(i) == "answered" for i in self.front()):
            return True
        return self.count == MAX_REQUESTS and not self.open()

    def found(self):
        return sorted((i for i, s in self.state.items() if s == "answered"), key=lambda i: i ^ self.target)[:WIDTH]


def play(name, target, me, start, script):
    """`script(search, open)` returns ("answered", id, named) or ("failed", id) or None (end)."""
    s = Search(target, me, start)
    steps = []

    def note(event, **more):
        ask = s.next()
        steps.append({"event": event, **more, "ask": [hx(i) for i in ask], "done": s.done()})

    note("start")
    while True:
        e = script(s, s.open())
        if e is None:
            break
        if e[0] == "answered":
            if s.state.get(e[1]) == "asked":
                s.state[e[1]] = "answered"
                s.learn(e[2])
            note("answered", id=hx(e[1]), named=[hx(i) for i in e[2]])
        else:
            if s.state.get(e[1]) == "asked":
                s.state[e[1]] = "failed"
            note("failed", id=hx(e[1]))
    return {"name": name, "target": hx(target), "self": hx(me), "start": [hx(i) for i in start], "steps": steps, "found": [hx(i) for i in s.found()]}


def network(n, dead=0.0):
    ids = [rnd.getrandbits(32) for _ in range(n)]
    gone = {i for i in ids if rnd.random() < dead}

    def script(s, open_):
        if s.done():
            return None
        i = rnd.choice(open_)
        if i in gone:
            return ("failed", i)
        # a server knows 40 random nodes and its own neighbours
        view = set(rnd.sample(ids, min(40, n))) | set(sorted(ids, key=lambda j: j ^ i)[:9])
        return ("answered", i, sorted(view - {i}, key=lambda j: j ^ s.target)[:8])

    return ids, script


def searches():
    out = []
    t, me = 0x12345678, 0x9ABCDEF0
    out.append(play("nobody known", t, me, [], lambda s, o: None))
    out.append(play("start contacts twice and the node itself", t, me, [t ^ 5, me, t ^ 5, t ^ 9], lambda s, o: ("answered", o[0], [me, t ^ 9]) if o else None))
    out.append(play("nobody answers", t, me, [t ^ (1 << i) for i in range(12)], lambda s, o: ("failed", o[0]) if o else None))
    # the nearest of 20 fail, those behind move up
    out.append(play("dead neighbours", t, me, [t ^ (i + 1) for i in range(20)], lambda s, o: None if s.done() else (("failed", o[-1]) if (o[-1] ^ t) <= 10 else ("answered", o[-1], []))))
    # answers that were not asked for, or come twice, change nothing
    odd = iter([("answered", 0xDEADBEEF, [t]), ("failed", t ^ 1), ("answered", t ^ 1, [t ^ 2]), ("answered", t ^ 3, [t ^ 1, t ^ 2]), ("failed", t ^ 3), ("answered", t ^ 3, [t]), ("answered", t ^ 2, [])])
    out.append(play("answers that nobody waits for", t, me, [t ^ 1, t ^ 3], lambda s, o: next(odd, None)))
    # the end does not wait for a request that is no longer among the nearest
    slow = t ^ 0xF0000000

    def overtaken(s, o):
        if s.done():
            return None
        i = next(x for x in o if x != slow)
        return ("answered", i, [t ^ (k + 1) for k in range(8)])

    out.append(play("open request out of play", t, me, [slow, t ^ 0x0F000000], overtaken))
    # each answer names nearer ones: the end comes after 100 requests
    step = iter(range(10_000))
    out.append(play("always nearer ones", t, me, [t ^ 0xFFFFFFFF], lambda s, o: ("answered", o[0], [t ^ (0xFFFFFF00 - 8 * k - j) for k in [next(step)] for j in range(8)]) if o else None))
    for n, dead in [(5, 0), (30, 0), (300, 0.0), (300, 0.3), (1000, 0.1)]:
        ids, script = network(n, dead)
        me = ids[0]
        out.append(play(f"{n} nodes, {int(dead * 100)} % dead", rnd.getrandbits(32), me, rnd.sample(ids[1:], min(4, n - 1)), script))
    return out


def buckets():
    out = []
    for size in (4, 32):
        for bucket in [0, 1, 6, 7, 8, 9, 15, 16, 31] + ([100, 255] if size == 32 else []):
            me, r = rnd.getrandbits(size * 8), rnd.getrandbits(size * 8)
            bits = size * 8
            keep = me >> (bits - bucket) if bucket else 0
            flip = 1 - (me >> (bits - bucket - 1) & 1)
            rest = r & ((1 << (bits - bucket - 1)) - 1)
            target = (((keep << 1) | flip) << (bits - bucket - 1)) | rest
            out.append([me.to_bytes(size).hex(), bucket, r.to_bytes(size).hex(), target.to_bytes(size).hex()])
    return out


# --- publishing: per day the time of the next entry ----------------------------------------------

class Plan:
    def __init__(self):
        self.days = {}  # day -> [due, fails, out]

    def due(self, now, r):
        today, rest = now // DAY, DAY - now % DAY
        wanted = {today: now}
        if rest <= HOUR:
            wanted[today + 1] = now + int(r * rest)
        self.days = {d: self.days.get(d, [t, 0, False]) for d, t in wanted.items()}
        ready = [d for d, e in self.days.items() if not now < e[0] <= now + HOUR]
        return min(ready, default=None)

    def went(self, day, now, ok):
        if day in self.days:
            e = self.days[day]
            fails = 0 if ok else e[1] + 1
            self.days[day] = [now + (45 * MIN if ok else [1, 2, 4, 8, 10][min(fails, 5) - 1] * MIN), fails, e[2] or ok]

    def changed(self, now, r):
        today = now // DAY
        if today in self.days:
            self.days[today] = [now, 0, self.days[today][2]]
        if self.days.get(today + 1, [0, 0, False])[2]:
            self.days[today + 1] = [now + int(r * (DAY - now % DAY)), 0, True]

    def rows(self):
        return [[d, *e] for d, e in sorted(self.days.items())]


def plan(name, events):
    p, steps = Plan(), []
    for e in events:
        now = T0 + e[1]
        if e[0] == "due":
            steps.append({"event": "due", "now": now, "random": e[2], "day": p.due(now, e[2])})
        elif e[0] == "done":
            p.went(T0 // DAY + e[2], now, e[3])
            steps.append({"event": "done", "now": now, "day": T0 // DAY + e[2], "ok": e[3]})
        else:
            p.changed(now, e[2])
            steps.append({"event": "changed", "now": now, "random": e[2]})
        steps[-1]["days"] = p.rows()
    return {"name": name, "steps": steps}


def plans():
    H = HOUR
    return [
        plan("one day", [("due", 10 * H, 0.5), ("done", 10 * H, 0, True), ("due", 10 * H + 45 * MIN - 1, 0.5), ("due", 10 * H + 45 * MIN, 0.5), ("done", 10 * H + 46 * MIN, 0, True), ("due", 11 * H, 0)]),
        plan("nobody takes it", [("due", 0, 0)] + [x for i in range(7) for x in (("done", i * MIN, 0, False), ("due", i * MIN + 30_000, 0))] + [("done", 40 * MIN, 0, True), ("done", 85 * MIN, 0, False)]),
        plan("new addresses", [("changed", 5 * H, 0.5), ("due", 5 * H, 0.5), ("done", 5 * H, 0, False), ("changed", 5 * H + 1, 0.9), ("due", 5 * H + 1, 0), ("done", 5 * H + 1, 0, True)]),
        plan("over midnight", [
            ("due", 22 * H + 20 * MIN, 0.1), ("done", 22 * H + 20 * MIN, 0, True),
            ("due", 23 * H - 1, 0.25), ("due", 23 * H, 0.25),
            ("due", 23 * H + 5 * MIN, 0.99), ("done", 23 * H + 5 * MIN, 0, True),
            ("due", 23 * H + 15 * MIN - 1, 0), ("due", 23 * H + 15 * MIN, 0), ("done", 23 * H + 15 * MIN, 1, True),
            ("changed", 23 * H + 30 * MIN, 0.5), ("due", 23 * H + 30 * MIN, 0), ("done", 23 * H + 30 * MIN, 0, True), ("due", 23 * H + 45 * MIN, 0), ("done", 23 * H + 45 * MIN, 1, True),
            ("due", 24 * H - 1, 0), ("due", 24 * H, 0), ("due", 24 * H + 30 * MIN, 0), ("done", 24 * H + 30 * MIN, 1, True), ("done", 24 * H + 30 * MIN, 0, True)]),
        plan("started just before midnight", [("due", 24 * H - 2000, 0.999), ("done", 24 * H - 2000, 0, True), ("due", 24 * H - 1000, 0.5), ("due", 24 * H, 0.5)]),
        plan("new addresses before tomorrow is out", [("due", 23 * H, 0.5), ("done", 23 * H, 0, True), ("changed", 23 * H + MIN, 0.9), ("due", 23 * H + MIN, 0.9)]),
        plan("clock set back", [("due", 12 * H, 0), ("done", 12 * H, 0, True), ("due", 12 * H - 15 * MIN, 0), ("due", 12 * H - 15 * MIN - 1, 0), ("done", 11 * H, 0, True), ("due", -5 * H, 0)]),
        plan("clock set ahead by days", [("due", 12 * H, 0), ("done", 12 * H, 0, True), ("due", 90 * H, 0)]),
    ]


def days():
    return [[T0 + d, [T0 // DAY + x for x in ([0, -1] if d < HOUR else [0])]] for d in (0, 1, HOUR - 1, HOUR, 12 * HOUR, DAY - 1)]


# --- dht.cache -------------------------------------------------------------------------------------

def cbor(v):
    def head(major, n):
        for size, info in ((0, None), (1, 24), (2, 25), (4, 26), (8, 27)):
            if size == 0 and n < 24:
                return bytes([major << 5 | n])
            if size and n < 1 << (8 * size):
                return bytes([major << 5 | info]) + n.to_bytes(size)
    if isinstance(v, int):
        return head(0, v)
    if isinstance(v, bytes):
        return head(2, len(v)) + v
    return head(4, len(v)) + b"".join(map(cbor, v))


# Ed25519 public keys: multiples of the base point, computed here so that they are valid
P = 2**255 - 19
D = -121665 * pow(121666, -1, P) % P
BASE = (15112221349535400772501151409588531511454012693041857206046113283949847762202, 46316835694926478169428394003475163141307993866256225615783033603165251855960)


def add(a, b):
    k = D * a[0] * b[0] * a[1] * b[1]
    return ((a[0] * b[1] + b[0] * a[1]) * pow(1 + k, -1, P) % P, (a[1] * b[1] + a[0] * b[0]) * pow(1 - k, -1, P) % P)


def peers(n):
    p, out = BASE, []
    for _ in range(n):
        p = add(p, BASE)
        out.append(b"\xed\x01" + (p[1] | (p[0] & 1) << 255).to_bytes(32, "little"))
    return out


def caches():
    ids = peers(90)
    now = T0 + 9 * HOUR
    c = lambda i, ago, port=4100: [ids[i], bytes([203, 0, 113, i]) if i % 3 else bytes(15) + bytes([i]), port, now - ago]

    def merge(name, table, before):
        best = {}
        for rows, keep in ((table, DAY), (before, 7 * DAY)):
            for peer, ip, port, seen in rows:
                seen = min(seen, now)
                if now - seen <= keep and (peer not in best or best[peer][3] < seen):
                    best[peer] = [peer, ip, port, seen]
        rows = sorted(best.values(), key=lambda r: (-r[3], r[0]))[:64]
        text = lambda rs: [[r[0].hex(), r[1].hex(), r[2], r[3]] for r in rs]
        return {"name": name, "now": now, "table": text(table), "before": text(before), "merged": text(rows), "file": cbor(rows).hex()}

    return [
        merge("empty", [], []),
        merge("table alone, latest first", [c(1, 5000), c(2, 0), c(3, 9000), c(4, 5000)], []),
        merge("limits of a day and of a week", [c(1, DAY), c(2, DAY + 1)], [c(3, 7 * DAY), c(4, 7 * DAY + 1), c(5, DAY + 1)]),
        merge("in both: the later answer", [c(1, 100, 5000), c(2, DAY + 5, 5000), c(3, 700, 5000), c(4, 50, 5000)], [c(1, 200), c(2, DAY + 9), c(3, 600), c(4, 50)]),
        merge("ahead of the clock", [c(1, -HOUR)], [c(2, -30 * DAY), c(3, 0)]),
        merge("64 of 90", [c(i, i * 1000) for i in range(40)], [c(i, 20_500 + i) for i in range(30, 90)]),
    ]


def bad_files():
    peer, ip = peers(1)[0], bytes([203, 0, 113, 1])
    rows = [("no list", 5), ("contact too short", [[peer, ip, 1]]), ("contact too long", [[peer, ip, 1, 2, 3]]), ("ip of 5 bytes", [[peer, ip + b"\0", 1, 2]]),
            ("port 0", [[peer, ip, 0, 2]]), ("port too large", [[peer, ip, 65536, 2]]), ("time as bytes", [[peer, ip, 1, b""]]), ("peer ID cut", [[peer[:-1], ip, 1, 2]]), ("contact is a number", [7])]
    return [[n, cbor(v).hex()] for n, v in rows] + [["rest after the list", cbor([]).hex() + "00"], ["nothing", ""], ["length not shortest", "9800"]]


out = {
    "comment": [
        "Alligator v2, search in the DHT, times of publishing and dht.cache (SPEC 2.4; PLANUNG 69: DB11, DH13, DH16, DH17). The expectations come from an independent model (dht-search.py) outside the three implementations.",
        "searches: IDs are hex. The search starts with the contacts in start; after each event (start; answered: the server id has named others; failed: it has not answered) ask holds whom to ask now, in this order, and done whether the search is over. found: the result after the last event.",
        "buckets: [own ID, bucket, random bytes, target].",
        "schedules: each case starts empty. due: the day whose entry has to go out now or null, with a random number in [0, 1); done: the entry of day went out, ok = a server took it; changed: new addresses. days: the state after it, [day, due, failures in a row, out]. Times are Unix time in ms.",
        "searchDays: [time, days under whose keys a search looks].",
        "caches: table and before (contacts [peer ID, ip, port, time of the last answer]) at the time now give merged; file is its form in dht.cache. badCaches: files that must be rejected.",
    ],
    "searches": searches(),
    "buckets": buckets(),
    "schedules": plans(),
    "searchDays": days(),
    "caches": caches(),
    "badCaches": bad_files(),
}
with open(sys.argv[1], "w", encoding="utf8", newline="\n") as f:
    json.dump(out, f, indent=1, ensure_ascii=False)
    f.write("\n")
print({k: len(v) for k, v in out.items() if k != "comment"})
