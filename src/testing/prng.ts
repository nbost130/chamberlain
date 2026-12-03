/** A small seeded generator (mulberry32) for the randomized model tests, so a failing schedule is reproduced from its seed alone. */
export function prng(seed: number) {
	let a = seed >>> 0;
	const next = () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	return {
		next,
		int: (n: number) => Math.floor(next() * n),
		pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)] as T,
		weighted: <T>(xs: readonly (readonly [T, number])[]): T => {
			const total = xs.reduce((n, [, w]) => n + w, 0);
			let x = next() * total;
			for (const [v, w] of xs) {
				x -= w;
				if (x < 0) return v;
			}
			return (xs.at(-1) as readonly [T, number])[0];
		},
	};
}
