/**
 * Contract: with session store masking on, a shake of a text that holds a secret applies in the session that made it
 * and in every later one that opens the stored session, and the stored record names no digest of the unmasked text.
 * The stored entry holds the masked text, whose passages lie elsewhere and hash otherwise than the live ones. Session
 * files always, SQLite always, PostgreSQL and MySQL when their test URLs name a database.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import type { ProgressiveShakeItem, ShakeActionLevel, ShakeRegion } from "@oh-my-pi/pi-agent-core/compaction";
import { type SessionStoreMask, SessionStoreMasker } from "@oh-my-pi/pi-coding-agent/secrets/session-store-mask";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import { isIdleCompactionMarkerInfo } from "@oh-my-pi/pi-coding-agent/session/compaction/labels";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MAX_PERSIST_CHARS } from "@oh-my-pi/pi-coding-agent/session/session-persistence";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SHAKE_DELTA_TYPE, type ShakeDelta, shakePlanDelta } from "@oh-my-pi/pi-coding-agent/session/shake-delta";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createTestSession, disposeTestSessions } from "../helpers/t-agent-session-7";
import { assistantMsg } from "../utilities";
import { LEASE_BACKENDS, openLeaseDb } from "./sql-session-lease-fixture";

const SECRET = "synthetic-service-value-4821";
const LATER_SECRET = "synthetic-later-value-7310";
const MARKER = "[REDACTED:env:SERVICE_API_KEY]";
const NOTE = "[shaken]";
const CODE = `\`\`\`ts\n${"const value = compute(12345);\n".repeat(40)}\`\`\``;

interface Store extends AsyncDisposable {
	storage: SessionStorage;
	/** Another storage over the same stored sessions. */
	another(): Promise<SessionStorage>;
	dir: string;
}

const STORES: ReadonlyArray<{ name: string; url: string | undefined; open: () => Promise<Store> }> = [
	{
		name: "files",
		url: "files",
		async open() {
			const root = TempDir.createSync("@omp-mask-shake-");
			return {
				storage: new FileSessionStorage(),
				another: async () => new FileSessionStorage(),
				dir: root.path(),
				async [Symbol.asyncDispose]() {
					await root.remove();
				},
			};
		},
	},
	...LEASE_BACKENDS.map(({ adapter, url }) => ({
		name: adapter,
		url,
		async open() {
			const db = await openLeaseDb(adapter, url!);
			return {
				storage: await db.open(),
				another: () => db.open(),
				dir: db.dir.path(),
				[Symbol.asyncDispose]: () => db[Symbol.asyncDispose](),
			};
		},
	})),
];

let mask: SessionStoreMask;

function maskOf(env: Record<string, string>): SessionStoreMask {
	return new SessionStoreMasker({ env: () => env, agentDir: "/nowhere/agent" }).snapshot("/nowhere/project");
}

beforeEach(() => {
	mask = maskOf({ SERVICE_API_KEY: SECRET });
	spyOn(SessionManager.prototype, "storeMask").mockImplementation(() => mask);
});

afterEach(async () => {
	await disposeTestSessions();
	vi.restoreAllMocks();
});

const REGION = { entryIndex: 0, turnIndex: 1, inProtectTail: false, tokens: 100, label: "test" };

function shaken(region: ShakeRegion, replacement = NOTE, level: ShakeActionLevel = "elide"): ProgressiveShakeItem {
	return { region, replacement, replacementTokens: 2, level, regionNumber: 1, score: 0 };
}

function seen(manager: SessionManager, id: string): SessionEntry {
	const entry = manager.getModelBranch().find(candidate => candidate.id === id);
	if (!entry) throw new Error(`Expected entry ${id} on the branch`);
	return entry;
}

/** The text the model reads of entry `id`: its string content, or its one text block. */
function textOf(entry: SessionEntry): string {
	const owner = entry.type === "message" ? entry.message : entry;
	const content: unknown = "content" in owner ? owner.content : undefined;
	if (typeof content === "string") return content;
	const block: unknown = Array.isArray(content) ? content.find(part => part.type === "text") : undefined;
	if (typeof block === "object" && block !== null && "text" in block && typeof block.text === "string") {
		return block.text;
	}
	throw new Error("Expected a text");
}

