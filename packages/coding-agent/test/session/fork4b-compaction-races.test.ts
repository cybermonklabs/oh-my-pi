import { describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { invalidateMessageCache } from "@oh-my-pi/pi-agent-core/compaction/message-cache";
import type { AssistantMessage, Model, UserMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { servingRouteKey } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionMaintenance, type SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { sessionlessTicket } from "../helpers/send-ticket";
import { LEASE_BACKENDS, openLeaseDb, STILL } from "./sql-session-lease-fixture";

const WINDOW = 100_000;
const THRESHOLD = 50_000;
const REVOKED = "SYNTHETICREVOKEDARMEDN4V2";
const OTHER_SPAN = "48679246231";
const PUBLIC = "SYNTHETIC_PUBLIC_ARMED_C7J5";
const RETAINED = "SYNTHETIC_RETAINED_TURN_L7V8";
const DRIVER_REPLY = "SYNTHETIC_CONTESTED_WRITE_REPLY_K8S2";
const VERIFY_TURN = "SYNTHETIC_VERIFY_RECONCILED_HISTORY_P5M1";
const SAFE_SUMMARY = "Summary generated from the revised conversation";
const STALE_SUMMARY = `Summary quoting ${REVOKED}`;
const SOURCE_WITNESS = "reconcile_source_witness";
const NOTE_ID = "note";
const ID = "01a1f100-0000-7000-8000-000000004b01";
const TIMESTAMP = "2026-12-25T00:00:00.000Z";
const BACKENDS = [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS];

function line(record: object): string {
	return `${JSON.stringify({ timestamp: TIMESTAMP, ...record })}\n`;
}

function user(content: string): UserMessage {
	return { role: "user", content, timestamp: Date.now() };
}

function assistant(text: string, model: Model): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: {
			input: 10_000,
			output: 100,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 10_100,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

function noteBody(span: string): string {
	return `${span} ${PUBLIC} ${"conversation ".repeat(8_000)}`;
}

function changeNote(manager: SessionManager, content: string): void {
	manager.updateEntryBody(NOTE_ID, entry => {
		if (entry.type !== "message" || entry.message.role !== "user") throw new Error("UNKNOWN: user note missing");
		entry.message.content = content;
		invalidateMessageCache(entry.message);
	});
}

function compactions(body: string) {
	return body
		.trim()
		.split("\n")
		.map(row => JSON.parse(row) as FileEntry)
		.filter(entry => entry.type === "compaction");
}

async function withJournal(
	{ adapter, url }: (typeof BACKENDS)[number],
	span: string,
	run: (fixture: {
		manager: SessionManager;
		storage: SessionStorage;
		other: SessionStorage;
		file: string;
		readAt: (file: string) => Promise<string>;
		model: Model;
		modelRegistry: ModelRegistry;
	}) => Promise<void>,
): Promise<void> {
	using dir = TempDir.createSync("@omp-fork4b-compaction-race-");
	await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url!);
	const storage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
	const other: SessionStorage = db ? await db.open({ claims: false }) : new FileSessionStorage();
	const cwd = db?.dir.path() ?? dir.path();
	const file = path.join(cwd, `2026-12-25T00-00-00-000Z_${ID}.jsonl`);
	const readAt = async (at: string): Promise<string> => {
		const body = db ? (await db.row(at))?.content : await Bun.file(at).text();
		if (!body?.includes('"type":"session"')) throw new Error(`UNKNOWN: session journal missing at ${at}`);
		return body;
	};
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("Expected the bundled Anthropic model");
	const model: Model = { ...bundled, contextWindow: WINDOW };
	const journal =
		line({ type: "session", version: 3, id: ID, cwd }) +
		[
			[NOTE_ID, null, user(noteBody(span))],
			["answer", NOTE_ID, assistant("response ".repeat(8_000), model)],
			["recent", "answer", user("conversation ".repeat(8_000))],
			["retained", "recent", assistant(RETAINED, model)],
		]
			.map(([id, parentId, message]) => line({ type: "message", id, parentId, message }))
			.join("");
	await storage.writeText(file, journal);
	await storage.drain();
	expect(await readAt(file)).toContain(noteBody(span));
	const manager = await SessionManager.open(file, cwd, storage, { suppressBreadcrumb: true, throwIfMissing: true });
	const authStorage = await AuthStorage.create(":memory:");
	try {
		authStorage.keys.setRuntime("anthropic", "test-key");
		if (db) await manager.claimOpenedSession();
		else manager.claimForWriting();
		expect(JSON.stringify(manager.buildSessionContext().messages)).toContain(noteBody(span));
		await run({ manager, storage, other, file, readAt, model, modelRegistry: new ModelRegistry(authStorage) });
	} finally {
		try {
			await manager.close();
		} finally {
			authStorage.close();
		}
	}
}

function summaryProvider(onRequest?: (request: string) => Promise<void>): { mock: MockModel; requests: string[] } {
	const requests: string[] = [];
	const handler: MockHandler = async context => {
		const request = JSON.stringify(context.messages);
		requests.push(request);
		const summary = request.includes(REVOKED) ? STALE_SUMMARY : SAFE_SUMMARY;
		await onRequest?.(request);
		return { content: [summary], stopReason: "stop" };
	};
	return { mock: createMockModel({ handler }), requests };
}

/**
 * Runs the maintenance pass with the scripted provider transport and no UI hooks. With `markKeptTurns`, the host marks
 * kept turns before a compaction's append, as a session with kept failed turns does, and `keptTurnMarkRevisions` counts
 * the revisions the marks' own writes made.
 */
function createMaintenance(
	manager: SessionManager,
	model: Model,
	modelRegistry: ModelRegistry,
	provider: MockModel,
	asyncEnabled: boolean,
	markKeptTurns?: () => Promise<void>,
	keptTurnMarkRevisions?: () => number,
): SessionMaintenance {
	const agent = new Agent({
		initialState: { model, systemPrompt: ["Test"], tools: [], messages: manager.buildSessionContext().messages },
	});
	const dispose = new AbortController();
	const readyRoute = (models: readonly Model[], tried: ReadonlySet<string>) =>
		models.find(candidate => !tried.has(servingRouteKey(candidate)));
	const host: SessionMaintenanceHost = {
		agent,
		sessionManager: manager,
		settings: Settings.isolated({
			"compaction.enabled": true,
			"compaction.asyncEnabled": asyncEnabled,
			"compaction.methodOrder": ["soft"],
			"compaction.thresholdPercent": 50,
			"compaction.keepRecentTokens": 1,
			"compaction.autoContinue": false,
		}),
		modelRegistry,
		extensionRunner: undefined,
		sideStreamFn: provider.stream,
		requestTicket: sessionlessTicket,
		chooseSideRoute: async (models, _signal, tried) => readyRoute(models, tried),
		sideRouteServes: async (models, _signal, tried) => readyRoute(models, tried) !== undefined,
		providerSessionState: new Map(),
		preferWebsockets: () => undefined,
		model: () => model,
		thinkingLevel: () => undefined,
		isDisposed: () => false,
		disposeSignal: () => dispose.signal,
		isStreaming: () => false,
		isGeneratingHandoff: () => false,
		promptGeneration: () => 0,
		sessionId: () => manager.getSessionId(),
		messages: () => agent.state.messages,
		baseSystemPrompt: () => ["Test"],
		goalModeState: () => undefined,
		planReferencePath: () => "",
		nonMessageTokenSource: () => ({}),
		hasExperimentalContextRolloverTools: () => false,
		takeExperimentalContextRolloverRequest: () => false,
		queueExperimentalContextNotesReminder: () => {},
		memoryBackendSession: () => undefined,
		emitSessionEvent: async () => {},
		emitNotice: () => {},
		scheduleAgentContinue: () => {},
		scheduleCompactionContinuation: () => false,
		hasDrainableQueuedMessages: () => false,
		persistTurnMessagesForMidRunCompaction: async () => false,
		findLastAssistantMessage: () => undefined,
		pauseAgentEvents: () => ({ release: async () => {} }),
		drainStrandedQueuedMessages: () => {},
		buildDisplaySessionContext: () => manager.buildSessionContext(),
		buildVisibleCompactionContext: async () => manager.buildSessionContext(),
		replaceMessagesFromSessionContext: messages => agent.replaceMessages(messages),
		markContextStale: () => {},
		installStoredContext: () => {},
		appendEvalStateContext: () => {},
		persistEvalStateContext: () => {},
		convertToLlmForSideRequest: convertToLlm,
		buildLiveProviderContext: async messages => ({ messages: convertToLlm(messages) }),
		obfuscateTextForProvider: text => text,
		obfuscatePreparationForProvider: preparation => preparation,
		getPromptCacheKeyForModel: () => undefined,
		closeCodexProviderSessionsForHistoryRewrite: () => {},
		resetCodexProviderAfterCompaction: () => {},
		resetPlanReference: () => {},
		syncTodoPhasesFromBranch: () => {},
		resetAdvisorRuntimes: () => {},
		rebaseAdvisorPrefix: () => {},
		rebaseAfterCompaction: () => {},
		releaseBeforeCut: () => {},
		recordAnchoredHistoryRewrite: () => {},
		getContextBreakdown: () => undefined,
		getContextUsage: () => undefined,
		observedPromptCacheEntry: () => undefined,
		retainsAppendOnlyPrefix: () => false,
		getContextAnswer: () => undefined,
		shake: async () => ({ mode: "elide", toolResultsDropped: 0, blocksDropped: 0, tokensFreed: 0 }),
		dropImages: async () => ({ removed: 0, tokensFreed: 0 }),
		applyPendingPrompt: async () => {},
		takeInForeignWrites: async () => {},
		generateHandoffDocument: async () => undefined,
		removeAssistantMessageFromActiveContext: () => {},
		dropPersistedAssistantTurn: async () => {},
		dropPersistedAssistantTurnDurably: async () => {},
		retainTerminalFailure: () => {},
		runRecoveryCompactionWithRollback: async () => ({ continuationScheduled: false }),
		parseRetryAfterMsFromError: () => undefined,
		setModelTemporary: async () => {},
		continueInNewRun: () => {},
		abort: async () => {},
		abortHandoff: () => {},
		...(markKeptTurns ? { markKeptTurns } : {}),
		...(keptTurnMarkRevisions ? { keptTurnMarkRevisions } : {}),
	};
	return new SessionMaintenance(host);
}

async function reopenedContext(file: string, storage: SessionStorage): Promise<string> {
	await storage.refresh?.({ paths: [file] });
	const reopened = await SessionManager.open(file, path.dirname(file), storage, {
		suppressBreadcrumb: true,
		throwIfMissing: true,
	});
	try {
		await reopened.loadHistory();
		return JSON.stringify(reopened.buildSessionContext().messages);
	} finally {
		await reopened.close();
	}
}

/** The timeout only reports a missing barrier. It never advances the race. */
async function observe<T>(event: Promise<T>, description: string): Promise<T> {
	const timeout = Promise.withResolvers<never>();
	const timer = setTimeout(() => timeout.reject(new Error(`UNKNOWN: ${description}`)), 10_000);
	try {
		return await Promise.race([event, timeout.promise]);
	} finally {
		clearTimeout(timer);
	}
}

for (const backend of BACKENDS) {
	describe.skipIf(!backend.url)(`fork 4b compaction races on ${backend.adapter}`, () => {
		for (const timing of ["unchanged", "revoked before arming", "revoked after arming"] as const) {
			it(`uses an armed summary only while its inputs match (${timing})`, async () => {
				await withJournal(backend, REVOKED, async ({ manager, other, file, readAt, model, modelRegistry }) => {
					const provider = summaryProvider();
					const maintenance = createMaintenance(manager, model, modelRegistry, provider.mock, true);
					const revoke = async () => {
						changeNote(manager, noteBody("revised"));
						await manager.rewriteEntries();
						expect((await readAt(file)).includes(noteBody("revised"))).toBe(true);
						expect(JSON.stringify(manager.getEntry(NOTE_ID))).not.toContain(REVOKED);
					};
					if (timing === "revoked before arming") await revoke();
					maintenance.maybeStartSpeculativeCompaction(THRESHOLD - 8_192, WINDOW);
					const speculation = maintenance.speculationCompletion;
					if (!speculation) throw new Error("UNKNOWN: speculative compaction did not start");
					await speculation;
					expect(maintenance.speculationState, "UNKNOWN: speculation did not arm").toBe("armed");
					const armedRequests = provider.requests.length;
					expect(armedRequests).toBeGreaterThan(0);
					expect(provider.requests[0]).toContain(PUBLIC);
					expect(provider.requests[0]!.includes(REVOKED)).toBe(timing !== "revoked before arming");
					expect(compactions(await readAt(file))).toEqual([]);
					if (timing === "revoked after arming") await revoke();

					await maintenance.runAutoCompaction("threshold", false, { triggerContextTokens: THRESHOLD });
					await manager.flush();
					const expected = timing === "unchanged" ? STALE_SUMMARY : SAFE_SUMMARY;
					const storedCompactions = compactions(await readAt(file));
					expect(storedCompactions).toHaveLength(1);
					expect(storedCompactions[0]?.summary).toStartWith(expected);
					expect(storedCompactions[0]?.shortSummary).toBe(expected);
					const reopened = await reopenedContext(file, other);
					expect(reopened).toContain(RETAINED);
					expect(reopened).toContain(expected);
					if (timing === "revoked after arming") {
						const freshRequests = provider.requests.slice(armedRequests);
						expect(freshRequests.some(request => request.includes(PUBLIC))).toBe(true);
						expect(freshRequests.every(request => !request.includes(REVOKED))).toBe(true);
						expect(JSON.stringify(storedCompactions)).not.toContain(REVOKED);
						expect(reopened).not.toContain(REVOKED);
					} else {
						expect(provider.requests).toHaveLength(armedRequests);
					}
				});
			});
		}

		// A compaction's inputs are checked before the kept-turn marks, which are written just before the append. The
		// append is checked against the revision of those inputs moved on by the marks' own writes alone
		// (`SessionMaintenanceHost.keptTurnMarkRevisions`): another in-place write is seen whether it lands before the
		// marks or while they are written, and the pass builds its summary again; the marks' own write is not a change
		// of the inputs. An automatic pass also checks its inputs once the summary is generated.
		for (const pass of ["automatic", "manual"] as const) {
			for (const timing of [
				"unchanged",
				"changed while the summary is generated",
				"changed while the kept-turn marks are written",
				"unchanged but for the marks' own write",
				"changed while the marks' own write is in flight",
			] as const) {
				it(`checks a compaction's inputs around the kept-turn marks (${pass}, ${timing})`, async () => {
					await withJournal(backend, REVOKED, async ({ manager, file, readAt, model, modelRegistry }) => {
						let changed = false;
						let marks = 0;
						let markRevisions = 0;
						const ownWrite =
							timing === "unchanged but for the marks' own write" ||
							timing === "changed while the marks' own write is in flight";
						const changeDuringMarks =
							timing === "changed while the kept-turn marks are written" ||
							timing === "changed while the marks' own write is in flight";
						const change = () => {
							if (changed) return;
							changed = true;
							changeNote(manager, noteBody("revised"));
						};
						const provider = summaryProvider(async () => {
							if (timing === "changed while the summary is generated") change();
						});
						const maintenance = createMaintenance(
							manager,
							model,
							modelRegistry,
							provider.mock,
							false,
							async () => {
								marks++;
								// The marks' own write moves the revision before its first await, as `patchEntries` does.
								const before = manager.getContentRevision();
								const written = ownWrite
									? manager.patchEntries([{ entryId: "retained", message: { continued: true } }])
									: undefined;
								markRevisions += manager.getContentRevision() - before;
								// The other write lands after the marks' first await, while their write is in flight.
								await Promise.resolve();
								if (changeDuringMarks) change();
								await written;
							},
							() => markRevisions,
						);
						if (pass === "automatic") {
							await maintenance.runAutoCompaction("threshold", false, { triggerContextTokens: THRESHOLD });
						} else {
							await maintenance.compact();
						}
						await manager.flush();
						expect(marks, "UNKNOWN: the commit did not mark kept turns").toBeGreaterThan(0);
						if (ownWrite) expect(markRevisions, "UNKNOWN: the marks wrote nothing").toBeGreaterThan(0);
						expect(changed).toBe(timing !== "unchanged" && timing !== "unchanged but for the marks' own write");
						if (changed) expect(JSON.stringify(manager.getEntry(NOTE_ID))).not.toContain(REVOKED);
						const stored = compactions(await readAt(file));
						expect(stored).toHaveLength(1);
						expect(stored[0]?.summary).toStartWith(changed ? SAFE_SUMMARY : STALE_SUMMARY);
						// Only the note holds PUBLIC, and it holds REVOKED until it changes: a request with the note and
						// without REVOKED is a summary built again from the revised inputs. A split turn's prefix request
						// does not hold the note.
						const withNote = provider.requests.filter(request => request.includes(PUBLIC));
						expect(withNote.some(request => request.includes(REVOKED))).toBe(true);
						expect(withNote.some(request => !request.includes(REVOKED))).toBe(changed);
						if (!changed) expect(withNote).toHaveLength(1);
					});
				});
			}
		}

		for (const outcome of ["unchanged", "revoked", "withheld", "sibling summary already committed"] as const) {
			it(`uses only a current summary across a contested reconcile (${outcome})`, async () => {
				const base = outcome === "withheld" ? REVOKED + OTHER_SPAN : REVOKED;
				await withJournal(
					backend,
					base,
					async ({ manager, storage, other, file, readAt, model, modelRegistry }) => {
						const entered = Promise.withResolvers<string>();
						const response = Promise.withResolvers<void>();
						const readingSource = Promise.withResolvers<string>();
						const releaseRead = Promise.withResolvers<void>();
						let sourceReadEnded = false;
						const moves: string[] = [];
						const provider = summaryProvider(async request => {
							entered.resolve(request);
							await response.promise;
						});
						manager.onPersistenceNotice(notice => moves.push(notice.reason));
						const read = storage.readChunks?.bind(storage);
						if (!read) throw new Error("UNKNOWN: store does not expose a chunked read");
						const append = async (record: object) => {
							await other.refresh?.({ paths: [file] });
							const writer = other.openWriter(file);
							try {
								await writer.append(line(record));
							} finally {
								await writer.close();
							}
							await other.drain();
						};
						let race = 0;
						const appendRace = () =>
							append({
								type: "message",
								id: `race${race++}`,
								parentId: null,
								message: user("concurrent writer"),
							});
						await appendRace();
						storage.readChunks = async function* (at: string, ...args: unknown[]) {
							const sibling = manager.getSessionFile();
							const reconcile = at === file && sibling !== undefined && sibling !== file;
							if (reconcile) {
								readingSource.resolve(sibling);
								await releaseRead.promise;
							}
							yield* Reflect.apply(read, storage, [at, ...args]);
							if (reconcile) sourceReadEnded = true;
							else if (at === file) await appendRace();
						};
						const turn = createMockModel({ handler: { content: [DRIVER_REPLY] } });
						const session = new AgentSession({
							agent: new Agent({
								getApiKey: () => "test-key",
								initialState: {
									model,
									systemPrompt: ["Test"],
									tools: [],
									messages: manager.buildSessionContext().messages,
								},
								streamFn: turn.stream,
								convertToLlm,
							}),
							sessionManager: manager,
							settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
							modelRegistry,
						});
						const writing =
							backend.adapter === "file"
								? manager.rewriteEntries()
								: session.prompt("Drive the contested write");
						const moved = writing.then(() => manager.flush());
						let compacted: Promise<unknown> | undefined;
						let siblingCompaction: string | undefined;
						try {
							const sibling = await observe(
								Promise.race([
									readingSource.promise,
									moved.then(() => {
										throw new Error("UNKNOWN: write completed without starting a reconcile read");
									}),
								]),
								"no read of the journal left during the contested move",
							);
							expect(moves).toContain("contested");
							expect(race).toBeGreaterThan(1);
							expect((await readAt(sibling)).includes(noteBody(base))).toBe(true);
							if (outcome === "withheld") {
								changeNote(manager, noteBody(REVOKED));
								const edited = JSON.stringify(manager.getEntry(NOTE_ID));
								expect(edited.includes(noteBody(REVOKED))).toBe(true);
								expect(edited.includes(OTHER_SPAN)).toBe(false);
							}
							const maintenance = createMaintenance(manager, model, modelRegistry, provider.mock, false);
							compacted = maintenance.runAutoCompaction("threshold", false, { triggerContextTokens: THRESHOLD });
							const request = await observe(
								Promise.race([
									entered.promise,
									compacted.then(() => {
										throw new Error("UNKNOWN: compaction finished before reaching the provider");
									}),
								]),
								"the provider never received the in-flight summary request",
							);
							expect(request).toContain(REVOKED);
							expect(request).toContain(PUBLIC);
							if (outcome === "withheld") expect(request).not.toContain(OTHER_SPAN);
							if (outcome === "sibling summary already committed") {
								response.resolve();
								await observe(compacted, "the compaction did not commit before the reconcile read");
								const entry = manager.getEntries().findLast(entry => entry.type === "compaction");
								if (!entry) throw new Error("UNKNOWN: the sibling-only compaction did not commit");
								expect(entry.summary).toStartWith(STALE_SUMMARY);
								expect(entry.shortSummary).toBe(STALE_SUMMARY);
								expect(JSON.stringify(manager.buildSessionContext().messages)).toContain(STALE_SUMMARY);
								siblingCompaction = entry.id;
							}
							const revised = outcome === "withheld" ? OTHER_SPAN : "revised";
							if (outcome !== "unchanged") {
								const sourceBefore = await readAt(file);
								expect(sourceBefore.includes(noteBody(base))).toBe(true);
								await other.writeText(file, sourceBefore.replace(noteBody(base), noteBody(revised)));
								await other.drain();
								const sourceAfter = await readAt(file);
								expect(sourceAfter.includes(noteBody(revised))).toBe(true);
								expect(sourceAfter.includes(REVOKED)).toBe(false);
								if (siblingCompaction) expect(compactions(sourceAfter)).toEqual([]);
							}
							await append({
								type: "custom",
								customType: SOURCE_WITNESS,
								id: SOURCE_WITNESS,
								parentId: "retained",
								activeLeafId: "retained",
							});
							expect((await readAt(file)).includes(SOURCE_WITNESS)).toBe(true);
							releaseRead.resolve();
							await moved;
							expect(sourceReadEnded).toBe(true);
							expect(manager.getEntry(SOURCE_WITNESS)?.type).toBe("custom");
							const beforeResponse = JSON.stringify(manager.buildSessionContext().messages);
							const keptMarker = backend.adapter === "file" ? RETAINED : DRIVER_REPLY;
							expect(beforeResponse).toContain(keptMarker);
							if (outcome === "revoked" || siblingCompaction) {
								expect(JSON.stringify(manager.getEntry(NOTE_ID)).includes(noteBody(revised))).toBe(true);
							}
							response.resolve();
							await compacted;
							await manager.flush();
							const current = manager.getSessionFile();
							if (!current || current === file) throw new Error("UNKNOWN: no persisted sibling journal");
							const stored = await readAt(current);
							expect(stored.includes(SOURCE_WITNESS)).toBe(true);
							const storedCompactions = compactions(stored);
							const live = JSON.stringify(manager.buildSessionContext().messages);
							const reopened = await reopenedContext(current, other);
							expect(live).toContain(keptMarker);
							session.agent.replaceMessages(manager.buildSessionContext().messages);
							await session.prompt(VERIFY_TURN);
							await manager.flush();
							const lastRequest = turn.calls.at(-1);
							if (!lastRequest) throw new Error("UNKNOWN: no request rebuilt after reconciliation");
							const sent = JSON.stringify(lastRequest.context.messages);
							expect(sent).toContain(VERIFY_TURN);
							expect(sent).toContain(keptMarker);
							expect(reopened).toContain(keptMarker);
							if (outcome === "unchanged") {
								expect(storedCompactions).toHaveLength(1);
								expect(storedCompactions[0]?.summary).toStartWith(STALE_SUMMARY);
								expect(storedCompactions[0]?.shortSummary).toBe(STALE_SUMMARY);
								expect(reopened).toContain(STALE_SUMMARY);
								expect(sent).toContain(STALE_SUMMARY);
							} else if (siblingCompaction) {
								const saved = storedCompactions.find(entry => entry.id === siblingCompaction);
								expect(saved?.summary).toStartWith(STALE_SUMMARY);
								expect(saved?.shortSummary).toBe(STALE_SUMMARY);
								expect(live).not.toContain(REVOKED);
								expect(reopened).not.toContain(REVOKED);
								expect(sent).not.toContain(REVOKED);
								const marker = stored
									.trim()
									.split("\n")
									.map(row => JSON.parse(row) as FileEntry)
									.find(entry => entry.type === "custom" && entry.customType === "compaction_invalidated");
								expect(marker).toMatchObject({ data: { compactionIds: [siblingCompaction] } });
							} else {
								expect(JSON.stringify(storedCompactions)).not.toContain(REVOKED);
								expect(live).not.toContain(REVOKED);
								expect(reopened).not.toContain(REVOKED);
								expect(sent).not.toContain(REVOKED);
								if (outcome === "withheld") {
									expect(stored.includes('"customType":"fork_conflict"')).toBe(true);
									expect(beforeResponse).not.toContain(REVOKED);
									expect(beforeResponse).not.toContain(OTHER_SPAN);
									expect(sent).not.toContain(OTHER_SPAN);
									expect(reopened).not.toContain(OTHER_SPAN);
								}
							}
						} finally {
							releaseRead.resolve();
							response.resolve();
							await Promise.allSettled([moved, compacted]);
							await session.dispose();
						}
					},
				);
			}, 60_000);
		}

		// The frame rescue checks its inputs once the archive is rendered, then writes the kept-turn marks and appends: the
		// append is checked against those inputs moved on by the marks' own writes alone, as a compaction's is.
		for (const timing of [
			"unchanged",
			"revoked while the archive is rendered",
			"revoked while the kept-turn marks are written",
			"unchanged but for the marks' own write",
			"revoked while the marks' own write is in flight",
		] as const) {
			const revoke = timing.startsWith("revoked");
			const ownWrite = timing.includes("own write");
			it(`uses only current inputs when resizing an oversized snapcompact archive (${timing})`, async () => {
				await withJournal(backend, REVOKED, async ({ manager, other, file, readAt, model, modelRegistry }) => {
					const seededFrameCount = 16;
					const archiveText = `${"¶user: Old work.\n¶ai: Archived reply.\n".repeat(600)}¶user: ${REVOKED}`;
					const seed = manager.appendCompaction("Existing oversized archive", undefined, "retained", 90_000, {
						method: "snapcompact",
						preserveData: {
							snapcompact: {
								text: archiveText,
								totalChars: archiveText.length,
								truncatedChars: 0,
								frames: Array.from({ length: seededFrameCount }, (_, index) => ({
									data: btoa(`old-frame-${index}`),
									mimeType: "image/png",
									cols: 4,
									rows: 2,
									chars: 8,
								})),
							},
						},
					});
					await manager.flush();
					const before = compactions(await readAt(file));
					expect(before.map(entry => entry.id)).toEqual([seed]);
					expect(snapcompact.getPreservedArchive(before[0]?.preserveData)?.frames).toHaveLength(seededFrameCount);
					expect(await reopenedContext(file, other)).toContain("Existing oversized archive");

					const rendered = Promise.withResolvers<snapcompact.CompactionResult>();
					const response = Promise.withResolvers<void>();
					const render = snapcompact.compact;
					const renderer = spyOn(snapcompact, "compact").mockImplementation(async (preparation, options) => {
						try {
							const result = await render(preparation, options);
							rendered.resolve(result);
							await response.promise;
							return result;
						} catch (error) {
							rendered.reject(error);
							throw error;
						}
					});
					const revise = async () => {
						changeNote(manager, noteBody("revised"));
						await manager.rewriteEntries();
						expect((await readAt(file)).includes(noteBody("revised"))).toBe(true);
					};
					let marks = 0;
					let markRevisions = 0;
					let revisedDuringMarks = false;
					const provider = summaryProvider();
					const maintenance = createMaintenance(
						manager,
						model,
						modelRegistry,
						provider.mock,
						false,
						async () => {
							// Only the rescue's marks, once an archive is rendered, count for this row.
							if (renderer.mock.calls.length === 0) return;
							marks++;
							const before = manager.getContentRevision();
							const written = ownWrite
								? manager.patchEntries([{ entryId: "retained", message: { continued: true } }])
								: undefined;
							markRevisions += manager.getContentRevision() - before;
							await Promise.resolve();
							if (revoke && timing !== "revoked while the archive is rendered" && !revisedDuringMarks) {
								revisedDuringMarks = true;
								await revise();
							}
							await written;
						},
						() => markRevisions,
					);
					const compacted = maintenance.runAutoCompaction("threshold", false, { triggerContextTokens: THRESHOLD });
					try {
						const result = await observe(
							Promise.race([
								rendered.promise,
								compacted.then(() => {
									throw new Error("UNKNOWN: compaction finished without rerendering the oversized archive");
								}),
							]),
							"the frame rescue never produced a result",
						);
						expect(result.firstKeptEntryId).toBe("retained");
						const archive = snapcompact.getPreservedArchive(result.preserveData);
						if (!archive) throw new Error("UNKNOWN: the frame rescue did not return an archive");
						expect(archive.frames.length).toBeLessThan(seededFrameCount);
						expect(snapcompact.archiveSourceText(archive)).toContain(REVOKED);
						if (timing === "revoked while the archive is rendered") await revise();
						response.resolve();
						await compacted;
						await manager.flush();
						// A change while the archive renders refuses the rescue before its marks.
						if (timing !== "revoked while the archive is rendered") {
							expect(marks, "UNKNOWN: the rescue did not mark kept turns").toBeGreaterThan(0);
						}
						if (ownWrite) expect(markRevisions, "UNKNOWN: the marks wrote nothing").toBeGreaterThan(0);
						expect(revisedDuringMarks).toBe(revoke && timing !== "revoked while the archive is rendered");
						const after = compactions(await readAt(file));
						const replacements = after.filter(entry => entry.id !== seed);
						const reopened = await reopenedContext(file, other);
						expect(reopened).toContain(RETAINED);
						if (revoke) {
							expect(JSON.stringify(replacements)).not.toContain(REVOKED);
							expect(reopened).not.toContain(REVOKED);
							expect(reopened).not.toContain("Existing oversized archive");
						} else {
							expect(replacements).toHaveLength(1);
							expect(replacements[0]).toMatchObject({ method: "snapcompact", firstKeptEntryId: "retained" });
							const replacement = snapcompact.getPreservedArchive(replacements[0]?.preserveData);
							expect(replacement?.frames).toHaveLength(archive.frames.length);
							expect(replacement && snapcompact.archiveSourceText(replacement)).toContain(REVOKED);
							// The marks' own write is not a change of the inputs: the first archive commits.
							expect(renderer).toHaveBeenCalledTimes(1);
						}
						expect(provider.requests).toEqual([]);
					} finally {
						response.resolve();
						await compacted.catch(() => undefined);
						renderer.mockRestore();
					}
				});
			}, 60_000);
		}
	});
}
