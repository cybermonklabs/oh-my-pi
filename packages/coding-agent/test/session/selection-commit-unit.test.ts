/**
 * The selection module's commit point, unit forms (INFRA-3570 plan section 6, rows 17 and 18, and the owner's decision
 * of 2026-12-28 on decided choices): a real `Agent`, a real `SessionManager`, `ModelRegistry`, `ModelRouter` and
 * isolated `Settings`, and a small `CommitPointHost` whose context builds are the module's read-only build. A change
 * that lands during a preparation does so in a microtask queued by the preparation's last synchronous step, so it
 * lands after every value the preparation captured and before the commit validates them.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { Agent, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model, UserMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { ModelRouter, type RouteCandidate } from "@oh-my-pi/pi-coding-agent/session/model-router";
import {
	type CommitPointHost,
	RouteReports,
	SessionCommitPoint,
} from "@oh-my-pi/pi-coding-agent/session/selection/commit-point";
import { readRouteContext } from "@oh-my-pi/pi-coding-agent/session/selection/prepare";
import type { SelectionIntent } from "@oh-my-pi/pi-coding-agent/session/selection/types";
import { ViewSync } from "@oh-my-pi/pi-coding-agent/session/selection/view-sync";
import { claimSelectionWriters, type SelectionWriters } from "@oh-my-pi/pi-coding-agent/session/selection/writers";
import { type ServedSessionManager, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

function bundled(provider: "openai" | "anthropic", id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected the bundled model ${provider}/${id}`);
	return model;
}

const GPT = bundled("openai", "gpt-5.4");
const CLAUDE = bundled("anthropic", "claude-sonnet-4-5");
/** The route every fixture's agent starts on: neither selection's route. */
const OPUS = bundled("anthropic", "claude-opus-4-5");
const CLAIMED = "selection records of a served session are written by its commit point";

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 1 };
}

function newAgent(): Agent {
	return new Agent({ initialState: { model: OPUS, systemPrompt: ["Test"], tools: [], messages: [] } });
}

/** The texts of the messages the agent holds: its installed context. */
function texts(agent: Agent): string[] {
	return agent.state.messages.map(message =>
		"content" in message && typeof message.content === "string" ? message.content : message.role,
	);
}

interface Fixture {
	readonly agent: Agent;
	readonly manager: SessionManager;
	readonly registry: ModelRegistry;
	readonly settings: Settings;
	readonly writers: SelectionWriters;
	readonly point: SessionCommitPoint;
	readonly events: AgentSessionEvent[];
	/** Each preparation's context builds: one per pass of a model selection. */
	builds: number;
	/** Each committed transition the commit point counted. */
	transitions: number;
	/** Runs once, in the next context build, after it: the preparation's last synchronous step. */
	afterNextBuild: (() => void) | undefined;
}

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

async function fixture(options: { manager?: (dir: TempDir) => SessionManager } = {}): Promise<Fixture> {
	const dir = TempDir.createSync("@selection-commit-unit-");
	const auth = await AuthStorage.create(":memory:");
	cleanups.push(
		() => dir.removeSync(),
		() => auth.close(),
	);
	auth.keys.setRuntime("openai", "openai-test-key");
	auth.keys.setRuntime("anthropic", "anthropic-test-key");
	const registry = new ModelRegistry(auth, dir.join("models.yml"));
	const settings = Settings.isolated();
	const manager = options.manager?.(dir) ?? SessionManager.inMemory(dir.path());
	const agent = newAgent();
	const router = new ModelRouter({ registry, settings });
	/** A request for GPT may fall back to CLAUDE; a request for any other model has only that model. */
	const candidates = (requested: Model): RouteCandidate[] =>
		requested === GPT
			? [{ model: GPT, requested: true }, { model: CLAUDE }]
			: [{ model: requested, requested: true }];
	const writers = claimSelectionWriters({
		agent,
		sessionManager: manager,
		settings,
		prewalk: { releaseHandoff() {} },
	});
	const events: AgentSessionEvent[] = [];
	const host: CommitPointHost = {
		agent,
		sessionManager: manager,
		modelRegistry: registry,
		settings,
		emit: event => events.push(event),
		buildRouteContext: route => {
			const context = readRouteContext(manager, route);
			fx.builds++;
			const after = fx.afterNextBuild;
			fx.afterNextBuild = undefined;
			after?.();
			return context;
		},
		loadHistoryFor: async () => {},
		likelyRoute: requested => {
			const answer = router.chooseNow({ candidates: candidates(requested) });
			return answer.kind === "model" ? answer.candidate : undefined;
		},
		routeCandidates: candidates,
		pendingModelReturn: () => false,
		closeProviderSessionsForSwitch: () => {},
		persistEvalStateTail: () => {},
		derivedView: () => new ViewSync(async () => {}),
		countTransitionCommit: () => {
			fx.transitions++;
		},
		openHoldSession: () => ({ putBack: () => true, published: () => [], restored() {}, ended() {} }),
	};
	const point = new SessionCommitPoint(host, writers);
	const fx: Fixture = {
		agent,
		manager,
		registry,
		settings,
		writers,
		point,
		events,
		builds: 0,
		transitions: 0,
		afterNextBuild: undefined,
	};
	return fx;
}

