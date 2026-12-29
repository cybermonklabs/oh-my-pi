import { afterEach, describe, expect, it, vi } from "bun:test";
import * as llm from "@oh-my-pi/pi-agent-core/compaction";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	cfgCompactionAsyncEnabled,
	cfgCompactionKeepRecentTokens,
	cfgContextPromotionEnabled,
	cfgCompactionMethodOrder,
	cfgCompactionThresholdTokens,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { TempDir } from "@oh-my-pi/pi-utils";
import { untilAborted } from "@oh-my-pi/pi-utils/abortable";
import * as snapcompact from "@oh-my-pi/snapcompact";
import {
	createSession,
	holdPhysicalReads,
	journalCompactions,
	model,
	pauseThreshold,
	settlesWhileHeld,
} from "./helpers/compaction-ownership";
import { assistant, user } from "./session/resume-tail-fixture";

describe("compaction cancellation ownership", () => {
	afterEach(() => vi.restoreAllMocks());
	it.each([
		["manual history", "abort"],
		["manual history", "cancel"],
		["manual history", "live"],
		["manual credential", "abort"],
		["manual credential", "live"],
		["manual snapcompact render", "abort"],
		["manual snapcompact render", "live"],
		["automatic snapcompact render", "abort"],
		["automatic snapcompact render", "live"],
	] as const)(
		"settles %s on %s",
		async (kind, action) => {
			using dir = TempDir.createSync("@pi-compaction-held-");
			const { session, manager, storage, close } = await createSession(dir, "main");
			const snap = kind.includes("snapcompact");
			cfgCompactionMethodOrder.override(session.settings, [snap ? "snapcompact" : "soft"]);
			cfgCompactionKeepRecentTokens.override(session.settings, 1);
			cfgCompactionThresholdTokens.override(session.settings, 40_000);
			if (kind !== "manual history") await manager.loadHistory();
			for (let i = 0; i < 4; i++) {
				const a = user("Additional retained test exchange. ".repeat(1_000));
				const b = assistant("Additional completed test result. ".repeat(1_000), "anthropic");
				manager.appendMessage(a);
				manager.appendMessage(b);
				session.agent.appendMessage(a);
				session.agent.appendMessage(b);
			}
			const history = kind === "manual history" ? holdPhysicalReads(storage) : undefined;
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let passedSignal: boolean | undefined;
			const key = ModelRegistry.prototype.getApiKey;
			if (kind === "manual credential") {
				vi.spyOn(ModelRegistry.prototype, "getApiKey").mockImplementation(function (this: ModelRegistry, ...args) {
					const stack = new Error().stack;
					const caller = stack?.split("\n").find(line => line.includes("/coding-agent/src/"));
					if (!caller?.includes("session-maintenance.ts") || !stack?.includes("compactWithFallbackModel")) {
						return key.apply(this, args);
					}
					passedSignal = args[2]?.signal !== undefined;
					entered.resolve();
					return release.promise.then(() => "test-key");
				});
			}
			vi.spyOn(llm, "compact").mockImplementation(async prep => ({
				summary: "Manual compaction summary",
				shortSummary: undefined,
				firstKeptEntryId: prep.firstKeptEntryId,
				tokensBefore: prep.tokensBefore,
			}));
			if (snap)
				vi.spyOn(snapcompact, "compact").mockImplementation(async prep => {
					entered.resolve();
					await release.promise;
					return {
						summary: "Snapcompact summary",
						shortSummary: undefined,
						firstKeptEntryId: prep.firstKeptEntryId,
						tokensBefore: prep.tokensBefore,
						details: { readFiles: [], modifiedFiles: [] },
						preserveData: {
							snapcompact: {
								frames: [{ data: btoa("frame"), mimeType: "image/png", cols: 4, rows: 2, chars: 5 }],
								text: "frame",
								totalChars: 5,
								truncatedChars: 0,
							},
						},
					};
				});
			const threshold = kind.startsWith("automatic") ? pauseThreshold() : undefined;
			const states: string[] = [];
			session.subscribe(event => {
				if (event.type === "auto_compaction_start") states.push(event.reason + "/" + event.action);
			});
			const task = threshold
				? session.agent.prompt(user("Complete the expensive turn"))
				: session.compact(undefined, snap ? { mode: "snapcompact" } : undefined).catch(error => error);
			let abort: Promise<void> | undefined;
			function resume() {
				history?.fail(false);
				history?.release();
				release.resolve();
			}
			try {
				if (threshold) {
					await untilAborted(AbortSignal.timeout(3_000), threshold.started);
					await task;
					threshold.proceed();
				}
				await untilAborted(AbortSignal.timeout(3_000), history?.first ?? entered.promise);
				const cold = !manager.isHistoryLoaded();
				if (action === "abort")
					abort = session.abort({ reason: USER_INTERRUPT_LABEL, deliverQueuedMessages: true });
				if (action === "cancel") session.abortCompaction();
				const passSettled = await settlesWhileHeld(threshold?.finished ?? task);
				const abortSettled = abort ? await settlesWhileHeld(abort) : undefined;
				resume();
				const settled = await Promise.all([task, threshold?.finished, abort]);
				await session.waitForIdle();
				const entries = await journalCompactions(manager);
				const observed = {
					kind,
					action,
					passSettled,
					abortSettled,
					entries,
					passedSignal,
					cold,
					states,
					result: settled[0] instanceof Error ? settled[0].message : "fulfilled",
				};
				console.log("HELD_COMPACTION", JSON.stringify(observed));
				expect(entries).toBe(action === "live" ? 1 : 0);
				if (history) expect(cold).toBe(true);
				if (threshold) expect(states).toEqual(["threshold/snapcompact"]);
				expect(passSettled).toBe(action !== "live");
				if (abort) expect(abortSettled).toBe(true);
				if (kind === "manual credential") expect(passedSignal).toBe(true);
			} finally {
				resume();
				threshold?.proceed();
				await Promise.allSettled([task, threshold?.finished, abort]);
				await close();
			}
		},
		20_000,
	);
});

