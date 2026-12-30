//! What the command says about an old method of a node (SPEC 7.3): in the list of `alligator node methods`
//! and after `alligator node call`. It never calls the other method by itself.

use std::io::IsTerminal;
use std::time::Duration;

use alligator::admin_client::{Outdated, outdated};
use alligator::rpc::{RpcConn, describe, remote_manifest};

use crate::i18n::{Lang, msg};
use crate::node::BUILT_IN;
use crate::shown::on_one_line;
use crate::{Io, p};

/// The mark in the list, before the description.
pub(crate) fn old_mark(lang: Lang, o: Outdated) -> String {
    match o {
        Outdated::ReplacedBy(next) => msg(lang, "oldReplaced", &p!("next" => next)),
        Outdated::Ending => msg(lang, "oldEnding", &p!()),
    }
}

fn old_line(lang: Lang, m: &str, o: Outdated) -> String {
    let m = on_one_line(m);
    match o {
        Outdated::ReplacedBy(next) => msg(lang, "callReplaced", &p!("m" => m, "next" => next)),
        Outdated::Ending => msg(lang, "callEnding", &p!("m" => m)),
    }
}

/// After a call: a line if `m` is an old method. Only if a person is watching: a script would pay for a
/// question it does nothing with. Without an answer within 2 s it says nothing.
pub(crate) async fn tell_if_old(c: &RpcConn, m: &str, io: &mut Io) {
    if !std::io::stderr().is_terminal() || BUILT_IN.iter().any(|p| m.starts_with(p)) {
        return;
    }
    let asked = async { Some((remote_manifest(c).await.ok()?, describe(c).await.ok()?)) };
    if let Ok(Some((all, described))) = tokio::time::timeout(Duration::from_secs(2), asked).await
        && let Some(o) = outdated(&all, &described, m)
    {
        io.err(&old_line(io.lang, m, o));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mark_and_line() {
        let next = || Outdated::ReplacedBy("shop.order.v2".into());
        assert_eq!(old_mark(Lang::En, next()), "[old, now shop.order.v2]");
        assert_eq!(old_mark(Lang::De, Outdated::Ending), "[fällt bald weg]");
        assert_eq!(
            old_line(Lang::De, "shop.order", next()),
            "shop.order ist alt: Nimm stattdessen shop.order.v2."
        );
        assert_eq!(
            old_line(Lang::En, "shop.order", Outdated::Ending),
            "shop.order is going away. The node names no other method for it."
        );
    }
}
