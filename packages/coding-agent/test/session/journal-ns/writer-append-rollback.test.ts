/**
 * Append rollback (D.7): a failed append truncates only its own bytes; when another writer's bytes follow its partial
 * write the slot answers `needs-recovery` and keeps them.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	appendOwned,
	bindWriter,
	isRefusal,
	type NsRefusal,
	releaseWriter,
	type Unknown,
	type WriterBinding,
} from "../../../src/session/journal-ns";
import { __setJournalNsHooksForTests } from "../../../src/session/journal-ns/hooks";
import {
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

function ok<T extends object>(value: T | NsRefusal | Unknown): T {
	if (isRefusal(value) || ("kind" in value && value.kind === "unknown")) {
		throw new Error(`refused: ${JSON.stringify(value)}`);
	}
	return value as T;
}

describe("journal-ns append rollback", () => {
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

	async function boundLive(name: string): Promise<{ file: string; initial: string; writer: WriterBinding }> {
		const sessionId = randomUUID();
		const file = path.join(scratch.dir, name);
		const initial = sessionHeader(sessionId) + message(1);
		publishJournal(file, sessionId, initial);
		const reservation = reserved(sessionId);
		cleanups.push(() => reservation.release());
		const writer = ok(await bindWriter({ path: file, sessionId, reservation, mode: "owner" }));
		cleanups.push(() => releaseWriter(writer));
		return { file, initial, writer };
	}

	it("a failed append's rollback keeps bytes another writer appended after its partial write", async () => {
		const { file, initial, writer } = await boundLive("foreign.jsonl");
		const foreign = "FOREIGN-APPEND\n";
		let atFailure = "";
		__setJournalNsHooksForTests({
			journalWrite: (fd, buffer, offset, _length, position) => {
				fs.writeSync(fd, buffer, offset, 5, position);
				// Another process appends (O_APPEND) after the partial bytes, then the write fails.
				runNsChildSync(`fs.appendFileSync(${JSON.stringify(file)}, ${JSON.stringify(foreign)});`);
				atFailure = fs.readFileSync(file, "utf8");
				throw Object.assign(new Error("write: injected EIO"), { code: "EIO" });
			},
		});
		const result = appendOwned(writer, Buffer.from(message(2)));
		__setJournalNsHooksForTests(undefined);
		const after = fs.readFileSync(file, "utf8");
		// Setup observed: at the failure the file held the predecessor, 5 own bytes, then the foreign append.
		expect(atFailure).toBe(initial + message(2).slice(0, 5) + foreign);
		// The rollback may remove only its own 5 bytes; the foreign bytes stay (or the append stays unresolved).
		expect(after).toContain(foreign);
	});

	it("with no other writer the rollback restores the predecessor exactly", async () => {
		const { file, initial, writer } = await boundLive("own.jsonl");
		__setJournalNsHooksForTests({
			journalWrite: (fd, buffer, offset, _length, position) => {
				fs.writeSync(fd, buffer, offset, 5, position);
				throw Object.assign(new Error("write: injected EIO"), { code: "EIO" });
			},
		});
		expect(appendOwned(writer, Buffer.from(message(2)))).toMatchObject({ kind: "io", code: "EIO" });
		__setJournalNsHooksForTests(undefined);
		expect(fs.readFileSync(file, "utf8")).toBe(initial);
	});
});
