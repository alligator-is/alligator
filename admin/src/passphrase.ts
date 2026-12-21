/**
 * Passphrase for the root's key file: from `ALLIGATOR_PASSPHRASE` or read hidden
 * from the terminal. It is never printed and never stored.
 */
import { fail } from "./i18n.ts";

export async function promptHidden(prompt: string): Promise<string> {
	const { stdin, stderr } = process;
	if (!stdin.isTTY) fail("noTerminal");
	stderr.write(prompt);
	stdin.setRawMode(true);
	stdin.resume();
	stdin.setEncoding("utf8");
	try {
		return await new Promise<string>((resolve, reject) => {
			let s = "";
			const onData = (chunk: string) => {
				for (const ch of chunk) {
					if (ch === "\r" || ch === "\n") {
						stdin.off("data", onData);
						stderr.write("\n");
						resolve(s);
						return;
					}
					if (ch === "\u0003") {
						stdin.off("data", onData);
						stderr.write("\n");
						try {
						fail("aborted");
					} catch (e) {
						reject(e);
					}
						return;
					}
					if (ch === "\u007f" || ch === "\b") s = s.slice(0, -1);
					else if (ch >= " ") s += ch;
				}
			};
			stdin.on("data", onData);
		});
	} finally {
		stdin.setRawMode(false);
		stdin.pause();
	}
}