it.each(["live", "aborted"] as const)(
	"route-fit compaction owns the %s caller",
	async mode => {
		using dir = TempDir.createSync("@pi-review-fit-owner-");
		const entered = Promise.withResolvers<AbortSignal>();
		const release = Promise.withResolvers<void>();
		const finished = Promise.withResolvers<void>();
		const { session, manager, close } = await createSession(dir, "main", api => {
			api.on("session_before_compact", async event => {
				entered.resolve(event.signal!);
				await release.promise;
				finished.resolve();
				return {
					compaction: {
						summary: "Route-fit summary",
						shortSummary: undefined,
						firstKeptEntryId: event.preparation.firstKeptEntryId,
						tokensBefore: event.preparation.tokensBefore,
						details: {},
					},
				};
			});
		});
		cfgCompactionMethodOrder.override(session.settings, ["soft"]);
		cfgCompactionKeepRecentTokens.override(session.settings, 1);
		await manager.loadHistory();
		for (let i = 0; i < 4; i++) {
			manager.appendMessage(user("Prior request ".repeat(1000)));
			manager.appendMessage(assistant("Prior reply ".repeat(1000), "anthropic"));
		}
		let maintenance: SessionMaintenance | undefined;
		const take = vi
			.spyOn(SessionMaintenance.prototype, "runAutoCompaction")
			.mockImplementationOnce(async function (this: SessionMaintenance) {
				maintenance = this;
				return { continuationScheduled: false };
			});
		await session.runIdleCompaction();
		take.mockRestore();
		expect(maintenance).toBeDefined();
		// Isolate the fit attempt's ownership from the token estimator. The host,
		// maintenance, extension runner, writer admission and append stay real.
		vi.spyOn(maintenance!, "contextFitsModel").mockReturnValue(false);
		let notifications = 0;
		const starts: string[] = [];
		session.subscribe(event => {
			if (event.type === "auto_compaction_start") starts.push(event.reason);
		});
		manager.onEntryAppended = entry => {
			if (entry.type === "compaction") notifications++;
		};
		const controller = new AbortController();
		const pass = maintenance!.fitContextToRoute(model, controller.signal);
		try {
			const signal = await untilAborted(AbortSignal.timeout(3000), entered.promise);
			if (mode === "aborted") controller.abort("route owner cancelled");
			const settled = await settlesWhileHeld(pass);
			const signalAborted = signal.aborted;
			const before = await journalCompactions(manager);
			release.resolve();
			await Promise.all([pass, finished.promise]);
			const after = await journalCompactions(manager);
			const observed = { mode, settled, signalAborted, before, after, notifications, starts };
			console.log("ROUTE_FIT", JSON.stringify(observed));
			expect(observed).toEqual({
				mode,
				settled: mode === "aborted",
				signalAborted: mode === "aborted",
				before: 0,
				after: mode === "aborted" ? 0 : 1,
				notifications: mode === "aborted" ? 0 : 1,
				starts: ["overflow"],
			});
		} finally {
			release.resolve();
			await Promise.allSettled([pass]);
			await close();
		}
	},
	15_000,
);

