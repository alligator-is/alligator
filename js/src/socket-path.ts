/** How long the path of a Unix socket may be (SPEC 11.1). */

/** How many bytes the path of a Unix socket may have; 0 = no limit (named pipes on Windows). */
export function socketPathMax(platform: string): number {
	if (platform === "win32") return 0;
	return platform === "linux" ? 107 : 103; // 103: macOS, BSD
}

/** The reason if `path` does not fit into the address of a Unix socket, otherwise "" (PLANUNG CI24). */
export function socketPathTooLong(path: string): string {
	const max = socketPathMax(process.platform);
	const length = Buffer.byteLength(path);
	return max > 0 && length > max ? `the path is too long (${length} characters, at most ${max} here). Set "local" in node.json to a shorter path` : "";
}
