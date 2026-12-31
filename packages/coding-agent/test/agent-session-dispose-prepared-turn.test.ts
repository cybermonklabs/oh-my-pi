/**
 * A quit while a turn is still being prepared: an extension's `before_agent_start` handler runs, and the agent does not
 * stream yet. The quit has to end that turn as it ends one that streams: no request leaves the disposed session, the
 * quit does not wait for an answer to it, and a prompt goes back to the host with its follow-ups, recorded nowhere.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as parallelPlanner from "@oh-my-pi/pi-coding-agent/auto-parallel/planner";
import * as autoPrewalkClassifier from "@oh-my-pi/pi-coding-agent/auto-prewalk/classifier";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { DroppedPrompt } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { BashRunner } from "@oh-my-pi/pi-coding-agent/session/bash-runner";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { convertToLlm, SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AUTO_THINKING } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { answer, gatewayModelsYml, gatewaySessionOptions, mockGatewayFetch } from "./helpers/anthropic-gateway";

/** How long a quit waits for a run that does not end (`POST_PROMPT_DRAIN_TIMEOUT_MS`). */
const QUIT_DRAIN_MS = 5_000;
/** A 1×1 PNG, base64. */
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD3sAAAAASUVORK5CYII=";

/** A session whose `before_agent_start` handler holds one preparation, ignoring its abort signal, until `release()`. */
interface HeldPreparation {
	session: AgentSession;
	/** Each request the model got, with whether its session was disposed by then. */
	requests: Array<{ disposed: boolean }>;
	/** Settles once the handler holds the preparation. */
	preparing: Promise<void>;
	release: () => void;
	/** Lets the model answer the requests it got. */
	answer: () => void;
}

/** A hand-back as `{ text, followUps }`, each follow-up by its text. */
const typed = (prompt: DroppedPrompt) => ({
	text: prompt.text,
	followUps: (prompt.followUps ?? []).map(item => (typeof item === "string" ? item : item.text)),
});

/**
 * Puts the session on disk before its prompt, so its file shows whatever the quit records, and collects what it hands
 * back to the host.
 */
async function watchEnds(session: AgentSession): Promise<{ file: string; handedBack: DroppedPrompt[] }> {
	await session.sessionManager.ensureOnDisk();
	const file = session.sessionManager.getSessionFile();
	if (!file) throw new Error("Expected a persisted session file");
	const handedBack: DroppedPrompt[] = [];
	session.setPromptDropped(prompt => handedBack.push(prompt));
	return { file, handedBack };
}

/** The user messages `file` holds, by text. */
async function savedUserTexts(file: string): Promise<string[]> {
	const saved = await SessionManager.open(file, undefined, undefined, { throwIfMissing: true });
	try {
		return saved.getBranch().flatMap(entry => {
			if (entry.type !== "message" || entry.message.role !== "user") return [];
			const { content } = entry.message;
			return [typeof content === "string" ? content : content.map(p => (p.type === "text" ? p.text : "")).join("")];
		});
	} finally {
		await saved.close();
	}
}