/** A region of the text the model reads of entry `id` now, from `start` to `end`. */
function passage(manager: SessionManager, id: string, start: number, end: number): ShakeRegion {
	const entry = seen(manager, id);
	if (entry.type !== "message" && entry.type !== "custom_message") throw new Error("Expected a message");
	const owner = entry.type === "message" ? entry.message : entry;
	const blockIndex = "content" in owner && typeof owner.content === "string" ? -1 : 0;
	return { ...REGION, kind: "block", entry, blockIndex, start, end, originalText: textOf(entry).slice(start, end) };
}

function result(manager: SessionManager, id: string): ShakeRegion {
	const entry = seen(manager, id);
	if (entry.type !== "message") throw new Error("Expected a tool result");
	return {
		...REGION,
		kind: "toolResult",
		entry,
		toolCallId: "call",
		toolName: "read",
		toolArgsSummary: "",
		originalText: textOf(entry),
		isError: false,
		useless: false,
		superseded: false,
	};
}

const AUTHORS = {
	user: (manager: SessionManager, text: string) =>
		manager.appendMessage({ role: "user", content: text, timestamp: 1 }),
	reply: (manager: SessionManager, text: string) => manager.appendMessage(assistantMsg(text)),
	"custom message": (manager: SessionManager, text: string) =>
		manager.appendCustomMessageEntry("test-note", [{ type: "text", text }], true),
	"tool result": (manager: SessionManager, text: string) =>
		manager.appendMessage({
			role: "toolResult",
			toolName: "read",
			toolCallId: "call",
			content: [{ type: "text", text }],
			isError: false,
			timestamp: 1,
		}),
};

/** Runs `work` in a session of `store`, then gives what a session opened from what it stored reads. */
async function resumed<T>(
	store: Store,
	work: (manager: SessionManager) => Promise<T>,
): Promise<{ made: T; reopened: SessionManager; content: string }> {
	const manager = SessionManager.create(path.join(store.dir, "project"), store.dir, store.storage, {
		suppressBreadcrumb: true,
	});
	const made = await work(manager);
	await manager.ensureOnDisk();
	await manager.close();
	return { made, ...(await opened(store, manager.getSessionFile()!)) };
}

async function opened(store: Store, file: string): Promise<{ reopened: SessionManager; content: string }> {
	const storage = await store.another();
	const reopened = await SessionManager.open(file, store.dir, storage, { suppressBreadcrumb: true });
	return { reopened, content: await storage.readText(file) };
}

/** The digests the record of `delta` would name if the store held the live text. */
function liveDigests(delta: ShakeDelta): string[] {
	return delta.ops.flatMap(op => ("digest" in op ? [op.digest] : []));
}

