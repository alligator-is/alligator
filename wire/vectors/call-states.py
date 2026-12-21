"""Eigenes Modell des Zustandsautomaten (SPEC Anhang E), unabhängig von Go, TS und Rust.
Erzeugt vectors/call-states.json: python vectors/call-states.py vectors/call-states.json"""
import json, sys

WINDOW, REFILL, MAXU = 16, 8, 2**53 - 1
ID = 5


def sendable(c):
    return (400 <= c <= 599 and c != 502) or c >= 1000


def received(c):
    return c if sendable(c) else 500


def new(role, kind):
    inp, outp = bool(kind & 1), bool(kind & 2)
    if role == "caller":
        return dict(role=role, kind=kind, state="open", out=WINDOW if inp else 0, inn=WINDOW if outp else 0, used=0)
    return dict(role=role, kind=kind, state="open", out=WINDOW if outp else 0, inn=WINDOW if inp else 0, used=0)


def step(s, ev, arg=None):
    s = dict(s)
    send, app, local = [], None, None
    inp, outp = bool(s["kind"] & 1), bool(s["kind"] & 2)
    st = s["state"]
    if s["role"] == "caller":
        active = st in ("open", "input_closed")
        if ev == "send_item":
            if st != "open" or not inp:
                local = "invalid"
            elif s["out"] == 0:
                local = "blocked"
            else:
                s["out"] -= 1
                send.append([2, ID, arg])
        elif ev == "send_done":
            if st != "open" or not inp:
                local = "invalid"
            else:
                s["state"] = "input_closed"
                send.append([3, ID])
        elif ev == "recv_item":
            if active:
                if not outp or s["inn"] == 0:
                    s["state"] = "aborting"
                    send.append([4, ID, 400])
                    app = ["error", 400]
                else:
                    s["inn"] -= 1
                    app = ["item", arg]
        elif ev == "recv_credit":
            if active and inp and st == "open":
                s["out"] = min(MAXU, s["out"] + arg)
        elif ev in ("recv_done", "recv_error"):
            if active:
                app = ["result", arg] if ev == "recv_done" else ["error", received(arg)]
            if st != "closed":
                s["state"] = "closed"
        elif ev == "cancel":
            if active:
                s["state"] = "aborting"
                send.append([4, ID, 499])
        elif ev == "consumed":
            if active and outp:
                s["used"] += 1
                if s["used"] == REFILL:
                    s["used"] = 0
                    s["inn"] = min(MAXU, s["inn"] + REFILL)
                    send.append([5, ID, REFILL])
        elif ev == "conn_lost":
            if active:
                app = ["error", 502]
            s["state"] = "closed"
        else:
            raise ValueError(ev)
    else:
        active = st in ("open", "input_closed")
        if ev == "recv_item":
            if active:
                if not inp or st == "input_closed" or s["inn"] == 0:
                    s["state"] = "closed"
                    send.append([4, ID, 400])
                    app = ["cancel"]
                else:
                    s["inn"] -= 1
                    app = ["item", arg]
        elif ev == "recv_done":
            if st == "open" and inp:
                s["state"] = "input_closed"
                app = ["input_done"]
        elif ev == "recv_credit":
            if active and outp:
                s["out"] = min(MAXU, s["out"] + arg)
        elif ev == "recv_error":
            if active:
                s["state"] = "closed"
                send.append([4, ID, 499])
                app = ["cancel"]
        elif ev == "send_item":
            if not active or not outp:
                local = "invalid"
            elif s["out"] == 0:
                local = "blocked"
            else:
                s["out"] -= 1
                send.append([2, ID, arg])
        elif ev == "finish":
            if not active:
                local = "invalid"
            else:
                s["state"] = "closed"
                send.append([3, ID, arg])
        elif ev == "fail":
            if not active:
                local = "invalid"
            else:
                s["state"] = "closed"
                send.append([4, ID, arg if sendable(arg) else 500])
        elif ev == "consumed":
            if st == "open" and inp:
                s["used"] += 1
                if s["used"] == REFILL:
                    s["used"] = 0
                    s["inn"] = min(MAXU, s["inn"] + REFILL)
                    send.append([5, ID, REFILL])
        elif ev == "conn_lost":
            if active:
                app = ["cancel"]
            s["state"] = "closed"
        else:
            raise ValueError(ev)
    return s, send, app, local


