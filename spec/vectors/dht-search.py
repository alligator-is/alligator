"""Independent model of the search in the DHT, the times of publishing and dht.cache (SPEC 2.4,
PLANUNG 69: DB11, DH13, DH14, DH16, DH17, DX1, DX2), separate from Go, TS and Rust. Generates
vectors/dht-search.json: python vectors/dht-search.py vectors/dht-search.json"""
import collections, functools, ipaddress, json, random, sys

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
        return self.nearest("failed", "slow")

    def nearest(self, *without):
        return sorted((i for i in self.known if self.state.get(i) not in without), key=lambda i: i ^ self.target)[:WIDTH]

    def slow(self):
        return {i for i, s in self.state.items() if s == "slow"}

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
        # a slow server keeps nobody from asking others, but the end waits for it if it is among the nearest
        if all(self.state.get(i) == "answered" for i in self.front()) and not self.slow() & set(self.nearest("failed")):
            return True
        return self.count == MAX_REQUESTS and not self.open() and not self.slow()

    def found(self):
        return sorted((i for i, s in self.state.items() if s == "answered"), key=lambda i: i ^ self.target)[:WIDTH]


def play(name, target, me, start, script):
    """`script(search, open)` returns ("answered", id, named), ("failed", id), ("slow", id) or None (end)."""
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
            if s.state.get(e[1]) in ("asked", "slow"):
                s.state[e[1]] = "answered"
                s.learn(e[2])
            note("answered", id=hx(e[1]), named=[hx(i) for i in e[2]])
        elif e[0] == "slow":
            if s.state.get(e[1]) == "asked":
                s.state[e[1]] = "slow"
            note("slow", id=hx(e[1]))
        else:
            if s.state.get(e[1]) in ("asked", "slow"):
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


def slow_searches():
    """A server that takes long gives its place to the next one; its answer still counts."""
    out = []
    t, me = 0x12345678, 0x9ABCDEF0
    ghosts = [t ^ (i + 1) for i in range(8)]
    good = [t ^ (0x100 * (i + 1)) for i in range(12)]

    def silent(s, o):  # nobody at the 8 nearest IDs: slow first, failed much later
        if s.done():
            return None
        wait = [i for i in o if i in ghosts]
        if wait:
            return ("slow", wait[0])
        if o:
            return ("answered", o[0], good[:8])
        return ("failed", min(s.slow()))

    out.append(play("nobody at the 8 nearest IDs", t, me, ghosts + good[4:6], silent))
    late = iter([("slow", t ^ 1), ("answered", t ^ 2, []), ("answered", t ^ 1, [t ^ 3]), ("slow", t ^ 1), ("slow", t ^ 3), ("failed", t ^ 3), ("slow", t ^ 9)])
    out.append(play("the answer of a slow server counts", t, me, [t ^ 1, t ^ 2], lambda s, o: next(late, None)))
    far = t ^ 0xF0000000
    first = iter([("slow", far)])
    out.append(play("the end does not wait for a slow server that is far away", t, me, [far, t ^ 0x0F000000], lambda s, o: next(first, None) or (None if s.done() else ("answered", o[0], [t ^ (k + 1) for k in range(8)]))))
    step = iter(range(10_000))
    endless = lambda s, o: ("slow", o[0]) if o and len(s.slow()) < 5 else ("answered", o[-1], [t ^ (0xFFFFFF00 - 8 * k - j) for k in [next(step)] for j in range(8)]) if o else ("failed", min(s.slow())) if s.slow() else None
    out.append(play("no request left, slow ones are open", t, me, [t ^ (0xFFFFFFFF - i) for i in range(8)], endless))
    own = random.Random(20261226)
    for n, dead in [(30, 0.3), (300, 0.3), (1000, 0.5)]:
        ids = [own.getrandbits(32) for _ in range(n)]
        gone = {i for i in ids if own.random() < dead}

        def script(s, open_, ids=ids, gone=gone, n=n):
            if s.done():
                return None
            i = own.choice(open_ + sorted(s.slow()))
            if s.state[i] == "asked" and (i in gone or own.random() < 0.2):
                return ("slow", i)
            if i in gone:
                return ("failed", i)
            view = set(own.sample(ids, min(40, n))) | set(sorted(ids, key=lambda j: j ^ i)[:9])
            return ("answered", i, sorted(view - {i}, key=lambda j: j ^ s.target)[:8])

        out.append(play(f"{n} nodes, {int(dead * 100)} % dead, some slow", own.getrandbits(32), ids[0], own.sample(ids[1:], 4), script))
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


