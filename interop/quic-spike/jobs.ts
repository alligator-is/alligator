/** What the trial for a protocol of our own compares (PLANUNG QU5): language of the program, transport. */
const JOBS = [
	["node", "tcp"],
	["node", "own"],
	["node", "ownc"], // the same with CUBIC
	["node", "owne"], // BBR, and sent again as early as KCP does
	["node", "ownk0"], // the rules of KCP in our protocol, nc=0 and nc=1
	["node", "ownk1"],
	["node", "udx"],
	["rust", "tcp"],
	["rust", "quic2"], // quinn, with Noise in every stream; a `b` at the end: with BBR
	["rust", "quicb"],
	["rust", "s2n"],
	["rust", "s2nb"],
	["rust", "quiche"],
	["rust", "quicheb"],
];
export const isQuic = (t: string) => /^(quic2|quicb|s2nb?|quicheb?)$/.test(t);

/** All of them, one (`rust-s2n`), or `quic`: QUIC and what it is compared with. */
export const chosen = (only: string) => JOBS.filter(([lang, t]) => !only || only === `${lang}-${t}` || (only === "quic" && (isQuic(t) || t === "tcp" || t === "own")));
