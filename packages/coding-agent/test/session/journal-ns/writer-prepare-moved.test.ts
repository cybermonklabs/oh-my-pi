/**
 * `prepareWriterBinding` (D.7, W1): a protocol write by the lease holder between prepare's pin and its proof stream
 * moves the decision record, and prepare answers `changed` (`decision-moved`), not `needs-recovery`; a raw edit outside
 * the protocol at the same point is still `needs-recovery`. The native directory seam runs the edit right after the
 * gate handle of prepare's pin closes (counted on a dry prepare first).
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
	prepareWriterBinding,
	releaseWriter,
	type Unknown,
	updateTitleOwned,
	type WriterBinding,
} from "../../../src/session/journal-ns";
import { __setJournalNsHooksForTests } from "../../../src/session/journal-ns/hooks";
import { __setJournalNsNativeForTests, defaultJournalNsNative } from "../../../src/session/journal-ns/native";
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

/** Count directory handle closes; `fireAt(n, action)` runs `action` once, right after the `n`th close. */
function directoryCloses() {
	let closes = 0;
	let at = 0;
	let pending: (() => void) | undefined;
	let fired = 0;
	__setJournalNsNativeForTests({
		openDirectory: dir => {
			const inner = defaultJournalNsNative.openDirectory(dir);
			return {
				get volume() {
					return inner.volume;
				},
				get fileId() {
					return inner.fileId;
				},
				tryLockGate: () => inner.tryLockGate(),
				unlockGate: () => inner.unlockGate(),
				close: () => {
					inner.close();
					closes++;
					if (pending && closes === at) {
						const run = pending;
						pending = undefined;
						fired++;
						run();
					}
				},
			};
		},
	});
	return {
		reset: () => {
			closes = 0;
		},
		count: () => closes,
		fired: () => fired,
		fireAt(n: number, action: () => void) {
			closes = 0;
			at = n;
			pending = action;
		},
	};
}

describe("journal-ns a protocol write between prepare's pin and its proof stream", () => {
	let scratch: TmpDomain;
	const cleanups: (() => void)[] = [];

	beforeEach(() => {
		scratch = tmpDomain();
	});

	afterEach(() => {
		__setJournalNsNativeForTests(undefined);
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

	/** The holder bound, then the number of directory closes of one dry prepare (the last is the pin's gate). */
	async function holderAndDryCount(name: string) {
		const { file, sessionId, initial } = live(name);
		const holder = await bound(file, sessionId);
		const closes = directoryCloses();
		closes.reset();
		const dry = ok(await prepareWriterBinding({ path: file, sessionId, mode: "owner" }));
		const n = closes.count();
		dry.release();
		expect(n).toBeGreaterThan(0);
		return { file, sessionId, initial, holder, closes, n };
	}

	it("a title edit by the lease holder right after prepare's pin is not needs-recovery", async () => {
		const { file, sessionId, initial, holder, closes, n } = await holderAndDryCount("race-title.jsonl");
		let edit: unknown;
		closes.fireAt(n, () => {
			edit = updateTitleOwned(holder, { offset: 0, bytes: bytes(titleSlot("u")) });
		});
		const prepared = await prepareWriterBinding({ path: file, sessionId, mode: "owner" });
		if (!isRefusal(prepared)) cleanups.push(() => prepared.release());
		// Setup observed: the edit ran once at the pin's gate close, as a protocol write, and landed.
		expect(closes.fired()).toBe(1);
		expect(isRefusal(edit)).toBe(false);
		expect(fs.readFileSync(file, "utf8")).toBe(initial.replace(titleSlot("t"), titleSlot("u")));
		// The decision moved by the holder's protocol write; needs-recovery would block writes (W1.3).
		expect(isRefusal(prepared) ? prepared.kind : "prepared").not.toBe("needs-recovery");
		// The holder, whose write it was, still writes.
		ok(appendOwned(holder, bytes(message(2))));
	});

	it("an append by the lease holder at the same point leaves the pinned prefix and prepares", async () => {
		const { file, sessionId, initial, holder, closes, n } = await holderAndDryCount("race-append.jsonl");
		let append: unknown;
		closes.fireAt(n, () => {
			append = appendOwned(holder, bytes(message(2)));
		});
		const prepared = await prepareWriterBinding({ path: file, sessionId, mode: "owner" });
		if (!isRefusal(prepared)) cleanups.push(() => prepared.release());
		expect(closes.fired()).toBe(1);
		expect(isRefusal(append)).toBe(false);
		expect(fs.readFileSync(file, "utf8")).toBe(initial + message(2));
		expect(prepared).toMatchObject({ __brand: "PreparedBinding" });
	});

	it("a raw same-length edit outside the protocol at the same point is needs-recovery", async () => {
		const { file, sessionId, initial, closes, n } = await holderAndDryCount("race-raw.jsonl");
		closes.fireAt(n, () => {
			const fd = fs.openSync(file, "r+");
			try {
				fs.writeSync(fd, Buffer.from(titleSlot("x")), 0, Buffer.byteLength(titleSlot("x")), 0);
			} finally {
				fs.closeSync(fd);
			}
		});
		const prepared = await prepareWriterBinding({ path: file, sessionId, mode: "owner" });
		if (!isRefusal(prepared)) cleanups.push(() => prepared.release());
		expect(closes.fired()).toBe(1);
		expect(fs.readFileSync(file, "utf8")).toBe(initial.replace(titleSlot("t"), titleSlot("x")));
		expect(prepared).toMatchObject({ kind: "needs-recovery" });
	});
});