# --- separate paths: one map for all of them says which path has asked a server at an address --------
#
# A server is (ID, address). The address is a UDP port here; as text "<id>" with port 4100, else
# "<id>@<port>".

PORT = 4100


def at(i, port=PORT):
    return (i, port)


def text(n):
    return hx(n[0]) + (f"@{n[1]}" if n[1] != PORT else "")


class Paths:
    def __init__(self, target, me, start, n):
        self.target, self.me, self.n = target, me, n
        self.owner, self.state = {}, {}  # (ID, address) -> path that has asked it, and how that went
        self.known = [{} for _ in range(n)]  # per path: ID -> the address it heard first
        first = {}
        for i, a in start:
            if i != me:
                first.setdefault(i, a)
        for k, i in enumerate(sorted(first, key=lambda i: i ^ target)):
            self.known[k % n][i] = first[i]

    def proven(self, i):
        return any(s == "answered" for (j, _), s in self.state.items() if j == i)

    def hear(self, p, nodes):
        for i, a in nodes:
            if i != self.me and i not in self.known[p] and not self.proven(i) and (i, a) not in self.owner:
                self.known[p][i] = a

    def front(self, p):
        return self.eight(self.alive(p, "failed", "slow"))

    def alive(self, p, *without):
        return [n for n in self.known[p].items() if self.state.get(n) not in without]

    def eight(self, servers):
        return sorted(servers, key=lambda n: n[0] ^ self.target)[:WIDTH]

    def slow(self, p=None):
        return {n for n, s in self.state.items() if s == "slow" and p in (None, self.owner[n])}

    def open(self, p=None):
        return [n for n, s in self.state.items() if s == "asked" and p in (None, self.owner[n])]

    def left(self, p):
        return MAX_REQUESTS // self.n - sum(q == p for q in self.owner.values())

    def next(self):
        out, idle, p = [], 0, 0
        while idle < self.n:  # until each path in turn has nobody to ask
            new = [n for n in self.front(p) if n not in self.owner]
            if new and len(self.open(p)) < ALPHA and self.left(p) > 0:
                self.owner[new[0]], self.state[new[0]] = p, "asked"
                for q in range(self.n):  # the others forget it at this address
                    if q != p and self.known[q].get(new[0][0]) == new[0][1]:
                        del self.known[q][new[0][0]]
                out.append(new[0])
                idle = 0
            else:
                idle += 1
            p = (p + 1) % self.n
        return out

    def done(self):
        def over(p):
            if self.left(p) == 0 and not self.open(p) and not self.slow(p):
                return True
            return all(self.state.get(n) == "answered" for n in self.front(p)) and not self.slow(p) & set(self.eight(self.alive(p, "failed")))

        return all(over(p) for p in range(self.n))

    def answered(self, n, named):
        if self.state.get(n) not in ("asked", "slow"):
            return
        if self.proven(n[0]):  # has answered another path from another address
            self.state[n] = "failed"
            return
        self.state[n] = "answered"
        for q in range(self.n):
            a = self.known[q].get(n[0])
            if q != self.owner[n] and a is not None and (n[0], a) not in self.owner:
                del self.known[q][n[0]]
        self.hear(self.owner[n], named)

    def failed(self, n):
        if self.state.get(n) in ("asked", "slow"):
            self.state[n] = "failed"

    def late(self, n):
        if self.state.get(n) == "asked":
            self.state[n] = "slow"

    def found(self):
        near = lambda n: n[0] ^ self.target
        best = [sorted((n for n, s in self.state.items() if s == "answered" and self.owner[n] == p), key=near)[:WIDTH] for p in range(self.n)]
        return sorted(sum(best, []), key=near)


def play_paths(name, target, me, start, n, script):
    """`script(search, open)` as in play."""
    s, steps = Paths(target, me, start, n), []

    def note(event, **more):
        ask = s.next()
        steps.append({"event": event, **more, "ask": [text(i) for i in ask], "done": s.done()})

    note("start")
    while (e := script(s, s.open())) is not None:
        if e[0] == "answered":
            s.answered(e[1], e[2])
            note("answered", id=text(e[1]), named=[text(i) for i in e[2]])
        elif e[0] == "slow":
            s.late(e[1])
            note("slow", id=text(e[1]))
        else:
            s.failed(e[1])
            note("failed", id=text(e[1]))
    return {"name": name, "target": hx(target), "self": hx(me), "paths": n, "start": [text(i) for i in start], "steps": steps, "found": [text(i) for i in s.found()]}


