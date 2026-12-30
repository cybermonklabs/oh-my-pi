import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent, RESCUE_SHAKE_CONFIG } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, UserMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { TRANSCRIPT_READ_CAP } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { FileEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	type SessionStorage,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, openLeaseDb, STILL } from "./sql-session-lease-fixture";

const BACKENDS = [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS];
const ORIGINAL = "SYNTHETIC_COVERED_OUTPUT_S6R8";
const REVISED = "SYNTHETIC_REVISED_OUTPUT_M4E7";
const RETAINED = "SYNTHETIC_RETAINED_TURN_K2L8";
const SUMMARY = `Compaction quoted ${ORIGINAL}`;
const REFUSED_REWRITE = "test store refused this rewrite";
const PRUNED = "[Uneventful result elided]";
const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
if (!bundled) throw new Error("Expected the bundled Anthropic model");
const MODEL = bundled;
const USAGE = {
	input: 100,
	output: 10,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 110,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

type Journal = FileEntry[];
type Rewrite = { entries: Journal; landed: boolean };
type Seed = "note" | "oversized note" | "thinking" | "image" | "tool result" | "oversized tool result";

function readJournal(body: string): Journal {
	const entries = body
		.trim()
		.split("\n")
		.map(line => JSON.parse(line) as FileEntry);
	if (!entries.some(entry => entry.type === "session")) throw new Error("UNKNOWN: stored journal header missing");
	return entries;
}

function entryAt(entries: readonly FileEntry[], id: string): SessionEntry {
	const entry = entries.find((entry): entry is SessionEntry => entry.type !== "session" && entry.id === id);
	if (!entry) throw new Error(`UNKNOWN: stored entry ${id} missing`);
	return entry;
}

function invalidationRecords(entries: Journal, id: string): string[] {
	return entries.flatMap(entry => {
		if (entry.type !== "custom" || entry.customType !== "compaction_invalidated") return [];
		const data = entry.data as { compactionIds: string[] };
		if (!data.compactionIds.includes(id)) return [];
		expect(data).toEqual({ compactionIds: [id] });
		return [entry.id];
	});
}

function userMessage(content: UserMessage["content"]): UserMessage {
	return { role: "user", content, timestamp: Date.now() };
}

function assistantMessage(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: MODEL.api,
		provider: MODEL.provider,
		model: MODEL.id,
		usage: USAGE,
		stopReason,
		timestamp: Date.now(),
	};
}

