/**
 * Append rollback (D.7): a failed append truncates only its own bytes; when another writer's bytes follow its partial
 * write the slot answers `needs-recovery` and keeps them. A descriptor that fails during the rollback answers
 * `needs-recovery` too: the append stays pending, never an exception out of `appendOwned`.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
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

	/**
	 * Fail the append's write after 5 own bytes, then fail the `nth` call of `fs[method]` after it (counting from 1)
	 * with `EIO`. Returns the append's answer (or the code it threw) and whether the fault fired.
	 */
	function appendWithFault(writer: WriterBinding, method: "fstatSync" | "readSync", nth: number) {
		const real = fs[method];
		let calls = -1;
		let fired = false;
		const spy = spyOn(fs, method).mockImplementation(((...args: unknown[]) => {
			if (calls >= 0 && ++calls === nth) {
				fired = true;
				throw Object.assign(new Error(`${method}: injected EIO`), { code: "EIO" });
			}
			return Reflect.apply(real, fs, args);
		}) as never);
		__setJournalNsHooksForTests({
			journalWrite: (fd, buffer, offset, _length, position) => {
				fs.writeSync(fd, buffer, offset, 5, position);
				calls = 0;
				throw Object.assign(new Error("write: injected EIO"), { code: "EIO" });
			},
		});
		let result: unknown;
		try {
			result = appendOwned(writer, Buffer.from(message(2)));
		} catch (error) {
			const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
			result = { threw: code ?? String(error) };
		} finally {
			spy.mockRestore();
			__setJournalNsHooksForTests(undefined);
		}
		return { result, fired };
	}

	it("a descriptor whose fstat fails before the rollback answers needs-recovery", async () => {
		const { file, writer } = await boundLive("fstat-before.jsonl");
		expect(appendWithFault(writer, "fstatSync", 1)).toMatchObject({
			fired: true,
			result: { kind: "needs-recovery", path: file },
		});
	});

	it("a descriptor whose read of the partial bytes fails answers needs-recovery", async () => {
		const { file, writer } = await boundLive("read-before.jsonl");
		expect(appendWithFault(writer, "readSync", 1)).toMatchObject({
			fired: true,
			result: { kind: "needs-recovery", path: file },
		});
	});

	it("a descriptor whose fstat fails after the truncation answers needs-recovery", async () => {
		const { file, writer } = await boundLive("fstat-after.jsonl");
		expect(appendWithFault(writer, "fstatSync", 2)).toMatchObject({
			fired: true,
			result: { kind: "needs-recovery", path: file },
		});
	});
});
