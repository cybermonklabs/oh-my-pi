/**
 * A stop that comes after a key retry's backoff ended but before its continuation started. A
 * stop during the backoff ends the turn with a "Retry cancelled" record, so `omp --restore`
 * leaves it; a stop in this window does the same.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { hasRestorableTurn } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { MemoryBackend } from "./helpers/memory-session-backend";
import { restoreEnvValue } from "./helpers/settings-test-state";

const MOCK_API_SOURCE = "restore-after-stop-before-retry-test";
const SESSION_ID = "stop-before-retry-session";
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
let savedEnv: Record<string, string | undefined> = {};
let root: TempDir;
const cleanups: Array<() => unknown> = [];

beforeEach(async () => {
	savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	root = TempDir.createSync("@pi-restore-after-stop-before-retry-");
	const home = root.join("home");
	await fs.mkdir(path.join(home, "work"), { recursive: true });
	restoreEnvValue("HOME", home);
	vi.spyOn(os, "homedir").mockReturnValue(home);
	setAgentDir(path.join(home, ".omp", "agent"));
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
	registerMockApi(MOCK_API_SOURCE);
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	unregisterCustomApis(MOCK_API_SOURCE);
	vi.restoreAllMocks();
	for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
	__resetDirsFromEnvForTests();
	AgentStorage.close();
	closeModelCache();
	root.removeSync();
});

/**
 * A session whose only anthropic login a failed refresh disabled, so its turn fails on the key
 * and retries. Every wait passes at once but the first 1 ms wait after the retry is announced:
 * the delay its continuation is scheduled with, which the test holds (`window`) until released or
 * aborted. With `backend` the session is kept on indexed storage over that backend instead of in a
 * file; with `inMemory` it is kept only in memory.
 */
