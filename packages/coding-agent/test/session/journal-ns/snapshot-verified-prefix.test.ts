/**
 * Snapshot stability (D.7) for a consumer that stops early: a snapshot yields only bytes its version proves, so a
 * reader that takes one chunk and stops can never have read a later version's bytes. A title edit after the binding
 * was released is the later version here, and a read of the whole stream still yields the version it names.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	bindWriter,
	isRefusal,
	type NsRefusal,
	PROOF_BLOCK_BYTES,
	proofOfBytes,
	releaseWriter,
	snapshot,
	snapshotReadOnly,
	type Unknown,
	updateTitleOwned,
	type WriterBinding,
} from "../../../src/session/journal-ns";
import { __setJournalNsHooksForTests } from "../../../src/session/journal-ns/hooks";
import { serializeTitleSlot } from "../../../src/session/session-title-slot";
import { publishJournal, reserved, sessionHeader, type TmpDomain, tmpDomain } from "../../helpers/journal-ns";

function message(n: number): string {
	return `${JSON.stringify({ type: "message", n })}\n`;
}

function bytes(text: string): Uint8Array {
	return Buffer.from(text);
}

function ok<T extends object>(value: T | NsRefusal | Unknown): T {
	if (isRefusal(value) || ("kind" in value && value.kind === "unknown")) {
		throw new Error(`refused: ${JSON.stringify(value)}`);
	}
	return value as T;
}

function titleSlot(title: string): string {
	return serializeTitleSlot({ title, source: "user", updatedAt: new Date(0).toISOString() });
}

describe("journal-ns a snapshot read that stops early", () => {
	let scratch: TmpDomain;
	const cleanups: (() => void)[] = [];

	beforeEach(() => {
		scratch = tmpDomain();
	});

	afterEach(() => {
		__setJournalNsHooksForTests(undefined);
		for (const cleanup of cleanups.splice(0).reverse()) cleanup();
		scratch.remove();
	});

	function live(name: string) {
		const sessionId = randomUUID();
		const file = path.join(scratch.dir, name);
		const initial = titleSlot("t") + sessionHeader(sessionId) + message(1);
		publishJournal(file, sessionId, initial);
		return { sessionId, file, initial };
	}

	async function bound(file: string, sessionId: string): Promise<WriterBinding> {
		const reservation = reserved(sessionId);
		cleanups.push(() => reservation.release());
		const writer = ok(await bindWriter({ path: file, sessionId, reservation, mode: "owner" }));
		cleanups.push(() => releaseWriter(writer));
		return writer;
	}

	/** The first chunk a read yields, or the error it threw before yielding one. */
	async function firstChunk(read: () => AsyncIterable<Uint8Array>): Promise<{ text?: string; error?: unknown }> {
		try {
			for await (const chunk of read()) return { text: Buffer.from(chunk).toString() };
		} catch (error) {
			return { error };
		}
		return {};
	}

	it("a consumer stopping after the first chunk never receives a later title", async () => {
		const { file, sessionId, initial } = live("prefix-only.jsonl");
		const reservation = reserved(sessionId);
		const writer = ok(await bindWriter({ path: file, sessionId, reservation, mode: "owner" }));
		const snap = ok(await snapshot(writer));
		cleanups.push(() => snap.release());
		expect(snap.version).toEqual(proofOfBytes(bytes(initial)));
		// The binding is released, so another owner may edit the title slot in place (same length) under the snapshot.
		releaseWriter(writer);
		reservation.release();
		const second = await bound(file, sessionId);
		ok(updateTitleOwned(second, { offset: 0, bytes: bytes(titleSlot("later")) }));
		// Setup observed: the file holds the later title now, and the snapshot still names the earlier version.
		expect(fs.readFileSync(file, "utf8")).toBe(titleSlot("later") + initial.slice(titleSlot("t").length));
		const first = await firstChunk(() => snap.read());
		// D.7: either the read refuses the moved bytes, or its first chunk is the version's own bytes.
		if (first.text !== undefined) expect(first.text).toBe(initial);
		else expect(first.error).toMatchObject({ code: "ECHANGED" });
	});

	it("a read-only snapshot read that stops early never receives a title edited after it was taken", async () => {
		const { file, sessionId, initial } = live("read-only-prefix.jsonl");
		const taken = ok(await snapshotReadOnly(file));
		if (taken.kind !== "stable") throw new Error(`not stable: ${JSON.stringify(taken)}`);
		const snap = taken.snapshot;
		cleanups.push(() => snap.release());
		// A read-only snapshot holds no lease: an owner may edit the title in place while it is open.
		const writer = await bound(file, sessionId);
		ok(updateTitleOwned(writer, { offset: 0, bytes: bytes(titleSlot("later")) }));
		expect(fs.readFileSync(file, "utf8")).toBe(titleSlot("later") + initial.slice(titleSlot("t").length));
		const first = await firstChunk(() => snap.read());
		if (first.text !== undefined) expect(first.text).toBe(initial);
		else expect(first.error).toMatchObject({ code: "ECHANGED" });
	});

	it("a whole read of a journal of several proof blocks yields its version block by block", async () => {
		const sessionId = randomUUID();
		const file = path.join(scratch.dir, "blocks.jsonl");
		let initial = titleSlot("t") + sessionHeader(sessionId);
		for (let n = 0; initial.length < 2 * PROOF_BLOCK_BYTES + 1000; n++) initial += message(n);
		publishJournal(file, sessionId, initial);
		const writer = await bound(file, sessionId);
		const snap = ok(await snapshot(writer));
		cleanups.push(() => snap.release());
		const sizes: number[] = [];
		const chunks: Uint8Array[] = [];
		for await (const chunk of snap.read()) {
			sizes.push(chunk.length);
			chunks.push(chunk);
		}
		expect(Buffer.concat(chunks).toString()).toBe(initial);
		expect(sizes).toEqual([PROOF_BLOCK_BYTES, PROOF_BLOCK_BYTES, initial.length - 2 * PROOF_BLOCK_BYTES]);
	});

	it("a snapshot of bytes that never moved yields its version to a reader that stops early", async () => {
		const { file, sessionId, initial } = live("stable.jsonl");
		const writer = await bound(file, sessionId);
		const snap = ok(await snapshot(writer));
		cleanups.push(() => snap.release());
		// The control: nothing edits the file, so the first chunk is the whole version.
		const first = await firstChunk(() => snap.read());
		expect(first.error).toBeUndefined();
		expect(first.text).toBe(initial);
		expect(fs.readFileSync(file, "utf8")).toBe(initial);
	});
});
