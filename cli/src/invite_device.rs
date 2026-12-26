//! An invitation for an own device (SPEC 2, PLANUNG EL23, IW5). Whoever wrote it has set that bit, so
//! the person here says that the inviting node is theirs: with `--device` or in the terminal.

use std::io::IsTerminal;

use alligator::invite::{INVITE_DEVICE, Invite};
use alligator::rpc::{CODE_BAD_REQUEST, CallError};

use crate::args::{Args, flag};
use crate::i18n::{R, fail, msg};
use crate::{Io, p};

/// What is to be done with an invitation before it is accepted.
#[derive(Debug, PartialEq, Eq)]
enum Decision {
    Accept { device: bool },
    Ask,
    Refuse(&'static str),
}

/// `device`: it is for an own device; `asked`: `--device` was given.
fn decide(device: bool, asked: bool, terminal: bool) -> Decision {
    match (device, asked, terminal) {
        (true, false, true) => Decision::Ask,
        (true, false, false) => Decision::Refuse("inviteDeviceMissing"),
        (false, true, _) => Decision::Refuse("inviteNotDevice"),
        _ => Decision::Accept { device },
    }
}

/// Is this what a node before SPEC 0.162 says to `[text, back / null, true]`? It does not ask whether
/// it is to become an own device, and knows neither `null` nor the third argument.
pub(crate) fn knows_no_device(e: &CallError) -> bool {
    let known = ["args[1]: type", "args[2]: unknown"];
    e.code == CODE_BAD_REQUEST && e.message.as_deref().is_some_and(|m| known.contains(&m))
}

/// Whether this node becomes an own device with this invitation; an error if nobody has agreed to it
/// or if the invitation is not for one. `ask` puts the question from the terminal.
pub(crate) fn own_device(
    a: &Args,
    io: &mut Io,
    inv: &Invite,
    ask: impl FnOnce(&mut Io) -> bool,
) -> R<bool> {
    let device = inv.flags & INVITE_DEVICE != 0;
    match decide(device, flag(a, "device"), std::io::stdin().is_terminal()) {
        Decision::Accept { device } => Ok(device),
        Decision::Refuse(key) => Err(fail(key, p!())),
        Decision::Ask => {
            io.err(&msg(io.lang, "inviteDeviceWarn", &p!()));
            match ask(io) {
                true => Ok(true),
                false => Err(fail("aborted", p!())),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nobody_becomes_an_own_device_without_having_asked_for_it() {
        for terminal in [true, false] {
            let accept = |device| Decision::Accept { device };
            assert_eq!(decide(true, true, terminal), accept(true));
            assert_eq!(decide(false, false, terminal), accept(false));
            let refused = Decision::Refuse("inviteNotDevice");
            assert_eq!(decide(false, true, terminal), refused);
        }
        assert_eq!(decide(true, false, true), Decision::Ask);
        let refused = Decision::Refuse("inviteDeviceMissing");
        assert_eq!(decide(true, false, false), refused);
    }

    #[test]
    fn an_older_node_is_asked_again_without_the_option() {
        let is = |code, m: Option<&str>| {
            let message = m.map(String::from);
            knows_no_device(&CallError { code, message })
        };
        assert!(is(400, Some("args[1]: type")) && is(400, Some("args[2]: unknown")));
        assert!(!is(400, Some("args[0]: type")) && !is(400, None));
        assert!(!is(403, Some("args[1]: type")));
    }
}