def case(name, role, kind, events):
    s = new(role, kind)
    steps = []
    for e in events:
        ev, arg = (e if isinstance(e, tuple) else (e, None))
        s, send, app, local = step(s, ev, arg)
        st = {"event": ev}
        if arg is not None:
            st["arg"] = arg
        st.update({"send": send, "app": app, "local": local, "state": s["state"], "out": s["out"], "in": s["inn"]})
        steps.append(st)
    return {"name": name, "role": role, "kind": kind, "steps": steps}


def rep(e, n):
    return [e] * n


C, R = "caller", "callee"
cases = [
    # Aufrufer
    case("kind 0: Ergebnis", C, 0, [("recv_done", "x")]),
    case("kind 0: Fehler", C, 0, [("recv_error", 404)]),
    case("kind 0: nicht sendbarer Code gilt als 500", C, 0, [("recv_error", 502), ("recv_done", "zu spät")]),
    case("kind 0: Anwendungscode", C, 0, [("recv_error", 1001)]),
    case("kind 0: ITEM ohne Output-Bit bricht ab", C, 0, [("recv_item", "a"), ("recv_item", "b"), ("recv_credit", 3), ("recv_error", 499)]),
    case("kind 0: Abbruch durch die Anwendung", C, 0, ["cancel", "cancel", ("recv_item", "a"), ("recv_done", "x"), ("recv_done", "y")]),
    case("kind 0: Abbruch, Gegenseite war schon fertig", C, 0, ["cancel", ("recv_done", "x")]),
    case("kind 0: CREDIT ohne Richtung, ITEM und DONE senden ungültig", C, 0, [("recv_credit", 5), ("send_item", "a"), "send_done", "consumed", ("recv_done", 1)]),
    case("kind 0: Verbindung endet", C, 0, ["conn_lost", ("recv_done", "x")]),
    case("kind 1: Sink mit 16 Credits, dann blockiert", C, 1,
         [("send_item", i) for i in range(16)] + [("send_item", 16), ("recv_credit", 8), ("send_item", 16), "send_done", ("send_item", 17), "send_done", ("recv_credit", 4), ("recv_done", "summe")]),
    case("kind 1: Aufgerufener endet vor DONE", C, 1, [("send_item", "a"), ("recv_done", 1), ("send_item", "b"), "send_done"]),
    case("kind 1: ITEM an den Aufrufer ohne Output-Bit", C, 1, [("send_item", "a"), ("recv_item", "x"), ("send_item", "b"), ("recv_done", 1)]),
    case("kind 2: Source, Credits nach 8 verarbeiteten Items", C, 2,
         [("recv_item", i) for i in range(8)] + rep("consumed", 8) + [("recv_item", i) for i in range(8, 24)] + [("recv_item", 24), ("recv_item", 25), ("recv_done", "ende")]),
    case("kind 2: Source endet, Verarbeiten danach ohne CREDIT", C, 2,
         [("recv_item", "a"), ("recv_done", "fertig")] + rep("consumed", 8)),
    case("kind 2: CREDIT für die fehlende Eingabe-Richtung", C, 2, [("recv_credit", 7), ("send_item", "a"), ("recv_done", None)]),
    case("kind 2: Abbruch verwirft ITEM, CREDIT und Verarbeitung", C, 2,
         [("recv_item", "a"), "cancel", ("recv_item", "b"), "consumed", ("recv_error", 499)]),
    case("kind 3: Duplex, Ausgabe läuft nach DONE weiter", C, 3,
         [("send_item", "a"), "send_done", ("recv_item", "x")] + rep("consumed", 1) + [("recv_item", i) for i in range(15)] + rep("consumed", 7) + [("recv_item", "y"), ("recv_error", 1002)]),
    case("kind 3: Verbindung endet nach Abbruch ohne Fehler an die Anwendung", C, 3, [("send_item", "a"), "cancel", "conn_lost"]),
    case("kind 1: Credits sättigen bei 2^53 − 1", C, 1, [("recv_credit", MAXU), ("recv_credit", MAXU), ("send_item", "a")]),
    # Aufgerufener
    case("kind 0: Handler liefert Ergebnis", R, 0, [("finish", "x"), ("finish", "y"), ("recv_error", 499)]),
    case("kind 0: Handler mit Anwendungscode", R, 0, [("fail", 1001)]),
    case("kind 0: nicht sendbarer Code wird 500", R, 0, [("fail", 502)]),
    case("kind 0: Code unter 400 wird 500", R, 0, [("fail", 42)]),
    case("kind 0: ITEM ohne Input-Bit", R, 0, [("recv_item", "a"), ("recv_item", "b"), ("finish", "x")]),
    case("kind 0: DONE ohne Input-Bit und CREDIT ohne Richtung werden ignoriert", R, 0, ["recv_done", ("recv_credit", 3), ("send_item", "a"), "consumed", ("finish", None)]),
    case("kind 0: Abbruch durch den Aufrufer", R, 0, [("recv_error", 499), ("recv_error", 499), ("finish", "x"), ("fail", 500)]),
    case("kind 0: Abbruch mit anderem Code wird mit 499 bestätigt", R, 0, [("recv_error", 400)]),
    case("kind 1: Sink, Credits nach 8 verarbeiteten Items", R, 1,
         [("recv_item", i) for i in range(8)] + rep("consumed", 8) + [("recv_item", i) for i in range(8, 24)] + [("recv_item", 24)]),
    case("kind 1: Sink mit DONE, danach kein CREDIT und kein ITEM", R, 1,
         [("recv_item", i) for i in range(8)] + ["recv_done", "recv_done"] + rep("consumed", 8) + [("recv_item", "spät")]),
    case("kind 1: Sink mit Ergebnis", R, 1, [("recv_item", "a"), "recv_done", "consumed", ("finish", 1)]),
    case("kind 2: Source mit 16 Credits, dann blockiert", R, 2,
         [("send_item", i) for i in range(16)] + [("send_item", 16), ("recv_credit", 8), ("send_item", 16), ("recv_item", "x")]),
    case("kind 2: Source mit Ergebnis", R, 2, [("send_item", "a"), ("send_item", "b"), ("finish", 2), ("send_item", "c")]),
    case("kind 3: Duplex, Ausgabe nach DONE der Eingabe", R, 3, [("recv_item", "a"), "recv_done", ("send_item", "x"), ("recv_credit", 1), ("finish", "ok")]),
    case("kind 3: Verbindung endet", R, 3, [("recv_item", "a"), "conn_lost", ("recv_item", "b"), ("send_item", "x")]),
    case("kind 2: Credits sättigen bei 2^53 − 1", R, 2, [("recv_credit", MAXU), ("recv_credit", MAXU), ("send_item", "a")]),
]