function seedCoveredEntry(manager: SessionManager, seed: Seed): string {
	// Each block fits the persistence cap, but together they require a whole rewrite.
	const largeBlocks = seed.startsWith("oversized")
		? Array.from({ length: 10 }, (_, index) => ({
				type: "text" as const,
				text: `${index} ${"match line\n".repeat(40_000)}`,
			}))
		: [];
	if (seed === "note" || seed === "oversized note") {
		return manager.appendCustomMessageEntry(
			"covered_note",
			seed === "note" ? ORIGINAL : [{ type: "text", text: ORIGINAL }, ...largeBlocks],
			true,
		);
	}
	if (seed === "image") {
		return manager.appendMessage(
			userMessage([
				{ type: "text", text: ORIGINAL },
				{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo" },
			]),
		);
	}
	manager.appendMessage(userMessage("Check the work"));
	if (seed === "thinking") {
		return manager.appendMessage(
			assistantMessage([
				{ type: "thinking", thinking: ORIGINAL },
				{ type: "text", text: "visible answer" },
			]),
		);
	}
	manager.appendMessage(
		assistantMessage([{ type: "toolCall", id: "call1", name: "grep", arguments: { pattern: "TODO" } }], "toolUse"),
	);
	return manager.appendMessage({
		role: "toolResult",
		toolCallId: "call1",
		toolName: "grep",
		content: [{ type: "text", text: `${ORIGINAL}\n${"match line\n".repeat(500)}` }, ...largeBlocks],
		isError: false,
		useless: seed === "tool result",
		timestamp: Date.now(),
	});
}

function reviseNote(manager: SessionManager, target: string): void {
	manager.updateEntryBody(target, entry => {
		if (entry.type !== "custom_message") throw new Error("UNKNOWN: expected the covered note");
		entry.content = REVISED;
	});
}

interface Fixture {
	manager: SessionManager;
	session: AgentSession;
	storage: SessionStorage;
	other: SessionStorage;
	file: string;
	readAt: () => Promise<string>;
	reopen: (compaction: string) => Promise<string>;
	rewrites: Rewrite[];
	refuseNextRewrite: () => void;
	refusePruneAppends: () => () => number;
}

async function withJournal(
	{ adapter, url }: (typeof BACKENDS)[number],
	run: (fixture: Fixture) => Promise<void>,
): Promise<void> {
	using dir = TempDir.createSync("@omp-fork4b-compaction-inline-");
	await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url!);
	const storage: SessionStorage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
	const other: SessionStorage = db ? await db.open({ claims: false }) : new FileSessionStorage();
	const cwd = db?.dir.path() ?? dir.path();
	const manager = SessionManager.create(cwd, cwd, storage, { suppressBreadcrumb: true });
	const auth = await AuthStorage.create(":memory:");
	const rewrites: Rewrite[] = [];
	let refuseNext = false;
	let refusePrune = false;
	let refusedPrunes = 0;
	const writeLines = storage.writeLinesAtomic?.bind(storage);
	const writeText = storage.writeTextAtomic.bind(storage);
	storage.writeLinesAtomic = async (at, lines, options?: WriteTextAtomicOptions) => {
		const body = Array.from(lines);
		const rewrite = { entries: readJournal(body.join("")), landed: false };
		rewrites.push(rewrite);
		if (refuseNext) {
			refuseNext = false;
			throw new Error(REFUSED_REWRITE);
		}
		await (writeLines ? writeLines(at, body, options) : writeText(at, body.join(""), options));
		rewrite.landed = true;
	};

	const openWriter = storage.openWriter.bind(storage);
	storage.openWriter = (at, options) => {
		const writer = openWriter(at, options);
		const admit = (chunk: string) => {
			if (!refusePrune || !chunk.includes('"customType":"tool_result_prune"')) return;
			refusedPrunes++;
			throw new Error("test store refused the standalone prune append");
		};
		return {
			append: (chunk, spend) => {
				admit(chunk);
				return writer.append(chunk, spend);
			},
			appendSync:
				writer.appendSync &&
				((chunk, spend) => {
					admit(chunk);
					writer.appendSync!(chunk, spend);
				}),
			flush: () => writer.flush(),
			flushSync: () => writer.flushSync?.(),
			isOpen: () => writer.isOpen(),
			close: () => writer.close(),
			getError: () => writer.getError(),
		};
	};
	const agent = new Agent({ initialState: { model: MODEL, systemPrompt: ["Test"], tools: [], messages: [] } });
	const session = new AgentSession({
		agent,
		sessionManager: manager,
		settings: Settings.isolated({
			"compaction.enabled": false,
			"compaction.experimentalContextManagement": false,
			"compaction.dropUseless": true,
			"compaction.supersedeReads": true,
		}),
		modelRegistry: new ModelRegistry(auth),
	});
	try {
		await manager.ensureOnDisk();
		const file = manager.getSessionFile();
		if (!file) throw new Error("UNKNOWN: session manager did not publish a journal");
		const readAt = async () => {
			const body = db ? (await db.row(file))?.content : await Bun.file(file).text();
			if (!body) throw new Error(`UNKNOWN: stored session body missing at ${file}`);
			return body;
		};
		const reopen = async (compaction: string) => {
			await other.refresh?.({ paths: [file] });
			const fresh = await SessionManager.open(file, cwd, other, { suppressBreadcrumb: true, throwIfMissing: true });
			try {
				await fresh.loadHistory();
				expect(entryAt(readJournal(await readAt()), compaction).type).toBe("compaction");
				fresh.branch(compaction);
				return JSON.stringify(fresh.buildSessionContext().messages);
			} finally {
				await fresh.close();
			}
		};
		await run({
			manager,
			session,
			storage,
			other,
			file,
			readAt,
			reopen,
			rewrites,
			refuseNextRewrite: () => {
				refuseNext = true;
			},
			refusePruneAppends: () => {
				refusePrune = true;
				return () => refusedPrunes;
			},
		});
	} finally {
		try {
			await session.dispose();
		} finally {
			auth.close();
		}
	}
}