def path_searches():
    out = []
    t, me = 0x12345678, 0x9ABCDEF0
    ends = lambda script: lambda s, o: None if s.done() else script(s, o)
    near = lambda n: at(t ^ n)
    dist = lambda n: n[0] ^ t
    out.append(play_paths("nobody known", t, me, [], 3, lambda s, o: None))
    out.append(play_paths("fewer contacts than paths", t, me, [near(5), at(me), near(5), near(9)], 4, ends(lambda s, o: ("answered", o[0], [at(me), near(9), near(17)]))))
    out.append(play_paths("contacts in turn, the nearest first", t, me, [near(i + 1) for i in range(20)], 3, ends(lambda s, o: ("answered", o[0], []))))
    # both name the same servers: whoever asks first has them alone, the other goes on behind them
    out.append(play_paths("two paths hear of the same servers", t, me, [near(0xF0), near(0xF1)], 2, ends(lambda s, o: ("answered", o[0], [near(i + 1) for i in range(8)] if dist(o[0]) >= 0xF0 else []))))
    out.append(play_paths("a failed server stays with its path", t, me, [near(0xF0), near(0xF1)], 2, ends(lambda s, o: ("answered", o[0], [near(i + 1) for i in range(4)]) if dist(o[0]) >= 0xF0 else ("failed", o[0]))))
    # attackers on one path name only each other, all nearer than anyone else
    evil = [near(i + 1) for i in range(40)]
    good = [near(0x01000000 * (i + 1)) for i in range(30)]
    liar = lambda s, n: ("answered", n, evil[:8] if n in evil else sorted(good, key=lambda m: m[0] ^ n[0])[1:9])
    for n in (1, 3):
        out.append(play_paths(f"attackers near the target, {n} path{'s' * (n > 1)}", t, me, [evil[20]] + good[12:14], n, ends(lambda s, o: liar(s, next((i for i in o if i in evil), o[0])))))
    # an attacker names honest servers at wrong addresses: the other paths still ask the right ones
    wrong = [at(i, 9) for i, _ in good[:8]]
    spoil = lambda s, n: ("failed", n) if n[1] == 9 else ("answered", n, wrong if n == evil[0] else good[:8])
    first = lambda s, o: next((n for n in o if n == evil[0]), next((n for n in o if n[1] == 9), o[0]))
    for n in (2, 3):
        out.append(play_paths(f"wrong addresses for honest servers, {n} paths", t, me, [evil[0]] + good[12:14], n, ends(lambda s, o: spoil(s, first(s, o)))))
    # a server with two addresses belongs to the path it answers first
    two = [at(t ^ 1, 4), at(t ^ 1, 6)]
    twice = lambda last: lambda s, o: ("answered", o[0], [two[o[0] == near(0xF1)]]) if dist(o[0]) >= 0xF0 else ("answered", o[-1 if last else 0], [near(2), near(3)])
    out.append(play_paths("a server with two addresses, the first answers first", t, me, [near(0xF0), near(0xF1)], 2, ends(twice(False))))
    out.append(play_paths("a server with two addresses, the second answers first", t, me, [near(0xF0), near(0xF1)], 2, ends(twice(True))))
    steps = iter([("answered", near(0xF0), [two[0]] + [near(i) for i in range(2, 10)]), ("answered", near(0xF1), [near(i) for i in range(10, 13)]), ("answered", two[0], []), ("answered", near(10), [two[1], two[0], near(1)])])
    out.append(play_paths("a server that has answered is news for nobody", t, me, [near(0xF0), near(0xF1)], 2, lambda s, o: next(steps, None)))
    # each answer names nearer ones without end: each path stops at its share, the others go on
    for n in (2, 3, 4):
        step = iter(range(10_000))
        lead = [near(0xFFFFFFFF)] + [near(0x01000000 * (i + 1)) for i in range(n - 1)]
        endless = lambda s, o, step=step: ("answered", o[0], [near(0xFFFFFF00 - 8 * k - j) for k in [next(step)] for j in range(8)] if dist(o[0]) >= 0x80000000 else [])
        out.append(play_paths(f"always nearer ones on one of {n} paths", t, me, lead, n, ends(endless)))
    # answers that were not asked for, come twice or from elsewhere change nothing
    odd = iter([("answered", at(0xDEADBEEF), [at(t)]), ("answered", at(t ^ 1, 9), [near(5)]), ("failed", at(t ^ 1, 9)), ("answered", near(1), [near(2)]), ("answered", near(1), [near(4)]), ("failed", near(1)), ("failed", near(3)), ("answered", near(3), [at(t)]), ("answered", near(2), [near(3)])])
    out.append(play_paths("answers that nobody waits for", t, me, [near(1), near(3)], 2, lambda s, o: next(odd, None)))
    for size, dead, n in [(5, 0, 3), (30, 0, 2), (30, 0.2, 3), (300, 0, 3), (300, 0.3, 4), (1000, 0.1, 3)]:
        ids, script = network(size, dead)

        def with_address(s, o, script=script):
            e = script(s, [i for i, _ in o])
            return e and (e[0], at(e[1]), *[[at(i) for i in named] for named in e[2:]])

        out.append(play_paths(f"{size} nodes, {int(dead * 100)} % dead, {n} paths", rnd.getrandbits(32), ids[0], [at(i) for i in rnd.sample(ids[1:], min(20, size - 1))], n, with_address))
    return out