doc = {
    "comment": [
        "Alligator Wire v2, Zustandsautomat eines Aufrufs (SPEC 6.2, 6.3, Anhang E; PLANUNG 4.1). Die Erwartungen stammen aus einem eigenen Modell außerhalb der drei Implementierungen.",
        "Jeder Fall beginnt im Zustand open mit den Startfenstern aus 6.3 (16 Credits je vorhandener Stream-Richtung) und der Aufruf-ID 5.",
        "role: caller (Aufrufer) oder callee (Aufgerufener). kind: Bitfeld aus 6 (1 = input, 2 = output).",
        "Ereignisse des Aufrufers: send_item (arg), send_done, recv_item (arg), recv_credit (n), recv_done (Ergebnis), recv_error (Code), cancel, consumed (Anwendung hat ein Item verarbeitet), conn_lost.",
        "Ereignisse des Aufgerufenen: recv_item, recv_done, recv_credit, recv_error, send_item, finish (Ergebnis), fail (Code), consumed, conn_lost.",
        "Nach jedem Schritt: send = Frames als Arrays nach 6.1 (DONE des Aufgerufenen immer mit Ergebnis, auch null), app = Meldung an die Anwendung (item, result, error mit Code, cancel = Handler abbrechen, input_done) oder null, local = blocked (kein Credit) / invalid (in diesem Zustand oder bei diesem kind nicht erlaubt) oder null, state, out = Credits zum Senden, in = Items, die noch empfangen werden dürfen.",
        "Zustände: open, input_closed, aborting (nur Aufrufer), closed. closed heißt beim Aufrufer: ID frei.",
        "Ein Empfänger vergibt nach 8 verarbeiteten Items CREDIT 8, solange die Richtung offen ist. Credits und erlaubte Items sättigen bei 2^53 − 1.",
    ],
    "window": WINDOW,
    "refill": REFILL,
    "id": ID,
    "cases": cases,
}
out = sys.argv[1]
with open(out, "w", encoding="utf-8", newline="\n") as f:
    json.dump(doc, f, ensure_ascii=False, indent=1)
    f.write("\n")
print(len(cases), "Fälle")
