/**
 * A stop that comes after a key retry's backoff ended but before its continuation started. A
 * stop during the backoff ends the turn with a "Retry cancelled" record, so `omp --restore`
 * leaves it; a stop in this window does the same.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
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
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { lastMessageReducer } from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { restoreEnvValue } from "./helpers/settings-test-state";

const MOCK_API_SOURCE = "restore-after-stop-before-retry-test";
const SESSION_ID = "stop-before-retry-session";
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
const BRANCH_END_REFUSED = "The stored branch could not be read at the stop";
const STOP_SAVE_REFUSED = "The stop record could not be saved";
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
 * aborted.
 */
async function openStrandedSession(options: { abortAtContinuationStart?: boolean } = {}) {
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
	const sessionManager = SessionManager.create(root.join("home", "work"), root.join("sessions"));
	const session = new AgentSession({ agent, sessionManager, settings, modelRegistry, providerSessionId: SESSION_ID });
	// Instruments for a stop whose session cannot read where its stored branch ends (a session read from its newest
	// compaction on whose resume record no longer holds), or cannot save the stop's record.
	let readToRefuse = 0;
	let reads = 0;
	let refuseStopSave = false;
	let refuseAfterRecord = false;
	const refused: number[] = [];
	const notices: string[] = [];
	const read = sessionManager.readReducer.bind(sessionManager);
	const historyLoaded = sessionManager.isHistoryLoaded.bind(sessionManager);
	vi.spyOn(sessionManager, "isHistoryLoaded").mockImplementation(() => (readToRefuse ? false : historyLoaded()));
	vi.spyOn(sessionManager, "readReducer").mockImplementation((...args: Parameters<typeof read>) => {
		if (readToRefuse && args[0] === lastMessageReducer && ++reads === readToRefuse) {
			refused.push(reads);
			throw new Error(BRANCH_END_REFUSED);
		}
		return read(...args);
	});
	const appendMessage = sessionManager.appendMessage.bind(sessionManager);
	vi.spyOn(sessionManager, "appendMessage").mockImplementation((...args: Parameters<typeof appendMessage>) => {
		const [message] = args;
		if (refuseStopSave && message.role === "assistant" && message.errorMessage === "Retry cancelled") {
			if (refuseAfterRecord) appendMessage(...args);
			throw new Error(STOP_SAVE_REFUSED);
		}
		return appendMessage(...args);
	});
	session.subscribe(event => {
		if (event.type === "notice" && event.source === "retry") notices.push(event.message);
	});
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
	const retries: Array<{ type: string; finalError?: string }> = [];
	const secondRetry = Promise.withResolvers<void>();
	session.subscribe(event => {
		if (event.type === "auto_retry_start" || event.type === "auto_retry_end") {
			retries.push({ type: event.type, finalError: "finalError" in event ? event.finalError : undefined });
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
	const file = sessionManager.getSessionFile();
	if (!file) throw new Error("Expected a persisted session file");
	return {
		session,
		mock,
		retries,
		window: window.promise,
		secondRetry: secondRetry.promise,
		release: () => release.resolve(),
		refused,
		notices,
		/** Esc while the `index`th read of the stored branch's end it makes is refused. */
		stopWithReadFailure(index: number): void {
			readToRefuse = index;
			try {
				session.abortRetry();
			} finally {
				readToRefuse = 0;
			}
		},
		/**
		 * Whether the session refuses to save the `Retry cancelled` record a stop ends the turn with: its append throws
		 * before the session records it, or, with `afterRecord`, once it has.
		 */
		refuseStopSave(refuse: boolean, afterRecord = false): void {
			refuseStopSave = refuse;
			refuseAfterRecord = afterRecord;
		},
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
	// Esc is durable: the stop is recorded whatever a read of the stored branch's end did, so `omp --restore` does not
	// retry the turn the user stopped. Read 1 is the close's own read of the end; read 2 is its stop's check.
	it.each([1, 2])(
		"Esc prevents restore from retrying a stopped turn, even when branch read %i fails",
		async index => {
			const stranded = await openStrandedSession();
			const prompt = stranded.session.prompt("go");
			await stranded.window;
			stranded.stopWithReadFailure(index);
			stranded.release();
			await prompt;
			await stranded.session.waitForIdle();
			const reopened = await stranded.quitAndReopen();
			const retryStarts = stranded.retries.filter(event => event.type === "auto_retry_start").length;
			expect(stranded.refused).toEqual([index]);
			expect(retryStarts).toBe(1);
			expect(stranded.retries.at(-1)).toEqual({ type: "auto_retry_end", finalError: "Retry cancelled" });
			expect(reopened.restorable).toBe(false);
			expect(stranded.notices.filter(message => message.includes("could not save the stop"))).toEqual([]);
		},
		30_000,
	);

	it("tells the user when the stop cannot be saved, so omp --restore can still retry the turn", async () => {
		const stranded = await openStrandedSession();
		const prompt = stranded.session.prompt("go");
		await stranded.window;
		stranded.refuseStopSave(true);
		stranded.session.abortRetry();
		stranded.release();
		await prompt;
		await stranded.session.waitForIdle();
		stranded.refuseStopSave(false);
		const reopened = await stranded.quitAndReopen();
		expect(stranded.retries.at(-1)).toEqual({ type: "auto_retry_end", finalError: "Retry cancelled" });
		expect(reopened.restorable).toBe(true);
		expect(stranded.notices).toEqual([
			`The retry was stopped, but the session could not save the stop (${STOP_SAVE_REFUSED}). So \`omp --restore\` can still retry the stopped turn.`,
		]);
	}, 30_000);

	// The append records the stop, then throws: the reopened file holds it, so `omp --restore` does not retry the turn,
	// and "can still retry" would be false. The row above, whose append throws before the record, is the control.
	it("tells the user the stop may not be saved yet when its append throws after the session recorded it", async () => {
		const stranded = await openStrandedSession();
		const prompt = stranded.session.prompt("go");
		await stranded.window;
		stranded.refuseStopSave(true, true);
		stranded.session.abortRetry();
		stranded.release();
		await prompt;
		await stranded.session.waitForIdle();
		stranded.refuseStopSave(false);
		const reopened = await stranded.quitAndReopen();
		expect(stranded.retries.at(-1)).toEqual({ type: "auto_retry_end", finalError: "Retry cancelled" });
		expect(reopened.restorable).toBe(false);
		expect(reopened.tail).toMatchObject({ stopReason: "aborted", errorMessage: "Retry cancelled" });
		expect(stranded.notices).toEqual([
			`The retry was stopped, but the session's write to its saved conversation failed (${STOP_SAVE_REFUSED}). So it may not have saved the stop yet, and \`omp --restore\` may still retry the stopped turn.`,
		]);
	}, 30_000);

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
			expect(stranded.retries.at(-1)).toEqual({ type: "auto_retry_end", finalError: "Retry cancelled" });
			expect(reopened).toEqual({
				restorable: false,
				tail: { stopReason: "aborted", errorMessage: "Retry cancelled", credentialUnavailable: undefined },
			});
		}, 30_000);
	}

	it("rechecks Esc after the retry continuation starts scheduling, before agent.continue", async () => {
		const stranded = await openStrandedSession({ abortAtContinuationStart: true });
		const prompt = stranded.session.prompt("go");
		await stranded.window;
		stranded.release();
		await prompt.catch(() => undefined);
		await stranded.session.waitForIdle();

		expect(stranded.retries.filter(event => event.type === "auto_retry_start")).toHaveLength(1);
		expect(stranded.retries.at(-1)).toEqual({ type: "auto_retry_end", finalError: "Retry cancelled" });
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
		expect(stranded.retries.at(-1)).toEqual({ type: "auto_retry_end", finalError: "Retry cancelled" });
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
