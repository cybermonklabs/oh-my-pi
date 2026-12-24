import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SELECTOR_FALLBACK_SERVED_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SESSION_TAIL_FIRST_WINDOW_BYTES } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { withoutAmbientCredentials } from "./helpers/ambient-credentials";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

/**
 * A selector's fallback, `/model <selector>` serving the selector's `retry.fallbackChains` entry because the selector
 * names another provider's copy that the keyed provider lacks, at edges the "typed at a live session" cases of
 * sdk-model-selection.test.ts leave out. `openai` has a key but lists nothing, so the kilo row named `openai/<id>` is
 * refused and its chain's anthropic entry serves; the session starts on another anthropic model.
 */
describe("a selector's fallback", () => {
	const flat = getBundledModels("kilo").find(
		model => model.id.startsWith("openai/") && !getBundledModel("openai", model.id.slice(7) as never),
	);
	if (!flat) throw new Error("Expected a bundled kilo row named openai/<id> that openai lacks");
	const [startModel, chainModel] = getBundledModels("anthropic").filter(model => model.id.startsWith("claude-"));
	if (!startModel || !chainModel) throw new Error("Expected two bundled anthropic chat models");
	const startSelector = `anthropic/${startModel.id}`;
	const chainEntry = `anthropic/${chainModel.id}`;

	let tempDir: string;
	const authStoragesToClose: AuthStorage[] = [];

	beforeEach(() => {
		tempDir = path.join(os.tmpdir(), `pi-selector-fallback-resume-edges-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		for (const authStorage of authStoragesToClose) authStorage.close();
		authStoragesToClose.length = 0;
		resetSettingsForTest();
		AgentStorage.close();
		removeSyncWithRetries(tempDir);
	});

	/**
	 * The settings, and the session options without a session manager: a real registry (its endpoint fetches answer
	 * 404) with `anthropic` and `openai` keyed and `openai` listing nothing, the chain configured for the selector, and
	 * `retry.fallbackNotice` on.
	 */
	const sessionBase = (chain = [chainEntry], extraSettings: Record<string, unknown> = {}) => {
		const authStorage = createInMemoryAuthStorage();
		authStoragesToClose.push(authStorage);
		authStorage.keys.setRuntime("anthropic", "anthropic-key");
		authStorage.keys.setRuntime("openai", "openai-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"), {
			fetch: async () => new Response("", { status: 404 }),
		});
		const listed = modelRegistry.getAvailable.bind(modelRegistry);
		const all = modelRegistry.getAll.bind(modelRegistry);
		vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind =>
			listed(kind).filter(model => model.provider !== "openai"),
		);
		vi.spyOn(modelRegistry, "getAll").mockImplementation(kind =>
			all(kind).filter(model => model.provider !== "openai"),
		);
		const settings = Settings.isolated({
			"retry.fallbackChains": { [flat.id]: chain },
			"retry.fallbackNotice": true,
			...extraSettings,
		});
		return {
			settings,
			options: {
				cwd: tempDir,
				agentDir: tempDir,
				authStorage,
				modelRegistry,
				settings,
				disableExtensionDiscovery: true,
				extensions: [],
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				rules: [],
				preloadedCustomToolPaths: [],
				toolNames: ["read"],
			},
		};
	};

	/** `/model <selector>` at `session`: the chain's entry serves as the selector's fallback. */
	const selectFallback = (session: AgentSession, settings: Settings) =>
		executeAcpBuiltinSlashCommand(`/model ${flat.id}`, {
			session,
			sessionManager: session.sessionManager,
			settings,
			cwd: tempDir,
			output: () => {},
			refreshCommands: () => {},
			reloadPlugins: async () => {},
		});

	/** The session's `retry_fallback_applied` and `retry_fallback_succeeded` events from now on, counted. */
	const countFallbackEvents = (session: AgentSession) => {
		const events = { applied: 0, succeeded: 0 };
		session.subscribe(event => {
			if (event.type === "retry_fallback_applied") events.applied++;
			if (event.type === "retry_fallback_succeeded") events.succeeded++;
		});
		return events;
	};

	/**
	 * One prompt; each request is answered as the model it goes to, or fails with a 400 (`fail`). Returns the models
	 * asked. Only a failing prompt's rejection is swallowed.
	 */
	const prompt = async (session: AgentSession, text: string, outcome: "answer" | "fail" = "answer") => {
		const requests: string[] = [];
		session.agent.streamFn = (model, context, streamOptions) => {
			requests.push(`${model.provider}/${model.id}`);
			const mock = createMockModel({
				provider: model.provider,
				id: model.id,
				handler: () =>
					outcome === "fail"
						? { throw: "400 invalid_request_error: the request was malformed" }
						: { content: [`answer to ${text}`] },
			});
			return mock.stream(model, context, streamOptions);
		};
		try {
			await session.prompt(text);
			await session.waitForIdle();
		} catch (error) {
			if (outcome !== "fail") throw error;
		}
		return requests;
	};

	describe("resumed from its newest compaction's cut", () => {
		/**
		 * A file-backed session switched to the selector's fallback, with the prompts `before` (answered, or failed
		 * with a 400), grown past twice the first window a resume reads back from the end and then compacted, so that a
		 * resume reads it from the compaction's cut on, with the model change before that cut. Then a resume of it
		 * (`SessionManager.open`, `createAgentSession`), the entries before the cut read first where `loadHistory`,
		 * and one prompt: what the resumed session asked, how its reply ended, its fallback events, and whether it read
		 * the entries before the cut.
		 */
		const resumeAfterCompaction = (before: readonly ("answer" | "fail")[], loadHistory: boolean) =>
			withoutAmbientCredentials(async () => {
				const { settings, options } = sessionBase();
				const storage = new FileSessionStorage();
				const sessionDir = path.join(tempDir, "sessions");
				const manager = SessionManager.create(tempDir, sessionDir, storage, { suppressBreadcrumb: true });
				const first = (
					await createAgentSession({ ...options, sessionManager: manager, modelPattern: startSelector })
				).session;
				let file: string | undefined;
				try {
					await selectFallback(first, settings);
					for (const [index, outcome] of before.entries()) await prompt(first, `before ${index}`, outcome);
					// Eight requests of half the first window each: the session holds four windows.
					const padding = "padding ".repeat(SESSION_TAIL_FIRST_WINDOW_BYTES / 16);
					for (let index = 0; index < 8; index++) {
						manager.appendMessage({ role: "user", content: `${index} ${padding}`, timestamp: Date.now() });
					}
					const kept = manager.appendMessage({
						role: "user",
						content: "kept at the compaction's cut",
						timestamp: Date.now(),
					});
					manager.appendCompaction("Earlier requests.", undefined, kept, 1000);
					await manager.flush();
					file = manager.getSessionFile();
				} finally {
					await first.dispose();
				}
				if (!file) throw new Error("Expected a session file to resume");
				const reopened = await SessionManager.open(file, path.join(sessionDir, "resumed"), storage, {
					throwIfMissing: true,
					suppressBreadcrumb: true,
				});
				const readFromCut = !reopened.isHistoryLoaded();
				if (loadHistory) await reopened.loadHistory();
				const resumed = (await createAgentSession({ ...options, sessionManager: reopened })).session;
				try {
					const events = countFallbackEvents(resumed);
					const requests = await prompt(resumed, "after the resume");
					const last = resumed.messages.at(-1);
					return {
						readFromCut,
						requests,
						ended: last?.role === "assistant" ? (last.errorMessage ?? last.stopReason) : last?.role,
						events,
						historyRead: reopened.isHistoryLoaded(),
					};
				} finally {
					await resumed.dispose();
				}
			});

		for (const { record, before, events } of [
			{
				record: "a reply before the cut served the fallback",
				before: ["answer", "answer"],
				events: { applied: 0, succeeded: 0 },
			},
			{
				record: "the fallback's only reply before the cut failed",
				before: ["fail"],
				events: { applied: 1, succeeded: 1 },
			},
		] as const) {
			// If this regresses, the resumed session's first prompt makes no request: the selector's fallback reads
			// what follows its model change on the whole branch, the change lies before the cut, and the walk meets the
			// history fence, which ends the turn on "Cannot walk a branch past the newest compaction's cut".
			test(`answers without reading the entries before the cut where ${record}`, async () => {
				expect(await resumeAfterCompaction(before, false)).toEqual({
					readFromCut: true,
					requests: [chainEntry],
					ended: "stop",
					events,
					historyRead: false,
				});
			});

			test(`decides the same with the entries before the cut read first where ${record}`, async () => {
				// The control: the whole branch in memory, as every resume held it before a resume read from the cut.
				expect(await resumeAfterCompaction(before, true)).toEqual({
					readFromCut: true,
					requests: [chainEntry],
					ended: "stop",
					events,
					historyRead: true,
				});
			});
		}
	});

	describe("selected while an earlier request runs", () => {
		/**
		 * A session on the start model, one request that model answers, and `/model <selector>` typed while that
		 * request runs (`during`) or after its reply; then two prompts. Reports how the earlier reply is attributed once
		 * its run ended and the fallback events by then, the events after each later prompt, the models those prompts
		 * asked, and the models the branch's replies name.
		 */
		const selectedAroundEarlierRequest = (during: boolean) =>
			withoutAmbientCredentials(async () => {
				const { settings, options } = sessionBase();
				const { session } = await createAgentSession({
					...options,
					sessionManager: SessionManager.inMemory(),
					modelPattern: startSelector,
				});
				try {
					const events: string[] = [];
					session.subscribe(event => {
						if (event.type === "retry_fallback_applied" || event.type === "retry_fallback_succeeded") {
							events.push(event.type);
						}
					});
					const started = Promise.withResolvers<void>();
					const release = Promise.withResolvers<void>();
					session.agent.streamFn = createMockModel({
						provider: startModel.provider,
						id: startModel.id,
						handler: async () => {
							started.resolve();
							await release.promise;
							return { content: ["the earlier request's answer"] };
						},
					}).stream;
					const earlier = session.prompt("earlier request");
					if (during) {
						try {
							await started.promise;
							await selectFallback(session, settings);
						} finally {
							release.resolve();
						}
						await earlier;
						await session.waitForIdle();
					} else {
						release.resolve();
						await earlier;
						await session.waitForIdle();
						await selectFallback(session, settings);
					}
					const earlierReply = {
						servedOn: session.servingModel?.modelIdentity,
						isFallback: session.servingModel?.isFallback,
						events: [...events],
					};
					const requests = await prompt(session, "next request");
					const afterNext = [...events];
					requests.push(...(await prompt(session, "later request")));
					return {
						earlierReply,
						requests,
						afterNext,
						afterLater: [...events],
						replies: session.sessionManager
							.getBranch()
							.flatMap(entry =>
								entry.type === "message" && entry.message.role === "assistant"
									? [`${entry.message.provider}/${entry.message.model}`]
									: [],
							),
					};
				} finally {
					await session.dispose();
				}
			});

		/** What both selections give: the earlier reply stays the start model's, and the fallback is announced once. */
		const announcedOnce = () => ({
			earlierReply: { servedOn: startSelector, isFallback: false, events: [] },
			requests: [chainEntry, chainEntry],
			afterNext: ["retry_fallback_applied", "retry_fallback_succeeded"],
			afterLater: ["retry_fallback_applied", "retry_fallback_succeeded"],
			replies: [startSelector, chainEntry, chainEntry],
		});

		// If this regresses, the fallback's first request sends neither `retry_fallback_applied` nor
		// `retry_fallback_succeeded`: the earlier request's reply, written after the selection's model change, reads as
		// the fallback's served answer.
		test("announces the fallback once on its first request when the selection was made during the earlier one", async () => {
			expect(await selectedAroundEarlierRequest(true)).toEqual(announcedOnce());
		});

		test("announces the fallback once on its first request when the selection was made after the earlier one", async () => {
			// The control: the same requests, the selection made between them.
			expect(await selectedAroundEarlierRequest(false)).toEqual(announcedOnce());
		});
	});

	describe("selected while an earlier request runs, then resumed before the next request", () => {
		/**
		 * A file-backed session on the start model, one request that model answers, `/model <selector>` typed while
		 * that request runs (`during`) or after its reply, and then the session process ends; a resume of the session
		 * (`SessionManager.open`, `createAgentSession`) and two prompts. Reports the fallback events after each prompt
		 * and the models those prompts asked.
		 */
		const resumedAfterSelection = (during: boolean) =>
			withoutAmbientCredentials(async () => {
				const { settings, options } = sessionBase();
				const storage = new FileSessionStorage();
				const sessionDir = path.join(tempDir, "sessions");
				const manager = SessionManager.create(tempDir, sessionDir, storage, { suppressBreadcrumb: true });
				const first = (
					await createAgentSession({ ...options, sessionManager: manager, modelPattern: startSelector })
				).session;
				let file: string | undefined;
				try {
					const started = Promise.withResolvers<void>();
					const release = Promise.withResolvers<void>();
					first.agent.streamFn = createMockModel({
						provider: startModel.provider,
						id: startModel.id,
						handler: async () => {
							started.resolve();
							await release.promise;
							return { content: ["the earlier request's answer"] };
						},
					}).stream;
					const earlier = first.prompt("earlier request");
					if (during) {
						try {
							await started.promise;
							await selectFallback(first, settings);
						} finally {
							release.resolve();
						}
						await earlier;
						await first.waitForIdle();
					} else {
						release.resolve();
						await earlier;
						await first.waitForIdle();
						await selectFallback(first, settings);
					}
					await manager.flush();
					file = manager.getSessionFile();
				} finally {
					await first.dispose();
				}
				if (!file) throw new Error("Expected a session file to resume");
				const reopened = await SessionManager.open(file, path.join(sessionDir, "resumed"), storage, {
					throwIfMissing: true,
					suppressBreadcrumb: true,
				});
				const resumed = (await createAgentSession({ ...options, sessionManager: reopened })).session;
				try {
					const events: string[] = [];
					resumed.subscribe(event => {
						if (event.type === "retry_fallback_applied" || event.type === "retry_fallback_succeeded") {
							events.push(event.type);
						}
					});
					const requests = await prompt(resumed, "next request");
					const afterNext = [...events];
					requests.push(...(await prompt(resumed, "later request")));
					return { requests, afterNext, afterLater: [...events], isFallback: resumed.servingModel?.isFallback };
				} finally {
					await resumed.dispose();
				}
			});

		/** What both selections give: the resumed session announces the fallback once, on its first request. */
		const announcedOnceAfterResume = () => ({
			requests: [chainEntry, chainEntry],
			afterNext: ["retry_fallback_applied", "retry_fallback_succeeded"],
			afterLater: ["retry_fallback_applied", "retry_fallback_succeeded"],
			isFallback: true,
		});

		// If this regresses, the resumed session's first request on the fallback sends neither
		// `retry_fallback_applied` nor `retry_fallback_succeeded`: the earlier request's reply, stored after the
		// selection's model change, reads back as the fallback's first answer.
		test("announces the fallback once after the resume when the selection was made during the earlier request", async () => {
			expect(await resumedAfterSelection(true)).toEqual(announcedOnceAfterResume());
		});

		test("announces the fallback once after the resume when the selection was made after the earlier request", async () => {
			// The control: the same requests and resume, the selection made between the requests.
			expect(await resumedAfterSelection(false)).toEqual(announcedOnceAfterResume());
		});
	});

	describe("returned to after a runtime move, then resumed", () => {
		const secondModel = getBundledModels("anthropic").filter(model => model.id.startsWith("claude-"))[2];
		if (!secondModel) throw new Error("Expected a third bundled anthropic chat model");
		const secondEntry = `anthropic/${secondModel.id}`;
		/**
		 * A file-backed session switched to the selector's fallback (chain: the entry, then a second entry), with retries
		 * on. The first prompt's request to the entry fails with a 503 (`moved`) and the second entry answers; the
		 * entry's cooldown is cleared and the second prompt returns to the entry, which answers. Then a resume and one
		 * more prompt. Reports the fallback events before and after the resume and the models each part asked.
		 */
		const resumedAfterReturn = (moved: boolean) =>
			withoutAmbientCredentials(async () => {
				mockSchedulerWaitWithClock();
				const { settings, options } = sessionBase([chainEntry, secondEntry], {
					"retry.enabled": true,
					"retry.baseDelayMs": 1,
					"retry.maxRetries": 1,
				});
				const storage = new FileSessionStorage();
				const sessionDir = path.join(tempDir, "sessions");
				const manager = SessionManager.create(tempDir, sessionDir, storage, { suppressBreadcrumb: true });
				const first = (
					await createAgentSession({ ...options, sessionManager: manager, modelPattern: startSelector })
				).session;
				const before: string[] = [];
				const countEvents = (session: AgentSession, into: string[]) =>
					session.subscribe(event => {
						if (event.type === "retry_fallback_applied" || event.type === "retry_fallback_succeeded") {
							into.push(
								`${event.type === "retry_fallback_applied" ? "applied" : "succeeded"} ${event.type === "retry_fallback_applied" ? event.to : event.model}`,
							);
						}
					});
				let file: string | undefined;
				const beforeRequests: string[] = [];
				try {
					countEvents(first, before);
					await selectFallback(first, settings);
					let failNext = moved;
					first.agent.streamFn = (model, context, streamOptions) => {
						const selector = `${model.provider}/${model.id}`;
						beforeRequests.push(selector);
						const fail = failNext && selector === chainEntry;
						if (fail) failNext = false;
						return createMockModel({
							provider: model.provider,
							id: model.id,
							handler: () =>
								fail ? { throw: "overloaded_error: provider returned error 503" } : { content: ["ok"] },
						}).stream(model, context, streamOptions);
					};
					await first.prompt("first");
					await first.waitForIdle();
					options.modelRegistry.clearSuppressedSelectors();
					await first.prompt("second");
					await first.waitForIdle();
					await manager.flush();
					file = manager.getSessionFile();
				} finally {
					await first.dispose();
				}
				if (!file) throw new Error("Expected a session file to resume");
				// The session file's record of the selection: the model change that selected the fallback, and the
				// change each `selector-fallback-served` entry names.
				const entries = fs
					.readFileSync(file, "utf8")
					.split("\n")
					.filter(line => line.trim().length > 0)
					.map(
						line =>
							JSON.parse(line) as {
								type?: string;
								id?: string;
								customType?: string;
								fallbackOf?: unknown;
								data?: { entryId?: string };
							},
					);
				const selection = entries.filter(entry => entry.type === "model_change" && entry.fallbackOf !== undefined);
				const servedFor = entries
					.filter(entry => entry.type === "custom" && entry.customType === SELECTOR_FALLBACK_SERVED_ENTRY_TYPE)
					.map(entry => entry.data?.entryId);
				const reopened = await SessionManager.open(file, path.join(sessionDir, "resumed"), storage, {
					throwIfMissing: true,
					suppressBreadcrumb: true,
				});
				const resumed = (await createAgentSession({ ...options, sessionManager: reopened })).session;
				try {
					const after: string[] = [];
					countEvents(resumed, after);
					options.modelRegistry.clearSuppressedSelectors();
					const afterRequests = await prompt(resumed, "after the resume");
					return {
						beforeRequests,
						before,
						afterRequests,
						after,
						servedNamesTheSelection:
							servedFor.length === 1 && selection.length === 1 && servedFor[0] === selection[0]?.id,
						served: servedFor.length,
					};
				} finally {
					await resumed.dispose();
				}
			});

		// If this regresses, the return to the entry after the runtime move takes the fallback as already served: its
		// first answer sends no `retry_fallback_succeeded` and records no `selector-fallback-served` entry, so the
		// resumed session announces the fallback again.
		test("records the fallback's first answer on its return, and a resume announces nothing again", async () => {
			const outcome = await resumedAfterReturn(true);
			expect(outcome.beforeRequests).toEqual([chainEntry, secondEntry, chainEntry]);
			expect(outcome.before).toEqual([
				`applied ${chainEntry}`,
				`applied ${secondEntry}`,
				expect.stringMatching(new RegExp(`^succeeded ${secondEntry}`)),
				expect.stringMatching(new RegExp(`^succeeded ${chainEntry}`)),
			]);
			expect({ served: outcome.served, servedNamesTheSelection: outcome.servedNamesTheSelection }).toEqual({
				served: 1,
				servedNamesTheSelection: true,
			});
			expect({ afterRequests: outcome.afterRequests, after: outcome.after }).toEqual({
				afterRequests: [chainEntry],
				after: [],
			});
		});

		test("announces nothing again after a resume where the entry answered without a move", async () => {
			// The control: both prompts answered by the entry, no runtime move and no return.
			const outcome = await resumedAfterReturn(false);
			expect(outcome.beforeRequests).toEqual([chainEntry, chainEntry]);
			expect(outcome.before).toEqual([
				`applied ${chainEntry}`,
				expect.stringMatching(new RegExp(`^succeeded ${chainEntry}`)),
			]);
			expect({ served: outcome.served, servedNamesTheSelection: outcome.servedNamesTheSelection }).toEqual({
				served: 1,
				servedNamesTheSelection: true,
			});
			expect({ afterRequests: outcome.afterRequests, after: outcome.after }).toEqual({
				afterRequests: [chainEntry],
				after: [],
			});
		});
	});
});