async function openStrandedSession(
	options: {
		abortAtContinuationStart?: boolean;
		refuseStopRecord?: boolean;
		refuseAtStorage?: boolean;
		backend?: MemoryBackend;
		inMemory?: boolean;
	} = {},
) {
	const authStorage = await AuthStorage.create(root.join("auth.db"), { usageProviderResolver: () => undefined });
	cleanups.push(() => authStorage.close());
	await authStorage.credentials.set("anthropic", [
		{ type: "oauth", access: "access-a", refresh: "refresh-a", expires: Date.now() + 3_600_000, accountId: "a" },
	]);
	const [login] = authStorage.oauth.accounts("anthropic");
	await authStorage.credentials.disable(
		login!.credentialId,
		'oauth refresh failed: HTTP 400 {"error":"invalid_grant"}',
	);
	const modelRegistry = new ModelRegistry(authStorage, root.join("models.yml"));
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("bundled anthropic model missing");
	const mock = createMockModel({ id: model.id, provider: model.provider, handler: () => ({ content: ["done"] }) });
	const agent = new Agent({
		getApiKey: async requestModel => modelRegistry.turnResolver(requestModel, SESSION_ID),
		sessionId: SESSION_ID,
		initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		streamFn: (_requestModel, context, options) => streamSimple(mock.model, context, options),
	});
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.baseDelayMs": 40,
		"retry.maxRetries": 3,
		"retry.modelFallback": false,
	});
	settings.setModelRole("default", `${model.provider}/${model.id}`);
	const indexed = options.backend ? new IndexedSessionStorage(options.backend) : undefined;
	if (indexed) await indexed.initialize();
	// A refusing store gets a file store of its own: its spies are on that instance alone. Spying on
	// the process-wide default store would outlive the test, because restoring an instance spy
	// leaves an own property that hides every later spy on `FileSessionStorage.prototype`.
	const ownFiles = options.refuseAtStorage ? new FileSessionStorage() : undefined;
	const sessionManager = options.inMemory
		? SessionManager.inMemory(root.join("home", "work"))
		: SessionManager.create(root.join("home", "work"), root.join("sessions"), indexed ?? ownFiles);
	if (indexed) await sessionManager.ensureOnDisk();
	let refuseAtStorage = options.refuseAtStorage === true;
	let storageRejections = 0;
	if (refuseAtStorage) {
		// A store that keeps its write failure rather than throwing it at the
		// caller, which is what the session's own storage does: the append call
		// returns, and the entry lives only in memory.
		const storage = sessionManager.getStorage();
		if (storage !== ownFiles) throw new Error("the refusing store must be the session's own file store");
		const refuse = (text: string): void => {
			if (!refuseAtStorage || !text.includes('"stopReason":"aborted"')) return;
			storageRejections++;
			throw new Error("the filesystem refused the aborted record");
		};
		const open = storage.openWriter.bind(storage);
		vi.spyOn(storage, "openWriter").mockImplementation((...args) => {
			const writer = open(...args);
			const append = writer.appendSync?.bind(writer);
			if (append) {
				writer.appendSync = line => {
					refuse(line);
					append(line);
				};
			}
			return writer;
		});
		const writeSync = storage.writeTextSync.bind(storage);
		vi.spyOn(storage, "writeTextSync").mockImplementation((file, text, writeOptions) => {
			refuse(text);
			writeSync(file, text, writeOptions);
		});
		const atomic = storage.writeTextAtomic.bind(storage);
		vi.spyOn(storage, "writeTextAtomic").mockImplementation((file, text, writeOptions) => {
			refuse(text);
			return atomic(file, text, writeOptions);
		});
	}
	if (options.refuseStopRecord) {
		// A store that refuses the stop record: the turn's end is not on disk, so
		// nothing may tell a reader that it is.
		const append = sessionManager.appendMessage.bind(sessionManager);
		vi.spyOn(sessionManager, "appendMessage").mockImplementation(message => {
			if (message.role === "assistant" && message.stopReason === "aborted") {
				throw new Error("the session store refused the stop record");
			}
			return append(message);
		});
	}
	const session = new AgentSession({ agent, sessionManager, settings, modelRegistry, providerSessionId: SESSION_ID });
	if (options.abortAtContinuationStart) {
		session.setIrcWakeTurnObserver(() => {
			session.abortRetry();
			return undefined;
		});
	}
	let disposed = false;
	cleanups.push(async () => {
		if (!disposed) await session.dispose();
	});
	const retries: Array<{ type: string; finalError?: string; turnStopped?: boolean }> = [];
	const secondRetry = Promise.withResolvers<void>();
	session.subscribe(event => {
		if (event.type === "auto_retry_start" || event.type === "auto_retry_end") {
			retries.push({
				type: event.type,
				finalError: "finalError" in event ? event.finalError : undefined,
				// Recovery marks the end that also ended the turn, so a subscriber
				// can tell a user's stop from supersession, which says the same words.
				...("turnStopped" in event && event.turnStopped === true ? { turnStopped: true } : {}),
			});
		}
		if (retries.filter(entry => entry.type === "auto_retry_start").length === 2) secondRetry.resolve();
	});
	const window = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let held = false;
	vi.spyOn(scheduler, "wait").mockImplementation(async (delayMs, options) => {
		options?.signal?.throwIfAborted();
		if (held || delayMs !== 1 || !retries.some(event => event.type === "auto_retry_start")) return;
		held = true;
		window.resolve();
		const aborted = Promise.withResolvers<void>();
		options?.signal?.addEventListener("abort", () => aborted.reject(options.signal?.reason), { once: true });
		await Promise.race([release.promise, aborted.promise]);
	});
	const file = sessionManager.getSessionFile() ?? "";
	if (!file && !options.inMemory) throw new Error("Expected a persisted session file");
	return {
		session,
		mock,
		file,
		retries,
		storageRejections: () => storageRejections,
		/** Stops refusing, so teardown can write what it must. */
		allowStorage: () => {
			refuseAtStorage = false;
		},
		window: window.promise,
		secondRetry: secondRetry.promise,
		release: () => release.resolve(),
		/** Quits (a dispose with no reason), then reads the file as `omp --restore` would. */
		async quitAndReopen() {
			disposed = true;
			await session.dispose();
			const reopened = await SessionManager.open(file, undefined, undefined, { suppressBreadcrumb: true });
			const branch = reopened.getBranch();
			await reopened.close();
			const tail = branch.filter(entry => entry.type === "message").at(-1);
			const message = tail?.type === "message" && tail.message.role === "assistant" ? tail.message : undefined;
			return {
				restorable: hasRestorableTurn(branch),
				tail: message && {
					stopReason: message.stopReason,
					errorMessage: message.errorMessage,
					credentialUnavailable: message.credentialUnavailable,
				},
			};
		},
	};
}