describe("additional compaction waits", () => {
	afterEach(() => vi.restoreAllMocks());

	for (const held of ["credential lookup", "provider completion"] as const) {
		it(`handoff releases its ${held} on Escape`, async () => {
			using dir = TempDir.createSync("@pi-handoff-held-");
			const { session, manager, close } = await createSession(dir, "main");
			await manager.loadHistory();
			cfgCompactionKeepRecentTokens.override(session.settings, 1);
			for (let index = 0; index < 4; index++) {
				const request = user("Prior request ".repeat(1000));
				const answer = assistant("Prior answer ".repeat(1000), "anthropic");
				manager.appendMessage(request);
				manager.appendMessage(answer);
				session.agent.appendMessage(request);
				session.agent.appendMessage(answer);
			}
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let passedSignal: AbortSignal | undefined;
			if (held === "credential lookup") {
				const getApiKey = ModelRegistry.prototype.getApiKey;
				vi.spyOn(ModelRegistry.prototype, "getApiKey").mockImplementation(function (this: ModelRegistry, ...args) {
					const caller = new Error().stack?.split("\n").find(line => line.includes("/coding-agent/src/"));
					if (!caller?.includes("session-handoff.ts")) return getApiKey.apply(this, args);
					passedSignal = args[2]?.signal;
					entered.resolve();
					return release.promise.then(() => "test-key");
				});
			}
			vi.spyOn(llm, "generateHandoffFromContext").mockImplementation(async () => {
				if (held === "provider completion") {
					entered.resolve();
					await release.promise;
				}
				return "## Goal\nContinue the work.";
			});
			const work = session.handoff().catch((error: unknown) => error);
			try {
				await untilAborted(AbortSignal.timeout(3000), entered.promise);
				session.abortCompaction();
				expect(await settlesWhileHeld(work)).toBe(true);
				if (held === "credential lookup") expect(passedSignal?.aborted).toBe(true);
			} finally {
				release.resolve();
				await work;
				try {
					expect(await journalCompactions(manager)).toBe(0);
				} finally {
					await close();
				}
			}
		});
	}

	it("pre-prompt compaction releases a withdrawn prompt at the hook", async () => {
		using dir = TempDir.createSync("@pi-preprompt-owner-");
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { session, manager, close } = await createSession(dir, "main", api => {
			api.on("session_before_compact", async event => {
				entered.resolve();
				await release.promise;
				return {
					compaction: {
						summary: "Extension compaction",
						shortSummary: undefined,
						firstKeptEntryId: event.preparation.firstKeptEntryId,
						tokensBefore: event.preparation.tokensBefore,
						details: {},
					},
				};
			});
		});
		cfgCompactionThresholdTokens.override(session.settings, 40_000);
		cfgCompactionKeepRecentTokens.override(session.settings, 1);
		await manager.loadHistory();
		for (let index = 0; index < 4; index++) {
			manager.appendMessage(user("Prior request".repeat(1000)));
			manager.appendMessage(assistant("Prior answer".repeat(1000), "anthropic"));
		}
		let maintenance: SessionMaintenance | undefined;
		const take = vi
			.spyOn(SessionMaintenance.prototype, "runAutoCompaction")
			.mockImplementationOnce(async function (this: SessionMaintenance) {
				maintenance = this;
				return { continuationScheduled: false };
			});
		await session.runIdleCompaction();
		take.mockRestore();
		if (!maintenance) throw new Error("Expected session maintenance");
		const source = new AbortController();
		const work = maintenance.runPrePromptCompactionIfNeeded([user("New input ".repeat(50_000))], source.signal);
		try {
			await untilAborted(AbortSignal.timeout(3000), entered.promise);
			source.abort();
			expect(await settlesWhileHeld(work)).toBe(true);
		} finally {
			release.resolve();
			await Promise.allSettled([work]);
			try {
				expect(await journalCompactions(manager)).toBe(0);
			} finally {
				await close();
			}
		}
	});
});

