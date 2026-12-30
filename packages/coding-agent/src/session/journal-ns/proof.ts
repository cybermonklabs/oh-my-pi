/**
 * Exact content evidence (design W1.1). A proof is a SHA-256 chain over the complete 64 KiB blocks of a byte stream
 * plus a SHA-256 of the bytes after the last complete block, so an append extends a proof from its tail alone and a
 * file is proved by positioned reads in bounded memory.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { ioRefusal, JournalNsUsageError, type NsRefusal } from "./errors";

/**
 * `blocks`: hex of c(n) over the n complete 64 KiB blocks (c0 = 32 zero bytes, ck = sha256(c(k-1) || block k));
 * `tail`: hex SHA-256 of the bytes after the last complete block.
 */
export interface ByteProof {
	readonly length: number;
	readonly blocks: string;
	readonly tail: string;
}

export const PROOF_BLOCK_BYTES = 65_536;

const CHAIN_START = new Uint8Array(32);

/** Hashes complete blocks into a chain and keeps the bytes after the last complete block. */
export class ProofBuilder {
	#chain: Uint8Array;
	#length: number;
	readonly #pending = new Uint8Array(PROOF_BLOCK_BYTES);
	#pendingLength = 0;

	constructor(chain: Uint8Array, length: number) {
		this.#chain = chain;
		this.#length = length;
	}

	push(bytes: Uint8Array): void {
		let offset = 0;
		while (offset < bytes.length) {
			const take = Math.min(PROOF_BLOCK_BYTES - this.#pendingLength, bytes.length - offset);
			this.#pending.set(bytes.subarray(offset, offset + take), this.#pendingLength);
			this.#pendingLength += take;
			offset += take;
			if (this.#pendingLength === PROOF_BLOCK_BYTES) {
				this.#chain = createHash("sha256").update(this.#chain).update(this.#pending).digest();
				this.#pendingLength = 0;
			}
		}
		this.#length += bytes.length;
	}

	/** A builder for a stream that starts empty. */
	static start(): ProofBuilder {
		return new ProofBuilder(CHAIN_START, 0);
	}

	finish(): ByteProof {
		return {
			length: this.#length,
			blocks: Buffer.from(this.#chain).toString("hex"),
			tail: createHash("sha256").update(this.#pending.subarray(0, this.#pendingLength)).digest("hex"),
		};
	}
}

export function proofOfBytes(bytes: Uint8Array): ByteProof {
	const builder = new ProofBuilder(CHAIN_START, 0);
	builder.push(bytes);
	return builder.finish();
}

/**
 * The proof of `prev`'s bytes followed by `appended`. `prevTailBytes` are the bytes after `prev`'s last complete
 * block; they must hash to `prev.tail` (a usage error otherwise).
 */
export function extendProof(prev: ByteProof, prevTailBytes: Uint8Array, appended: Uint8Array): ByteProof {
	const tailLength = prev.length % PROOF_BLOCK_BYTES;
	if (prevTailBytes.length !== tailLength) {
		throw new JournalNsUsageError(
			`extendProof: the previous tail holds ${tailLength} bytes, ${prevTailBytes.length} were given`,
		);
	}
	if (createHash("sha256").update(prevTailBytes).digest("hex") !== prev.tail) {
		throw new JournalNsUsageError("extendProof: the previous tail bytes do not match the proof");
	}
	const builder = new ProofBuilder(Buffer.from(prev.blocks, "hex"), prev.length - tailLength);
	builder.push(prevTailBytes);
	builder.push(appended);
	return builder.finish();
}

/** One positioned read, as a promise. */
export function readAt(fd: number, buffer: Uint8Array, length: number, position: number): Promise<number> {
	const { promise, resolve, reject } = Promise.withResolvers<number>();
	fs.read(fd, buffer, 0, length, position, (error, bytesRead) => (error ? reject(error) : resolve(bytesRead)));
	return promise;
}

/**
 * The proof of the first `length` bytes of `fd`, by positioned reads through one block-sized buffer. A file shorter
 * than `length` throws an Error with `code` `ESHORTREAD`.
 */
export async function proofOfFile(fd: number, length: number): Promise<ByteProof> {
	const builder = new ProofBuilder(CHAIN_START, 0);
	const buffer = new Uint8Array(PROOF_BLOCK_BYTES);
	let position = 0;
	while (position < length) {
		const want = Math.min(PROOF_BLOCK_BYTES, length - position);
		const got = await readAt(fd, buffer, want, position);
		if (got === 0) {
			throw Object.assign(new Error(`proofOfFile: the file ends at ${position} of ${length} bytes`), {
				code: "ESHORTREAD",
			});
		}
		builder.push(buffer.subarray(0, got));
		position += got;
	}
	return builder.finish();
}

/**
 * {@link proofOfFile} of `file`'s descriptor `fd`, with a read that throws as its `io` refusal at `file` (a file shorter
 * than `length` is code `ESHORTREAD`), so a caller that cannot prove the bytes says why.
 */
export async function proofOrRefusal(fd: number, length: number, file: string): Promise<ByteProof | NsRefusal> {
	try {
		return await proofOfFile(fd, length);
	} catch (error) {
		return ioRefusal(file, error);
	}
}

/** {@link proofOfFile} with synchronous positioned reads, for synchronous callers outside the gate. */
export function proofOfFileSync(fd: number, length: number): ByteProof {
	const builder = new ProofBuilder(CHAIN_START, 0);
	const buffer = new Uint8Array(PROOF_BLOCK_BYTES);
	let position = 0;
	while (position < length) {
		const want = Math.min(PROOF_BLOCK_BYTES, length - position);
		const got = fs.readSync(fd, buffer, 0, want, position);
		if (got === 0) {
			throw Object.assign(new Error(`proofOfFileSync: the file ends at ${position} of ${length} bytes`), {
				code: "ESHORTREAD",
			});
		}
		builder.push(buffer.subarray(0, got));
		position += got;
	}
	return builder.finish();
}

export function sameProof(a: ByteProof, b: ByteProof): boolean {
	return a.length === b.length && a.blocks === b.blocks && a.tail === b.tail;
}