# --- at most `limit` servers of one subnet, as long as there are others --------------------------------
#
# A server is (ID, IP text), as text "<id> <ip>".

@functools.cache
def subnet(ip):
    """/24 or /48 of a public address; None: no limit."""
    a = ipaddress.ip_address(ip)
    if ip.startswith(("10.", "127.", "fd")):
        return None
    return ipaddress.ip_network((a, 24 if a.version == 4 else 48), strict=False)


class Spread(Paths):
    def __init__(self, target, me, start, n, limit):
        super().__init__(target, me, start, n)
        self.limit = limit

    def net(self, n):
        return subnet(n[1]) if self.limit else None

    def eight(self, servers):
        """The nearest 8, but whoever has `limit` nearer ones in its subnet stands behind all who have not."""
        nets = collections.defaultdict(list)
        for n in servers:
            nets[self.net(n) or n].append(n[0] ^ self.target)
        bound = {k: sorted(v)[self.limit - 1 : self.limit] for k, v in nets.items()}  # the last one in front, if there are so many

        def late(n):
            last = bound[self.net(n) or n]
            return self.net(n) is not None and bool(last) and n[0] ^ self.target > last[0]

        return sorted(servers, key=lambda n: (late(n), n[0] ^ self.target))[:WIDTH]

    def front(self, p):
        servers = self.eight(self.alive(p, "failed", "slow"))
        # the order in which they are asked: whose subnet was asked least on this path, then the nearest
        asked = collections.Counter(self.net(m) for m, q in self.owner.items() if q == p)
        times = lambda n: asked[self.net(n)] if self.net(n) else 0
        return sorted(servers, key=lambda n: (times(n), n[0] ^ self.target))

    def found(self):
        mine = lambda p: [n for n, s in self.state.items() if s == "answered" and self.owner[n] == p]
        return sorted(sum((self.eight(mine(p)) for p in range(self.n)), []), key=lambda n: n[0] ^ self.target)


def play_spread(name, target, me, start, n, limit, script):
    s, steps = Spread(target, me, start, n, limit), []
    show = lambda x: f"{hx(x[0])} {x[1]}"

    def note(event, **more):
        ask = s.next()
        steps.append({"event": event, **more, "ask": [show(i) for i in ask], "done": s.done()})

    note("start")
    while not s.done():
        e = script(s, s.open())
        if e[0] == "answered":
            s.answered(e[1], e[2])
            note("answered", id=show(e[1]), named=[show(i) for i in e[2]])
        elif e[0] == "slow":
            s.late(e[1])
            note("slow", id=show(e[1]))
        else:
            s.failed(e[1])
            note("failed", id=show(e[1]))
    return {"name": name, "target": hx(target), "self": hx(me), "paths": n, "perSubnet": limit, "start": [show(i) for i in start], "steps": steps, "found": [show(i) for i in s.found()]}