describe("compaction generation and turn settlement", () => {
	afterEach(() => vi.restoreAllMocks());
	it.each(["manual provider", "automatic provider", "mid-turn journal", "mid-turn provider"] as const)(
		"withdraws %s before publication",
		async mode => {
			using dir = TempDir.createSync("@pi-maintenance-continuation-");
			const { session, manager, close } = await createSession(dir, "main");
			await manager.loadHistory();
			cfgCompactionKeepRecentTokens.override(session.settings, 1);
			cfgCompactionThresholdTokens.override(session.settings, 40_000);
			cfgCompactionMethodOrder.override(session.settings, ["soft"]);
			for (let index = 0; index < 4; index++) {
				const request = user("Prior request ".repeat(1000));
				const answer = assistant("Prior answer ".repeat(1000), "anthropic");
				manager.appendMessage(request);
				manager.appendMessage(answer);
				session.agent.appendMessage(request);
				session.agent.appendMessage(answer);
			}
			let maintenance: SessionMaintenance | undefined;
			const take = vi
				.spyOn(SessionMaintenance.prototype, "runAutoCompaction")
				.mockImplementationOnce(async function (this: SessionMaintenance) {
					maintenance = this;
					return { continuationScheduled: false };
				});
			await session.runIdleCompaction();
			take.mockRestore();
			if (!maintenance) throw new Error("Expected session maintenance");
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const source = new AbortController();
			const response = assistant("Unpersisted assistant", "anthropic");
			response.usage = { ...response.usage, input: 190_000, totalTokens: 190_000 };
			let requests = 0;
			vi.spyOn(llm, "compact").mockImplementation(async prep => {
				requests++;
				if (mode !== "mid-turn journal") {
					entered.resolve();
					await release.promise;
				}
				return {
					summary: "Completed compaction summary",
					shortSummary: undefined,
					firstKeptEntryId: prep.firstKeptEntryId,
					tokensBefore: prep.tokensBefore,
				};
			});
			if (mode === "mid-turn journal") {
				vi.spyOn(manager, "withHistory").mockImplementationOnce(async read => {
					entered.resolve();
					await release.promise;
					return read();
				});
			}
			let work: Promise<unknown>;
			if (mode === "manual provider") {
				work = session.compact().catch((error: unknown) => error);
			} else if (mode === "automatic provider") {
				work = maintenance.runAutoCompaction("idle", false, { signal: source.signal });
			} else {
				const messages = [...session.agent.state.messages, response];
				work = maintenance.maintainContextMidRun(messages, source.signal, {
					message: response,
					toolResults: [],
					willContinue: true,
				});
			}
			try {
				let settled: boolean;
				try {
					await untilAborted(AbortSignal.timeout(3000), entered.promise);
					if (mode === "manual provider") session.abortCompaction();
					else source.abort();
					settled = await settlesWhileHeld(work);
				} finally {
					release.resolve();
					await work;
				}
				expect(settled).toBe(true);
				expect(await journalCompactions(manager)).toBe(0);
				if (mode === "mid-turn journal") {
					expect(requests).toBe(0);
					expect(manager.getBranch().some(entry => entry.type === "message" && entry.message === response)).toBe(
						false,
					);
				}
			} finally {
				await close();
			}
		},
	);
});

async function captureMaintenance(session: AgentSession) {
	let maintenance: SessionMaintenance | undefined;
	const take = vi
		.spyOn(SessionMaintenance.prototype, "runAutoCompaction")
		.mockImplementationOnce(async function (this: SessionMaintenance) {
			maintenance = this;
			return { continuationScheduled: false };
		});
	try {
		await session.runIdleCompaction();
	} finally {
		take.mockRestore();
	}
	if (!maintenance) throw new Error("Expected session maintenance");
	return maintenance;
}

