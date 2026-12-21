//! Tickets (SPEC 2, step 4.4): `ticket create` from node.json, `ticket show` with checks,
//! both optionally as a QR code in the terminal. A ticket contains only public data (peer
//! ID, addresses, in profile pq optionally the static ML-KEM key).

use alligator::config::load_node_config;
use alligator::identity::{Profile, create_identity, peer_id_profile, peer_id_text};
use alligator::multiaddr::{multiaddr_components, multiaddr_text, parse_multiaddr};
use alligator::qr::{Ecc, qr_encode, qr_terminal};
use alligator::ticket::{Ticket, parse_ticket, ticket_text};

use crate::Io;
use crate::args::{Args, flag, many, one};
use crate::i18n::{R, fail, msg, text};
use crate::p;

/// From this version on a QR code in the terminal becomes unwieldy for cameras.
const QR_LARGE: usize = 15;

/// Listen addresses on 0.0.0.0 or :: are of no use to others.
fn unspecified(ma: &[u8]) -> bool {
    match multiaddr_components(ma) {
        Ok(c) => c
            .first()
            .is_some_and(|f| (f.code == 4 || f.code == 41) && f.value.iter().all(|b| *b == 0)),
        Err(_) => false,
    }
}

fn print_qr(t: &str, a: &Args, io: &mut Io) -> R<()> {
    let q = qr_encode(&t.to_uppercase(), Ecc::M).map_err(|e| match e {
        alligator::qr::QrError::TooLong(n) => fail("qrTooLong", p!("count" => n)),
    })?;
    io.out(&qr_terminal(&q, !flag(a, "light")));
    io.err(&msg(
        io.lang,
        "qrInfo",
        &p!("version" => q.version, "size" => q.size),
    ));
    if q.version > QR_LARGE {
        io.err(&msg(io.lang, "qrLarge", &p!()));
    }
    Ok(())
}

pub fn profile_name(p: Profile) -> &'static str {
    match p {
        Profile::Pq => "pq",
        Profile::Classic => "classic",
    }
}

pub fn ticket_create(a: &Args, io: &mut Io) -> R<()> {
    let path = io.path(a.positional.first().map_or("node.json", |s| s));
    let node = load_node_config(&path).map_err(text)?;
    let id = create_identity(&node.seed, profile_of(&node.config.profile)).map_err(text)?;
    let given = many(a, "addr");
    let addrs: Vec<Vec<u8>> = if !given.is_empty() {
        given
            .iter()
            .map(|s| parse_multiaddr(s).map_err(|_| fail("notMultiaddr", p!("s" => s))))
            .collect::<R<_>>()?
    } else {
        let listen: Vec<Vec<u8>> = node
            .config
            .listen
            .iter()
            .map(|s| parse_multiaddr(s).map_err(text))
            .collect::<R<_>>()?;
        let addrs: Vec<Vec<u8>> = listen.iter().filter(|m| !unspecified(m)).cloned().collect();
        if !listen.is_empty() && addrs.is_empty() {
            return Err(fail("listenUnspecified", p!()));
        }
        if listen.is_empty() {
            io.err(&msg(io.lang, "noAddress", &p!()));
        }
        addrs
    };
    let mut t = Ticket {
        peer_id: id.peer_id.clone(),
        addrs,
        static_ek: None,
    };
    if flag(a, "static-ek") {
        let Some(k) = &id.mlkem else {
            return Err(fail("staticEkPqOnly", p!()));
        };
        t.static_ek = Some(k.ek.clone());
    }
    let s = ticket_text(&t).map_err(text)?;
    match one(a, "out")? {
        Some(out) => {
            std::fs::write(io.path(&out), format!("{s}\n")).map_err(text)?;
            io.err(&msg(io.lang, "written", &p!("path" => out)));
        }
        None => io.out(&s),
    }
    if flag(a, "qr") {
        print_qr(&s, a, io)?;
    }
    Ok(())
}

pub fn ticket_show(a: &Args, io: &mut Io) -> R<()> {
    let Some(arg) = a.positional.first() else {
        return Err(fail("ticketArgMissing", p!()));
    };
    let path = io.path(arg);
    let s = if path.is_file() {
        std::fs::read_to_string(&path).map_err(text)?
    } else {
        arg.clone()
    };
    let t = parse_ticket(s.trim()).map_err(|_| fail("ticketInvalid", p!()))?;
    let canonical = ticket_text(&t).map_err(text)?;
    let yes_no = msg(
        io.lang,
        if t.static_ek.is_some() { "yes" } else { "no" },
        &p!(),
    );
    io.out(&msg(
        io.lang,
        "ticketOk",
        &p!(
            "profile" => profile_name(peer_id_profile(&t.peer_id)),
            "addrs" => t.addrs.len(),
            "ek" => yes_no,
            "chars" => canonical.len()
        ),
    ));
    io.out(&msg(
        io.lang,
        "ticketPeer",
        &p!("id" => peer_id_text(&t.peer_id)),
    ));
    for m in &t.addrs {
        let addr = multiaddr_text(m).map_err(text)?;
        io.out(&msg(io.lang, "ticketAddr", &p!("addr" => addr)));
    }
    if flag(a, "qr") {
        print_qr(&canonical, a, io)?;
    }
    Ok(())
}

/// Profile from its name in node.json.
pub fn profile_of(s: &str) -> Profile {
    if s == "classic" {
        Profile::Classic
    } else {
        Profile::Pq
    }
}
