/**
 * Snapshot stability (D.7): a snapshot yields only its version's bytes; it proves each chunk against the version
 * before it yields that chunk, so a title edit after the binding was released (in this process or another) is never
 * read through it.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	bindWriter,
	isRefusal,
	type NsRefusal,
	proofOfBytes,
	releaseWriter,
	snapshot,
	type Unknown,
	updateTitleOwned,
	type WriterBinding,
} from "../../../src/session/journal-ns";
import { __setJournalNsHooksForTests } from "../../../src/session/journal-ns/hooks";
import { serializeTitleSlot } from "../../../src/session/session-title-slot";
import {
	mutableFamily,
	publishJournal,
	reserved,
	runNsChildSync,
	sessionHeader,
	type TmpDomain,
	tmpDomain,
} from "../../helpers/journal-ns";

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

describe("journal-ns snapshot stability", () => {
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
		return { sessionId, file, initial, family: mutableFamily(file) };
	}

	async function bound(file: string, sessionId: string): Promise<WriterBinding> {
		const reservation = reserved(sessionId);
		cleanups.push(() => reservation.release());
		const writer = ok(await bindWriter({ path: file, sessionId, reservation, mode: "owner" }));
		cleanups.push(() => releaseWriter(writer));
		return writer;
	}

	/** Read a snapshot to its end: its bytes, or the error its read threw. */
	async function readAll(read: () => AsyncIterable<Uint8Array>): Promise<{ text?: string; error?: unknown }> {
		const chunks: Uint8Array[] = [];
		try {
			for await (const chunk of read()) chunks.push(chunk);
		} catch (error) {
			return { error };
		}
		return { text: Buffer.concat(chunks).toString() };
	}

	it("a snapshot whose binding was released still yields only its version's bytes (another process edits the title)", async () => {
		const { file, sessionId, initial } = live("released.jsonl");
		// The child reserves the session ID, so this process drops its reservation once the binding is released.
		const reservation = reserved(sessionId);
		const writer = ok(await bindWriter({ path: file, sessionId, reservation, mode: "owner" }));
		const snap = ok(await snapshot(writer));
		cleanups.push(() => snap.release());
		expect(snap.version).toEqual(proofOfBytes(bytes(initial)));
		releaseWriter(writer);
		reservation.release();
		// Another process binds the journal and edits its title slot in place (same length), as a protocol writer may.
		const [edited] = runNsChildSync(`
const reservation = reserveOrStop(${JSON.stringify(sessionId)});
const writer = await ns.bindWriter({ path: ${JSON.stringify(file)}, sessionId: ${JSON.stringify(sessionId)}, reservation, mode: "owner" });
if (ns.isRefusal(writer)) { say({ refused: writer }); process.exit(0); }
const receipt = ns.updateTitleOwned(writer, { offset: 0, bytes: Buffer.from(${JSON.stringify(titleSlot("u"))}) });
say(ns.isRefusal(receipt) ? { refused: receipt } : "edited");
ns.releaseWriter(writer);`);
		// Setup observed: the edit happened (else this row observed nothing).
		expect(edited).toBe("edited");
		expect(fs.readFileSync(file, "utf8")).not.toBe(initial);
		const got = await readAll(() => snap.read());
		// D.7: the snapshot is the stable bytes of its version. Either its read refuses the moved bytes, or it yields
		// exactly the version's bytes. Yielding other bytes with no error is the defect.
		expect(got.error !== undefined || got.text === initial).toBe(true);
	});

	it("the same in one process: release, rebind, title edit while the snapshot is open", async () => {
		const { file, sessionId, initial } = live("released-same.jsonl");
		const writer = await bound(file, sessionId);
		const snap = ok(await snapshot(writer));
		cleanups.push(() => snap.release());
		releaseWriter(writer);
		const reservation = reserved(sessionId);
		cleanups.push(() => reservation.release());
		const second = ok(await bindWriter({ path: file, sessionId, reservation, mode: "owner" }));
		cleanups.push(() => releaseWriter(second));
		const edit = updateTitleOwned(second, { offset: 0, bytes: bytes(titleSlot("v")) });
		// A fenced edit (busy) is also an acceptable outcome of a fix that keeps the fence until release.
		if (!isRefusal(edit)) expect(fs.readFileSync(file, "utf8")).not.toBe(initial);
		const got = await readAll(() => snap.read());
		expect(got.error !== undefined || got.text === initial).toBe(true);
	});

	it("without the release the title edit is fenced and the snapshot yields its version", async () => {
		const { file, sessionId, initial } = live("fenced.jsonl");
		const writer = await bound(file, sessionId);
		const snap = ok(await snapshot(writer));
		cleanups.push(() => snap.release());
		expect(updateTitleOwned(writer, { offset: 0, bytes: bytes(titleSlot("w")) })).toEqual({
			kind: "busy",
			path: file,
		});
		const got = await readAll(() => snap.read());
		expect(got.error).toBeUndefined();
		expect(got.text).toBe(initial);
	});
});