describe("a stop after a key retry's backoff, before its continuation started", () => {
	it("control: the held wait is the retry's continuation, which runs the retry once released", async () => {
		const stranded = await openStrandedSession();
		const prompt = stranded.session.prompt("go");
		await stranded.window;
		stranded.release();
		await stranded.secondRetry;
		await stranded.session.abort();
		await prompt.catch(() => undefined);
		expect(stranded.retries.filter(event => event.type === "auto_retry_start").length).toBeGreaterThanOrEqual(2);
	}, 30_000);

	const stops = {
		"the user's stop (an abort)": (session: AgentSession) => session.abort(),
		"Esc (abortRetry)": (session: AgentSession) => session.abortRetry(),
	};
	for (const [name, stop] of Object.entries(stops)) {
		it(`${name} ends the turn with a "Retry cancelled" record, and omp --restore leaves it`, async () => {
			const stranded = await openStrandedSession();
			const prompt = stranded.session.prompt("go");
			await stranded.window;
			await stop(stranded.session);
			stranded.release();
			await prompt.catch(() => undefined);
			await stranded.session.waitForIdle();
			const retryStarts = stranded.retries.filter(event => event.type === "auto_retry_start").length;
			const reopened = await stranded.quitAndReopen();
			expect(retryStarts).toBe(1);
			expect(stranded.retries.at(-1)).toEqual({
				type: "auto_retry_end",
				finalError: "Retry cancelled",
				turnStopped: true,
			});
			expect(reopened).toEqual({
				restorable: false,
				tail: { stopReason: "aborted", errorMessage: "Retry cancelled", credentialUnavailable: undefined },
			});
		}, 30_000);
	}

	// A session kept only in memory has no store to wait for: the stop record is where a reader of
	// the session looks the moment it is recorded, so the end that wrote it says so. The `false` arm
	// is the control: the same stop on a session kept in a file.
	it.each([false, true])(
		"marks the end as stopped wherever the session keeps the stop record (kept only in memory: %s)",
		async inMemory => {
			const stranded = await openStrandedSession({ inMemory });
			const prompt = stranded.session.prompt("go");
			await stranded.window;
			await stranded.session.abort();
			stranded.release();
			await prompt.catch(() => undefined);
			await stranded.session.waitForIdle();

			expect(stranded.file === "").toBe(inMemory);
			expect(stranded.retries.at(-1)).toEqual({
				type: "auto_retry_end",
				finalError: "Retry cancelled",
				turnStopped: true,
			});
		},
		30_000,
	);

	// Oracle review (2026-12-29), finding 1: between the failed turn's end and the
	// retry's continuation, only the session knows the turn is still being
	// finished. A monitor attaching in that window (an IRC wake during a backoff)
	// would otherwise read the continuation as a turn of its own, leaving the run
	// that asked for the turn with nothing to report.
	it("reports the turn as still being finished while the retry's continuation is held", async () => {
		const stranded = await openStrandedSession();
		// The control: a session that has run nothing is finishing nothing, so the
		// reading below can fail.
		expect(stranded.session.isFinishingTurn()).toBe(false);
		const prompt = stranded.session.prompt("go");
		await stranded.window;
		const inTheGap = stranded.session.isFinishingTurn();
		await stranded.session.abort();
		stranded.release();
		await prompt.catch(() => undefined);
		await stranded.session.waitForIdle();

		expect(inTheGap).toBe(true);
		expect(stranded.session.isFinishingTurn()).toBe(false);
	}, 30_000);

	// A stop whose record the store refused: the turn ended, but no record of it
	// reached the file. The end must not claim one, or a reader is told about a
	// record that `omp --restore` will not find.
	it("does not mark the end as stopped when the stop record could not be written", async () => {
		const stranded = await openStrandedSession({ refuseStopRecord: true });
		const prompt = stranded.session.prompt("go");
		await stranded.window;
		await stranded.session.abort();
		stranded.release();
		await prompt.catch(() => undefined);
		await stranded.session.waitForIdle();

		expect(stranded.retries.at(-1)).toEqual({ type: "auto_retry_end", finalError: "Retry cancelled" });
	}, 30_000);

	// Sol review round 1 (2026-12-29): the session's store keeps a write failure
	// instead of throwing it, so an append that returned is no proof the record
	// reached the file. `turnStopped` must agree with what a reader will find
	// there. The `false` arm is the control: the same sequence with the store
	// working writes the record and sets the mark.
	it.each([false, true])(
		"marks the end as stopped only when the stop record reached the file (store refuses: %s)",
		async refuseAtStorage => {
			const stranded = await openStrandedSession({ refuseAtStorage });
			const observed = Promise.withResolvers<{ stored: boolean; turnStopped: boolean | undefined }>();
			stranded.session.subscribe(event => {
				if (event.type !== "auto_retry_end") return;
				const stored = readFileSync(stranded.file, "utf8").includes('"stopReason":"aborted"');
				observed.resolve({
					stored,
					turnStopped: "turnStopped" in event ? event.turnStopped : undefined,
				});
			});
			const prompt = stranded.session.prompt("go");
			await stranded.window;
			try {
				await stranded.session.abort();
				stranded.release();
				await prompt.catch(() => undefined);
				await stranded.session.waitForIdle();
				const event = await observed.promise;

				expect(stranded.storageRejections() > 0).toBe(refuseAtStorage);
				expect(event.stored).toBe(!refuseAtStorage);
				expect(event.turnStopped).toBe(refuseAtStorage ? undefined : true);
			} finally {
				stranded.allowStorage();
			}
		},
		30_000,
	);

	// Sol review round two (2026-12-29), finding 4: on indexed storage the append reaches the
	// session's index before the backing store has taken it, so the index alone is no proof either.
	// The backend holds the stop record's write, then refuses it; `turnStopped` must wait for the
	// store's answer. The `false` arm is the control: the same backend taking the write sets the mark.
	it.each([false, true])(
		"marks the end as stopped only when the indexed store took the stop record (store holds and refuses: %s)",
		async refuse => {
			const stopRecord = '"stopReason":"aborted"';
			const writeHeld = Promise.withResolvers<void>();
			const releaseWrite = Promise.withResolvers<void>();
			let refusing = refuse;
			let refused = 0;
			const backend = new (class extends MemoryBackend {
				async #gate(text: string): Promise<void> {
					if (!refusing || !text.includes(stopRecord)) return;
					writeHeld.resolve();
					await releaseWrite.promise;
					if (!refusing) return;
					refused++;
					throw new Error("the indexed store refused the stop record");
				}
				override async append(file: string, line: string): Promise<void> {
					await this.#gate(line);
					return super.append(file, line);
				}
				override async writeFull(file: string, content: string): Promise<void> {
					await this.#gate(content);
					return super.writeFull(file, content);
				}
			})();
			const stranded = await openStrandedSession({ backend });
			const stored = (): boolean => (backend.sessions.get(stranded.file) ?? "").includes(stopRecord);
			const observed = Promise.withResolvers<{ stored: boolean; turnStopped: boolean }>();
			stranded.session.subscribe(event => {
				if (event.type !== "auto_retry_end") return;
				observed.resolve({ stored: stored(), turnStopped: "turnStopped" in event && event.turnStopped === true });
			});
			const prompt = stranded.session.prompt("go");
			await stranded.window;
			const stopping = stranded.session.abort();
			try {
				if (refuse) {
					// The end may not be announced while the store still holds the record's write. That
					// is an absence, so no event marks it: the wait gives a session that announces early
					// (within microtasks of the append) the time to do so, and a correct one cannot
					// announce before the release below, however long the wait.
					await writeHeld.promise;
					await Promise.race([observed.promise, Bun.sleep(100)]);
					releaseWrite.resolve();
				}
				await stopping;
				await prompt.catch(() => undefined);
				await stranded.session.waitForIdle();
				const event = await observed.promise;
				await stranded.session.sessionManager.flush().catch(() => undefined);

				expect(refused > 0).toBe(refuse);
				expect(stored()).toBe(!refuse);
				expect(event).toEqual({ stored: !refuse, turnStopped: !refuse });
			} finally {
				refusing = false;
				releaseWrite.resolve();
				stranded.release();
			}
		},
		30_000,
	);

	// The same promise on the other way a record reaches an indexed store: while a whole rewrite is in
	// flight, a new entry waits for it and is not written at all, so no append is there to drain.
	// Waiting for the rewrite would hold the stop behind the session's own disk queue, so the end is
	// announced unmarked. The `false` arm is the control: with no rewrite in flight the same session
	// marks the end. Either way the record reaches the store once the rewrite lands.
	it.each([false, true])(
		"does not mark the end as stopped while the stop record waits behind a whole rewrite (rewrite in flight: %s)",
		async inFlight => {
			const stopRecord = '"stopReason":"aborted"';
			const rewriteHeld = Promise.withResolvers<void>();
			const releaseRewrite = Promise.withResolvers<void>();
			let holdNextRewrite = false;
			const backend = new (class extends MemoryBackend {
				override async writeFull(file: string, content: string): Promise<void> {
					if (holdNextRewrite) {
						holdNextRewrite = false;
						rewriteHeld.resolve();
						await releaseRewrite.promise;
					}
					return super.writeFull(file, content);
				}
			})();
			const stranded = await openStrandedSession({ backend });
			const stored = (): boolean => (backend.sessions.get(stranded.file) ?? "").includes(stopRecord);
			const observed = Promise.withResolvers<{ stored: boolean; turnStopped: boolean }>();
			stranded.session.subscribe(event => {
				if (event.type !== "auto_retry_end") return;
				observed.resolve({ stored: stored(), turnStopped: "turnStopped" in event && event.turnStopped === true });
			});
			const prompt = stranded.session.prompt("go");
			await stranded.window;
			let rewrite: Promise<void> | undefined;
			if (inFlight) {
				holdNextRewrite = true;
				rewrite = stranded.session.sessionManager.rewriteEntries();
				await rewriteHeld.promise;
			}
			try {
				const stopping = stranded.session.abort();
				// The end is announced while the rewrite is still held.
				const event = await observed.promise;
				releaseRewrite.resolve();
				await stopping;
				await prompt.catch(() => undefined);
				await stranded.session.waitForIdle();
				await rewrite;
				await stranded.session.sessionManager.flush();

				expect(event).toEqual({ stored: !inFlight, turnStopped: !inFlight });
				expect(stored()).toBe(true);
			} finally {
				releaseRewrite.resolve();
				stranded.release();
			}
		},
		30_000,
	);

	it("rechecks Esc after the retry continuation starts scheduling, before agent.continue", async () => {
		const stranded = await openStrandedSession({ abortAtContinuationStart: true });
		const prompt = stranded.session.prompt("go");
		await stranded.window;
		stranded.release();
		await prompt.catch(() => undefined);
		await stranded.session.waitForIdle();

		expect(stranded.retries.filter(event => event.type === "auto_retry_start")).toHaveLength(1);
		expect(stranded.retries.at(-1)).toEqual({
			type: "auto_retry_end",
			finalError: "Retry cancelled",
			turnStopped: true,
		});
	}, 30_000);

	it("cancels the retry when Esc comes while the first retry is announced (abortRetry from an auto_retry_start listener)", async () => {
		// If this regresses, the retry's controller does not exist yet while `auto_retry_start` is delivered: the Esc
		// finds nothing to cancel, and the retry runs on.
		const stranded = await openStrandedSession();
		stranded.session.subscribe(event => {
			if (event.type === "auto_retry_start") stranded.session.abortRetry();
		});
		void stranded.window.then(() => stranded.release());
		const prompt = stranded.session.prompt("go");
		await prompt.catch(() => undefined);
		await stranded.session.waitForIdle();
		const retryStarts = stranded.retries.filter(event => event.type === "auto_retry_start").length;
		const reopened = await stranded.quitAndReopen();

		expect(retryStarts).toBe(1);
		expect(stranded.retries.at(-1)).toEqual({
			type: "auto_retry_end",
			finalError: "Retry cancelled",
			turnStopped: true,
		});
		expect(reopened).toEqual({
			restorable: false,
			tail: { stopReason: "aborted", errorMessage: "Retry cancelled", credentialUnavailable: undefined },
		});
	}, 30_000);

	it("control: a quit cuts the retry off without marking a user stop, so omp --restore keeps the failed turn", async () => {
		const stranded = await openStrandedSession();
		const prompt = stranded.session.prompt("go");
		await stranded.window;
		const reopened = await stranded.quitAndReopen();
		await prompt.catch(() => undefined);
		expect(reopened).toEqual({
			restorable: true,
			tail: {
				stopReason: "error",
				errorMessage:
					"No API key for provider: anthropic (its stored credentials are disabled or cannot serve now)",
				credentialUnavailable: true,
			},
		});
	}, 30_000);
});

