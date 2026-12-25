import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { canReplayRemoteCompaction } from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { withoutResumeRecord } from "@oh-my-pi/pi-coding-agent/collab/replication-shrink";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { registerSessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { usageReducer } from "@oh-my-pi/pi-coding-agent/session/session-usage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient, SQL } from "bun";
import { dropSessionStoreTables } from "../helpers/sql-session-storage";
import {
	ANTHROPIC_NATIVE_KEPT_NONE,
	deterministic,
	FOLDED_CARD_TYPE,
	foldedCardsReducer,
	FullReadStorage,
	generateEveryKindSession,
	type OpenedSession,
	OPENAI_NATIVE_COMPACTION,
	openAgentSession,
	registerFoldedCards,
	REOPEN_IDS,
	openFullReference,
	user,
	withoutResumeRecords,
} from "./resume-tail-fixture";

for (const reason of [
	"native summary rejected by Anthropic",
	"later compaction before the bound",
	"usage window before retained side calls",
] as const) {
	describe(`real bounded open: ${reason}`, () => {
		it("loads complete history and gives the full open's context, usage and first request", async () => {
			using dir = TempDir.createSync("@omp-resume-bound-");
			registerFoldedCards();
			const undo = deterministic();
			const fixture = await generateEveryKindSession(dir.path(), {
				newest: reason === "native summary rejected by Anthropic" ? "unreplayable" : "keeps",
			});
			undo();
			const manager = await SessionManager.open(fixture.file, dir.path(), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			expect(manager.isHistoryLoaded()).toBe(false);
			if (reason !== "native summary rejected by Anthropic") {
				// A host using complete history can send a new compaction whose replay reaches past this guest's bound.
				const hostFile = dir.join("host.jsonl");
				await Bun.write(hostFile, await Bun.file(fixture.file).bytes());
				const host = await SessionManager.open(hostFile, dir.path(), new FullReadStorage(), {
					suppressBreadcrumb: true,
				});
				const reset = deterministic(REOPEN_IDS);
				try {
					const modelBound = reason === "later compaction before the bound";
					const id = host.appendCompaction(
						"a later summary reaching before the bound",
						undefined,
						modelBound ? "" : fixture.olderRequest,
						1000,
						modelBound
							? { preserveData: ANTHROPIC_NATIVE_KEPT_NONE, providerReplayThroughEntryId: fixture.olderRequest }
							: {},
					);
					const entry = withoutResumeRecord(host.getEntry(id) as CompactionEntry) as CompactionEntry;
					// The copied host has the same session id: release its writer claim before the guest appends.
					await host.close();
					manager.ingestReplicatedEntry(entry);
					manager.appendMessage(user("a request after the host compacted"));
					await manager.flush();
					expect(manager.isHistoryLoaded()).toBe(false);
					if (modelBound) {
						// The native compaction resets usage, so only the model-context reader needs the older replay.
						expect(manager.readReducer(usageReducer).activeModelUsage).toEqual([]);
						expect(() => manager.buildSessionContext()).toThrow(SessionHistoryNotLoadedError);
					} else {
						expect(() => manager.readReducer(usageReducer)).toThrow(SessionHistoryNotLoadedError);
					}
				} finally {
					await host.close();
					reset();
				}
			}
			const bytes = await Bun.file(fixture.file).bytes();
			const answers: string[] = [];
			const requests: string[] = [];
			for (const [storage, supplied] of [
				[new FileSessionStorage(), manager],
				[new FullReadStorage(), undefined],
			] as const) {
				await Bun.write(fixture.file, supplied ? bytes : withoutResumeRecords(bytes));
				const reset = deterministic(REOPEN_IDS + 0x10000);
				const before = { ...SessionManager.transcriptLoads };
				const fences = SessionManager.historyFenceHits.total;
				const opened = await openAgentSession(fixture.file, dir.path(), storage, { sessionManager: supplied });
				try {
					expect(opened.manager.isHistoryLoaded()).toBe(true);
					if (supplied) {
						expect(SessionManager.transcriptLoads.history - before.history).toBe(1);
						expect(SessionManager.historyFenceHits.total - fences).toBeGreaterThan(0);
					}
					const errors: unknown[] = [];
					await initializeExtensions(opened.session, {
						reportSendError: (_action, error) => errors.push(error),
						reportRuntimeError: error => errors.push(error),
					});
					expect(errors).toEqual([]);
					const usage = opened.manager.readReducer(usageReducer);
					if (reason === "usage window before retained side calls") {
						expect(usage.activeModelUsage.map(call => call.input)).toEqual([5, 5, 5]);
					}
					answers.push(JSON.stringify({ messages: opened.session.messages, usage }));
					await opened.session.prompt("the first request after the bounded open");
					expect(opened.requests).toHaveLength(1);
					requests.push(JSON.stringify(opened.requests[0]));
					console.log(
						`bounded fallback ${reason} ${supplied ? "partial" : "full"}: ${JSON.stringify({
							partial: SessionManager.transcriptLoads.partial - before.partial,
							full: SessionManager.transcriptLoads.full - before.full,
							history: SessionManager.transcriptLoads.history - before.history,
							fences: SessionManager.historyFenceHits.total - fences,
						})}`,
					);
				} finally {
					await opened.close();
					reset();
				}
			}
			expect(answers[0]).toBe(answers[1]);
			expect(requests[0]).toBe(requests[1]);
		}, 180_000);
	});
}

// If this regresses, a guest read from its newest compaction's cut on beside a host that holds the session's writer
// slot moves to a sibling under a new id before it reads the entries before the cut: the whole body the sibling needs
// then meets the history fence, flush and close reject, and the guest's entries are in no file.
describe("real bounded open beside a host that holds the session", () => {
	it("reads the complete history, then moves to a sibling holding every entry, and writes neither file it left", async () => {
		using dir = TempDir.createSync("@omp-resume-bound-held-");
		registerFoldedCards();
		const undo = deterministic();
		const fixture = await generateEveryKindSession(dir.path());
		undo();
		const guestBytes = await Bun.file(fixture.file).bytes();
		const reference = await SessionManager.open(fixture.file, dir.path(), new FullReadStorage(), {
			suppressBreadcrumb: true,
		});
		const idsAtOpen = reference.getEntries().map(entry => entry.id);
		await reference.close();
		const manager = await SessionManager.open(fixture.file, dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		expect(manager.isHistoryLoaded()).toBe(false);
		const guestId = manager.getSessionId();
		const moves: Array<{ notice: SessionPersistenceNotice; loaded: boolean }> = [];
		manager.onPersistenceNotice(notice => moves.push({ notice, loaded: manager.isHistoryLoaded() }));
		// A host using complete history, on a copy under the same id, holds the session's writer slot from its write on.
		const hostFile = dir.join("host.jsonl");
		await Bun.write(hostFile, guestBytes);
		const host = await SessionManager.open(hostFile, dir.path(), new FullReadStorage(), {
			suppressBreadcrumb: true,
		});
		const reset = deterministic(REOPEN_IDS);
		let closed = false;
		try {
			const id = host.appendCompaction("a later summary the host holds", undefined, fixture.olderRequest, 1000);
			const hostBytes = await Bun.file(hostFile).bytes();
			manager.ingestReplicatedEntry(withoutResumeRecord(host.getEntry(id) as CompactionEntry) as CompactionEntry);
			const request = manager.appendMessage(user("a request while the host holds the session"));
			await manager.flush();
			const sibling = manager.getSessionFile()!;
			// The move came after the entries before the cut were read, and nothing else moved.
			expect(moves).toEqual([
				{ notice: { reason: "open-elsewhere", from: fixture.file, to: sibling }, loaded: true },
			]);
			expect(manager.getSessionId()).not.toBe(guestId);
			expect(manager.getHeader()?.parentSession).toBe(guestId);
			const whole = await SessionManager.open(sibling, dir.path(), new FullReadStorage(), {
				suppressBreadcrumb: true,
			});
			const oracle = await openFullReference(sibling, dir.path(), await Bun.file(sibling).text());
			try {
				// The sibling read whole is the guest's session: every entry the guest had at open, then its two.
				expect(whole.getEntries().map(entry => entry.id)).toEqual([...idsAtOpen, id, request]);
				expect(JSON.stringify(whole.getEntries())).toBe(JSON.stringify(manager.getEntries()));
				expect(whole.getSessionId()).toBe(manager.getSessionId());
				expect(whole.getHeader()?.parentSession).toBe(guestId);
				expect(whole.getLeafId()).toBe(request);
				expect(JSON.stringify(whole.buildSessionContext())).toBe(JSON.stringify(manager.buildSessionContext()));
				expect(manager.buildSessionContext()).toEqual(oracle.buildSessionContext());
				expect(whole.buildSessionContext()).toEqual(oracle.buildSessionContext());
				expect(manager.getUsageStatistics()).toEqual(oracle.getUsageStatistics());
			} finally {
				await oracle.close();
				await whole.close();
			}
			closed = true;
			await manager.close();
			expect(await Bun.file(fixture.file).bytes()).toEqual(guestBytes);
			expect(await Bun.file(hostFile).bytes()).toEqual(hostBytes);
		} finally {
			if (!closed) await manager.close();
			await host.close();
			reset();
		}
	}, 180_000);
});

// If this regresses, a switch into a session read from its newest compaction's cut on fails, or reads history it does
// not need. An Anthropic model cannot replay an OpenAI-native newest compaction: its context starts at the older one,
// before the cut, so the switch must read the history before the cut; it threw SessionHistoryNotLoadedError and rolled
// back instead. Resume records written under other declarations serve no reader, so the switch reads that history
// too. A newest compaction the model replays needs none of it.
describe("real bounded open on a session switch", () => {
	for (const shape of ["unreplayable", "changed carry rule", "keeps"] as const) {
		it(`gives the full read's context and reads history only where it needs it (${shape})`, async () => {
			using dir = TempDir.createSync("@omp-resume-bound-switch-");
			registerFoldedCards();
			const undo = deterministic();
			const fixture = await generateEveryKindSession(dir.path(), {
				newest: shape === "unreplayable" ? "unreplayable" : "keeps",
			});
			undo();
			if (shape === "changed carry rule") registerCarryRule(FOLDED_CARD_TYPE, "all");
			try {
				const bytes = await Bun.file(fixture.file).bytes();
				const contexts: string[] = [];
				for (const [index, storage] of [new FileSessionStorage(), new FullReadStorage()].entries()) {
					const partial = !(storage instanceof FullReadStorage);
					await Bun.write(fixture.file, partial ? bytes : withoutResumeRecords(bytes));
					const reset = deterministic(REOPEN_IDS);
					// The session the switch leaves is in the same directory, so the switch asks for no cwd change.
					const start = SessionManager.create(dir.path(), dir.join(`start-${index}`), storage, {
						suppressBreadcrumb: true,
					});
					start.appendMessage(user("the session the switch leaves"));
					await start.ensureOnDisk();
					const startFile = start.getSessionFile()!;
					await start.close();
					let opened: OpenedSession | undefined;
					try {
						opened = await openAgentSession(startFile, dir.path(), storage);
						const before = { ...SessionManager.transcriptLoads };
						const switched = await opened.session
							.switchSession(fixture.file)
							.catch((error: unknown) => String(error));
						const readsHistory = partial && shape !== "keeps";
						expect({
							switched,
							file: opened.manager.getSessionFile(),
							partial: SessionManager.transcriptLoads.partial - before.partial,
							full: SessionManager.transcriptLoads.full - before.full,
							history: SessionManager.transcriptLoads.history - before.history,
							historyLoaded: opened.manager.isHistoryLoaded(),
							// The generated session names its model at its start, before the newest compaction's cut:
							// the partial switch restores it from the stored state.
							model: opened.session.model?.id,
						}).toEqual({
							switched: true,
							file: fixture.file,
							partial: partial ? 1 : 0,
							full: partial ? 0 : 1,
							history: readsHistory ? 1 : 0,
							historyLoaded: !partial || readsHistory,
							model: "claude-sonnet-4-6",
						});
						contexts.push(JSON.stringify(opened.session.messages));
					} finally {
						await opened?.close();
						reset();
					}
				}
				expect(contexts[0]).toBe(contexts[1]);
				// The Anthropic context of the OpenAI-native compaction starts at the older summary.
				expect(contexts[0]).toContain(shape === "unreplayable" ? "summary one" : "summary two");
			} finally {
				registerFoldedCards();
			}
		}, 180_000);
	}
});

/** Replays the generated session's OpenAI-native newest compaction (`canReplayRemoteCompaction`). */
const GPT = bundledModel("openai", "gpt-5.4");
/** Cannot replay it: its context starts at the older compaction, before the cut. */
const CLAUDE = bundledModel("anthropic", "claude-sonnet-4-5");

function bundledModel(provider: "openai" | "anthropic", id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected the bundled model ${provider}/${id}`);
	return model;
}

/** Where the target of a switch below is stored: a SQL or Redis store holds the file's bytes under the file's own path. */
const SWITCH_STORES = [
	{ store: "file", url: "file" },
	{ store: "sqlite", url: "sqlite" },
	{ store: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ store: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
	{ store: "redis", url: process.env.OMP_TEST_REDIS_URL },
] as const;

const MODEL_SWITCHES = [
	{
		name: "the departing model replays the newest compaction and the adopted model does not",
		newest: "unreplayable",
		departing: GPT,
		target: CLAUDE,
		readsHistory: true,
	},
	{
		name: "the adopted model replays the newest compaction and the departing model does not",
		newest: "unreplayable",
		departing: CLAUDE,
		target: GPT,
		readsHistory: false,
	},
	{
		name: "the target's project gives an extension reducer other settings",
		newest: "keeps",
		departing: CLAUDE,
		target: CLAUDE,
		readsHistory: true,
		projectSettings: true,
	},
] as const;

/** Run-unique, read before any case fixes the clock. */
const SWITCH_RUN = `${process.pid}_${Date.now().toString(36)}`;
let switchTables = 0;

/**
 * A store of its own (a fresh SQL table, a fresh Redis key prefix) holding `bytes` at `key` as a long session stores
 * them: two lines, then 64 KiB appends. The store returned was opened after the writes, so it has read nothing yet.
 */
async function storeHolding(
	store: "sqlite" | "postgres" | "mysql" | "redis",
	url: string,
	dir: TempDir,
	key: string,
	bytes: Uint8Array,
): Promise<{ storage: SessionStorage; close: () => Promise<void> }> {
	let open: () => Promise<SessionStorage>;
	let close: () => Promise<void>;
	if (store === "redis") {
		const client = new RedisClient(url);
		const prefix = `omp-switch:${crypto.randomUUID()}:`;
		open = () => RedisSessionStorage.create({ client, prefix });
		close = async () => {
			const keys = (await client.send("KEYS", [`${prefix}*`])) as string[];
			if (keys.length > 0) await client.send("DEL", keys);
			client.close();
		};
	} else {
		const table = `omp_switch_${SWITCH_RUN}_${switchTables++}`;
		const client = new SQL(store === "sqlite" ? `sqlite:${dir.join(`${table}.sqlite`)}` : url);
		open = () => SqlSessionStorage.create({ client, table });
		close = async () => {
			await dropSessionStoreTables(client, table);
			await client.end();
		};
	}
	const holder = await open();
	let head = 0;
	for (let lines = 0; lines < 2; lines++) head = bytes.indexOf(0x0a, head) + 1;
	await holder.writeText(key, Buffer.from(bytes.subarray(0, head)).toString("utf8"));
	const writer = holder.openWriter(key);
	for (let at = head; at < bytes.length;) {
		const newline = bytes.indexOf(0x0a, Math.min(at + 64 * 1024, bytes.length) - 1);
		const end = newline === -1 ? bytes.length : newline + 1;
		await writer.append(Buffer.from(bytes.subarray(at, end)).toString("utf8"));
		at = end;
	}
	await writer.close();
	await holder.drain();
	return { storage: await open(), close };
}

// If this regresses, a switch builds the target's context for the departing model and reads history before the
// newest compaction's cut that the model it adopts does not need; or a switch to another project checks the target's
// stored reader states before the host loads that project's settings, which an extension reducer's declaration reads.
describe("real bounded open on a switch between models and projects", () => {
	for (const row of MODEL_SWITCHES) {
		for (const { store, url } of SWITCH_STORES) {
			it.skipIf(!url)(
				`gives the full read's context and reads history only where it needs it: ${row.name} (${store})`,
				async () => {
					using dir = TempDir.createSync("@omp-resume-bound-models-");
					expect([GPT, CLAUDE].map(model => canReplayRemoteCompaction(OPENAI_NATIVE_COMPACTION, model))).toEqual([
						true,
						false,
					]);
					let settings = "the departing project's";
					registerFoldedCards();
					if ("projectSettings" in row) registerSessionReducer(foldedCardsReducer, { settings: () => settings });
					const authStorage = await AuthStorage.create(":memory:");
					try {
						authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
						authStorage.keys.setRuntime("openai", "openai-test-key");
						const modelRegistry = new ModelRegistry(authStorage);
						const targetDir = "projectSettings" in row ? dir.join("target-project") : dir.path();
						await fs.mkdir(targetDir, { recursive: true });
						const undo = deterministic();
						const fixture = await generateEveryKindSession(targetDir, { newest: row.newest });
						undo();
						// The model the target names: the switch restores it.
						const undoAppend = deterministic(REOPEN_IDS / 2);
						const writer = await SessionManager.open(fixture.file, targetDir, new FullReadStorage(), {
							suppressBreadcrumb: true,
						});
						writer.appendModelChange(`${row.target.provider}/${row.target.id}`);
						await writer.close();
						undoAppend();
						const bytes = await Bun.file(fixture.file).bytes();
						const contexts: string[] = [];
						for (const partial of [true, false]) {
							settings = "the departing project's";
							await Bun.write(fixture.file, partial ? bytes : withoutResumeRecords(bytes));
							const held =
								partial && store !== "file"
									? await storeHolding(store, url ?? "", dir, fixture.file, bytes)
									: undefined;
							const storage = held?.storage ?? (partial ? new FileSessionStorage() : new FullReadStorage());
							const reset = deterministic(REOPEN_IDS);
							let session: AgentSession | undefined;
							try {
								const start = SessionManager.create(dir.path(), dir.join(`start-${partial}`), storage, {
									suppressBreadcrumb: true,
								});
								start.appendModelChange(`${row.departing.provider}/${row.departing.id}`);
								start.appendMessage(user("the session the switch leaves"));
								await start.ensureOnDisk();
								const startFile = start.getSessionFile()!;
								await start.close();
								session = new AgentSession({
									agent: new Agent({
										initialState: { model: row.departing, systemPrompt: ["Test"], tools: [], messages: [] },
									}),
									sessionManager: await SessionManager.open(startFile, dir.path(), storage, {
										suppressBreadcrumb: true,
									}),
									settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
									modelRegistry,
								});
								const before = { ...SessionManager.transcriptLoads };
								const switched = await session
									.switchSession(fixture.file, {
										// The host loads the target project's settings, as `settings.reloadForCwd` does.
										onCwdChange: async () => {
											settings = "the target project's";
											return true;
										},
									})
									.catch((error: unknown) => String(error));
								// Redis refreshes on read, so it resumes by a whole read ("Resume from the newest
								// compaction" in docs/session.md): no history read apart, the full read's context.
								const ranged = partial && store !== "redis";
								const readsHistory = ranged && row.readsHistory;
								expect({
									switched,
									model: session.model && `${session.model.provider}/${session.model.id}`,
									partial: SessionManager.transcriptLoads.partial - before.partial,
									full: SessionManager.transcriptLoads.full - before.full,
									history: SessionManager.transcriptLoads.history - before.history,
									historyLoaded: session.sessionManager.isHistoryLoaded(),
								}).toEqual({
									switched: true,
									model: `${row.target.provider}/${row.target.id}`,
									partial: ranged ? 1 : 0,
									full: ranged ? 0 : 1,
									history: readsHistory ? 1 : 0,
									historyLoaded: !ranged || readsHistory,
								});
								contexts.push(JSON.stringify(session.messages));
							} finally {
								await session?.dispose();
								await held?.close();
								reset();
							}
						}
						expect(contexts[0]).toBe(contexts[1]);
						// Claude's context of the OpenAI-native compaction starts at the older summary; GPT's at the newest.
						if (row.newest === "unreplayable") {
							expect(contexts[0]!.includes("summary one")).toBe(row.target === CLAUDE);
						}
					} finally {
						authStorage.close();
						registerFoldedCards();
					}
				},
				180_000,
			);
		}
	}
});
