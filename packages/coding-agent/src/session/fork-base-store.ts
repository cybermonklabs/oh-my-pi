import { stringifyDeepJson } from "@oh-my-pi/pi-utils";
import { BLOCK_ZSTD_LEVEL } from "./block-zstd-level";
import { fingerprint } from "./fork-merge";
import type { SessionEntry } from "./session-entries";

const FRAME_BYTES = 1024 * 1024;
const decoder = new TextDecoder();

interface Span {
	readonly start: number;
	readonly end: number;
}

interface Frame {
	readonly data: Uint8Array;
	readonly spans: ReadonlyMap<string, Span>;
}

interface StoredValue {
	frame: Frame;
	references: number;
}

function compressFrame(values: ReadonlyMap<string, Uint8Array>): Frame {
	const spans = new Map<string, Span>();
	const parts: Uint8Array[] = [];
	let start = 0;
	for (const [hash, bytes] of values) {
		const end = start + bytes.byteLength;
		spans.set(hash, { start, end });
		parts.push(bytes);
		start = end;
	}
	const bytes = parts.length === 1 ? parts[0]! : Buffer.concat(parts, start);
	return { data: Bun.zstdCompressSync(bytes, { level: BLOCK_ZSTD_LEVEL }), spans };
}

/** Holds the effective entries captured by open fork debts. */
export class ForkBaseStore {
	readonly #values = new Map<string, StoredValue>();
	#decodedFrames: Map<Frame, Uint8Array> | undefined;

	/** Give a checkpoint independent reference counts while sharing immutable frames. */
	copy(): ForkBaseStore {
		const copy = new ForkBaseStore();
		for (const [hash, value] of this.#values) copy.#values.set(hash, { ...value });
		return copy;
	}

	/** Capture one reference per id in the returned base. */
	capture(values: Iterable<readonly [string, SessionEntry]>): ReadonlyMap<string, string> {
		const base = new Map<string, string>();
		const frames: Frame[] = [];
		const staged = new Set<string>();
		const pending = new Map<string, Uint8Array>();
		let pendingBytes = 0;
		let entriesSeen = 0;
		const flush = () => {
			if (pending.size === 0) return;
			frames.push(compressFrame(pending));
			pending.clear();
			pendingBytes = 0;
		};
		for (const [id, entry] of values) {
			entriesSeen++;
			const hash = fingerprint(entry);
			base.set(id, hash);
			if (this.#values.has(hash) || staged.has(hash)) continue;
			const json = stringifyDeepJson(entry);
			if (json === undefined) throw new TypeError("Fork base entry must serialize to JSON");
			const bytes = Buffer.from(json);
			if (pendingBytes + bytes.byteLength > FRAME_BYTES) flush();
			pending.set(hash, bytes);
			pendingBytes += bytes.byteLength;
			staged.add(hash);
			if (pendingBytes >= FRAME_BYTES) flush();
		}
		flush();

		// Last value wins for a repeated id. Finish packing before publishing any references.
		const kept = base.size === entriesSeen ? undefined : new Set(base.values());
		const packed = kept ? frames.map(frame => this.#keepFrameValues(frame, hash => kept.has(hash))) : frames;
		for (const frame of packed) {
			if (!frame) continue;
			for (const hash of frame.spans.keys()) this.#values.set(hash, { frame, references: 0 });
		}
		this.retain(base);
		return base;
	}

	read(hash: string): SessionEntry | undefined {
		const frame = this.#values.get(hash)?.frame;
		if (!frame) return undefined;
		const { start, end } = frame.spans.get(hash)!;
		const bytes = this.#decodedFrames?.get(frame) ?? Bun.zstdDecompressSync(frame.data);
		// Reuse each frame for the rest of the synchronous reconcile pass.
		if (!this.#decodedFrames) {
			this.#decodedFrames = new Map();
			queueMicrotask(() => {
				this.#decodedFrames = undefined;
			});
		}
		this.#decodedFrames.set(frame, bytes);
		return JSON.parse(decoder.decode(bytes.subarray(start, end))) as SessionEntry;
	}

	retain(base: ReadonlyMap<string, string>): void {
		for (const hash of base.values()) {
			const value = this.#values.get(hash);
			if (value) value.references++;
		}
	}

	release(base: ReadonlyMap<string, string>): void {
		const remaining = new Map<string, number>();
		const removed = new Map<Frame, Set<string>>();
		for (const hash of base.values()) {
			const value = this.#values.get(hash);
			if (!value) continue;
			const references = (remaining.get(hash) ?? value.references) - 1;
			remaining.set(hash, references);
			if (references === 0) {
				let dead = removed.get(value.frame);
				if (!dead) {
					dead = new Set();
					removed.set(value.frame, dead);
				}
				dead.add(hash);
			}
		}

		// Prepare the replacements before changing the counts or dropping any value.
		const replacements = new Map<Frame, Frame | undefined>();
		for (const [frame, dead] of removed) {
			replacements.set(
				frame,
				this.#keepFrameValues(frame, hash => !dead.has(hash)),
			);
		}
		for (const [hash, references] of remaining) {
			if (references > 0) this.#values.get(hash)!.references = references;
			else this.#values.delete(hash);
		}
		for (const [old, replacement] of replacements) {
			this.#decodedFrames?.delete(old);
			if (!replacement) continue;
			for (const hash of replacement.spans.keys()) this.#values.get(hash)!.frame = replacement;
		}
	}

	#keepFrameValues(frame: Frame, keep: (hash: string) => boolean): Frame | undefined {
		const kept = [...frame.spans].filter(([hash]) => keep(hash));
		if (kept.length === frame.spans.size) return frame;
		if (kept.length === 0) return undefined;
		const bytes = this.#decodedFrames?.get(frame) ?? Bun.zstdDecompressSync(frame.data);
		const parts = new Map<string, Uint8Array>();
		for (const [hash, { start, end }] of kept) parts.set(hash, bytes.subarray(start, end));
		return compressFrame(parts);
	}
}