describe("the retry stop's final recheck leaves other continuations alone", () => {
	it("runs a steer queued on an idle session", async () => {
		// If this regresses, the recheck before `agent.continue()` runs the queued-message drain's own
		// predicate after this continuation raised the session's in-flight count: the predicate reads the
		// session as streaming, the drain skips and reschedules itself on microtasks without end, and the
		// steer never reaches the model.
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("bundled anthropic model missing");
		const steered: string[] = [];
		const mock = createMockModel({
			id: model.id,
			provider: model.provider,
			handler: context => {
				const last = context.messages.at(-1);
				if (last?.role === "user") {
					steered.push(
						typeof last.content === "string"
							? last.content
							: last.content.map(part => (part.type === "text" ? part.text : "")).join(""),
					);
				}
				return { content: ["steered"] };
			},
		});
		const authStorage = await AuthStorage.create(root.join("idle-auth.db"), {
			usageProviderResolver: () => undefined,
		});
		cleanups.push(() => authStorage.close());
		authStorage.keys.setRuntime("anthropic", "test-key");
		const agent = new Agent({
			getApiKey: async () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (_requestModel, context, options) => streamSimple(mock.model, context, options),
		});
		const session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(root.join("home", "work")),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage, root.join("idle-models.yml")),
		});
		cleanups.push(() => session.dispose());

		await session.steer("steer me please");
		await session.waitForIdle();

		expect(steered).toEqual(["steer me please"]);
	}, 30_000);
});
