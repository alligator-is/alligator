/**
 * Passphrase für die Schlüsseldatei des Roots: aus `ALLIGATOR_PASSPHRASE` oder verdeckt
 * vom Terminal gelesen. Sie wird nie ausgegeben und nie gespeichert.
 */

export async function promptHidden(prompt: string): Promise<string> {
	const { stdin, stderr } = process;
	if (!stdin.isTTY) throw new Error("Keine Passphrase: ALLIGATOR_PASSPHRASE setzen oder im Terminal starten");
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
						reject(new Error("abgebrochen"));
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