async function addSummary(fixture: Fixture, seed: Seed) {
	const { manager, readAt, reopen } = fixture;
	const target = seedCoveredEntry(manager, seed);
	const kept = manager.appendMessage(userMessage(RETAINED));
	const compaction = manager.appendCompaction(SUMMARY, undefined, kept, 10_000, { method: "soft" });
	await manager.flush();
	const entries = readJournal(await readAt());
	const before = entryAt(entries, target);
	expect(JSON.stringify(before).includes(ORIGINAL)).toBe(true);
	expect(entryAt(entries, compaction)).toMatchObject({ firstKeptEntryId: kept, summary: SUMMARY });
	const oldRequest = await reopen(compaction);
	expect(oldRequest).toContain(SUMMARY);
	expect(oldRequest).toContain(RETAINED);
	expect(invalidationRecords(entries, compaction)).toEqual([]);
	return { target, kept, compaction, before };
}

interface InlineCase {
	name: string;
	seed: Seed;
	change(fixture: Fixture, target: string, kept: string): Promise<void>;
	changed(entry: SessionEntry): boolean;
}

const inlineCases: InlineCase[] = [
	{
		name: "updateEntryBody",
		seed: "note",
		async change({ manager }, target) {
			reviseNote(manager, target);
			await manager.rewriteEntries();
		},
		changed: entry => entry.type === "custom_message" && entry.content === REVISED,
	},
	{
		name: "patchEntriesWith on an oversized entry",
		seed: "oversized note",
		async change({ manager }, target) {
			expect(await manager.patchEntriesWith(() => [{ entryId: target, entry: { content: REVISED } }])).toBe(true);
		},
		changed: entry => entry.type === "custom_message" && entry.content === REVISED,
	},
	{
		name: "pending inline edit after a refused rewrite",
		seed: "note",
		async change({ manager, readAt, refuseNextRewrite }, target) {
			const before = await readAt();
			reviseNote(manager, target);
			refuseNextRewrite();
			await expect(manager.rewriteEntries()).rejects.toThrow(REFUSED_REWRITE);
			expect(await readAt()).toBe(before);
			expect(manager.getEntry(target)).toMatchObject({ content: REVISED });
			await manager.rewriteEntries();
		},
		changed: entry => entry.type === "custom_message" && entry.content === REVISED,
	},
	{
		name: "shake thinking",
		seed: "thinking",
		async change({ session }) {
			expect((await session.shake("thinking")).thinkingBlocksDropped).toBe(1);
		},
		changed: entry =>
			entry.type === "message" &&
			entry.message.role === "assistant" &&
			entry.message.content.length === 1 &&
			entry.message.content[0]?.type === "text" &&
			entry.message.content[0].text === "visible answer",
	},
	{
		name: "elide on an oversized result shared with a compacted branch",
		seed: "oversized tool result",
		async change({ manager, session }, _target, kept) {
			manager.branch(kept);
			expect((await session.shake("elide", { config: RESCUE_SHAKE_CONFIG })).toolResultsDropped).toBe(1);
		},
		changed: entry =>
			entry.type === "message" &&
			entry.message.role === "toolResult" &&
			entry.message.prunedAt !== undefined &&
			JSON.stringify(entry.message.content).includes("[shaken ~") &&
			!JSON.stringify(entry.message.content).includes(ORIGINAL),
	},
	{
		name: "prune shared output when the standalone prune append is refused",
		seed: "tool result",
		async change(fixture, target, kept) {
			const { manager, session, readAt, refusePruneAppends } = fixture;
			manager.branch(kept);
			session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
			const refusedPruneAppends = refusePruneAppends();
			const reply = assistantMessage([{ type: "text", text: "Continuing." }]);
			session.agent.emitExternalEvent({ type: "message_end", message: reply });
			session.agent.emitExternalEvent({ type: "agent_end", messages: [reply] });
			await session.waitForIdle();
			expect(JSON.stringify(manager.getEntry(target))).toContain(PRUNED);
			expect(refusedPruneAppends(), "UNKNOWN: standalone prune append was never attempted").toBeGreaterThan(0);
			const persisted = readJournal(await readAt());
			expect(JSON.stringify(entryAt(persisted, target))).toContain(ORIGINAL);
			expect(persisted.some(entry => entry.type === "custom" && entry.customType === "tool_result_prune")).toBe(
				false,
			);
			await manager.rewriteEntries();
		},
		changed: entry =>
			entry.type === "message" &&
			entry.message.role === "toolResult" &&
			entry.message.prunedAt !== undefined &&
			entry.message.content[0]?.type === "text" &&
			entry.message.content[0].text === PRUNED,
	},
	{
		name: "image strip",
		seed: "image",
		async change({ session }) {
			expect((await session.dropImages()).removed).toBe(1);
		},
		changed: entry =>
			entry.type === "message" &&
			entry.message.role === "user" &&
			JSON.stringify(entry.message.content) === JSON.stringify([{ type: "text", text: ORIGINAL }]),
	},
];

