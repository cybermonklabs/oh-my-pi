import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	type ByteProof,
	extendProof,
	JournalNsUsageError,
	PROOF_BLOCK_BYTES,
	proofOfBytes,
	proofOfFile,
	sameProof,
} from "../../../src/session/journal-ns";

const LENGTHS = [0, 1, 65_535, 65_536, 65_537, 200_000];

/** Deterministic bytes: a byte stream that differs at every offset modulo 251. */
function bytesOf(length: number, seed = 0): Uint8Array {
	const bytes = new Uint8Array(length);
	for (let i = 0; i < length; i++) bytes[i] = (i * 31 + seed) % 251;
	return bytes;
}

function sha256(...parts: Uint8Array[]): Buffer {
	const hash = createHash("sha256");
	for (const part of parts) hash.update(part);
	return hash.digest();
}

describe("journal-ns byte proofs", () => {
	let root: string;

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-ns-proof-"));
	});

	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	it("equal bytes give equal proofs and one changed byte changes it", () => {
		expect(PROOF_BLOCK_BYTES).toBe(65_536);
		for (const length of LENGTHS) {
			const bytes = bytesOf(length);
			const proof = proofOfBytes(bytes);
			expect(proof.length).toBe(length);
			expect(sameProof(proof, proofOfBytes(bytesOf(length)))).toBe(true);
			for (const at of length === 0 ? [] : [0, Math.floor(length / 2), length - 1]) {
				const changed = Uint8Array.from(bytes);
				changed[at] = changed[at]! ^ 0xff;
				expect({ length, at, same: sameProof(proof, proofOfBytes(changed)) }).toEqual({ length, at, same: false });
			}
		}
		// The layout D.1 states: c0 = 32 zero bytes, ck = sha256(c(k-1) || block k); tail = sha256 of the rest.
		expect(proofOfBytes(new Uint8Array(0))).toEqual({
			length: 0,
			blocks: "00".repeat(32),
			tail: sha256(new Uint8Array(0)).toString("hex"),
		});
		const twoBlocksAndOne = bytesOf(2 * PROOF_BLOCK_BYTES + 1);
		const c1 = sha256(new Uint8Array(32), twoBlocksAndOne.subarray(0, PROOF_BLOCK_BYTES));
		const c2 = sha256(c1, twoBlocksAndOne.subarray(PROOF_BLOCK_BYTES, 2 * PROOF_BLOCK_BYTES));
		expect(proofOfBytes(twoBlocksAndOne)).toEqual({
			length: 2 * PROOF_BLOCK_BYTES + 1,
			blocks: c2.toString("hex"),
			tail: sha256(twoBlocksAndOne.subarray(2 * PROOF_BLOCK_BYTES)).toString("hex"),
		});
	});

	it("extendProof equals proofOfBytes of the concatenation", () => {
		for (const prevLength of [0, 1, 65_535, 65_536, 65_537, 131_071]) {
			for (const appendedLength of [0, 1, 65_536, 70_000]) {
				const prev = bytesOf(prevLength, 3);
				const appended = bytesOf(appendedLength, 7);
				const whole = new Uint8Array(prevLength + appendedLength);
				whole.set(prev, 0);
				whole.set(appended, prevLength);
				const tail = prev.subarray(prevLength - (prevLength % PROOF_BLOCK_BYTES));
				const extended = extendProof(proofOfBytes(prev), tail, appended);
				expect({ prevLength, appendedLength, extended }).toEqual({
					prevLength,
					appendedLength,
					extended: proofOfBytes(whole),
				});
			}
		}
		// The previous tail must be the proof's own tail bytes.
		const prev = bytesOf(70_000);
		const wrongTail = Uint8Array.from(prev.subarray(PROOF_BLOCK_BYTES));
		wrongTail[0] = wrongTail[0]! ^ 1;
		expect(() => extendProof(proofOfBytes(prev), wrongTail, bytesOf(10))).toThrow(JournalNsUsageError);
		expect(() => extendProof(proofOfBytes(prev), prev.subarray(PROOF_BLOCK_BYTES + 1), bytesOf(10))).toThrow(
			JournalNsUsageError,
		);
	});

	it("same length different content differs", () => {
		const a = bytesOf(200_000, 1);
		const b = bytesOf(200_000, 2);
		expect(sameProof(proofOfBytes(a), proofOfBytes(b))).toBe(false);
		// A difference inside a complete block changes `blocks`; one in the tail changes `tail`.
		const inBlock = Uint8Array.from(a);
		inBlock[10] = inBlock[10]! ^ 0x80;
		expect(proofOfBytes(inBlock).blocks).not.toBe(proofOfBytes(a).blocks);
		expect(proofOfBytes(inBlock).tail).toBe(proofOfBytes(a).tail);
		const inTail = Uint8Array.from(a);
		inTail[199_999] = inTail[199_999]! ^ 0x80;
		expect(proofOfBytes(inTail).blocks).toBe(proofOfBytes(a).blocks);
		expect(proofOfBytes(inTail).tail).not.toBe(proofOfBytes(a).tail);
	});

	it("proofOfFile streams with bounded memory", async () => {
		const size = 64 * 1024 * 1024;
		const file = path.join(root, "sparse.jsonl");
		const fd = fs.openSync(file, "w+");
		try {
			fs.ftruncateSync(fd, size);
			Bun.gc(true);
			const before = process.memoryUsage().rss;
			let peak = before;
			// A sampler, not a wait: it records the resident peak between the proof's reads, where a whole-file
			// buffer would show even if it were freed before the proof returns.
			const sampler = setInterval(() => {
				peak = Math.max(peak, process.memoryUsage().rss);
			}, 1);
			let proof: ByteProof;
			try {
				proof = await proofOfFile(fd, size);
			} finally {
				clearInterval(sampler);
			}
			peak = Math.max(peak, process.memoryUsage().rss);
			expect(peak - before).toBeLessThan(16 * 1024 * 1024);
			expect(proof).toEqual(proofOfBytes(new Uint8Array(size)));

			// Reading past the end is an error, not a proof of fewer bytes.
			await expect(proofOfFile(fd, size + 1)).rejects.toMatchObject({ code: "ESHORTREAD" });
		} finally {
			fs.closeSync(fd);
		}
	});
});