def slow_paths():
    """Slow servers on separate paths: each path waits for its own ones only."""
    own = random.Random(20261227)
    out = []
    for size, dead, n in [(30, 0.3, 2), (300, 0.3, 3), (300, 0.6, 4)]:
        ids = [own.getrandbits(32) for _ in range(size)]
        gone = {i for i in ids if own.random() < dead}

        def script(s, o, ids=ids, gone=gone, size=size):
            if s.done():
                return None
            m = own.choice(o + sorted(s.slow()))
            if s.state[m] == "asked" and (m[0] in gone or own.random() < 0.2):
                return ("slow", m)
            if m[0] in gone:
                return ("failed", m)
            view = set(own.sample(ids, min(40, size))) | set(sorted(ids, key=lambda j: j ^ m[0])[:9])
            return ("answered", m, [at(i) for i in sorted(view - {m[0]}, key=lambda j: j ^ s.target)[:8]])

        out.append(play_paths(f"{size} nodes, {int(dead * 100)} % dead, some slow, {n} paths", own.getrandbits(32), ids[0], [at(i) for i in own.sample(ids[1:], 20)], n, script))
    return out


def slow_spread():
    """Servers of one /24 that do not exist: slow first, the others are asked meanwhile."""
    t, me = 0x12345678, 0x9ABCDEF0
    evil = [(t ^ (i + 1), f"198.51.100.{101 + i}") for i in range(8)]
    wide = [(t ^ (0x01000000 * (i + 1)), f"198.18.{i}.1") for i in range(12)]

    def script(s, o):
        ghosts = [n for n in o if n in evil]
        if ghosts:
            return ("slow", ghosts[0])
        return ("answered", o[0], (evil[:2] + wide)[:8]) if o else ("failed", min(s.slow()))

    return [play_spread("servers from one /24 that do not exist, slow first", t, me, evil[:3] + wide[6:8], n, 2, script) for n in (1, 2)]