for (const backend of BACKENDS) {
	describe.skipIf(!backend.url)(`fork 4b summary invalidation on ${backend.adapter}`, () => {
		it("keeps the summary after a whole rewrite with untouched inputs", async () => {
			await withJournal(backend, async fixture => {
				const { manager, readAt, reopen } = fixture;
				const { compaction, target, before } = await addSummary(fixture, "note");
				const firstWrite = fixture.rewrites.length;
				await manager.rewriteEntries();
				const rewrite = fixture.rewrites.slice(firstWrite).find(write => write.landed);
				if (!rewrite) throw new Error("UNKNOWN: whole rewrite did not reach the store");
				expect(entryAt(rewrite.entries, target)).toEqual(before);
				expect(invalidationRecords(readJournal(await readAt()), compaction)).toEqual([]);
				expect(await reopen(compaction)).toContain(SUMMARY);
			});
		});

		for (const row of inlineCases) {
			it(`invalidates a summary in the whole write for ${row.name}`, async () => {
				await withJournal(backend, async fixture => {
					const { manager, readAt, reopen, rewrites } = fixture;
					const { target, kept, compaction, before } = await addSummary(fixture, row.seed);
					expect(row.changed(before)).toBe(false);
					if (row.seed === "image") expect(JSON.stringify(before)).toContain('"type":"image"');
					if (row.seed.startsWith("oversized")) {
						expect(Buffer.byteLength(JSON.stringify(before))).toBeGreaterThan(TRANSCRIPT_READ_CAP);
					}
					const firstWrite = rewrites.length;
					await row.change(fixture, target, kept);
					await manager.flush();
					const rewrite = rewrites
						.slice(firstWrite)
						.find(write => write.landed && row.changed(entryAt(write.entries, target)));
					if (!rewrite) throw new Error("UNKNOWN: no whole write carried the changed covered entry");
					expect(
						rewrite.entries.some(entry => entry.type === "custom" && entry.customType === "entry_patch"),
					).toBe(false);
					const persisted = readJournal(await readAt());
					expect(row.changed(entryAt(persisted, target))).toBe(true);
					const reopened = await reopen(compaction);
					expect(reopened).toContain(RETAINED);
					expect(reopened).not.toContain(SUMMARY);
					const invalidations = invalidationRecords(rewrite.entries, compaction);
					expect(invalidations).toHaveLength(1);
					expect(invalidationRecords(persisted, compaction)).toEqual(invalidations);
				});
			}, 60_000);
		}

		for (const kind of ["entry_patch", "tool_result_prune"] as const) {
			it(`preserves invalidation when an independent writer's ${kind} is folded`, async () => {
				await withJournal(backend, async fixture => {
					const { manager, session, storage, other, file, readAt, reopen, rewrites } = fixture;
					const seed = kind === "entry_patch" ? "note" : "tool result";
					const target = seedCoveredEntry(manager, seed);
					const kept = manager.appendMessage(userMessage(RETAINED));
					await manager.flush();
					await other.refresh?.({ paths: [file] });
					const independent = await SessionManager.open(file, path.dirname(file), other, {
						suppressBreadcrumb: true,
						throwIfMissing: true,
					});
					try {
						expect(independent.getEntry(target)?.type).toBe(
							kind === "entry_patch" ? "custom_message" : "message",
						);
						const compaction = manager.appendCompaction(SUMMARY, undefined, kept, 10_000, { method: "soft" });
						await manager.flush();
						expect(independent.getEntry(compaction)).toBeUndefined();
						expect(await reopen(compaction)).toContain(SUMMARY);
						await session.dispose();
						const prunedAt = Date.now();
						const data =
							kind === "entry_patch"
								? { patches: [{ entryId: target, entry: { content: REVISED } }] }
								: { results: [{ entryId: target, notice: REVISED, prunedAt }] };
						const recordId = "independent_redaction";
						const record = {
							type: "custom",
							customType: kind,
							id: recordId,
							parentId: kept,
							timestamp: new Date().toISOString(),
							data,
						};
						const writer = other.openWriter(file);
						try {
							await writer.append(`${JSON.stringify(record)}\n`);
						} finally {
							await writer.close();
						}
						await other.drain();
						const withRecord = readJournal(await readAt());
						expect(entryAt(withRecord, recordId)).toMatchObject({ data });
						expect(JSON.stringify(entryAt(withRecord, target))).toContain(ORIGINAL);
						expect(invalidationRecords(withRecord, compaction)).toEqual([]);

						await storage.refresh?.({ paths: [file] });
						const folder = await SessionManager.open(file, path.dirname(file), storage, {
							suppressBreadcrumb: true,
							throwIfMissing: true,
						});
						try {
							if (backend.adapter === "file") folder.claimForWriting();
							else await folder.claimOpenedSession();
							await folder.loadHistory();
							folder.branch(compaction);
							expect(folder.getEntry(recordId)).toMatchObject({ data });
							const effective = folder.getEntry(target);
							if (!effective) throw new Error("UNKNOWN: the covered entry disappeared on load");
							const effectiveLine = JSON.stringify(effective);
							expect(effectiveLine).toContain(REVISED);
							expect(effectiveLine).not.toContain(ORIGINAL);

							// The independent writer's fold removes the only persisted invalidation trigger.
							const folded = withRecord
								.filter(entry => entry.type === "session" || entry.id !== recordId)
								.map(entry =>
									entry.type !== "session" && entry.id === target ? effectiveLine : JSON.stringify(entry),
								)
								.join("\n");
							await other.writeText(file, `${folded}\n`);
							await other.drain();
							const onDisk = readJournal(await readAt());
							expect(onDisk.some(entry => entry.type === "custom" && entry.id === recordId)).toBe(false);
							expect(entryAt(onDisk, target)).toEqual(JSON.parse(effectiveLine));
							expect(invalidationRecords(onDisk, compaction)).toEqual([]);
							expect(await folder.takeInForeignWrites(), "UNKNOWN: folded record was not read").toBe(true);
							const emptied = kind === "entry_patch" ? { patches: [] } : { results: [] };
							expect(folder.getEntry(recordId)).toMatchObject({ data: emptied });
							const firstWrite = rewrites.length;
							await folder.rewriteEntries();
							await folder.flush();
							const rewrite = rewrites.slice(firstWrite).find(write => write.landed);
							if (!rewrite) throw new Error("UNKNOWN: the fold was never republished");
							expect(entryAt(rewrite.entries, recordId)).toMatchObject({ data: emptied });
							expect(JSON.stringify(entryAt(rewrite.entries, target))).toContain(REVISED);
							const rebuilt = await reopen(compaction);
							expect(rebuilt).toContain(RETAINED);
							expect(rebuilt).not.toContain(SUMMARY);
							expect(rebuilt).toContain(REVISED);
							const invalidations = invalidationRecords(rewrite.entries, compaction);
							expect(invalidations).toHaveLength(1);
							expect(invalidationRecords(readJournal(await readAt()), compaction)).toEqual(invalidations);
						} finally {
							await folder.close();
						}
					} finally {
						await independent.close();
					}
				});
			}, 60_000);
		}
	});
}
