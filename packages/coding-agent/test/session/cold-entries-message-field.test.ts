/**
 * Contract: a cold message entry holds its message as a plain data field: the message object it had while whole, whose
 * large values the store keeps. A copy over the same record holds a message of its own; an entry made whole keeps the
 * same message object; a dropped mark is recorded again from it without a read of the record. The test runtime refuses
 * a direct write to it; outside a test, such a write is what a full rewrite persists, as for a whole entry.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { heapStats } from "bun:jsc";
import * as path from "node:path";
import { $ } from "bun";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import {
	coldEntryForPersistence,
	copyColdEntry,
	dropChangedColdMarks,
	hydrateColdEntry,
	isColdEntry,
} from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import {
	assistantCacheTokens,
	assistantToolCallContent,
	isColdMessage,
	isEvalActivityEntry,
} from "@oh-my-pi/pi-coding-agent/session/cold-message";
import { CURRENT_SESSION_VERSION, type SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getBlobsDir, getConfigRootDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

const TIMESTAMP = "2026-12-01T08:00:00.000Z";
const fixture = path.join(import.meta.dir, "../fixtures/cold-message-assignment.ts");

/** A session of `rounds` prompts, each answered by a reply; its compaction keeps the last round, and one round follows. */
function sessionText(cwd: string, rounds: number): string {
	const lines: object[] = [
		{ type: "session", version: CURRENT_SESSION_VERSION, id: path.basename(cwd), timestamp: TIMESTAMP, cwd },
	];
	let parentId: string | null = null;
	const add = (type: string, id: string, fields: object): void => {
		lines.push({ type, id, parentId, timestamp: TIMESTAMP, ...fields });
		parentId = id;
	};
	const round = (n: number): void => {
		add("message", `u${n}`, { message: { role: "user", content: `prompt ${n}`, timestamp: n } });
		add("message", `a${n}`, {
			message: {
				role: "assistant",
				content: [{ type: "text", text: `reply ${n}` }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: {
					input: n,
					output: 2,
					cacheRead: 3 * n,
					cacheWrite: 1,
					totalTokens: 4 * n + 3,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: n,
			},
		});
	};
	for (let n = 1; n <= rounds; n++) round(n);
	add("compaction", `c${rounds}`, { summary: "summary", firstKeptEntryId: `u${rounds}`, tokensBefore: 1_000 });
	round(rounds + 1);
	return lines.map(line => `${JSON.stringify(line)}\n`).join("");
}

/** The names of `entry`'s hidden slots. */
function slotNames(entry: object): (string | undefined)[] {
	return Object.getOwnPropertySymbols(entry).map(symbol => symbol.description);
}

/** The `content` of `message`, a reply of the fixture. */
function contentOf(message: SessionMessageEntry["message"]): unknown {
	if (message.role !== "assistant") throw new Error(`Expected a reply, not a ${message.role} message`);
	return message.content;
}

describe("the message of a cold entry", () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	async function open(rounds: number): Promise<SessionManager> {
		const dir = TempDir.createSync("@omp-cold-message-field-");
		cleanups.push(() => dir.removeSync());
		const file = path.join(dir.path(), "session.jsonl");
		await Bun.write(file, sessionText(dir.path(), rounds));
		const manager = await SessionManager.open(file, undefined, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		cleanups.push(() => manager.close());
		return manager;
	}

	function messageEntry(manager: SessionManager, id: string): SessionMessageEntry {
		const entry = manager.getEntry(id);
		if (entry?.type !== "message") throw new Error(`Expected the message entry ${id}`);
		return entry;
	}

	it("is a data field holding the cold message, with no other slot for it", async () => {
		const entry = messageEntry(await open(3), "a1");
		expect(isColdEntry(entry)).toBe(true);
		const field = Object.getOwnPropertyDescriptor(entry, "message");
		expect(field && "value" in field && isColdMessage(field.value)).toBe(true);
		expect(slotNames(entry)).not.toContain("omp.coldMessage");
		expect(contentOf(entry.message)).toEqual([{ type: "text", text: "reply 1" }]);
	});

	it("holds no accessor cell for the message field: under two per cold message entry", async () => {
		// Each cold message entry holds an accessor cell for each field the store takes of it, one at least (its message's
		// `content`); an accessor for `message` itself is one more.
		const accessors = (): number => heapStats().objectTypeCounts.GetterSetter ?? 0;
		Bun.gc(true);
		const before = accessors();
		const manager = await open(5_000);
		Bun.gc(true);
		const held = accessors() - before;
		const cold = manager.getEntries().filter(entry => entry.type === "message" && isColdEntry(entry)).length;
		expect(cold).toBeGreaterThanOrEqual(2 * 5_000 - 2);
		expect(held / cold).toBeLessThan(2);
	}, 60_000);

	it("refuses a direct write under test, leaving the entry cold with its message", async () => {
		const entry = messageEntry(await open(3), "a1");
		const message = entry.message;
		expect(Reflect.set(entry, "message", { role: "user", content: "written", timestamp: 9 })).toBe(false);
		expect(isColdEntry(entry)).toBe(true);
		expect(entry.message).toBe(message);
	});

	it("stays the same object once the entry is made whole, and takes writes again", async () => {
		const entry = messageEntry(await open(3), "a1");
		const message = entry.message;
		expect(hydrateColdEntry(entry)).toBe(true);
		expect(entry.message).toBe(message);
		expect(isColdMessage(message)).toBe(false);
		expect(contentOf(message)).toEqual([{ type: "text", text: "reply 1" }]);
		expect(Reflect.set(entry, "message", { role: "user", content: "written", timestamp: 9 })).toBe(true);
	});

	it("is a cold message of its own on a copy over the same record", async () => {
		const manager = await open(3);
		const entry = messageEntry(manager, "a1");
		const copy = copyColdEntry(entry);
		if (copy.type !== "message") throw new Error("Expected a message entry");
		expect(copy.message).not.toBe(entry.message);
		expect(isColdMessage(copy.message)).toBe(true);
		expect(coldEntryForPersistence(copy)).toEqual(coldEntryForPersistence(entry));
		// The copy's message reads its own entry: making the copy whole makes its message whole, leaving the original cold.
		expect(hydrateColdEntry(copy)).toBe(true);
		expect(isColdMessage(copy.message)).toBe(false);
		expect(isColdEntry(entry)).toBe(true);
		expect(isColdMessage(entry.message)).toBe(true);
		expect(contentOf(copy.message)).toEqual(contentOf(entry.message));
	});

	it("is not the cold message of another entry that a write put in the field", async () => {
		const manager = await open(3);
		const [first, second] = [messageEntry(manager, "a1"), messageEntry(manager, "a2")];
		const message = first.message;
		Object.defineProperty(second, "message", {
			value: message,
			writable: true,
			enumerable: true,
			configurable: true,
		});
		expect(hydrateColdEntry(second)).toBe(true);
		expect(isColdMessage(message)).toBe(true);
		expect(contentOf(message)).toEqual([{ type: "text", text: "reply 1" }]);
	});

	// Recorded again from the fields, the cache counters read the reply's usage back once; the mark answers after that.
	it("records a dropped mark again from the cold message, which answers the next read", async () => {
		const manager = await open(3);
		const entry = messageEntry(manager, "a2");
		dropChangedColdMarks(entry);
		expect(assistantCacheTokens(entry)).toMatchObject({ cacheRead: 6, cacheWrite: 1 });
		expect(slotNames(entry)).toContain("omp.coldCacheTokens");
		const before = manager.coldStoreStats().materializations;
		expect(assistantCacheTokens(entry)).toEqual({ cacheRead: 6, cacheWrite: 1 });
		expect(manager.coldStoreStats().materializations - before).toBe(0);
	});

	// A getter can give the check one message and the readers another.
	it("records no mark again while the message field is a getter", async () => {
		const entry = messageEntry(await open(3), "a2");
		const message = entry.message;
		Object.defineProperty(entry, "message", { get: () => message, enumerable: true, configurable: true });
		dropChangedColdMarks(entry);
		expect(assistantCacheTokens(entry)).toMatchObject({ cacheRead: 6, cacheWrite: 1 });
		expect(slotNames(entry)).not.toContain("omp.coldCacheTokens");
	});

	// A write the session is not told of: the test runtime refuses it, so only a run outside one shows what it does.
	it("outside a test, stays cold after a direct write, which a full rewrite persists as for a whole entry", async () => {
		using dir = TempDir.createSync("@omp-cold-message-field-");
		await Bun.write(path.join(dir.path(), "session.jsonl"), sessionText(dir.path(), 3));
		const result = await $`${process.execPath} ${fixture} ${dir.path()}`
			.env({ ...process.env, PI_TEST_RUNTIME: undefined })
			.quiet()
			.nothrow();
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		const { cold, whole, hydrated, copied, counters, left } = JSON.parse(result.stdout.toString());
		expect([cold, whole, hydrated, copied, counters, left].map(run => [run.cold, run.coldAfter])).toEqual([
			[true, true],
			[false, false],
			[true, true],
			[true, true],
			[true, true],
			[true, true],
		]);
		// The marks answer for the written reply, and the reply the write replaced reads its record, also once whole.
		expect(counters.counters).toMatchObject({ cacheRead: 70, cacheWrite: 80 });
		expect(left).toMatchObject({ before: [{ type: "text", text: "reply 1" }], whole: true });
		expect(left.after).toEqual(left.before);
		expect(whole.text).toContain("replaced in place");
		expect(whole.text).not.toContain('"reply 1"');
		expect(cold.text).toBe(whole.text);
		expect(hydrated.text).toBe(whole.text);
		expect(copied.sameObject).toBe(false);
		expect(copied.message.content).toEqual([{ type: "text", text: "replaced in place" }]);
		expect(copied.persisted).toEqual(copied.message);
	}, 60_000);

	it("is made whole through a proxy that went cold as the message, which then takes an edit", async () => {
		const manager = await open(3);
		const entry = messageEntry(manager, "a1");
		expect(hydrateColdEntry(entry)).toBe(true);
		const proxied = new Proxy(entry.message, {});
		Object.defineProperty(entry, "message", { value: proxied, writable: true, enumerable: true, configurable: true });
		manager.recoolEntries();
		expect(isColdEntry(entry)).toBe(true);
		expect(isColdMessage(proxied)).toBe(true);
		expect(hydrateColdEntry(entry)).toBe(true);
		expect(isColdMessage(proxied)).toBe(false);
		expect(entry.message).toBe(proxied);
		const edited = [{ type: "text", text: "edited in place" }];
		expect(Reflect.set(proxied, "content", edited)).toBe(true);
		expect(contentOf(entry.message)).toEqual(edited);
	});
});

/** A reply holding an `eval` call, with prompt-cache counters of its own. */
function writtenReply(): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id: "call-9", name: "eval", arguments: { code: "1 + 1" } }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 9,
			output: 9,
			cacheRead: 40,
			cacheWrite: 5,
			totalTokens: 63,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 9,
	};
}