/** Lands `change` during the next preparation: after the values it captured, before its commit validates them. */
function landDuringPreparation(fx: Fixture, change: () => void): void {
	fx.afterNextBuild = () => queueMicrotask(change);
}

/** The model-change and effort-change records the journal holds. */
function selectionRecords(manager: SessionManager): string[] {
	return manager
		.getEntries()
		.flatMap(entry =>
			entry.type === "model_change"
				? [`model ${entry.model}`]
				: entry.type === "thinking_level_change"
					? [`effort ${entry.thinkingLevel}`]
					: [],
		);
}

/** Holds the clock at `now` until the test ends; returns what moves it. */
function holdClock(now: number): (to: number) => void {
	const clock = spyOn(Date, "now").mockReturnValue(now);
	cleanups.push(() => clock.mockRestore());
	return to => clock.mockReturnValue(to);
}

describe("row 17 (key): a named choice prepares again", () => {
	it("an in-place rewrite between prepare and commit sends a named choice back to prepare", async () => {
		const fx = await fixture();
		fx.manager.appendMessage(user("earlier context"));
		const entry = fx.manager.getEntry(fx.manager.getLeafId()!);
		if (entry?.type !== "message") throw new Error("the journal has no message entry");
		landDuringPreparation(fx, () => {
			entry.message = user("rewritten context");
			void fx.manager.rewriteEntries();
		});
		const outcome = await fx.point.select({ model: CLAUDE });
		expect({ kind: outcome.kind, passes: fx.builds, route: fx.agent.state.model?.id }).toEqual({
			kind: "committed",
			passes: 2,
			route: CLAUDE.id,
		});
		expect(texts(fx.agent)).toEqual(["rewritten context"]);
	});

	it("the clock passing a cooldown's end between prepare and commit sends a named choice back to prepare", async () => {
		const now = 1_800_000_000_000;
		const moveClock = holdClock(now);
		const fx = await fixture();
		fx.registry.suppressSelector("openai/gpt-5.4", now + 1000, "fixture");
		landDuringPreparation(fx, () => moveClock(now + 1000));
		const outcome = await fx.point.select({ model: GPT });
		expect({ kind: outcome.kind, passes: fx.builds, route: fx.agent.state.model?.id }).toEqual({
			kind: "committed",
			passes: 2,
			route: GPT.id,
		});
		expect(fx.writers.requested.model?.id).toBe(GPT.id);
	});
});