for (const { name, url, open } of STORES) {
	describe.skipIf(!url)(`a shake of a text that holds a secret (${name})`, () => {
		it("keeps a tool result shortened at the next open", async () => {
			await using store = await open();
			const { made, reopened, content } = await resumed(store, async manager => {
				const id = AUTHORS["tool result"](manager, `out ${SECRET} ${"large ".repeat(500)}`);
				const delta = shakePlanDelta([shaken(result(manager, id), `kept ${SECRET}`)]);
				await manager.appendShakeDelta(delta);
				return { id, live: textOf(seen(manager, id)), digests: liveDigests(delta) };
			});
			expect(made.live).toBe(`kept ${SECRET}`);
			expect(textOf(seen(reopened, made.id))).toBe(`kept ${MARKER}`);
			expect(content).not.toContain(SECRET);
			for (const digest of made.digests) expect(content).not.toContain(digest);
			await reopened.close();
		});

		const texts: Array<[string, string]> = [
			["before the passage", `My key is ${SECRET}. Look:\n${CODE}\nand say why.`],
			["inside the passage", `Look:\n${CODE.replace("12345", SECRET)}\nand say why.`],
			["after the passage", `Look:\n${CODE}\nMy key is ${SECRET}.`],
		];
		for (const [where, text] of texts) {
			it.each(["user", "reply", "custom message"] as const)(
				`keeps a passage of a %s shortened with the secret ${where}`,
				async author => {
					await using store = await open();
					const start = text.indexOf("```");
					const end = text.lastIndexOf("```") + 3;
					const { made, reopened, content } = await resumed(store, async manager => {
						const id = AUTHORS[author](manager, text);
						const delta = shakePlanDelta([shaken(passage(manager, id, start, end))]);
						await manager.appendShakeDelta(delta);
						return { id, live: textOf(seen(manager, id)), digests: liveDigests(delta) };
					});
					expect(made.live).toBe(text.slice(0, start) + NOTE + text.slice(end));
					expect(textOf(seen(reopened, made.id))).toBe(made.live.replace(SECRET, MARKER));
					expect(content).not.toContain(SECRET);
					if (where === "inside the passage") {
						for (const digest of made.digests) expect(content).not.toContain(digest);
					}
					await reopened.close();
				},
			);
		}

		it("starts a second shake from the text the first one left, in the stored form too", async () => {
			await using store = await open();
			const text = `Key ${SECRET}\n${CODE}\nmiddle ${SECRET}\n${CODE}\nend`;
			const { made, reopened } = await resumed(store, async manager => {
				const id = AUTHORS.user(manager, text);
				const first = text.indexOf("```");
				await manager.appendShakeDelta(
					shakePlanDelta([shaken(passage(manager, id, first, first + CODE.length), `short ${SECRET}`)]),
				);
				const left = textOf(seen(manager, id));
				const second = left.indexOf("```");
				await manager.appendShakeDelta(
					shakePlanDelta([shaken(passage(manager, id, second, second + CODE.length), "second")]),
				);
				return { id, live: textOf(seen(manager, id)) };
			});
			expect(made.live).toBe(`Key ${SECRET}\nshort ${SECRET}\nmiddle ${SECRET}\nsecond\nend`);
			expect(textOf(seen(reopened, made.id))).toBe(made.live.replaceAll(SECRET, MARKER));
			// The resumed session shakes what it reads, and the next open keeps that too.
			const read = textOf(seen(reopened, made.id));
			await reopened.appendShakeDelta(
				shakePlanDelta([shaken(passage(reopened, made.id, 0, read.indexOf("\n")), "third")]),
			);
			const live = textOf(seen(reopened, made.id));
			await reopened.close();
			const again = await opened(store, reopened.getSessionFile()!);
			expect(textOf(seen(again.reopened, made.id))).toBe(live);
			expect(live.startsWith("third\nshort")).toBe(true);
			await again.reopened.close();
		});
	});
}