describe("maintenance journal cancellation", () => {
	afterEach(() => vi.restoreAllMocks());
	it("releases speculation while its cold history is held", async () => {
		using dir = TempDir.createSync("@pi-speculation-history-");
		const { session, manager, storage, close } = await createSession(dir, "main");
		const maintenance = await captureMaintenance(session);
		cfgCompactionAsyncEnabled.override(session.settings, true);
		cfgCompactionThresholdTokens.override(session.settings, 40_000);
		const history = holdPhysicalReads(storage);
		maintenance.maybeStartSpeculativeCompaction(39_900, 200_000);
		const work = maintenance.speculationCompletion;
		try {
			if (!work) throw new Error("Expected speculation to start");
			await untilAborted(AbortSignal.timeout(3000), history.first);
			expect(manager.isHistoryLoaded()).toBe(false);
			session.abortCompaction();
			expect(await settlesWhileHeld(work)).toBe(true);
			expect(maintenance.speculationState).toBe("idle");
		} finally {
			history.fail(false);
			history.release();
			await work;
			await close();
		}
	});

	it("releases cancelled promotion before refreshed metadata can install the model", async () => {
		using dir = TempDir.createSync("@pi-promotion-metadata-");
		const { session, manager, close } = await createSession(dir, "main");
		const maintenance = await captureMaintenance(session);
		await manager.loadHistory();
		cfgCompactionThresholdTokens.override(session.settings, 40_000);
		cfgContextPromotionEnabled.override(session.settings, true);
		const original = session.model;
		const contextWindow = model.contextWindow;
		if (!contextWindow) throw new Error("Expected the fixture model to declare its context window");
		const target = { ...model, id: "promotion-target", contextWindow: contextWindow * 2 };
		vi.spyOn(maintenance, "resolveContextPromotionTarget").mockResolvedValue(target);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const refresh = ModelRegistry.prototype.refreshSelectedModelMetadata;
		vi.spyOn(ModelRegistry.prototype, "refreshSelectedModelMetadata").mockImplementation(
			async function (this: ModelRegistry, candidate) {
				if (candidate !== target) return refresh.call(this, candidate);
				entered.resolve();
				await release.promise;
				return candidate;
			},
		);
		const source = new AbortController();
		const work = maintenance.runPrePromptCompactionIfNeeded([user("Pending input ".repeat(50_000))], source.signal);
		try {
			await untilAborted(AbortSignal.timeout(3000), entered.promise);
			source.abort();
			expect(await settlesWhileHeld(work)).toBe(true);
		} finally {
			release.resolve();
			await work;
			await Promise.resolve();
			try {
				expect(session.model).toBe(original);
				expect(
					manager.getEntries().some(entry => entry.type === "model_change" && entry.model.includes(target.id)),
				).toBe(false);
			} finally {
				await close();
			}
		}
	});

	it("keeps the failed branch when recovery is withdrawn during cold history", async () => {
		using dir = TempDir.createSync("@pi-failed-tail-history-");
		const { session, manager, storage, close } = await createSession(dir, "main");
		const maintenance = await captureMaintenance(session);
		const failed = assistant("", model.provider, model.id);
		failed.content = [];
		failed.stopReason = "length";
		const leaf = manager.appendMessage(failed);
		const history = holdPhysicalReads(storage);
		const source = new AbortController();
		const owner = { signal: source.signal, isCurrent: () => !source.signal.aborted };
		const work = maintenance.checkCompaction(failed, {
			...owner,
			recoveryAdmission: owner,
			retrySignal: source.signal,
		});
		try {
			await untilAborted(AbortSignal.timeout(3000), history.first);
			source.abort();
			expect(await settlesWhileHeld(work)).toBe(true);
		} finally {
			history.fail(false);
			history.release();
			const result = await work;
			try {
				expect(result.continuationScheduled).toBe(false);
				expect(manager.getLeafId()).toBe(leaf);
			} finally {
				await close();
			}
		}
	});

	it.each(["artifact allocation", "elide patch", "image rewrite"] as const)("releases held rescue %s", async mode => {
		using dir = TempDir.createSync("@pi-held-shake-");
		const { session, manager, close } = await createSession(dir, "main");
		await manager.loadHistory();
		const marker = "retained-fence-text ".repeat(5000);
		const message =
			mode === "image rewrite"
				? {
						...user("Image request"),
						content: [{ type: "image" as const, data: btoa("image"), mimeType: "image/png" }],
					}
				: {
						role: "toolResult" as const,
						content: [{ type: "text" as const, text: marker }],
						toolCallId: "held-shake-tool",
						toolName: "bash",
						isError: false,
						useless: true,
						timestamp: Date.now(),
					};
		const parent = manager.appendMessage(message);
		session.agent.appendMessage(message);
		for (let turn = 0; turn < 8; turn++) {
			manager.appendMessage(user(`Later input ${turn}`));
			manager.appendMessage(assistant(`Later output ${turn}`, model.provider));
		}
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		async function hold() {
			entered.resolve();
			await release.promise;
		}
		if (mode === "artifact allocation") {
			const original = manager.allocateArtifactPath.bind(manager);
			vi.spyOn(manager, "allocateArtifactPath").mockImplementationOnce(async name => {
				await hold();
				return original(name);
			});
		} else if (mode === "elide patch") {
			const original = manager.patchEntries.bind(manager);
			vi.spyOn(manager, "patchEntries").mockImplementationOnce(async patches => {
				const write = original(patches);
				await hold();
				return write;
			});
		} else {
			const original = manager.rewriteEntries.bind(manager);
			vi.spyOn(manager, "rewriteEntries").mockImplementationOnce(async () => {
				const write = original();
				await hold();
				return write;
			});
		}
		const source = new AbortController();
		const work = session
			.shake(mode === "image rewrite" ? "images" : "elide", { signal: source.signal })
			.catch((error: unknown) => error);
		let settled: boolean;
		try {
			try {
				await untilAborted(AbortSignal.timeout(3000), entered.promise);
				source.abort();
				settled = await settlesWhileHeld(work);
			} finally {
				release.resolve();
				await work;
			}
			expect(settled).toBe(true);
			const entry = manager.getEntry(parent);
			expect(entry?.type).toBe("message");
			if (entry?.type !== "message" || !("content" in entry.message)) {
				throw new Error("Expected the rescue target with content to remain on the branch");
			}
			const contents = JSON.stringify(entry.message.content);
			if (mode === "image rewrite") expect(contents).not.toContain('"type":"image"');
			else if (mode === "artifact allocation") expect(contents).toContain(marker);
			else expect(contents).toContain("artifact://");
		} finally {
			await close();
		}
	});
});