describe("row 18 (cancellation, key)", () => {
	it("a named selection vetoed by its cancel during metadata preparation is cancelled and changes nothing", async () => {
		const fx = await fixture();
		fx.manager.appendMessage(user("kept"));
		fx.agent.replaceMessages([user("kept")]);
		const roleBefore = fx.settings.getModelRole("default");
		const effortBefore = fx.agent.state.thinkingLevel;
		const entriesBefore = fx.manager.getEntries().length;
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<Model>();
		const refresh = spyOn(fx.registry, "refreshSelectedModelMetadata").mockImplementation(() => {
			entered.resolve();
			return resume.promise;
		});
		cleanups.push(() => refresh.mockRestore());
		let current = true;
		const pending = fx.point.select({
			model: CLAUDE,
			record: "derive",
			roles: [{ role: "default", value: "anthropic/claude-sonnet-4-5", scope: "global" }],
			effort: { kind: "set", level: ThinkingLevel.High },
			cancel: () => !current,
		});
		await entered.promise;
		current = false;
		resume.resolve(CLAUDE);
		expect(await pending).toEqual({ kind: "cancelled" });
		expect({
			route: fx.agent.state.model?.id,
			requested: fx.writers.requested.model,
			effort: fx.agent.state.thinkingLevel,
			messages: texts(fx.agent),
			entries: fx.manager.getEntries().length,
			role: fx.settings.getModelRole("default"),
			generation: fx.point.selectionGeneration,
			events: fx.events,
			transitions: fx.transitions,
		}).toEqual({
			route: OPUS.id,
			requested: undefined,
			effort: effortBefore,
			messages: ["kept"],
			entries: entriesBefore,
			role: roleBefore,
			generation: 0,
			events: [],
			transitions: 0,
		});
	});

	it("a selection whose leaf moved during preparation prepares again", async () => {
		const fx = await fixture();
		fx.manager.appendMessage(user("first"));
		landDuringPreparation(fx, () => fx.manager.appendMessage(user("landed during preparation")));
		const outcome = await fx.point.select({ model: CLAUDE });
		expect({ kind: outcome.kind, passes: fx.builds }).toEqual({ kind: "committed", passes: 2 });
		expect(texts(fx.agent)).toEqual(["first", "landed during preparation"]);
	});

	it("a sibling's cooldown recorded during preparation changes the route the commit installs", async () => {
		const fx = await fixture();
		landDuringPreparation(fx, () =>
			fx.registry.suppressSelector("openai/gpt-5.4", Date.now() + 60_000, "a sibling's rate limit"),
		);
		const outcome = await fx.point.select({ model: GPT });
		expect({
			kind: outcome.kind,
			passes: fx.builds,
			route: fx.agent.state.model?.id,
			requested: fx.writers.requested.model?.id,
		}).toEqual({ kind: "committed", passes: 2, route: CLAUDE.id, requested: GPT.id });
	});

	it("prepare's history read leaves the manager's cold cut alone", async () => {
		const fx = await fixture({
			manager: dir => SessionManager.create(dir.path(), dir.join("sessions"), new MemorySessionStorage()),
		});
		fx.manager.appendMessage(user("history"));
		const cutBefore = fx.manager.captureRestorableState().coldCutModel;
		const revisionBefore = fx.manager.journalRevision();
		const cancelled = await fx.point.select({ model: CLAUDE, cancel: () => true });
		expect(cancelled.kind).toBe("cancelled");
		expect(fx.builds).toBe(1);
		expect({ cut: fx.manager.captureRestorableState().coldCutModel, revision: fx.manager.journalRevision() }).toEqual(
			{
				cut: cutBefore,
				revision: revisionBefore,
			},
		);
		// The commit that installs the route's context adopts the cut for it.
		expect((await fx.point.select({ model: CLAUDE })).kind).toBe("committed");
		expect(fx.manager.captureRestorableState().coldCutModel?.id).toBe(CLAUDE.id);
	});
});

describe("a decided choice (the owner's decision of 2026-12-28)", () => {
	it("a decided choice whose journal changed (only) during preparation prepares again and commits", async () => {
		const fx = await fixture();
		fx.manager.appendMessage(user("first"));
		const basis = fx.point.ticket();
		landDuringPreparation(fx, () => fx.manager.appendMessage(user("landed during preparation")));
		const outcome = await fx.point.select({ model: CLAUDE, basis });
		expect({ kind: outcome.kind, passes: fx.builds, route: fx.agent.state.model?.id }).toEqual({
			kind: "committed",
			passes: 2,
			route: CLAUDE.id,
		});
		expect(texts(fx.agent)).toEqual(["first", "landed during preparation"]);
		expect(fx.point.selectionGeneration).toBe(1);
	});

	it("a decided choice whose route validity deadline passed during preparation prepares again", async () => {
		const now = 1_800_000_000_000;
		const moveClock = holdClock(now);
		const fx = await fixture();
		fx.registry.suppressSelector("openai/gpt-5.4", now + 1000, "fixture");
		const basis = fx.point.ticket();
		landDuringPreparation(fx, () => moveClock(now + 1000));
		const outcome = await fx.point.select({ model: GPT, basis });
		// The second pass commits: the cooldown that ended no longer holds the requested route.
		expect({ kind: outcome.kind, passes: fx.builds, route: fx.agent.state.model?.id }).toEqual({
			kind: "committed",
			passes: 2,
			route: GPT.id,
		});
	});

	it("a decided choice whose selection generation changed during preparation answers superseded", async () => {
		const fx = await fixture();
		const basis = fx.point.ticket();
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		let passes = 0;
		const refresh = spyOn(fx.registry, "refreshSelectedModelMetadata").mockImplementation(async model => {
			passes++;
			if (passes === 1) {
				entered.resolve();
				await resume.promise;
			}
			return model;
		});
		cleanups.push(() => refresh.mockRestore());
		// The cancel only bounds the passes a commit point that prepared this choice again would make.
		const intent: SelectionIntent = { model: CLAUDE, basis, cancel: () => passes >= 3 };
		const decided = fx.point.select(intent);
		await entered.promise;
		// An automatic choice moves the selection generation alone: the explicit generation stays where it was.
		const newer = await fx.point.select({
			selection: "automatic",
			effort: { kind: "set", level: ThinkingLevel.High },
		});
		expect(newer.kind).toBe("committed");
		resume.resolve();
		expect(await decided).toEqual({ kind: "superseded" });
		expect({
			passes,
			route: fx.agent.state.model?.id,
			generation: fx.point.selectionGeneration,
			explicit: fx.point.explicitGeneration,
		}).toEqual({ passes: 1, route: OPUS.id, generation: 1, explicit: 0 });
	});
});