describe("a border of a shaken passage inside a secret", () => {
	const inside = 9;

	async function bordered(text: string, spans: Array<[start: number, end: number]>) {
		await using store = await STORES[0]!.open();
		const { made, reopened, content } = await resumed(store, async manager => {
			const id = AUTHORS.reply(manager, text);
			await manager.appendShakeDelta(
				shakePlanDelta(spans.map(([start, end], index) => shaken(passage(manager, id, start, end), `<${index}>`))),
			);
			return { id, live: textOf(seen(manager, id)) };
		});
		const stored = textOf(seen(reopened, made.id));
		await reopened.close();
		return { live: made.live, stored, content };
	}

	it("moves out to the marker that stands for the secret, at either end", async () => {
		const text = `lead ${SECRET} body ${"x".repeat(200)} ${SECRET} tail`;
		const last = text.lastIndexOf(SECRET);
		const { live, stored } = await bordered(text, [[5 + inside, last + inside]]);
		expect(live).toBe(`lead ${SECRET.slice(0, inside)}<0>${SECRET.slice(inside)} tail`);
		expect(stored).toBe("lead <0> tail");
	});

	it("gives the marker to the first of two passages that meet inside one secret", async () => {
		const text = `lead ${"a".repeat(50)}${SECRET}${"b".repeat(50)} tail`;
		const at = text.indexOf(SECRET) + inside;
		const { live, stored, content } = await bordered(text, [
			[5, at],
			[at, text.length - 5],
		]);
		expect(live).toBe("lead <0><1> tail");
		expect(stored).toBe("lead <0><1> tail");
		expect(content).not.toContain(SECRET.slice(0, inside));
	});

	// Values that touch share one marker in the stored text.
	it("finds its place inside a secret that touches another", async () => {
		const text = `lead ${SECRET}${SECRET} body ${"x".repeat(200)} tail`;
		const at = 5 + SECRET.length + inside;
		const { live, stored, content } = await bordered(text, [[at, text.length - 5]]);
		expect(live).toBe(`lead ${SECRET}${SECRET.slice(0, inside)}<0> tail`);
		expect(stored).toBe(`lead ${MARKER}<0> tail`);
		expect(content).not.toContain(SECRET.slice(0, inside));
	});

	it("keeps a second passage after a border that moved out", async () => {
		await using store = await STORES[0]!.open();
		const text = `lead ${SECRET} body ${"x".repeat(200)} tail ${"#".repeat(200)} end`;
		const { made, reopened } = await resumed(store, async manager => {
			const id = AUTHORS.reply(manager, text);
			await manager.appendShakeDelta(
				shakePlanDelta([shaken(passage(manager, id, 5 + inside, text.indexOf(" tail")), "<0>")]),
			);
			const left = textOf(seen(manager, id));
			const start = left.indexOf("#");
			await manager.appendShakeDelta(shakePlanDelta([shaken(passage(manager, id, start, start + 200), "<1>")]));
			return { id, live: textOf(seen(manager, id)) };
		});
		expect(made.live).toBe(`lead ${SECRET.slice(0, inside)}<0> tail <1> end`);
		expect(textOf(seen(reopened, made.id))).toBe("lead <0> tail <1> end");
		await reopened.close();
	});

	const HEAD = SECRET.slice(0, inside);
	const BLOCK = "log(1);\n".repeat(600);
	/** What the user wrote around three blocks, each shaken from inside a secret before it to its end. */
	const WORDS = ["KEEP A\n", "\nDO NOT DELETE THE DATABASE\n", "\nNOR THE BACKUP\n", "\nKEEP B"];

	/** A shake of block `block` of the text the model reads of entry `id` now. */
	function blockShaken(manager: SessionManager, id: string, block: number): ProgressiveShakeItem {
		const now = textOf(seen(manager, id));
		const start = now.indexOf(WORDS[block]!) + WORDS[block]!.length + inside;
		return shaken(passage(manager, id, start, now.indexOf(WORDS[block + 1]!)), `<${block}>`);
	}

	/** Shakes the blocks of one text in `order`, a shake for each, and gives what the live and a later session read. */
	async function shakenApart(order: readonly number[], cold: boolean) {
		await using store = await STORES[0]!.open();
		const text = WORDS.join(SECRET + BLOCK);
		const { made, reopened, content } = await resumed(store, async manager => {
			const id = AUTHORS.user(manager, text);
			const kept = AUTHORS.user(manager, "kept");
			if (cold) {
				manager.appendCompaction("summary", undefined, kept, 100);
				manager.buildSessionContext();
			}
			expect(isColdEntry(manager.getEntry(id)!)).toBe(cold);
			for (const block of order) await manager.appendShakeDelta(shakePlanDelta([blockShaken(manager, id, block)]));
			return { id, live: textOf(seen(manager, id)) };
		});
		const stored = textOf(seen(reopened, made.id));
		await reopened.close();
		return { live: made.live, stored, content };
	}

	for (const cold of [false, true]) {
		for (const order of [
			[0, 1, 2],
			[2, 1, 0],
		]) {
			it(`keeps the words between passages shaken one by one (${order}, ${cold ? "cold" : "in memory"})`, async () => {
				const { live, stored, content } = await shakenApart(order, cold);
				const [a, b, c, d] = WORDS;
				expect(live).toBe(`${a}${HEAD}<0>${b}${HEAD}<1>${c}${HEAD}<2>${d}`);
				expect(stored).toBe(`${a}<0>${b}<1>${c}<2>${d}`);
				expect(content).not.toContain(HEAD);
			});
		}
	}

	// The rest of a secret stays in the live text on both sides, so neither side shows where the passage lies.
	it("leaves a passage whole at the next open rather than guess its place", async () => {
		const { live, stored, content } = await shakenApart([0, 2, 1], false);
		const [a, b, c, d] = WORDS;
		expect(live).toBe(`${a}${HEAD}<0>${b}${HEAD}<1>${c}${HEAD}<2>${d}`);
		expect(stored).toBe(`${a}<0>${b}${MARKER}${BLOCK}${c}<2>${d}`);
		expect(content).not.toContain(HEAD);
	});

	it("counts in a later session only what the passages it reads shortened saved", async () => {
		await using store = await STORES[0]!.open();
		const PROMPT = 10_000;
		// The reply's answer, which the meter counts on top of its prompt: "ok", at the one output token it reports.
		const ANSWER = 1;
		/** The context meter of a session over `manager`, less the message `unsent` after the last reply. */
		const meter = (manager: SessionManager, unsent: string) => {
			const { session } = createTestSession({ sessionManager: manager });
			const entry = seen(manager, unsent);
			if (entry.type !== "message") throw new Error("Expected a message");
			return session.getContextUsage()!.tokens - session.agent.tokenizer.countMessage(entry.message);
		};
		const { made, reopened } = await resumed(store, async manager => {
			const text = WORDS.join(SECRET + BLOCK);
			const replaced = AUTHORS.user(manager, text);
			manager.appendCompaction("summary", undefined, replaced, 100, {
				preserveData: { openaiRemoteCompaction: { provider: "openai", replacementHistory: [] } },
			});
			const key = AUTHORS.user(manager, SECRET);
			const first = AUTHORS.user(manager, text);
			const second = AUTHORS.user(manager, text);
			const reply = AUTHORS.reply(manager, "ok");
			const unsent = AUTHORS.user(manager, text);
			const texts = [replaced, first, second, unsent];
			for (const block of [0, 2]) {
				await manager.appendShakeDelta(shakePlanDelta(texts.map(id => blockShaken(manager, id, block))));
			}
			// Each passage saves 98 tokens. The reply counts none for `replaced`, for which its prompt held the
			// compaction's own history, and none for `unsent`, which came after it.
			const shake = async (items: ProgressiveShakeItem[], tokensRemoved: number, removedInAll: number) => {
				const tokensFreed = items.length * 98;
				await manager.appendShakeDelta({
					...shakePlanDelta(items),
					marker: {
						method: "shake",
						trigger: "idle-timer",
						tokensBefore: PROMPT,
						tokensFreed,
						tokensAfter: PROMPT - tokensFreed,
					},
					anchor: {
						entryId: reply,
						tokensRemoved,
						contextSnapshot: {
							promptTokens: PROMPT,
							nonMessageTokens: 1_000,
							historyRewriteTokensRemoved: removedInAll,
						},
					},
				});
			};
			// The store leaves out the second passage of `key` too, but the first took the marker both lie in.
			const inKey = [passage(manager, key, 0, inside), passage(manager, key, inside, SECRET.length)];
			const middle = [replaced, first, unsent].map(id => blockShaken(manager, id, 1));
			await shake([...inKey.map(region => shaken(region)), ...middle], 294, 294);
			await shake([blockShaken(manager, second, 1)], 98, 392);
			return { key, unsent, live: meter(manager, unsent) };
		});
		expect(made.live).toBe(PROMPT + ANSWER - 392);
		expect(textOf(seen(reopened, made.key))).toBe(NOTE);
		expect(meter(reopened, made.unsent)).toBe(PROMPT + ANSWER - 196);
		const markers = reopened.buildSessionContext({ transcript: true }).messages.flatMap(message => {
			const details = message.role === "custom" ? message.details : undefined;
			return isIdleCompactionMarkerInfo(details) ? [[details.tokensFreed, details.tokensAfter]] : [];
		});
		expect(markers).toEqual([
			[196, PROMPT - 196],
			[0, PROMPT],
		]);
		await reopened.close();
	});
});

