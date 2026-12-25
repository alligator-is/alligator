/** Sorted ranges [from, to) that do not touch: packets that arrived, bytes of a stream that did. */
export type Ranges = Array<[from: number, to: number]>;

/** Adds [from, to); nearly always it continues the last range. */
export function addRange(r: Ranges, from: number, to: number): void {
	let end = r.length;
	while (end > 0 && r[end - 1][0] > to) end--;
	let begin = end;
	while (begin > 0 && r[begin - 1][1] >= from) begin--;
	if (begin === end) {
		r.splice(end, 0, [from, to]);
		return;
	}
	const first = r[begin];
	first[1] = Math.max(r[end - 1][1], to);
	first[0] = Math.min(first[0], from);
	if (end - begin > 1) r.splice(begin + 1, end - begin - 1);
}

/** Is all of [from, to) there? */
export function covers(r: Ranges, from: number, to: number): boolean {
	for (let i = r.length - 1; i >= 0; i--) if (r[i][0] <= from) return r[i][1] >= to;
	return false;
}