describe("AgentSession.dispose while a turn is being prepared", () => {
	let cleanup = new AsyncDisposableStack();

	afterEach(async () => {
		const used = cleanup;
		cleanup = new AsyncDisposableStack();
		await used.disposeAsync();
	});

	/** `heldCall`: which of the handler's calls holds its preparation, counted from 1. */
	async function openHeld(
		heldCall = 1,
		extra: { tools?: AgentTool[]; settings?: Record<string, unknown> } = {},
	): Promise<HeldPreparation> {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected the bundled Anthropic model");
		const dir = cleanup.adopt(TempDir.createSync("@omp-dispose-prepared-"), created => created.removeSync());
		const auth = cleanup.adopt(createInMemoryAuthStorage(), storage => storage.close());
		auth.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(auth, dir.join("models.yml"));
		const sessionManager = SessionManager.create(dir.path(), dir.join("sessions"));

		const preparing = Promise.withResolvers<void>();
		const prepared = Promise.withResolvers<void>();
		const runtime = new ExtensionRuntime();
		let calls = 0;
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.on("before_agent_start", async () => {
					if (++calls !== heldCall) return;
					preparing.resolve();
					await prepared.promise;
				});
			},
			dir.path(),
			new EventBus(),
			runtime,
			"held-preparation",
		);

		const answer = Promise.withResolvers<void>();
		const requests: Array<{ disposed: boolean }> = [];
		const mock = createMockModel({
			handler: async () => {
				requests.push({ disposed: session.isDisposed });
				await answer.promise;
				return { content: ["late"] };
			},
		});
		const session: AgentSession = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				convertToLlm,
				initialState: { model, systemPrompt: ["Test"], tools: extra.tools ?? [] },
				streamFn: mock.stream,
			}),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false, ...extra.settings }),
			modelRegistry,
			extensionRunner: new ExtensionRunner([extension], runtime, dir.path(), sessionManager, modelRegistry),
		});
		cleanup.defer(async () => {
			prepared.resolve();
			answer.resolve();
			await session.dispose();
		});
		return {
			session,
			requests,
			preparing: preparing.promise,
			release: () => prepared.resolve(),
			answer: () => answer.resolve(),
		};
	}

	it("sends no request from the disposed session, and does not wait for an answer", async () => {
		const { session, requests, preparing, release, answer } = await openHeld();

		const sent = session
			.sendCustomMessage(
				{ customType: "card", content: "words", display: true, attribution: "user" },
				{ triggerTurn: true },
			)
			.catch(() => false);
		await preparing;

		const startedAt = performance.now();
		const disposed = session.dispose();
		release();
		await disposed;
		const tookMs = performance.now() - startedAt;
		answer();
		await sent;

		console.log(`the quit took ${tookMs.toFixed(0)} ms; requests from the disposed session: ${requests.length}`);
		expect({ requests, waitedForAnswer: tookMs >= QUIT_DRAIN_MS }).toEqual({ requests: [], waitedForAnswer: false });
	}, 30_000);

	const starts = {
		prompt: (session: AgentSession) => session.prompt("words").catch(() => false),
		"turn-triggering message": (session: AgentSession) =>
			session
				.sendCustomMessage(
					{ customType: "card", content: "words", display: true, attribution: "user" },
					{ triggerTurn: true },
				)
				.catch(() => false),
	};

	// "after": the handler ignores the abort and returns only once the quit is done, so no cancelled await ends it.
	it.each([
		{ start: "prompt", handlerReturns: "during" },
		{ start: "turn-triggering message", handlerReturns: "after" },
	] as const)(
		"sends no request for a $start whose preparation handler returns $handlerReturns the quit",
		async ({ start, handlerReturns }) => {
			const { session, requests, preparing, release, answer } = await openHeld();

			const started = starts[start](session);
			await preparing;

			const startedAt = performance.now();
			const disposed = session.dispose();
			if (handlerReturns === "during") release();
			await disposed;
			const tookMs = performance.now() - startedAt;
			release();
			answer();
			await started;

			expect({ requests, waitedForAnswer: tookMs >= QUIT_DRAIN_MS }).toEqual({
				requests: [],
				waitedForAnswer: false,
			});
		},
		30_000,
	);

	it("starts no run for a prompt whose dispatch waits behind a run the quit ends", async () => {
		const { session, requests, preparing, release, answer } = await openHeld();

		const prompting = session.prompt("words").catch(() => false);
		await preparing;
		// A run the session did not start claims the agent while the prompt is prepared: its dispatch finds the agent
		// busy and waits for that run to end, which the quit does.
		const other = session.agent.prompt([{ role: "user", content: "other words", timestamp: Date.now() }]);
		await Bun.sleep(0);
		release();
		await Bun.sleep(50);

		const startedAt = performance.now();
		await session.dispose();
		const tookMs = performance.now() - startedAt;
		answer();
		await Promise.allSettled([prompting, other]);

		expect({
			requestsAfterTheQuit: requests.filter(request => request.disposed),
			waitedForAnswer: tookMs >= QUIT_DRAIN_MS,
		}).toEqual({ requestsAfterTheQuit: [], waitedForAnswer: false });
	}, 30_000);

	it("hands back a prompt whose setup the quit cancels while it flushes the idle bash rows, with its follow-up, and sends no request", async () => {
		// The dispose begins while the prompt's setup flushes the idle bash rows. The prompt was admitted before it, so
		// its setup goes on until the dispose's abort point cancels it, and it reaches no preparation after the flush;
		// the handler would hold one until the quit is done.
		const { session, requests, release, answer } = await openHeld(2);
		const ends = await watchEnds(session);
		const flushing = Promise.withResolvers<void>();
		const releaseFlush = Promise.withResolvers<void>();
		const flush = BashRunner.prototype.flushPending;
		const flushSpy = vi.spyOn(BashRunner.prototype, "flushPending").mockImplementation(async function (
			this: BashRunner,
		) {
			flushing.resolve();
			await releaseFlush.promise;
			return flush.call(this);
		});
		try {
			const started = session.prompt("words", { followUps: ["words after"] }).catch(() => false);
			await flushing.promise;

			const startedAt = performance.now();
			const disposed = session.dispose();
			releaseFlush.resolve();
			await disposed;
			const tookMs = performance.now() - startedAt;
			release();
			answer();
			await started;

			expect({
				requests,
				waitedForAnswer: tookMs >= QUIT_DRAIN_MS,
				handedBack: ends.handedBack.map(typed),
				recorded: await savedUserTexts(ends.file),
			}).toEqual({
				requests: [],
				waitedForAnswer: false,
				handedBack: [{ text: "words", followUps: ["words after"] }],
				recorded: [],
			});
		} finally {
			releaseFlush.resolve();
			flushSpy.mockRestore();
		}
	}, 30_000);

	it("hands back an auto-thinking prompt whose pre-prompt maintenance outlasts the quit, with its follow-up, and sends no request after the quit", async () => {
		const dir = cleanup.adopt(TempDir.createSync("@omp-dispose-prepared-judge-"), created => created.removeSync());
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		// Every provider request goes through the gateway: the session's own and the judge's that classifies the prompt.
		const gateway = mockGatewayFetch(turn => answer(turn));
		cleanup.defer(() => gateway.restore());
		const auth = cleanup.adopt(createInMemoryAuthStorage(), storage => storage.close());
		const modelRegistry = new ModelRegistry(auth, dir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
		const maintaining = Promise.withResolvers<void>();
		const maintained = Promise.withResolvers<void>();
		const maintenance = SessionMaintenance.prototype.runPrePromptCompactionIfNeeded;
		const maintenanceSpy = vi
			.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded")
			.mockImplementation(async function (this: SessionMaintenance, messages) {
				maintaining.resolve();
				await maintained.promise;
				return maintenance.call(this, messages);
			});
		cleanup.defer(() => {
			maintained.resolve();
			maintenanceSpy.mockRestore();
		});
		const { session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager: SessionManager.create(dir.path(), dir.join("sessions")),
			authStorage: auth,
			modelRegistry,
			settings: Settings.isolated({ modelRoles: { judge: "anthropic/claude-opus-5-5" } }),
			model,
			thinkingLevel: AUTO_THINKING,
			toolNames: ["read"],
			contextFiles: [],
			skills: [],
		});
		const ends = await watchEnds(session);

		// No classification of this text is cached: the judge, asked after maintenance, would get a request of its own.
		const text = `Rename the module ${crypto.randomUUID()}`;
		const prompting = session.prompt(text, { followUps: ["Then update its docs"] }).catch(() => false);
		await maintaining.promise;
		const sentBeforeTheQuit = gateway.requests.length;
		const startedAt = performance.now();
		await session.dispose();
		const tookMs = performance.now() - startedAt;
		maintained.resolve();
		await prompting;

		expect({
			requests: gateway.requests.slice(sentBeforeTheQuit).map(request => request.model),
			waitedForAnswer: tookMs >= QUIT_DRAIN_MS,
			handedBack: ends.handedBack.map(typed),
			recorded: await savedUserTexts(ends.file),
		}).toEqual({
			requests: [],
			waitedForAnswer: false,
			handedBack: [{ text, followUps: ["Then update its docs"] }],
			recorded: [],
		});
	}, 30_000);

	it("sends no request, the auto-parallel planner's included, for a prompt whose images are normalized until after the quit", async () => {
		const task: AgentTool = {
			name: "task",
			label: "Task",
			description: "Delegate a task",
			parameters: type({}),
			execute: async () => ({ content: [{ type: "text", text: "done" }] }),
		};
		// No handler call holds a preparation here: the images' normalization, before the preparation, holds the prompt.
		const { session, requests, answer } = await openHeld(Number.POSITIVE_INFINITY, {
			tools: [task],
			settings: { "task.autoParallel": "on" },
		});
		// Each split the planner was asked for, each one a request to its judge.
		const planned: Array<{ disposed: boolean }> = [];
		const planSpy = vi.spyOn(parallelPlanner, "planParallel").mockImplementation(async () => {
			planned.push({ disposed: session.isDisposed });
			return undefined;
		});
		const normalizing = Promise.withResolvers<void>();
		const normalized = Promise.withResolvers<void>();
		const normalizeSpy = vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			if (images?.length) {
				normalizing.resolve();
				await normalized.promise;
			}
			return images;
		});
		cleanup.defer(() => {
			normalized.resolve();
			normalizeSpy.mockRestore();
			planSpy.mockRestore();
		});

		const prompting = session
			.prompt("1. Rename the module\n2. Update its docs", {
				images: [{ type: "image", mimeType: "image/png", data: PIXEL }],
			})
			.catch(() => false);
		await normalizing.promise;
		const startedAt = performance.now();
		await session.dispose();
		const tookMs = performance.now() - startedAt;
		normalized.resolve();
		answer();
		await prompting;

		expect({ requests, planned, waitedForAnswer: tookMs >= QUIT_DRAIN_MS }).toEqual({
			requests: [],
			planned: [],
			waitedForAnswer: false,
		});
	}, 30_000);

	it("starts cancelled the turn setup of an input that was on its way at the quit, though the setup begins after the quit: no judge request goes out", async () => {
		const task: AgentTool = {
			name: "task",
			label: "Task",
			description: "Delegate a task",
			parameters: type({}),
			execute: async () => ({ content: [{ type: "text", text: "done" }] }),
		};
		const { session, requests, answer } = await openHeld(Number.POSITIVE_INFINITY, {
			tools: [task],
			settings: { "prewalk.auto": "suggest", "task.autoParallel": "on" },
		});
		// Each request to the prewalk judge and to the auto-parallel planner's judge.
		const judged: Array<{ disposed: boolean }> = [];
		const planned: Array<{ disposed: boolean }> = [];
		const judgeSpy = vi.spyOn(autoPrewalkClassifier, "classifyAutoPrewalk").mockImplementation(async () => {
			judged.push({ disposed: session.isDisposed });
			return undefined;
		});
		const planSpy = vi.spyOn(parallelPlanner, "planParallel").mockImplementation(async () => {
			planned.push({ disposed: session.isDisposed });
			return undefined;
		});
		const loading = Promise.withResolvers<void>();
		const loaded = Promise.withResolvers<void>();
		session.setDeferredExtensionLoader(async () => {
			loading.resolve();
			await loaded.promise;
		});
		cleanup.defer(() => {
			loaded.resolve();
			judgeSpy.mockRestore();
			planSpy.mockRestore();
		});

		// A skill an extension forwarded. Its admission waits for the startup-deferred extensions, so it reaches its turn
		// setup only once the quit is done; the session prepares turns again by then, as print mode's next run needs.
		const sent = session
			.promptCustomMessage({
				customType: SKILL_PROMPT_MESSAGE_TYPE,
				content: "1. Rename the module\n2. Update its docs",
				display: true,
				attribution: "user",
			})
			.catch(() => false);
		await loading.promise;
		await session.dispose();
		loaded.resolve();
		answer();
		await sent;

		expect({ requests, judged, planned }).toEqual({ requests: [], judged: [], planned: [] });
	}, 30_000);
});