describe("a shake of a masked text the store cuts or writes again", () => {
	it("holds for a tool result and a passage longer than a stored text", async () => {
		await using store = await STORES[0]!.open();
		const text = `${SECRET} ${"0123456789".repeat(MAX_PERSIST_CHARS / 10 + 20_000)}`;
		const { made, reopened, content } = await resumed(store, async manager => {
			const user = AUTHORS.user(manager, text);
			const output = AUTHORS["tool result"](manager, text);
			await manager.appendShakeDelta(
				shakePlanDelta([
					shaken(passage(manager, user, 0, 300_000), "head"),
					shaken(result(manager, output), "output"),
				]),
			);
			const left = textOf(seen(manager, user));
			await manager.appendShakeDelta(shakePlanDelta([shaken(passage(manager, user, 0, left.length), "all")]));
			return { user, output };
		});
		expect(textOf(seen(reopened, made.user))).toBe("all");
		expect(textOf(seen(reopened, made.output))).toBe("output");
		expect(content).not.toContain(SECRET);
		await reopened.close();
	});

	// The whole write masks the entry with every secret held now, so a record written before must follow it.
	it("holds after a whole write that masks a secret learned since", async () => {
		await using store = await STORES[0]!.open();
		const text = `Key ${LATER_SECRET}\n${CODE.replace("12345", LATER_SECRET)}\nend`;
		const { made, reopened, content } = await resumed(store, async manager => {
			const id = AUTHORS.user(manager, text);
			const output = AUTHORS["tool result"](manager, text);
			const start = text.indexOf("```");
			const delta = shakePlanDelta([
				shaken(passage(manager, id, start, start + text.lastIndexOf("```") + 3 - start)),
				shaken(result(manager, output)),
			]);
			await manager.appendShakeDelta(delta);
			mask = maskOf({ SERVICE_API_KEY: SECRET, LATER_API_KEY: LATER_SECRET });
			await manager.rewriteEntries();
			return { id, output, live: textOf(seen(manager, id)), digests: liveDigests(delta) };
		});
		expect(made.live).toBe(`Key ${LATER_SECRET}\n${NOTE}\nend`);
		expect(textOf(seen(reopened, made.id))).toBe(`Key [REDACTED:env:LATER_API_KEY]\n${NOTE}\nend`);
		expect(textOf(seen(reopened, made.output))).toBe(NOTE);
		expect(content).not.toContain(LATER_SECRET);
		for (const digest of made.digests) expect(content).not.toContain(digest);
		await reopened.close();
	});

	it("keeps the ids of a record a held value matches", async () => {
		await using store = await STORES[0]!.open();
		const { made, reopened } = await resumed(store, async manager => {
			const id = AUTHORS["tool result"](manager, `out ${SECRET}`);
			mask = maskOf({ SERVICE_API_KEY: SECRET, ENTRY_TOKEN: id });
			await manager.appendShakeDelta({
				at: 5,
				ops: [{ kind: "prune", entryId: id, toolCallId: "call", notice: `gone ${SECRET}` }],
			});
			return id;
		});
		expect(textOf(seen(reopened, made))).toBe(`gone ${MARKER}`);
		await reopened.close();
	});

	// An extension can write a record of this type too, with fields of its own.
	it("stores no secret from a field that is no part of a shake", async () => {
		await using store = await STORES[0]!.open();
		const { made, reopened, content } = await resumed(store, async manager => {
			const held = AUTHORS.user(manager, `${CODE}\nKey ${SECRET}`);
			const plain = AUTHORS.user(manager, `${CODE}\nend`);
			const reply = AUTHORS.reply(manager, "Reading");
			const output = AUTHORS["tool result"](manager, CODE);
			const { at, ops } = shakePlanDelta([
				shaken(passage(manager, held, 0, CODE.length)),
				shaken(passage(manager, plain, 0, CODE.length)),
				shaken(result(manager, output)),
			]);
			const own = { source: { text: SECRET } };
			manager.appendCustomEntry(SHAKE_DELTA_TYPE, {
				at,
				ops: [
					...ops.map(op => ({ ...op, ...own, persisted: { end: 1, digest: SECRET, ...own } })),
					{ kind: "images", entryId: held, digest: SECRET, ...own },
					{ ...ops[0], entryId: "elsewhere", digest: SECRET, ...own },
					{ kind: "later", entryId: held, ...own },
				],
				anchor: {
					entryId: reply,
					tokensRemoved: 1,
					contextSnapshot: { promptTokens: 3, nonMessageTokens: 1, ...own },
					...own,
				},
				...own,
			});
			return { held, plain, reply, output };
		});
		expect(content).not.toContain(SECRET);
		expect(textOf(seen(reopened, made.held))).toBe(`${NOTE}\nKey ${MARKER}`);
		expect(textOf(seen(reopened, made.plain))).toBe(`${NOTE}\nend`);
		expect(textOf(seen(reopened, made.output))).toBe(NOTE);
		expect(seen(reopened, made.reply)).toMatchObject({
			message: { contextSnapshot: { promptTokens: 3, nonMessageTokens: 1 } },
		});
		await reopened.close();
	});
});