def spread_searches():
    rnd = random.Random(20261224)
    out = []
    t, me = 0x12345678, 0x9ABCDEF0
    by = lambda l: sorted(l, key=lambda n: n[0] ^ t)
    evil = [(t ^ (i + 1), f"198.51.100.{101 + i}") for i in range(30)]

    def fight(good, evil=evil, dead=()):
        """Attackers name only each other, the others whom they know: at most 2 attackers, and their neighbours."""
        def script(s, o):
            n = next((x for x in o if x in evil), o[0])  # the attackers answer first
            if n in dead:
                return ("failed", n)
            if n in evil:
                return ("answered", n, by([x for x in evil if x != n])[:8])
            return ("answered", n, by(evil[:2] + sorted(good, key=lambda x: x[0] ^ n[0])[1:12])[:8])
        return script

    wide = [(t ^ (0x01000000 * (i + 1)), f"198.18.{i}.1") for i in range(30)]
    three = [(rnd.getrandbits(32), f"{net}.{11 + i}") for i in range(7) for net in ("192.0.2", "198.51.100", "203.0.113")]
    start = [evil[20]] + wide[12:15]
    for limit in (0, 1, 2):
        out.append(play_spread(f"30 attackers from one /24, {limit or 'no limit'} per subnet", t, me, start, 1, limit, fight(wide)))
    out.append(play_spread("30 attackers from one /24 on three paths", t, me, start, 3, 2, fight(wide)))
    out.append(play_spread("30 attackers among 21 servers in three /24", t, me, evil[:2] + three[3:9], 1, 2, fight(three)))
    # the same attackers in four /24 have a right to all 8 places
    four = [(i, f"198.18.{200 + k % 4}.{k}") for k, (i, _) in enumerate(evil)]
    out.append(play_spread("30 attackers from four /24", t, me, four[:2] + wide[12:15], 1, 2, fight(wide, four)))
    # without anybody else a single subnet has all places, as in a small network
    one = [(i, f"203.0.113.{k + 1}") for k, (i, _) in enumerate(three)]
    out.append(play_spread("a network in one /24", t, me, one[:3], 1, 2, lambda s, o: ("answered", o[0], by(one)[:8])))
    # private addresses count for themselves
    out.append(play_spread("attackers with private addresses", t, me, [(evil[20][0], "10.1.1.20")] + start[1:], 1, 2, fight(wide, [(i, f"10.1.1.{k}") for k, (i, _) in enumerate(evil)])))
    six = [(i, f"2001:db8:7:{k + 1:x}::1") for k, (i, _) in enumerate(evil)]
    out.append(play_spread("attackers from one /48", t, me, six[:1] + start[1:], 1, 2, fight(wide, six)))
    # attackers that name nearer ones without end: the others are asked nevertheless
    lead = [(t ^ 0x00FFFFFF, "198.51.100.1")]
    count = iter(range(10_000))
    nearer = lambda s, n: [(t ^ (0x00FFFF00 - 8 * k - j), f"198.51.100.{j + 2}") for k in [next(count)] for j in range(8)]
    endless = lambda s, o: next((("answered", n, nearer(s, n)) for n in o if n[1].startswith("198.51.100.")), None) or ("answered", o[0], by(wide)[:8])
    turn = iter(range(10_000))
    mixed = lambda s, o: endless(s, o) if next(turn) % 4 else ("answered", o[-1], by(wide)[:8] if o[-1][1].startswith("198.18.") else nearer(s, o[-1]))
    out.append(play_spread("always nearer ones from one /24", t, me, lead + wide[20:23], 1, 2, mixed))
    # the servers they name do not exist
    ghosts = lambda s, o: ("answered", o[0], evil[:8]) if o[0] in lead else ("failed", o[0]) if o[0] in evil else ("answered", o[0], by(wide)[:8])
    out.append(play_spread("servers from one /24 that do not exist", t, me, lead + wide[20:23], 1, 2, ghosts))
    for size, nets, dead, n, limit in [(30, 6, 0.0, 1, 2), (300, 40, 0.2, 1, 2), (300, 40, 0.0, 3, 1), (1000, 90, 0.1, 2, 3)]:
        ids = [(rnd.getrandbits(32), f"198.18.{rnd.randrange(nets)}.{rnd.randrange(1, 255)}") for _ in range(size)]
        gone = {n for n in ids if rnd.random() < dead}

        def script(s, o, ids=ids, gone=gone, size=size):
            n = rnd.choice(o)
            if n in gone:
                return ("failed", n)
            view = set(rnd.sample(ids, min(40, size))) | set(sorted(ids, key=lambda m: m[0] ^ n[0])[:9])
            return ("answered", n, sorted(view - {n}, key=lambda m: m[0] ^ s.target)[:8])

        out.append(play_spread(f"{size} nodes in {nets} subnets, {int(dead * 100)} % dead, {n} path{'s' * (n > 1)}, {limit} per subnet", rnd.getrandbits(32), ids[0][0], rnd.sample(ids[1:], 20), n, limit, script))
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
        "Alligator v2, search in the DHT, times of publishing and dht.cache (SPEC 2.4; PLANUNG 69: DB11, DH13, DH14, DH16, DH17). The expectations come from an independent model (dht-search.py) outside the three implementations.",
        "searches: IDs are hex. The search starts with the contacts in start; after each event (start; answered: the server id has named others; slow: it has not answered for a while and gives its place to the next one; failed: it has not answered) ask holds whom to ask now, in this order, and done whether the search is over. found: the result after the last event.",
        "buckets: [own ID, bucket, random bytes, target].",
        "schedules: each case starts empty. due: the day whose entry has to go out now or null, with a random number in [0, 1); done: the entry of day went out, ok = a server took it; changed: new addresses. days: the state after it, [day, due, failures in a row, out]. Times are Unix time in ms.",
        "searchDays: [time, days under whose keys a search looks].",
        "pathSearches: like searches, with separate paths. ask names one server per path in turn; found holds the 8 nearest of each path, nearest first. A server is its ID with UDP port 4100, or <id>@<port>.",
        "subnetSearches: like pathSearches, but a server is <id> <ip> with UDP port 4100. Of one public /24 (IPv4) or /48 (IPv6) only the perSubnet nearest are among the 8 as long as there are others (0: no limit); among those not asked yet the one comes first whose subnet this path has asked least often, then the nearest.",
        "startRetries: [attempts in a row without a start contact, waiting time in ms].",
        "caches: table and before (contacts [peer ID, ip, port, time of the last answer]) at the time now give merged; file is its form in dht.cache. badCaches: files that must be rejected.",
    ],
    "searches": searches() + slow_searches(),
    "buckets": buckets(),
    "schedules": plans(),
    "searchDays": days(),
    "caches": caches(),
    "badCaches": bad_files(),
    "pathSearches": path_searches() + slow_paths(),
    "subnetSearches": spread_searches() + slow_spread(),
    "startRetries": [[n, min(5000 * 2 ** (n - 1), 10 * MIN)] for n in (1, 2, 3, 4, 5, 6, 7, 8, 9, 100)],
}
with open(sys.argv[1], "w", encoding="utf8", newline="\n") as f:
    json.dump(out, f, indent=1, ensure_ascii=False)
    f.write("\n")
print({k: len(v) for k, v in out.items() if k != "comment"})
