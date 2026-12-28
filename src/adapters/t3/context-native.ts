import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";

const CONVERSATION = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
/** The newest row holds the request's whole prompt (1.6 MB at 480k tokens), so a small limit would refuse exactly the contexts that matter. */
const MAX_METADATA_BYTES = 32 * 1024 * 1024;
/** How far a request's input may be from the size, as a share and as a floor: a new conversation's fixed part (about 11k) is not in its input. */
const INPUT_MARGIN = 0.25;
const INPUT_MARGIN_FLOOR = 16_000;

class MissingField extends Error {}

class Wire {
	private offset = 0;

	constructor(private readonly bytes: Uint8Array) {}

	varint(): bigint {
		let value = 0n;
		for (let i = 0; i < 10; i++) {
			const byte = this.bytes[this.offset++];
			if (byte === undefined || (i === 9 && byte > 1)) throw Error("invalid varint");
			value |= BigInt(byte & 127) << BigInt(i * 7);
			if (byte < 128) return value;
		}
		throw Error("invalid varint");
	}

	slice(length: number): Uint8Array {
		const start = this.offset;
		this.offset += length;
		if (this.offset > this.bytes.length) throw Error("invalid field size");
		return this.bytes.subarray(start, this.offset);
	}

	skipVarint() {
		for (let i = 0; i < 10; i++) {
			const byte = this.bytes[this.offset++];
			if (byte === undefined || (i === 9 && byte > 1)) throw Error("invalid varint");
			if (byte < 128) return;
		}
		throw Error("invalid varint");
	}

	get more() {
		return this.offset < this.bytes.length;
	}
}

function skip(wire: Wire, type: number) {
	if (type === 0) wire.skipVarint();
	else if (type === 1) wire.slice(8);
	else if (type === 2) wire.slice(Number(wire.varint()));
	else if (type === 5) wire.slice(4);
	else throw Error("unexpected wire type");
}

/** Follow just one numeric path. Unrelated values are skipped without decoding their contents. */
function field(bytes: Uint8Array, path: readonly number[]): number {
	const wire = new Wire(bytes);
	const [wanted, ...rest] = path;
	let result: number | undefined;
	while (wire.more) {
		const tag = wire.varint();
		const type = Number(tag & 7n);
		const number = Number(tag >> 3n);
		if (number < 1 || number > 0x1fffffff) throw Error("invalid field tag");
		if (number !== wanted) {
			skip(wire, type);
			continue;
		}
		if (result !== undefined) throw Error("duplicate field");
		result = numericValue(wire, type, rest);
	}
	if (result === undefined) throw new MissingField("numeric field unavailable");
	if (!Number.isSafeInteger(result)) throw Error("numeric field unsafe");
	return result;
}

/** A zero is not written in this encoding, so an absent count is zero. Any other fault is still an error. */
function count(bytes: Uint8Array, path: readonly number[]): number {
	try {
		return field(bytes, path);
	} catch (e) {
		if (e instanceof MissingField) return 0;
		throw e;
	}
}

function numericValue(wire: Wire, type: number, path: readonly number[]): number {
	if (type !== (path.length ? 2 : 0)) throw Error("unexpected wire type");
	return path.length ? field(wire.slice(Number(wire.varint())), path) : Number(wire.varint());
}

function conversationDb(base: string, instance: string, conversation: string): string | undefined {
	if (!base || !CONVERSATION.test(conversation)) return undefined;
	const profile = createHash("sha256").update(instance).digest("hex");
	const path = join(
		realpathSync(base),
		"userdata",
		"providers",
		"antigravity",
		profile,
		"antigravity-acp",
		"conversations",
		`${conversation}.db`,
	);
	return realpathSync(path) === path && lstatSync(path).isFile() ? path : undefined;
}

function measure(data: Uint8Array) {
	const tokens = field(data, [1, 9, 10, 1]);
	const window = field(data, [1, 9, 10, 4]);
	const input = field(data, [1, 4, 2]) + count(data, [1, 4, 5]);
	const margin = Math.max(tokens * INPUT_MARGIN, INPUT_MARGIN_FLOOR);
	if (tokens <= 0 || tokens > window || Math.abs(input - tokens) > margin) return undefined;
	return { tokens, window };
}

/** Read only the newest request's four numeric fields. A locked or changed database has no observation. */
export function nativeContext(base: string, instance: string, conversation: string, since: number) {
	try {
		const path = conversationDb(base, instance, conversation);
		if (!path || !Number.isFinite(since)) return undefined;
		const written = lastWrite(path);
		if (written < since) return undefined;
		const db = new Database(path, { readonly: true });
		try {
			const row = db
				.query("select case when length(data) <= ? then data end as data from gen_metadata order by idx desc limit 1")
				.get(MAX_METADATA_BYTES) as { data: unknown } | null;
			if (!(row?.data instanceof Uint8Array) || lastWrite(path) !== written) return undefined;
			const reading = measure(row.data);
			return reading && { ...reading, writtenAt: new Date(written).toISOString() };
		} finally {
			db.close();
		}
	} catch {
		return undefined;
	}
}

function lastWrite(path: string): number {
	const wal = lstatSync(`${path}-wal`, { throwIfNoEntry: false });
	if (wal && !wal.isFile()) throw Error("invalid database journal");
	return Math.max(lstatSync(path).mtimeMs, wal?.mtimeMs ?? 0);
}
