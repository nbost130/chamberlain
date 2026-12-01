/**
 * Block integrity of a wake's text, for the tests that put hostile thread text into one. A wake fences outside text in `<<<` ... `>>>` blocks;
 * these read the text back and say where every fence and every line sits.
 */
import { expect } from "bun:test";

/** The text between each `<<<` line and the `>>>` line that closes it, in order. */
function blocksOf(message: string): string[] {
	const out: string[] = [];
	let open: string[] | undefined;
	for (const line of message.split("\n")) {
		if (line === "<<<" && !open) open = [];
		else if (line === ">>>" && open) {
			out.push(open.join("\n"));
			open = undefined;
		} else open?.push(line);
	}
	return out;
}

/**
 * The wake has exactly `blocks` fenced blocks, every fence stands alone on its own line, `inside` lies inside one of them, and no line outside
 * a block starts with any of `forbiddenStarts` (the text an attacker hoped to put on a line of its own).
 */
export function expectFenced(
	message: string,
	o: { blocks: number; inside?: string; forbiddenStarts?: readonly string[] },
): void {
	expect(message.match(/<<</g) ?? []).toHaveLength(o.blocks);
	expect(message.match(/>>>/g) ?? []).toHaveLength(o.blocks);
	const lines = message.split("\n");
	expect(lines.filter((l) => l === "<<<")).toHaveLength(o.blocks);
	expect(lines.filter((l) => l === ">>>")).toHaveLength(o.blocks);
	const blocks = blocksOf(message);
	expect(blocks).toHaveLength(o.blocks);
	if (o.inside) expect(blocks.some((b) => b.includes(o.inside as string))).toBe(true);
	const outside = blocks.reduce((m, b) => m.replace(`<<<\n${b}\n>>>`, "<<<\n>>>"), message).split("\n");
	for (const start of o.forbiddenStarts ?? [])
		expect(outside.filter((l) => l.trimStart().startsWith(start))).toEqual([]);
}