describe("automatic compaction publication waits", () => {
	afterEach(() => vi.restoreAllMocks());
	it.each(["visible projection", "warning patch"] as const)(
		"releases its %s when the trigger aborts",
		async boundary => {
			using dir = TempDir.createSync("@pi-auto-compaction-boundary-");
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let notifications = 0;
			const { session, manager, close } = await createSession(dir, "main", api => {
				api.on("session_compact", () => {
					notifications++;
				});
				api.on("session_before_compact", event => ({
					compaction: {
						summary:
							boundary === "warning patch" ? "Extensive retained history ".repeat(24_000) : "Condensed history",
						shortSummary: undefined,
						firstKeptEntryId: event.preparation.firstKeptEntryId,
						tokensBefore: event.preparation.tokensBefore,
						details: {},
					},
				}));
			});
			await manager.loadHistory();
			cfgCompactionKeepRecentTokens.override(session.settings, 1);
			cfgCompactionThresholdTokens.override(session.settings, 40_000);
			cfgCompactionMethodOrder.override(session.settings, ["soft"]);
			for (let turn = 0; turn < 4; turn++) {
				manager.appendMessage(user("Prior request ".repeat(1000)));
				manager.appendMessage(assistant("Prior answer ".repeat(1000), model.provider));
			}
			const maintenance = await captureMaintenance(session);
			if (boundary === "visible projection") {
				vi.spyOn(manager, "withHistory").mockImplementationOnce(async read => {
					entered.resolve();
					await release.promise;
					return read();
				});
			} else {
				const original = manager.patchEntries.bind(manager);
				vi.spyOn(manager, "patchEntries").mockImplementation(async patches => {
					const write = original(patches);
					if (patches.some(patch => patch.entry?.warning)) {
						entered.resolve();
						await release.promise;
					}
					return write;
				});
			}
			const source = new AbortController();
			const work = maintenance.runAutoCompaction(
				"threshold",
				false,
				{
					phase: "pre_turn",
					triggerContextTokens: 190_000,
					signal: source.signal,
				},
				boundary === "visible projection",
			);
			try {
				let settled: boolean;
				let entriesWhileHeld: number;
				try {
					await untilAborted(AbortSignal.timeout(3000), entered.promise);
					entriesWhileHeld = await journalCompactions(manager);
					source.abort();
					settled = await settlesWhileHeld(work);
				} finally {
					release.resolve();
					await work;
				}
				const expected = boundary === "visible projection" ? 0 : 1;
				expect(entriesWhileHeld).toBe(expected);
				expect(await journalCompactions(manager)).toBe(expected);
				expect(notifications).toBe(expected);
				expect(settled).toBe(true);
			} finally {
				await close();
			}
		},
	);
});