describe("a border of a shaken passage inside a held value of 64 characters", () => {
	/** Made up for this test: 64 characters, no real token. */
	const LONG = "Hb4tQw8ZpL2mXc6VnR0sKd7GyF3jUa9eTo5iWq1rBz8uYv2kNx4gMs6hPc0lJf7D";
	const BLOCK = "log(1);\n".repeat(600);
	const WORDS = ["KEEP A\n", "\nDO NOT DELETE THE DATABASE\n", "\nNOR THE BACKUP\n", "\nKEEP B"];

	beforeEach(() => {
		mask = maskOf({ SERVICE_API_KEY: LONG });
	});

	/** How many of the windows of 24 characters of `LONG` `text` holds: a count, so a failure prints no part of it. */
	function heldWindows(text: string): number {
		let count = 0;
		for (let at = 0; at + 24 <= LONG.length; at++) {
			if (text.includes(LONG.slice(at, at + 24))) count++;
		}
		return count;
	}

	async function bordered(text: string, spans: Array<[start: number, end: number]>, writeAgain = false) {
		await using store = await STORES[0]!.open();
		const { made, reopened, content } = await resumed(store, async manager => {
			const id = AUTHORS.reply(manager, text);
			await manager.appendShakeDelta(
				shakePlanDelta(spans.map(([start, end], index) => shaken(passage(manager, id, start, end), `<${index}>`))),
			);
			if (writeAgain) await manager.rewriteEntries();
			return { id, live: textOf(seen(manager, id)) };
		});
		const stored = textOf(seen(reopened, made.id));
		await reopened.close();
		return { live: made.live, stored, windows: heldWindows(content) + heldWindows(stored) };
	}

	it.each([
		{ inside: 9, stored: `lead <0>${MARKER} tail` },
		{ inside: 32, stored: `lead ${MARKER}<0>${MARKER} tail` },
		{ inside: 50, stored: `lead ${MARKER}<0> tail` },
	])(
		"stores a passage whose borders lie $inside characters into the value with no 24 characters of it",
		async ({ inside, stored }) => {
			expect(LONG).toHaveLength(64);
			const text = `lead ${LONG} body ${"x".repeat(200)} ${LONG} tail`;
			const last = text.lastIndexOf(LONG);
			expect(await bordered(text, [[5 + inside, last + inside]])).toEqual({
				live: `lead ${LONG.slice(0, inside)}<0>${LONG.slice(inside)} tail`,
				stored,
				windows: 0,
			});
		},
	);

	it("gives the marker to the first of two passages that meet 32 characters into the value", async () => {
		const text = `lead ${"a".repeat(50)}${LONG}${"b".repeat(50)} tail`;
		const at = text.indexOf(LONG) + 32;
		expect(
			await bordered(text, [
				[5, at],
				[at, text.length - 5],
			]),
		).toEqual({ live: "lead <0><1> tail", stored: "lead <0><1> tail", windows: 0 });
	});

	it("stores no 24 characters of the value when the store writes the shaken text again", async () => {
		const text = `lead ${LONG} body ${"x".repeat(200)} tail`;
		expect(await bordered(text, [[5 + 32, text.indexOf(" tail")]], true)).toEqual({
			live: `lead ${LONG.slice(0, 32)}<0> tail`,
			stored: `lead ${MARKER}<0> tail`,
			windows: 0,
		});
	});

	it.each([
		{ inside: 9, placed: false },
		{ inside: 32, placed: true },
	])(
		"shakes three passages in the order 0, 2, 1 from $inside characters into the value",
		async ({ inside, placed }) => {
			await using store = await STORES[0]!.open();
			const text = WORDS.join(LONG + BLOCK);
			const { made, reopened, content } = await resumed(store, async manager => {
				const id = AUTHORS.user(manager, text);
				for (const block of [0, 2, 1]) {
					const now = textOf(seen(manager, id));
					const start = now.indexOf(WORDS[block]!) + WORDS[block]!.length + inside;
					const end = now.indexOf(WORDS[block + 1]!);
					await manager.appendShakeDelta(shakePlanDelta([shaken(passage(manager, id, start, end), `<${block}>`)]));
				}
				return { id, live: textOf(seen(manager, id)) };
			});
			const stored = textOf(seen(reopened, made.id));
			await reopened.close();
			const [a, b, c, d] = WORDS;
			const head = LONG.slice(0, inside);
			const expected = placed
				? `${a}${MARKER}<0>${b}${MARKER}<1>${c}${MARKER}<2>${d}`
				: `${a}<0>${b}${MARKER}${BLOCK}${c}<2>${d}`;
			expect({ live: made.live, stored, windows: heldWindows(content) + heldWindows(stored) }).toEqual({
				live: `${a}${head}<0>${b}${head}<1>${c}${head}<2>${d}`,
				stored: expected,
				windows: 0,
			});
		},
	);
});