describe("contracts later phases build on", () => {
	it("a route report settles once: a second settle is ignored", async () => {
		const reports = new RouteReports();
		const pending = reports.report(1);
		const installed = { kind: "installed", route: CLAUDE, kept: false } as const;
		expect(reports.settle(1, installed)).toBe(true);
		expect(reports.settle(1, { kind: "failed", cause: new Error("late") })).toBe(false);
		expect(reports.settled(1)).toEqual(installed);
		expect(await pending).toEqual(installed);
	});

	it("claimSelectionWriters refuses a second claim of the same agent or manager, and claims nothing then", async () => {
		const settings = Settings.isolated();
		const prewalk = { releaseHandoff() {} };
		const agent = newAgent();
		const manager = SessionManager.inMemory();
		claimSelectionWriters({ agent, sessionManager: manager, settings, prewalk });
		const fresh = SessionManager.inMemory();
		expect(() => claimSelectionWriters({ agent, sessionManager: fresh, settings, prewalk })).toThrow(
			"The selection writers of this agent were claimed before",
		);
		// The refused claim left the fresh manager's records with it.
		expect(() => fresh.appendModelChange("openai/gpt-5.4")).not.toThrow();
		expect(() => claimSelectionWriters({ agent: newAgent(), sessionManager: manager, settings, prewalk })).toThrow(
			"claimed before",
		);
	});

	it("after claimSelectionRecords the public record methods throw, and only the claimed ones append", () => {
		const manager = SessionManager.inMemory();
		manager.appendModelChange("openai/gpt-5.4");
		const records = manager.claimSelectionRecords();
		expect(() => manager.appendModelChange("anthropic/claude-sonnet-4-5")).toThrow(CLAIMED);
		expect(() => manager.appendThinkingLevelChange("high")).toThrow(CLAIMED);
		const served = manager as ServedSessionManager;
		// @ts-expect-error a served manager's record methods do not compile
		expect(() => served.appendModelChange("anthropic/claude-sonnet-4-5")).toThrow(CLAIMED);
		records.appendModelChange("anthropic/claude-sonnet-4-5");
		records.appendThinkingLevelChange("high");
		expect(selectionRecords(manager)).toEqual([
			"model openai/gpt-5.4",
			"model anthropic/claude-sonnet-4-5",
			"effort high",
		]);
		expect(() => manager.claimSelectionRecords()).toThrow("claimed before");
	});

	it("holdEntryNotifications delivers the entries appended under it in order once it is disposed", () => {
		const manager = SessionManager.inMemory();
		const heard: string[] = [];
		manager.onEntryAppended = entry => {
			if (entry.type === "message" && "content" in entry.message) heard.push(String(entry.message.content));
		};
		const before = manager.getEntries().length;
		const hold = manager.holdEntryNotifications();
		manager.appendMessage(user("one"));
		manager.appendMessage(user("two"));
		// Recorded at once, heard only once the hold closes.
		expect({ heard: [...heard], recorded: manager.getEntries().length - before }).toEqual({ heard: [], recorded: 2 });
		hold[Symbol.dispose]();
		expect(heard).toEqual(["one", "two"]);
		hold[Symbol.dispose]();
		manager.appendMessage(user("three"));
		expect(heard).toEqual(["one", "two", "three"]);
	});
});