/**
 * Put `message` in `entry`'s `message` field as a direct write outside a test does: the field stays a data field, and
 * nothing is made whole or told. The test runtime refuses the assignment itself.
 */
function writeMessageField(entry: SessionMessageEntry, message: SessionMessageEntry["message"]): void {
	Object.defineProperty(entry, "message", { value: message, writable: true, enumerable: true, configurable: true });
}

// Extensions, hooks and the SDK get the live entries, and a direct write to `message` neither makes the entry whole
// nor tells the session. Contract: the entry's marks answer for the message the field holds, and the cold message
// the write took out of the field keeps reading the record it was made over.
describe("a direct write to the message field of a cold entry", () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	async function open(rewrite: (text: string) => string = text => text): Promise<SessionManager> {
		const dir = TempDir.createSync("@omp-cold-message-write-");
		cleanups.push(() => dir.removeSync());
		const file = path.join(dir.path(), "session.jsonl");
		await Bun.write(file, rewrite(sessionText(dir.path(), 3)));
		const manager = await SessionManager.open(file, undefined, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		cleanups.push(() => manager.close());
		return manager;
	}

	function coldReply(manager: SessionManager, id: string): SessionMessageEntry {
		const entry = manager.getEntry(id);
		if (entry?.type !== "message" || !isColdEntry(entry)) throw new Error(`Expected the cold reply ${id}`);
		return entry;
	}

	it("checks a marked cold reply's message field once without materializing it", async () => {
		const manager = await open();
		const entry = coldReply(manager, "a2");
		const before = manager.coldStoreStats().materializations;
		const descriptor = spyOn(Object, "getOwnPropertyDescriptor");
		try {
			expect(assistantCacheTokens(entry)).toEqual({ cacheRead: 6, cacheWrite: 1 });
			const reads = descriptor.mock.calls.filter(([target, key]) => target === entry && key === "message");
			expect(reads).toHaveLength(1);
		} finally {
			descriptor.mockRestore();
		}
		expect(manager.coldStoreStats().materializations).toBe(before);
	});

	it("leaves no mark of the message it replaced: each reader reads the written one", async () => {
		const entry = coldReply(await open(), "a2");
		expect(assistantCacheTokens(entry)).toEqual({ cacheRead: 6, cacheWrite: 1 });
		expect(isEvalActivityEntry(entry)).toBe(false);
		const written = writtenReply();
		writeMessageField(entry, written);
		expect(isColdEntry(entry)).toBe(true);
		expect(assistantCacheTokens(entry)).toMatchObject({ cacheRead: 40, cacheWrite: 5 });
		expect(isEvalActivityEntry(entry)).toBe(true);
		expect(assistantToolCallContent(entry)).toEqual(written.content);
	});

	it("leaves the message it took out readable once the entry is made whole, and the entry whole", async () => {
		const manager = await open();
		const [entry, other] = [coldReply(manager, "a1"), coldReply(manager, "a2")];
		const left = entry.message;
		const written = writtenReply();
		writeMessageField(entry, written);
		expect(contentOf(left)).toEqual([{ type: "text", text: "reply 1" }]);
		expect(hydrateColdEntry(entry)).toBe(true);
		expect(hydrateColdEntry(other)).toBe(true);
		expect(entry.message).toBe(written);
		expect(isColdMessage(left)).toBe(true);
		expect(contentOf(left)).toEqual([{ type: "text", text: "reply 1" }]);
		// Re-cooling takes the written entry back to the store too, while the message it left reads its own record.
		manager.recoolEntries();
		expect(isColdEntry(other)).toBe(true);
		expect(isColdEntry(entry)).toBe(true);
		expect(entry.message).toBe(written);
		expect(isColdMessage(written)).toBe(true);
		expect(contentOf(written)).toEqual(writtenReply().content);
		expect(contentOf(left)).toEqual([{ type: "text", text: "reply 1" }]);
		// A second write takes the written message out in turn: each message taken out reads the record it went cold over.
		writeMessageField(entry, { ...writtenReply(), content: [{ type: "text", text: "written again" }] });
		expect(hydrateColdEntry(entry)).toBe(true);
		expect(isColdMessage(written)).toBe(true);
		expect(contentOf(written)).toEqual(writtenReply().content);
		expect(contentOf(left)).toEqual([{ type: "text", text: "reply 1" }]);
	});

	it("lets the entry go cold again once the message it took out is made whole", async () => {
		const manager = await open();
		const entry = coldReply(manager, "a1");
		const left = entry.message;
		writeMessageField(entry, writtenReply());
		expect(hydrateColdEntry(entry)).toBe(true);
		expect(Reflect.set(left, "content", [{ type: "text", text: "edited apart" }])).toBe(true);
		expect(isColdMessage(left)).toBe(false);
		manager.recoolEntries();
		expect(isColdEntry(entry)).toBe(true);
		expect(contentOf(entry.message)).toEqual(writtenReply().content);
		expect(contentOf(left)).toEqual([{ type: "text", text: "edited apart" }]);
	});

	it("lets the message it took out take a write of its own, which leaves the entry cold with the written message", async () => {
		const entry = coldReply(await open(), "a1");
		const left = entry.message;
		const written = writtenReply();
		writeMessageField(entry, written);
		const edited = [{ type: "text", text: "edited apart" }];
		expect(Reflect.set(left, "content", edited)).toBe(true);
		expect(isColdMessage(left)).toBe(false);
		expect(contentOf(left)).toEqual(edited);
		expect(isColdEntry(entry)).toBe(true);
		expect(entry.message).toBe(written);
		expect(coldEntryForPersistence(entry)).toMatchObject({ id: "a1", message: written });
	});

	it("reads a message put back over a later cold message from its own record, in every path", async () => {
		const manager = await open();
		const file = manager.getSessionFile()!;
		const entry = coldReply(manager, "a1");
		const left = entry.message;
		writeMessageField(entry, writtenReply());
		expect(hydrateColdEntry(entry)).toBe(true);
		manager.recoolEntries();
		expect(isColdEntry(entry)).toBe(true);
		writeMessageField(entry, left);
		const marks = assistantCacheTokens(entry);
		const persisted = coldEntryForPersistence(entry);
		await manager.rewriteEntries();
		await manager.flush();
		const line = (await Bun.file(file).text()).split("\n").find(text => text.includes('"id":"a1"'));
		const rewritten: unknown = JSON.parse(line ?? "null");
		const hydrated = hydrateColdEntry(entry) && entry.message === left;
		// Read while the store is open: the message the write took out reads its record on access, as a rewrite does.
		const taken = { ...left };
		const persistedLine: unknown = JSON.parse(JSON.stringify(persisted));
		await manager.close();
		const reopened = await SessionManager.open(file, undefined, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		cleanups.push(() => reopened.close());
		const reply = { usage: { output: 2 } };
		const reread = reopened.getEntry("a1");
		expect({ marks, persisted: persistedLine, rewritten, hydrated, taken, reopened: reread }).toMatchObject({
			marks: { cacheRead: 3, cacheWrite: 1 },
			persisted: { id: "a1", message: reply },
			rewritten: { id: "a1", message: reply },
			hydrated: true,
			taken: { content: [{ type: "text", text: "reply 1" }], ...reply },
			reopened: { id: "a1", message: reply },
		});
	});

	it("inspects no proxy a write put in the field, so none of its traps runs", async () => {
		const entry = coldReply(await open(), "a2");
		const trapped: (string | undefined)[] = [];
		const written = new Proxy(writtenReply(), {
			getOwnPropertyDescriptor(target, key) {
				if (typeof key === "symbol" && key.description?.startsWith("omp.")) {
					trapped.push(key.description);
					throw new Error("replacement owner descriptor trap");
				}
				return Reflect.getOwnPropertyDescriptor(target, key);
			},
		});
		writeMessageField(entry, written);
		expect(assistantCacheTokens(entry)).toMatchObject({ cacheRead: 40, cacheWrite: 5 });
		expect(coldEntryForPersistence(entry)).toMatchObject({ id: "a2" });
		expect(hydrateColdEntry(entry)).toBe(true);
		expect(entry.message).toBe(written);
		expect(trapped).toEqual([]);
	});

	it("makes a message put back over a later cold message whole from its own record before an update", async () => {
		const manager = await open();
		const entry = coldReply(manager, "a1");
		const left = entry.message;
		const written = writtenReply();
		writeMessageField(entry, written);
		expect(hydrateColdEntry(entry)).toBe(true);
		manager.recoolEntries();
		writeMessageField(entry, left);
		const seen = manager.updateEntryBody("a1", target => {
			if (target.type !== "message" || target.message.role !== "assistant") throw new Error("Expected the reply");
			const before = { cold: isColdMessage(target.message), content: structuredClone(target.message.content) };
			const block = target.message.content[0];
			if (block?.type === "text") block.text = "reply 1, edited";
			return before;
		});
		expect(seen).toEqual({ cold: false, content: [{ type: "text", text: "reply 1" }] });
		expect(entry.message).toBe(left);
		expect(isColdEntry(entry)).toBe(true);
		expect(coldEntryForPersistence(entry)).toMatchObject({
			id: "a1",
			message: { content: [{ type: "text", text: "reply 1, edited" }], usage: { output: 2 } },
		});
		// The written reply the put-back message displaced keeps reading the record it went cold over.
		expect(contentOf(written)).toEqual(writtenReply().content);
	});

	it("keeps the entry's record for the message a put-back message displaced, which kept none of its own", async () => {
		const manager = await open();
		const entry = coldReply(manager, "a1");
		const first = entry.message;
		const older = writtenReply();
		writeMessageField(entry, older);
		expect(hydrateColdEntry(entry)).toBe(true);
		manager.recoolEntries();
		const later: AssistantMessage = { ...writtenReply(), content: [{ type: "text", text: "written later" }] };
		writeMessageField(entry, later);
		expect(hydrateColdEntry(entry)).toBe(true);
		// The first message taken out is made whole alone, so the entry keeps no record for it, and goes cold over the
		// later message, which then keeps no record of its own: it reads the entry's.
		expect(Reflect.set(first, "content", [{ type: "text", text: "reply 1, edited apart" }])).toBe(true);
		expect(isColdMessage(first)).toBe(false);
		manager.recoolEntries();
		expect(isColdMessage(later)).toBe(true);
		writeMessageField(entry, older);
		expect(hydrateColdEntry(entry)).toBe(true);
		expect(isColdMessage(older)).toBe(false);
		expect(contentOf(older)).toEqual(writtenReply().content);
		expect(contentOf(later)).toEqual([{ type: "text", text: "written later" }]);
	});

	it("copies a proxy put back over a later cold message as a whole message read from its own record", async () => {
		const manager = await open();
		const entry = coldReply(manager, "a1");
		expect(hydrateColdEntry(entry)).toBe(true);
		const proxied = new Proxy(entry.message, {});
		writeMessageField(entry, proxied);
		manager.recoolEntries();
		expect(isColdMessage(proxied)).toBe(true);
		writeMessageField(entry, writtenReply());
		expect(hydrateColdEntry(entry)).toBe(true);
		manager.recoolEntries();
		writeMessageField(entry, proxied);
		const copy = copyColdEntry(entry);
		if (copy.type !== "message") throw new Error("Expected a message entry");
		expect(copy.message).not.toBe(proxied);
		expect(isColdMessage(copy.message)).toBe(false);
		expect(copy.message).toMatchObject({ content: [{ type: "text", text: "reply 1" }], usage: { output: 2 } });
		expect(assistantCacheTokens(copy)).toMatchObject({ cacheRead: 3, cacheWrite: 1 });
		const sessionDir = path.join(path.dirname(manager.getSessionFile()!), "copies");
		const copied = await manager.persistCopy({ sessionDir, suppressBreadcrumb: true }, new FileSessionStorage());
		cleanups.push(() => copied.close());
		const line = (await Bun.file(copied.getSessionFile()!).text())
			.split("\n")
			.find(text => text.includes('"id":"a1"'));
		expect(JSON.parse(line ?? "null")).toMatchObject({
			id: "a1",
			message: { content: [{ type: "text", text: "reply 1" }] },
		});
	});

	it("keeps the record a detached message reads when a message sharing that record is made whole", async () => {
		const manager = await open();
		const entry = coldReply(manager, "a1");
		const first = entry.message;
		// Byte for byte the first reply: the entry going cold unchanged takes its former record back for it.
		const second: SessionMessageEntry["message"] = JSON.parse(JSON.stringify(first));
		writeMessageField(entry, second);
		expect(hydrateColdEntry(entry)).toBe(true);
		const bytes = manager.coldStoreStats().storeBytes;
		manager.recoolEntries();
		expect(isColdMessage(second)).toBe(true);
		expect(manager.coldStoreStats().storeBytes).toBe(bytes);
		writeMessageField(entry, writtenReply());
		expect(hydrateColdEntry(entry)).toBe(true);
		manager.recoolEntries();
		writeMessageField(entry, second);
		expect(hydrateColdEntry(entry)).toBe(true);
		expect(isColdMessage(second)).toBe(false);
		expect(isColdMessage(first)).toBe(true);
		expect(first).toMatchObject({ content: [{ type: "text", text: "reply 1" }], usage: { output: 2 } });
	});

	it("leaves the blob references of a message put back as they are when the entry is made whole without them", async () => {
		const agentDir = TempDir.createSync("@omp-cold-message-agent-");
		const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
		setAgentDir(agentDir.path());
		cleanups.push(() => {
			if (originalAgentDir) {
				setAgentDir(originalAgentDir);
			} else {
				setAgentDir(path.join(getConfigRootDir(), "agent"));
				delete process.env.PI_CODING_AGENT_DIR;
			}
			agentDir.removeSync();
		});
		const { ref } = new BlobStore(getBlobsDir()).putSync(Buffer.alloc(3000, 7), { extension: "png" });
		const content = [
			{ type: "text", text: "prompt 1" },
			{ type: "image", data: ref, mimeType: "image/png" },
		];
		const manager = await open(text => text.replace('"content":"prompt 1"', `"content":${JSON.stringify(content)}`));
		const entry = coldReply(manager, "u1");
		const first = entry.message;
		writeMessageField(entry, { role: "user", content: "written", timestamp: 9 });
		expect(hydrateColdEntry(entry)).toBe(true);
		manager.recoolEntries();
		writeMessageField(entry, first);
		expect(hydrateColdEntry(entry, { resolveBlobs: false })).toBe(true);
		expect(isColdMessage(first)).toBe(false);
		expect(first).toMatchObject({ role: "user", content });
	});
});
