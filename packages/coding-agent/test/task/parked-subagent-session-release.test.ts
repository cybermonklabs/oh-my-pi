/**
 * A kept-alive subagent that parks must release its AgentSession while its
 * adoption (and therefore revivability) survives. The lifecycle manager holds
 * the agent's revive state for as long as the agent stays adopted, so anything
 * that state keeps reachable is retained for the life of the process; a state
 * that pins the disposed session, its settings overlay or its peer roster leaks
 * them once per spawned subagent. A revive rebuilds what the state does not keep
 * from the live parent and the transcript.
 */
import { beforeEach, expect, it, vi } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentTelemetryConfig } from "@oh-my-pi/pi-agent-core";
import {
	type Api,
	type AssistantMessage,
	type Context,
	type Model,
	type ModelSpec,
	registerCustomApi,
} from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import type { OAuthAccountPools } from "@oh-my-pi/pi-coding-agent/config/account-pools";
import { ModelRegistry, type ProviderConfigInput } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import * as skillsModule from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { artifactsDirsFromRegistry } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import {
	cfgMnemopiEmbeddingApiKey,
	cfgMnemopiLlmApiKey,
	cfgMnemopiLlmBaseUrl,
} from "@oh-my-pi/pi-coding-agent/mnemopi/settings";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import { cfgTaskAgentAccountPools } from "@oh-my-pi/pi-coding-agent/task/settings";
import { runStructuredSubagent } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import { reviveWarmSubagent, type WarmReviveState } from "@oh-my-pi/pi-coding-agent/task/subagent-revive";
import { liveAgentAccountPools } from "@oh-my-pi/pi-coding-agent/task/subagent-session-options";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { cfgSecretsMaskSessionStore } from "@oh-my-pi/pi-coding-agent/secrets/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { cfgContextPromotionEnabled } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { type ExecutorOptions, runSubagentFollowUpTurn, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { getAgentDir, isRecord } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import { OWN_PROCESS_PROBE, runInOwnProcess } from "../helpers/own-process";
import { quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";

const AGENT_ID = "ParkedRelease";
const TASK_AGENT: AgentDefinition = { name: "task", description: "test", systemPrompt: "test", source: "bundled" };
/** Children of one parent, each kept alive. */
const SIBLING_IDS = ["ParkedSiblingA", "ParkedSiblingB"] as const;
const MOCK_API_SOURCE = "test/parked-subagent-session-release";
/**
 * Set only in the process {@link checkReleaseInItsOwnProcess} starts, as `<what>:<reference>`: which release its probe
 * row checks (`session`: the parked subagent's session; `roster`: the peer roster the transcript recorded; `settings`:
 * the run's settings overlay; `model`: the model the registry replaced after the park; `skills`: the copy of a parent's
 * skill list that a released child held; `live`: the live inputs that parked children of one parent share; `pools`:
 * the account pools a parked child's spawn was given, once the settings replaced them), and which reference the row
 * keeps to it (`dropped`: none; `held`: one of its own, the control).
 */
const RELEASE_PROBE = process.env.OMP_TEST_PARKED_RELEASE_PROBE;
/** The probe rows' own references, with `held`. */
const heldByProbe: object[] = [];
/**
 * The environment as this file loaded it, before {@link useMockWorkspace} replaced its home in each test: what an
 * own-process row starts from.
 */
const envAtLoad = { ...process.env };

<<<<<<< HEAD
const workspace = useMockWorkspace("omp-parked-release-", MOCK_API_SOURCE);
||||||| 571236a1085b
const workspace = useMockWorkspace("@omp-parked-release-", MOCK_API_SOURCE);
=======
const workspace = useMockWorkspace("@omp-parked-release-", MOCK_API_SOURCE);
let root: string;
beforeEach(() => {
	root = workspace.join();
});
>>>>>>> 899836acd5f0

/** Kept out of the test body so no strong local binding outlives the capture. */
function weakRefToLiveSession(id: string): WeakRef<AgentSession> {
	const session = AgentRegistry.global().get(id)?.session;
	if (!session) throw new Error(`subagent ${id} has no live session to observe`);
	return new WeakRef(localSession(session));
}

/**
 * Runs this file's probe row for `what` in a process of its own with concurrent JIT compilation off
 * ({@link runInOwnProcess}), and checks that the row ran and passed. In a process whose earlier test files warmed the
 * subagent code, an optimizing-JIT compile plan on a background thread can keep the object a probe row watches (the
 * parked subagent's session or roster, its settings overlay through the extension runner that holds it, the model the
 * registry replaced, the copy of a parent's skill list, the live inputs parked siblings share, the account pools a
 * spawn was given) reachable past any deadline the check sets. So a collection there says nothing about what the
 * parked state holds: in whole `bun test` runs each check failed or passed with the set of test files before it.
 * `offline` also checks the session release with the `models.offline` dispatch guard.
 */
async function checkReleaseInItsOwnProcess(
	what: "session" | "roster" | "settings" | "model" | "skills" | "live" | "pools",
	reference: "dropped" | "held",
	offline = false,
): Promise<void> {
	await runInOwnProcess(import.meta.path, `parked ${what} probe`, {
		...envAtLoad,
		OMP_TEST_PARKED_RELEASE_PROBE: `${what}:${reference}`,
		OMP_TEST_PARKED_RELEASE_OFFLINE: offline ? "1" : "0",
	});
}

/** A WeakRef target read in a job stays alive until that job ends: collect from fresh event-loop turns. */
async function collectFromFreshTurns(): Promise<void> {
	for (let pass = 0; pass < 3; pass++) {
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
		Bun.gc(true);
	}
}

/** Makes a settings write in the live session's own overlay, then observes the overlay weakly (outside the test body). */
function writeAndObserveLiveSettings(id: string): WeakRef<Settings> {
	const session = localSession(AgentRegistry.global().get(id)?.session);
	cfgContextPromotionEnabled.set(session, true);
	return new WeakRef(session.settings);
}

/**
 * Observes weakly the peer roster the live session's transcript recorded, and returns the key of the prompt block it
 * records (outside the test body).
 */
function observeRecordedRoster(id: string): { roster: WeakRef<object>; block: string } {
	const entries = localSession(AgentRegistry.global().get(id)?.session).sessionManager.getEntries();
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== "subagent-irc-roster") continue;
		const data: unknown = entry.data;
		if (isRecord(data) && isRecord(data.roster) && typeof data.block === "string") {
			return { roster: new WeakRef(data.roster), block: data.block };
		}
	}
	throw new Error(`subagent ${id} recorded no peer roster`);
}

function registerPeer(id: string): void {
	AgentRegistry.global().register({
		id,
		displayName: id,
		kind: "sub",
		session: null,
		sessionFile: null,
		status: "running",
	});
}

/** The run's own model calls (those offering `yield`; the task label call does not), in order. */
function runCalls(mock: MockModel): MockModel["calls"] {
	return mock.calls.filter(call => (call.context.tools ?? []).some(tool => tool.name === "yield"));
}

/** System prompts of the run's own model calls, in order. */
function runPrompts(mock: MockModel): string[][] {
	return runCalls(mock).map(call => [...(call.context.systemPrompt ?? [])]);
}

function userTexts(context: Context): string[] {
	return context.messages.flatMap(message =>
		message.role !== "user"
			? []
			: [
					typeof message.content === "string"
						? message.content
						: message.content.map(part => (part.type === "text" ? part.text : "")).join(""),
				],
	);
}

/** Yields `done`, or, on a later turn whose context still holds the original task, what it recalls of it. */
const recallingHandler: MockHandler = context => {
	if (!(context.tools ?? []).some(tool => tool.name === "yield")) return { content: ["label"] };
	const texts = userTexts(context);
	const data = texts.length > 1 && texts.some(text => text.includes("report done")) ? "recalled report done" : "done";
	return { content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data } }] };
};

interface KeptAliveRun {
	mock: MockModel;
	modelRegistry: ModelRegistry;
	/** Drops the mock's session-bound recordings. */
	release(): void;
	close(): void;
}

/** How a kept-alive run's parent is set up, and how its children run. */
interface KeptAliveRunOptions {
	offline?: boolean;
	handler?: MockHandler;
	tools?: string[];
	enableIrc?: boolean;
	context?: string;
	/** Settings beside the test's own, by setting path. */
	settings?: Readonly<Record<string, unknown>>;
	/** A model the model registry does not hold, which the subagent runs on. */
	model?: Model<Api>;
	/** A provider the model registry registers (as an extension does), on whose first model the subagent runs. */
	provider?: { name: string; config: ProviderConfigInput };
	/** The run's output schema; a run without one is unstructured and is offered no `yield` tool. */
	outputSchema?: unknown;
}

/** Inputs a spawn passes as the parent session holds them at that spawn, beside the ones every spawn passes. */
type SpawnerInputs = Pick<
	ExecutorOptions,
	"skills" | "inheritedSessionAgents" | "parentTelemetry" | "oauthAccountPools"
>;

interface KeptAliveParent extends KeptAliveRun {
	/** The parent's settings: the live settings a revive of each child reads. */
	settings: Settings;
	/** Runs the child `id` to a finished keep-alive state, with `inputs` beside the parent's own. */
	spawn(id: string, inputs?: SpawnerInputs): Promise<void>;
}

/**
 * A parent whose children run to a finished keep-alive state under its settings, auth storage and model registry,
 * each with `options.context` as its task context, on `options.model` or the first model of `options.provider` when
 * given (the mock still labels the task). `offline` runs under `models.offline`, which installs a dispatch-model guard
 * on the session spec.
 */
function keptAliveParent(options: KeptAliveRunOptions = {}): KeptAliveParent {
	const cwd = workspace.join("home", "work");
	const artifactsDir = workspace.join("artifacts");

	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	if (options.model) authStorage.keys.setRuntime(options.model.provider, "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	if (options.provider) modelRegistry.registerProvider(options.provider.name, options.provider.config);
	const modelOverride = options.model
		? `${options.model.provider}/${options.model.id}`
		: options.provider
			? `${options.provider.name}/${options.provider.config.models?.[0]?.id}`
			: "mock/mock-model";
	const mock = createMockModel({
		handler:
			options.handler ??
			(context =>
				(context.tools ?? []).some(tool => tool.name === "yield")
					? { content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data: "done" } }] }
					: { content: ["label"] }),
	});
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	const availableSpy = vi
		.spyOn(modelRegistry, "getAvailable")
<<<<<<< HEAD
		.mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
	try {
		const result = await runSubprocess({
			cwd,
			artifactsDir,
			agent: { name: "task", description: "test", systemPrompt: "test", tools: ["read"], source: "bundled" },
			task: "report done",
			index: 0,
			id: AGENT_ID,
			modelOverride: "mock/mock-model",
			authStorage,
			modelRegistry,
			settings: quietWorkerSettings({
				"todo.enabled": false,
				modelRoles: { default: "mock/mock-model" },
				...(opts.offline ? { "models.offline": true } : {}),
			}),
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
			...(opts.offline ? { parentActiveProvider: "mock" } : {}),
		});
		expect(result.exitCode).toBe(0);
	} catch (error) {
		authStorage.close();
		throw error;
	}
||||||| 571236a1085b
		.mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
	try {
		const result = await runSubprocess({
			cwd,
			artifactsDir,
			agent: { name: "task", description: "test", systemPrompt: "test", tools: ["read"], source: "bundled" },
			task: "report done",
			index: 0,
			id: AGENT_ID,
			modelOverride: "mock/mock-model",
			authStorage,
			modelRegistry,
			settings: quietWorkerSettings({
				"async.enabled": false,
				"todo.enabled": false,
				modelRoles: { default: "mock/mock-model" },
				...(opts.offline ? { "models.offline": true } : {}),
			}),
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
			...(opts.offline ? { parentActiveProvider: "mock" } : {}),
		});
		expect(result.exitCode).toBe(0);
	} catch (error) {
		authStorage.close();
		throw error;
	}
=======
		.mockImplementation(kind => [...(options.model ? [options.model] : []), mock, ...catalogAvailable(kind)]);
	const settings = quietWorkerSettings({
		"async.enabled": false,
		"todo.enabled": false,
		modelRoles: { default: "mock/mock-model" },
		...(options.offline ? { "models.offline": true } : {}),
		...options.settings,
	});
>>>>>>> 899836acd5f0
	return {
		mock,
		modelRegistry,
		settings,
		spawn: async (id, inputs) => {
			const result = await runSubprocess({
				cwd,
				artifactsDir,
				agent: { ...TASK_AGENT, tools: options.tools ?? ["read"] },
				task: "report done",
				context: options.context,
				outputSchema: options.outputSchema,
				index: 0,
				id,
				modelOverride,
				authStorage,
				modelRegistry,
				settings,
				enableLsp: false,
				enableMCP: false,
				enableIrc: options.enableIrc ?? false,
				...(options.offline ? { parentActiveProvider: "mock" } : {}),
				...inputs,
			});
			expect(result.exitCode).toBe(0);
		},
		// Recorded mock calls carry stream options with closures bound to the session.
		release: () => {
			mock.reset();
			availableSpy.mockRestore();
		},
		close: () => authStorage.close(),
	};
}

/** Runs `AGENT_ID` to a finished keep-alive state as the only child of a {@link keptAliveParent}. */
async function runKeptAliveSubagent(options: KeptAliveRunOptions = {}): Promise<KeptAliveRun> {
	const parent = keptAliveParent(options);
	try {
		await parent.spawn(AGENT_ID);
	} catch (error) {
		parent.close();
		throw error;
	}
	return parent;
}

// If this regresses, every parked subagent keeps its disposed session for as long as it stays revivable.
for (const { name, offline } of [
	{ name: "default", offline: false },
	{ name: "models.offline dispatch guard", offline: true },
]) {
	it.skipIf(OWN_PROCESS_PROBE !== undefined)(
		`releases a parked keep-alive subagent's session while the agent stays revivable (${name})`,
		async () => {
			await checkReleaseInItsOwnProcess("session", "dropped", offline);
		},
		30_000,
	);

	it.skipIf(OWN_PROCESS_PROBE !== undefined)(
		`finds a parked subagent's session alive while something else still holds it (control, ${name})`,
		async () => {
			await checkReleaseInItsOwnProcess("session", "held", offline);
		},
		30_000,
	);
}

// Runs only in the process checkReleaseInItsOwnProcess starts. With `held`, the row keeps the session itself and must
// find it alive, so a check that cannot see a reference fails.
it.skipIf(!RELEASE_PROBE?.startsWith("session:"))(
	"parked session probe",
	async () => {
		const run = await runKeptAliveSubagent({ offline: process.env.OMP_TEST_PARKED_RELEASE_OFFLINE === "1" });
		try {
			const sessionRef = weakRefToLiveSession(AGENT_ID);
			if (RELEASE_PROBE === "session:held") heldByProbe.push(sessionRef.deref() ?? {});
			await AgentLifecycleManager.global().park(AGENT_ID);
			expect(AgentRegistry.global().get(AGENT_ID)).toMatchObject({ status: "parked", session: null });
			expect(AgentLifecycleManager.global().has(AGENT_ID)).toBe(true);

			run.release();
			await collectFromFreshTurns();
			expect(sessionRef.deref() === undefined).toBe(RELEASE_PROBE === "session:dropped");
			// Still adopted after collection: the release did not come from dropping the reviver.
			expect(AgentLifecycleManager.global().has(AGENT_ID)).toBe(true);
		} finally {
			run.close();
		}
	},
	30_000,
);

it("parks and revives with the settings it wrote", async () => {
	const run = await runKeptAliveSubagent();
	try {
		// A write the subagent made to its own settings during the run.
		writeAndObserveLiveSettings(AGENT_ID);

		await AgentLifecycleManager.global().park(AGENT_ID);
		run.release();

		const revived = localSession(await AgentLifecycleManager.global().ensureLive(AGENT_ID));
		expect(cfgContextPromotionEnabled.get(revived)).toBe(true);
	} finally {
		run.close();
	}
}, 30_000);

// If this regresses, a parked subagent woken for a follow-up answers without the conversation it had, or under
// settings other than the ones it wrote: its revival keeps no copy of either and must rebuild both.
it("revives a parked subagent that answers a follow-up from its earlier messages, with the setting it wrote", async () => {
	const run = await runKeptAliveSubagent({ handler: recallingHandler, outputSchema: {} });
	try {
		writeAndObserveLiveSettings(AGENT_ID);
		await AgentLifecycleManager.global().park(AGENT_ID);
		run.release();

		const revived = localSession(await AgentLifecycleManager.global().ensureLive(AGENT_ID));
		expect(cfgContextPromotionEnabled.get(revived)).toBe(true);
		const followUp = await runSubagentFollowUpTurn({
			id: AGENT_ID,
			agent: TASK_AGENT,
			message: "what did you report?",
			storeMaskCwd: workspace.join("home", "work"),
		});
		expect(followUp.exitCode).toBe(0);
		expect(followUp.output).toContain("recalled report done");
	} finally {
		run.close();
	}
}, 30_000);

// If this regresses, a revived subagent sends a prompt other than the one it parked with and the provider writes its
// whole conversation to the prompt cache again, or the roster its transcript recorded reaches the model as part of the
// conversation.
it("revives with the peer roster its transcript recorded", async () => {
	registerPeer("EarlyPeer");
	const run = await runKeptAliveSubagent({ tools: ["read", "write"], enableIrc: true, outputSchema: {} });
	try {
		const parkedPrompt = runPrompts(run.mock).at(-1);
		if (!parkedPrompt) throw new Error("Expected the run to call the model");
		expect(parkedPrompt.join("\n")).toContain("EarlyPeer");
		const recorded = observeRecordedRoster(AGENT_ID);
		await AgentLifecycleManager.global().park(AGENT_ID);
		run.release();

		registerPeer("LatePeer");
		const followUp = await runSubagentFollowUpTurn({
			id: AGENT_ID,
			agent: TASK_AGENT,
			message: "anything else?",
			storeMaskCwd: workspace.join("home", "work"),
		});
		expect(followUp.exitCode).toBe(0);
		expect(runPrompts(run.mock)[0]).toEqual(parkedPrompt);
		const revivedRequest = runCalls(run.mock)[0];
		if (!revivedRequest) throw new Error("Expected the revived subagent to call the model");
		// The roster lives in the system prompt; its transcript entry carries neither its rows nor its data into the
		// messages, which do carry the conversation the transcript holds.
		const revivedMessages = JSON.stringify(revivedRequest.context.messages);
		expect(revivedMessages).toContain("report done");
		expect(revivedMessages).not.toContain("EarlyPeer");
		expect(revivedMessages).not.toContain(recorded.block);
		expect(revivedMessages).not.toContain("subagent-irc-roster");
	} finally {
		run.close();
	}
}, 30_000);

// If this regresses, every parked subagent keeps a copy of its peer roster for the rest of the process.
it.skipIf(OWN_PROCESS_PROBE !== undefined)(
	"keeps no copy of the peer roster its transcript recorded while parked",
	async () => {
		await checkReleaseInItsOwnProcess("roster", "dropped");
	},
	60_000,
);

it.skipIf(OWN_PROCESS_PROBE !== undefined)(
	"finds a recorded roster alive while something else still holds it (control)",
	async () => {
		await checkReleaseInItsOwnProcess("roster", "held");
	},
	60_000,
);

// Runs only in the process checkReleaseInItsOwnProcess starts. With `held`, the row keeps the roster itself and must
// find it alive, so a check that cannot see a reference fails.
it.skipIf(!RELEASE_PROBE?.startsWith("roster:"))(
	"parked roster probe",
	async () => {
		registerPeer("EarlyPeer");
		const run = await runKeptAliveSubagent({ tools: ["read", "write"], enableIrc: true, outputSchema: {} });
		try {
			const recorded = observeRecordedRoster(AGENT_ID);
			if (RELEASE_PROBE === "roster:held") heldByProbe.push(recorded.roster.deref() ?? {});
			await AgentLifecycleManager.global().park(AGENT_ID);
			run.release();
			await collectFromFreshTurns();
			expect(recorded.roster.deref() === undefined).toBe(RELEASE_PROBE === "roster:dropped");
		} finally {
			run.close();
		}
	},
	30_000,
);

// If this regresses, every parked subagent keeps its run's whole settings overlay (merged view, memoized values,
// listener buckets) for as long as it stays adopted.
it.skipIf(OWN_PROCESS_PROBE !== undefined)(
	"keeps no copy of the run's settings overlay while parked",
	async () => {
		await checkReleaseInItsOwnProcess("settings", "dropped");
	},
	60_000,
);

it.skipIf(OWN_PROCESS_PROBE !== undefined)(
	"finds a run's settings overlay alive while something else still holds it (control)",
	async () => {
		await checkReleaseInItsOwnProcess("settings", "held");
	},
	60_000,
);

// Runs only in the process checkReleaseInItsOwnProcess starts. With `held`, the row keeps the overlay itself and must
// find it alive, so a check that cannot see a reference fails.
it.skipIf(!RELEASE_PROBE?.startsWith("settings:"))(
	"parked settings probe",
	async () => {
		const run = await runKeptAliveSubagent();
		try {
			const settingsRef = writeAndObserveLiveSettings(AGENT_ID);
			if (RELEASE_PROBE === "settings:held") heldByProbe.push(settingsRef.deref() ?? {});
			await AgentLifecycleManager.global().park(AGENT_ID);
			run.release();
			await collectFromFreshTurns();
			expect(settingsRef.deref() === undefined).toBe(RELEASE_PROBE === "settings:dropped");
		} finally {
			run.close();
		}
	},
	30_000,
);

/** Data of the newest custom entry of `customType` in the transcript text `stored`. */
function storedCustomData(stored: string, customType: string): unknown {
	const entry = Bun.JSONL.parse(stored).findLast(
		entry => isRecord(entry) && entry.type === "custom" && entry.customType === customType,
	);
	return isRecord(entry) ? entry.data : undefined;
}

/** The spawn spec of the newest `session_init` in the transcript text `stored`. */
function storedSpawnSpec(stored: string): Record<string, unknown> | undefined {
	const entry = Bun.JSONL.parse(stored).findLast(entry => isRecord(entry) && entry.type === "session_init");
	const spec = isRecord(entry) ? entry.spawnSpec : undefined;
	return isRecord(spec) ? spec : undefined;
}

/** The overlay layers the spawn spec in `stored` holds, which a revive rebuilds the subagent's settings from. */
function storedSpecLayers(stored: string): { global: Record<string, unknown>; overrides: Record<string, unknown> } {
	const settings = storedSpawnSpec(stored)?.settings;
	const layers = isRecord(settings) ? settings.layers : undefined;
	if (!isRecord(layers) || !isRecord(layers.global) || !isRecord(layers.overrides)) {
		throw new Error("The spawn spec holds no settings layers");
	}
	return { global: layers.global, overrides: layers.overrides };
}

// If this regresses, an API key, token or password a subagent's run set in its settings is written in plain text to
// its transcript file, where whoever can read the session directory finds it; or the subagent comes back without it
// and fails the calls that need it.
it("keeps a credential setting a run wrote out of the transcript and revives with it", async () => {
	const run = await runKeptAliveSubagent();
	try {
		const credential = "zq7Xv2Lp9Wk4Rt6Ny3Hb";
		const overrideCredential = "Jm4Tc8Qf1Ys5Dw0Gx6Ke";
		const baseUrl = "https://llm.example.test/v1";
		const live = localSession(AgentRegistry.global().get(AGENT_ID)?.session);
		cfgMnemopiLlmApiKey.set(live, credential);
		cfgMnemopiLlmBaseUrl.set(live, baseUrl);
		cfgMnemopiEmbeddingApiKey.override(live, overrideCredential);
		await AgentLifecycleManager.global().park(AGENT_ID);
		run.release();

		const sessionFile = AgentRegistry.global().get(AGENT_ID)?.sessionFile;
		if (!sessionFile) throw new Error(`subagent ${AGENT_ID} names no session file`);
		const stored = await Bun.file(sessionFile).text();
		// The control: the spawn's own settings writes are in the spec the transcript holds, so a credential
		// setting among them would be written here too; what keeps one out is the filter, not an empty record.
		// The runs' own writes are the parked subagent's to keep in memory, the plain one beside the credentials.
		expect(Object.keys(storedSpecLayers(stored).overrides).length).toBeGreaterThan(0);
		for (const value of [credential, overrideCredential, baseUrl]) {
			for (let start = 0; start + 8 <= value.length; start++) {
				expect(stored).not.toContain(value.slice(start, start + 8));
			}
		}

		const revived = localSession(await AgentLifecycleManager.global().ensureLive(AGENT_ID));
		expect(cfgMnemopiLlmApiKey.get(revived)).toBe(credential);
		expect(cfgMnemopiLlmBaseUrl.get(revived)).toBe(baseUrl);
		expect(cfgMnemopiEmbeddingApiKey.get(revived)).toBe(overrideCredential);
	} finally {
		run.close();
	}
}, 30_000);

// If this regresses, a value secrets.yml lists that a subagent was given (in its task context, say) is written in plain
// text to its transcript file when it spawns, although the session store is masked; or a subagent parked under
// masking can no longer be woken for a follow-up.
it("masks the stored spawn spec as other custom data and still revives", async () => {
	const secret = "Pv8Wq3Lz6Tn1Kd5Rx9Bm";
	const context = `Deploy with the key ${secret} to staging.`;
	// The project's secrets.yml, read when the subagent's session first writes in its cwd.
	await Bun.write(
		workspace.join("home", "work", ".omp", "secrets.yml"),
		`- type: plain\n  content: ${secret}\n  friendlyName: ReviveProbe\n`,
	);
	const run = await runKeptAliveSubagent({
		context,
		settings: { [cfgSecretsMaskSessionStore.id]: true },
		outputSchema: {},
	});
	try {
		// Other custom data holding the same text, written by the same session.
		localSession(AgentRegistry.global().get(AGENT_ID)?.session).sessionManager.appendCustomEntry(
			"revive-mask-probe",
			{ context },
		);
		await AgentLifecycleManager.global().park(AGENT_ID);
		run.release();

		const sessionFile = AgentRegistry.global().get(AGENT_ID)?.sessionFile;
		if (!sessionFile) throw new Error(`subagent ${AGENT_ID} names no session file`);
		const stored = await Bun.file(sessionFile).text();
		for (let start = 0; start + 8 <= secret.length; start++) {
			expect(stored).not.toContain(secret.slice(start, start + 8));
		}
		const probe = storedCustomData(stored, "revive-mask-probe");
		const spec = storedSpawnSpec(stored);
		if (!isRecord(probe) || typeof probe.context !== "string") throw new Error("The probe entry was not stored");
		if (!spec || !isRecord(spec.prompt)) throw new Error("No spawn spec was stored");
		expect(probe.context).not.toBe(context);
		expect(spec.prompt.context).toBe(probe.context);

		// Woken for a follow-up, it revives warm from the stored inputs, which come back from the store masked as
		// every other entry does: its prompt shows the masked context, never the value.
		const followUp = await runSubagentFollowUpTurn({
			id: AGENT_ID,
			agent: TASK_AGENT,
			message: "anything else?",
			storeMaskCwd: workspace.join("home", "work"),
		});
		expect(followUp.exitCode).toBe(0);
		const revivedPrompt = runPrompts(run.mock)[0]?.join("\n");
		expect(revivedPrompt).toContain(probe.context);
		expect(revivedPrompt).not.toContain(secret);
	} finally {
		run.close();
	}
}, 30_000);

const SECRET_MODEL_API = "test-parked-release-secret-model";

/** A plain model of {@link SECRET_MODEL_API}, as a models.yml provider's, which the model registry does not hold. */
function providerModel(fields: { baseUrl: string; headers?: Record<string, string> }): Model<Api> {
	const model = buildModel({
		id: "secret-model",
		name: "Secret model",
		api: SECRET_MODEL_API,
		provider: "secret-provider",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 4096,
		...fields,
	} as ModelSpec<Api>) as Model<Api>;
	// Plain JSON data, as a models.yml model is: what the transcript can hold whole.
	return JSON.parse(JSON.stringify(model));
}

/** Streams for {@link SECRET_MODEL_API}: yields when offered `yield`, else answers; records each call's model. */
function answeringStream(models: Model<Api>[]): (model: Model<Api>, context: Context) => AssistantMessageEventStream {
	return (model, context) => {
		models.push(model);
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() => {
			if (!(context.tools ?? []).some(tool => tool.name === "yield")) {
				stream.push({ type: "done", reason: "stop", message: createAssistantMessage("done") });
				return;
			}
			const toolCall = {
				type: "toolCall" as const,
				id: `yield-${models.length}`,
				name: "yield",
				arguments: { type: "result", data: "done" },
			};
			const message: AssistantMessage = {
				...createAssistantMessage(""),
				content: [toolCall],
				stopReason: "toolUse",
			};
			stream.push({ type: "start", partial: message });
			stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
			stream.push({ type: "done", reason: "toolUse", message });
		});
		return stream;
	};
}

const FIXTURE_SECRET_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** A fresh stand-in for a key, made at run time so that no key-shaped text sits in this file. */
function fixtureSecret(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(20));
	return Array.from(bytes, byte => FIXTURE_SECRET_ALPHABET[byte % FIXTURE_SECRET_ALPHABET.length]).join("");
}

const headerSecret = fixtureSecret();
const querySecret = fixtureSecret();

for (const { where, secret, fields } of [
	{
		where: "a request header",
		secret: headerSecret,
		fields: { baseUrl: "https://llm.example.test/v1", headers: { "x-fixture-header": headerSecret } },
	},
	{
		where: "its base URL's query",
		secret: querySecret,
		fields: { baseUrl: `https://llm.example.test/v1?q=${querySecret}` },
	},
]) {
	// If this regresses, the API key of a model a provider is configured with (in a request header or in its URL) is
	// written in plain text to a parked subagent's transcript file, where whoever can read the session directory
	// finds it; or the subagent comes back on the model without it and its calls fail.
	it(`keeps a model whose key is in ${where} out of the transcript and revives on it`, async () => {
		const models: Model<Api>[] = [];
		registerCustomApi(SECRET_MODEL_API, answeringStream(models), MOCK_API_SOURCE);
		const run = await runKeptAliveSubagent({ model: providerModel(fields) });
		try {
			expect(models.length).toBeGreaterThan(0);
			await AgentLifecycleManager.global().park(AGENT_ID);
			run.release();

			const sessionFile = AgentRegistry.global().get(AGENT_ID)?.sessionFile;
			if (!sessionFile) throw new Error(`subagent ${AGENT_ID} names no session file`);
			const stored = await Bun.file(sessionFile).text();
			// The spawn recorded the spec, which names the model by its identity and never holds the model itself.
			expect(isRecord(storedSpawnSpec(stored))).toBe(true);
			for (let start = 0; start + 8 <= secret.length; start++) {
				expect(stored).not.toContain(secret.slice(start, start + 8));
			}

			models.length = 0;
			const followUp = await runSubagentFollowUpTurn({
				id: AGENT_ID,
				agent: TASK_AGENT,
				message: "anything else?",
				storeMaskCwd: workspace.join("home", "work"),
			});
			expect(followUp.exitCode).toBe(0);
			expect(models.at(-1)).toMatchObject(fields);
		} finally {
			run.close();
		}
	}, 30_000);
}

/** Names a settings layer of the spawn spec in the transcript at `sessionFile` through `__proto__`, as a forged file would. */
async function forgeSpecSettingsKey(sessionFile: string, key: string): Promise<void> {
	const lines = (await Bun.file(sessionFile).text()).split("\n");
	const index = lines.findLastIndex(line => line.includes('"type":"session_init"'));
	const entry: unknown = index === -1 ? undefined : JSON.parse(lines[index]!);
	const spec = isRecord(entry) ? entry.spawnSpec : undefined;
	const settings = isRecord(spec) ? spec.settings : undefined;
	const layers = isRecord(settings) ? settings.layers : undefined;
	if (!isRecord(layers) || !isRecord(layers.overrides)) {
		throw new Error("The spawn recorded no spec holding its settings layers");
	}
	// An own key, as JSON.parse makes one: assigning `__proto__` would swap the object's prototype, and the
	// written line would not hold the key at all.
	Object.defineProperty(layers.overrides, key, {
		value: { polluted: true },
		enumerable: true,
		writable: true,
		configurable: true,
	});
	lines[index] = JSON.stringify(entry);
	if (!lines[index].includes(`${JSON.stringify(key)}:{"polluted":true}`)) {
		throw new Error(`The forged spawn spec does not hold the key ${key}`);
	}
	await Bun.write(sessionFile, lines.join("\n"));
}

/**
 * Installs the persisted reviver factory as the top-level session does (`main.ts`), over the run's auth storage and
 * model registry, settings like the ones the run spawned under, and a root session in the run's cwd on `model`, and
 * counts the revivers asked of it: `count` is how many cold revives the lifecycle began. The workspace's `afterEach`
 * resets the lifecycle, which drops the factory.
 */
function installColdReviver(run: KeptAliveRun, model: Model<Api>): { count: number } {
	// What a cold revive reads of a root session that holds no tool session: its cwd, its artifacts, its session id
	// (the main session a revived agent whose record names none joins), its extension policy, and its model, which a
	// subagent whose model the registry does not hold revives on.
	const rootSession = {
		sessionManager: {
			getCwd: () => workspace.join("home", "work"),
			getArtifactManager: () => undefined,
			getSessionId: () => "root-session",
		},
		effectiveExtensionRoots: { explicit: [], mode: "merge", configured: [], configuredLevel: "user" },
		model,
	} as unknown as AgentSession;
	const factory = createPersistedSubagentReviverFactory({
		session: rootSession,
		authStorage: run.modelRegistry.authStorage,
		modelRegistry: run.modelRegistry,
		// A revive whose stored overlay does not restore builds on these.
		settings: quietWorkerSettings({
			"async.enabled": false,
			"todo.enabled": false,
			modelRoles: { default: "mock/mock-model" },
		}),
		enableLsp: false,
	});
	const coldRevivers = { count: 0 };
	AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
		async ref => {
			coldRevivers.count++;
			return factory(ref);
		},
		() => 0,
	);
	return coldRevivers;
}

// If this regresses, a session file whose spawn spec names a settings layer through `__proto__` (forged or damaged)
// adds that field to every object of the process when its subagent is woken for a follow-up, or the subagent cannot
// be woken. An edited spec never revives warm (it is not the spec the park wrote), so the subagent revives cold, as
// the top-level session's reviver revives it, on the settings of an older record where the stored ones do not load.
it("revives from a spawn spec naming a settings layer through `__proto__` without changing Object.prototype", async () => {
	const models: Model<Api>[] = [];
	registerCustomApi(SECRET_MODEL_API, answeringStream(models), MOCK_API_SOURCE);
	const model = providerModel({ baseUrl: "https://llm.example.test/v1" });
	const run = await runKeptAliveSubagent({ model });
	try {
		const coldRevivers = installColdReviver(run, model);
		await AgentLifecycleManager.global().park(AGENT_ID);
		run.release();
		const sessionFile = AgentRegistry.global().get(AGENT_ID)?.sessionFile;
		if (!sessionFile) throw new Error(`subagent ${AGENT_ID} names no session file`);
		await forgeSpecSettingsKey(sessionFile, "__proto__");

		const followUp = await runSubagentFollowUpTurn({
			id: AGENT_ID,
			agent: TASK_AGENT,
			message: "anything else?",
			storeMaskCwd: workspace.join("home", "work"),
		});
		expect(followUp.exitCode).toBe(0);
		expect(coldRevivers.count).toBe(1);
		expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
	} finally {
		Reflect.deleteProperty(Object.prototype, "polluted");
		run.close();
	}
}, 30_000);

const REGISTRY_MODEL_API = "test-parked-release-registry-model";
const REGISTRY_PROVIDER = "registry-provider";
const REGISTRY_MODEL_ID = "registry-model";

/** An extension's provider: its model is plain data with `undefined` fields, as a models.yml provider's is. */
const registryProvider: ProviderConfigInput = {
	api: REGISTRY_MODEL_API,
	baseUrl: "https://llm.example.test/v1",
	apiKey: fixtureSecret(),
	models: [
		{
			id: REGISTRY_MODEL_ID,
			name: "Registry model",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 4096,
		},
	],
};

/**
 * Observes weakly the model registry's object of the provider's model, and copies its fields (outside the test body,
 * so no strong local binding outlives the capture).
 */
function observeRegistryModel(modelRegistry: ModelRegistry): { model: WeakRef<Model<Api>>; fields: Model<Api> } {
	const model = modelRegistry.find(REGISTRY_PROVIDER, REGISTRY_MODEL_ID);
	if (!model) throw new Error(`The model registry holds no ${REGISTRY_PROVIDER}/${REGISTRY_MODEL_ID}`);
	return { model: new WeakRef(model), fields: structuredClone(model) };
}

/** Whether the model registry now holds another object than `model` for the provider's model. */
function registryReplaced(modelRegistry: ModelRegistry, model: WeakRef<Model<Api>>): boolean {
	const current = modelRegistry.find(REGISTRY_PROVIDER, REGISTRY_MODEL_ID);
	return current !== undefined && current !== model.deref();
}

// If this regresses, every subagent parked on a configured model (an extension's or a models.yml provider's) keeps its
// own copy of that model for the rest of the process once the model registry rebuilds its catalog after the park, as
// it does when its configuration or credentials change; or a revived subagent runs on a model other than the one it
// parked with.
it.skipIf(OWN_PROCESS_PROBE !== undefined)(
	"keeps no model the registry replaced after the park, and revives on the registry's equal one",
	async () => {
		await checkReleaseInItsOwnProcess("model", "dropped");
	},
	30_000,
);

it.skipIf(OWN_PROCESS_PROBE !== undefined)(
	"finds a model the registry replaced alive while something else still holds it (control)",
	async () => {
		await checkReleaseInItsOwnProcess("model", "held");
	},
	30_000,
);

// Runs only in the process checkReleaseInItsOwnProcess starts. With `held`, the row keeps the replaced model itself
// and must find it alive, so a check that cannot see a reference fails.
it.skipIf(!RELEASE_PROBE?.startsWith("model:"))(
	"parked model probe",
	async () => {
		const models: Model<Api>[] = [];
		registerCustomApi(REGISTRY_MODEL_API, answeringStream(models), MOCK_API_SOURCE);
		const run = await runKeptAliveSubagent({ provider: { name: REGISTRY_PROVIDER, config: registryProvider } });
		try {
			expect(models.length).toBeGreaterThan(0);
			const parked = observeRegistryModel(run.modelRegistry);
			if (RELEASE_PROBE === "model:held") heldByProbe.push(parked.model.deref() ?? {});
			await AgentLifecycleManager.global().park(AGENT_ID);
			run.release();
			models.length = 0;

			// A catalog rebuild: the registry replaces its model objects with equal copies.
			await run.modelRegistry.refresh("offline", { refreshCommandCredentials: true });
			expect(registryReplaced(run.modelRegistry, parked.model)).toBe(true);
			await collectFromFreshTurns();
			expect(parked.model.deref() === undefined).toBe(RELEASE_PROBE === "model:dropped");

			const followUp = await runSubagentFollowUpTurn({
				id: AGENT_ID,
				agent: TASK_AGENT,
				message: "anything else?",
				storeMaskCwd: workspace.join("home", "work"),
			});
			expect(followUp.exitCode).toBe(0);
			const revivedModel = models.at(-1);
			// Equal in every field to the row the registry holds: the revive takes the model from the registry under
			// the identity its spawn spec stores, and keeps none of its own. Not the same object, because session
			// startup recomposes the catalog after the build resolved it; that copy dies with the revived session,
			// and its next park keeps no model the registry holds an equal one of (the collection above).
			expect(Bun.deepEquals(revivedModel, run.modelRegistry.find(REGISTRY_PROVIDER, REGISTRY_MODEL_ID), true)).toBe(
				true,
			);
			expect(Bun.deepEquals(revivedModel, parked.fields, true)).toBe(true);
		} finally {
			run.close();
		}
	},
	30_000,
);

/** Answers `done` (through `yield` when the run offers it), or `label` to the task label call, which offers no tools. */
const doneHandler: MockHandler = context => {
	const tools = context.tools ?? [];
	if (tools.some(tool => tool.name === "yield")) {
		return { content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data: "done" } }] };
	}
	return { content: [tools.some(tool => tool.name === "read") ? "done" : "label"] };
};

/** A skill the parent session loaded, which each of its spawns passes on. */
function skillNamed(name: string): Skill {
	const baseDir = path.join(root, "skills", name);
	return { name, description: `The ${name} skill`, filePath: path.join(baseDir, "SKILL.md"), baseDir, source: "user" };
}

function namesOf(skills: readonly Skill[]): string[] {
	return skills.map(skill => skill.name);
}

/** The mock model a parent's children run on, and the auth and model registry that resolve it. */
interface ChildModel {
	authStorage: AuthStorage;
	modelRegistry: ModelRegistry;
	/** Parent settings that run each child once on the mock model and leave it kept alive until the test parks it. */
	settings: Settings;
	/** The mock the children run on; its recorded calls are the requests they sent. */
	model: MockModel;
	/** Drops the mock's recorded calls: their stream options hold closures bound to the children's sessions. */
	releaseRecordings(): void;
}

function childModel(): ChildModel {
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const model = createMockModel({ handler: doneHandler });
	const modelRegistry = new ModelRegistry(authStorage, path.join(root, "models.yml"));
	const find = modelRegistry.find.bind(modelRegistry);
	vi.spyOn(modelRegistry, "find").mockImplementation((provider, id) =>
		provider === "mock" && id === model.id ? model : find(provider, id),
	);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => [model]);
	vi.spyOn(modelRegistry, "getAll").mockImplementation(() => [model]);
	const selector = `mock/${model.id}`;
	const settings = Settings.isolated({
		"task.agentIdleTtlMs": 0,
		"task.isolation.enabled": false,
		"async.enabled": false,
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
		"todo.reminders": false,
		"advisor.enabled": false,
		// Vibe workers select their model by role: `good` ones through `task`, `fast` ones through `smol`.
		modelRoles: { default: selector, task: selector, smol: selector },
	});
	return { authStorage, modelRegistry, settings, model, releaseRecordings: () => model.reset() };
}

/** A parent session, and the spawns of its kept-alive children. */
interface SkillParent {
	/** Runs child `id` to its finished keep-alive state and returns the names of the skills its live session holds. */
	spawn(id: string): Promise<string[]>;
	releaseRecordings(): void;
	close(): void;
}

interface AutoloadOptions {
	autoloadSkills: string[];
	refreshSkills(): Promise<void>;
}

/** A parent session whose skills are what `skills` returns when a child spawns. */
async function skillParent(skills: () => readonly Skill[], autoload?: AutoloadOptions): Promise<SkillParent> {
	const cwd = path.join(root, "home", "work");
	await fs.mkdir(cwd, { recursive: true });
	const { authStorage, modelRegistry, settings, releaseRecordings } = childModel();
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
		agents: [
			{
				name: "skill-agent",
				description: "Runs with its parent's skills",
				systemPrompt: "test",
				source: "project",
				tools: ["read"],
				...(autoload && { autoloadSkills: autoload.autoloadSkills }),
			},
		],
		projectAgentsDir: null,
	});

	const session: ToolSession = {
		cwd,
		hasUI: false,
		settings,
		authStorage,
		modelRegistry,
		enableMCP: false,
		enableLsp: false,
		enableIrc: false,
		// The children's transcripts go next to it, under the test's root, where they outlive each run for a revive.
		getSessionFile: () => path.join(root, "parent.jsonl"),
		getSessionSpawns: () => "*",
		getSessionAgents: () => [],
		get skills() {
			return skills();
		},
		...(autoload && { refreshSkills: autoload.refreshSkills }),
		contextFiles: [],
		promptTemplates: [],
		rules: [],
		extensionPaths: [],
		customToolPaths: [],
	};
	return {
		spawn: async id => {
			const { result } = await runStructuredSubagent({
				session,
				invocationKind: "task",
				assignment: "report done",
				agent: "skill-agent",
				structured: false,
				identity: { id },
			});
			expect(result.exitCode, result.error).toBe(0);
			return namesOf(localSession(AgentRegistry.global().get(id)?.session).skills);
		},
		releaseRecordings,
		close: () => authStorage.close(),
	};
}

/** A Vibe parent session with a session file under the test's root, and the spawns of its workers. */
interface VibeParent {
	/** Spawns a `good` worker named `name`, waits for its first turn to settle, and returns the worker's id. */
	spawn(name: string): Promise<string>;
	releaseRecordings(): void;
	/** The system prompts of the workers' main-loop requests (those that offer `read`), in the order they were sent. */
	workerPrompts(): string[];
	/** The `omp-vibe-*` directories made in the temp dir, and the temp dirs still registered as artifact dirs. */
	tempArtifactDirs(): Promise<{ made: string[]; registered: string[] }>;
	close(): Promise<void>;
}

/**
 * A Vibe parent session whose skills are what `skills` returns when a worker spawns; `hiddenSkillNames` are the skills
 * an extension hid from its listing (`ctx.hideSkill`).
 */
async function vibeParent(skills: () => readonly Skill[], hiddenSkillNames?: ReadonlySet<string>): Promise<VibeParent> {
	const cwd = path.join(root, "home", "work");
	await fs.mkdir(cwd, { recursive: true });
	// A worker spawned without a parent session file gets an `omp-vibe-*` artifact dir in the temp dir, registered for
	// the life of the process. The temp dir is moved under the test's root so that any such dir is seen and removed.
	const tmp = path.join(root, "tmp");
	await fs.mkdir(tmp, { recursive: true });
	vi.spyOn(os, "tmpdir").mockReturnValue(tmp);
	const { authStorage, modelRegistry, settings, model, releaseRecordings } = childModel();
	// The workers' transcripts and artifacts go next to the parent's session file, under the test's root.
	const sessionManager = SessionManager.create(cwd, path.join(root, "sessions"));
	const asyncJobManager = new AsyncJobManager({ onJobComplete: () => {} });
	const session: ToolSession = {
		cwd,
		hasUI: false,
		settings,
		authStorage,
		modelRegistry,
		asyncJobManager,
		sessionManager,
		getSessionId: () => sessionManager.getSessionId(),
		getSessionFile: () => sessionManager.getSessionFile() ?? null,
		getSessionSpawns: () => "*",
		getArtifactsDir: () => null,
		taskDepth: 0,
		enableLsp: false,
		get skills() {
			return skills();
		},
		hiddenSkillNames,
		contextFiles: [],
		promptTemplates: [],
		rules: [],
		extensionPaths: [],
		customToolPaths: [],
	};
	return {
		spawn: async name => {
			const { id, jobId } = await VibeSessionRegistry.global().spawn(session, {
				cli: "good",
				name,
				prompt: "report done",
			});
			const job = asyncJobManager.getJob(jobId);
			await job?.promise;
			expect(job?.status, job?.errorText).toBe("completed");
			return id;
		},
		releaseRecordings,
		workerPrompts: () =>
			model.calls
				.filter(call => call.context.tools?.some(tool => tool.name === "read"))
				.map(call => (call.context.systemPrompt ?? []).join("\n")),
		tempArtifactDirs: async () => ({
			made: (await fs.readdir(tmp)).filter(name => name.startsWith("omp-vibe-")),
			registered: artifactsDirsFromRegistry().filter(dir => dir.startsWith(tmp)),
		}),
		close: async () => {
			await asyncJobManager.dispose({ timeoutMs: 1_000 });
			VibeSessionRegistry.resetGlobalForTests();
			await sessionManager.close();
			authStorage.close();
		},
	};
}

/** Parks kept-alive child `id` and returns what its registry entry still holds. */
async function park(id: string): Promise<{ status: string | undefined; live: boolean }> {
	await AgentLifecycleManager.global().park(id);
	const ref = AgentRegistry.global().get(id);
	return { status: ref?.status, live: ref?.session != null };
}

async function revivedSkillNames(id: string): Promise<string[]> {
	return namesOf(localSession(await AgentLifecycleManager.global().ensureLive(id)).skills);
}

/** Observes weakly the skill list child `id`'s live session holds, and whether it is frozen (outside the test body). */
function observeLiveSkills(id: string): { ref: WeakRef<readonly Skill[]>; frozen: boolean } {
	const skills = localSession(AgentRegistry.global().get(id)?.session).skills;
	return { ref: new WeakRef(skills), frozen: Object.isFrozen(skills) };
}

/** Writes a skill file for each of `names` in the user's skill directory, where a session's discovery finds it. */
async function writeUserSkills(names: readonly string[]): Promise<void> {
	for (const name of names) {
		await Bun.write(
			path.join(getAgentDir(), "skills", name, "SKILL.md"),
			`---\nname: ${name}\ndescription: The ${name} skill\n---\nUse the ${name} skill.\n`,
		);
	}
}

/** A top-level session in `cwd` with no fixed skill list: it finds its skills by discovery each time it reloads them. */
function discoveringSession(cwd: string): { session: AgentSession; close(): Promise<void> } {
	const authStorage = createInMemoryAuthStorage();
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: createMockModel({ handler: doneHandler }), systemPrompt: ["test"], tools: [] },
			convertToLlm,
		}),
		sessionManager: SessionManager.inMemory(cwd),
		settings: Settings.isolated(),
		modelRegistry: new ModelRegistry(authStorage),
		skillsReloadable: true,
	});
	return {
		session,
		close: async () => {
			await session.dispose();
			authStorage.close();
			// A top-level session's reload publishes its list as the process's active skills.
			skillsModule.resetActiveSkillsForTests();
		},
	};
}
// If this regresses, a child spawned once its parent replaced its skill list (as a skill refresh does) gets the old
// skills, or a parked child comes back with its parent's current skills instead of the ones it was spawned with.
it("spawns a child with its parent's replaced skill list and revives parked siblings with their own", async () => {
	let parentSkills = ["alpha", "beta", "gamma"].map(skillNamed);
	const parent = await skillParent(() => parentSkills);
	try {
		const siblings = [await parent.spawn("ReplacedFirst"), await parent.spawn("ReplacedSecond")];
		const parked = [await park("ReplacedFirst"), await park("ReplacedSecond")];
		parentSkills = ["delta", "epsilon"].map(skillNamed);
		const third = await parent.spawn("ReplacedThird");
		const revived = [await revivedSkillNames("ReplacedFirst"), await revivedSkillNames("ReplacedSecond")];
		expect({ siblings, parked, third, revived }).toEqual({
			siblings: [
				["alpha", "beta", "gamma"],
				["alpha", "beta", "gamma"],
			],
			parked: [
				{ status: "parked", live: false },
				{ status: "parked", live: false },
			],
			third: ["delta", "epsilon"],
			revived: [
				["alpha", "beta", "gamma"],
				["alpha", "beta", "gamma"],
			],
		});
	} finally {
		parent.close();
	}
}, 60_000);

// If this regresses, an SDK caller that edits the array it handed its session (replaces an entry, or empties and
// refills it) still spawns children with the skills it held before the edit, or a parked child comes back with the
// edited skills instead of the ones it was spawned with.
it("spawns a child with its parent's skill list as edited in place and revives a parked child with its own", async () => {
	// The SDK keeps the caller's array as the session's skills.
	const parentSkills = ["alpha", "beta", "gamma"].map(skillNamed);
	const parent = await skillParent(() => parentSkills);
	try {
		const first = await parent.spawn("EditedFirst");
		const parked = await park("EditedFirst");
		parentSkills[1] = skillNamed("zeta");
		const replacedEntry = await parent.spawn("EditedSecond");
		parentSkills.length = 0;
		const emptied = await parent.spawn("EditedThird");
		parentSkills.push(skillNamed("alpha"), skillNamed("eta"), skillNamed("gamma"));
		const refilled = await parent.spawn("EditedFourth");
		const revived = await revivedSkillNames("EditedFirst");
		expect({ first, parked, replacedEntry, emptied, refilled, revived }).toEqual({
			first: ["alpha", "beta", "gamma"],
			parked: { status: "parked", live: false },
			replacedEntry: ["alpha", "zeta", "gamma"],
			emptied: [],
			refilled: ["alpha", "eta", "gamma"],
			revived: ["alpha", "beta", "gamma"],
		});
	} finally {
		parent.close();
	}
}, 60_000);

// If this regresses, each spawn whose agent autoloads a skill its parent lacks has the parent rediscover its skills into
// a new list, so each child gets a copy of its own, which it keeps while parked, even though discovery found the same
// skills.
it("spawns children that autoload a skill their parent lacks with one list when discovery finds the same skills", async () => {
	const cwd = path.join(root, "home", "work");
	await fs.mkdir(cwd, { recursive: true });
	await writeUserSkills(["alpha", "beta"]);
	const discovering = discoveringSession(cwd);
	try {
		const parentSession = discovering.session;
		await parentSession.reloadSkills();
		let reloads = 0;
		// Wired as the SDK wires a session's tools: the session's live list, and a reload of its own discovery.
		const parent = await skillParent(() => parentSession.skills, {
			autoloadSkills: ["absent"],
			refreshSkills: () => {
				reloads++;
				return parentSession.reloadSkills();
			},
		});
		try {
			await parent.spawn("AutoloadFirst");
			await parent.spawn("AutoloadSecond");
			const [first, second] = ["AutoloadFirst", "AutoloadSecond"].map(
				id => localSession(AgentRegistry.global().get(id)?.session).skills,
			);
			expect({ reloads, names: [namesOf(first), namesOf(second)], shared: first === second }).toEqual({
				reloads: 2,
				names: [
					["alpha", "beta"],
					["alpha", "beta"],
				],
				shared: true,
			});
		} finally {
			parent.close();
		}
	} finally {
		await discovering.close();
	}
}, 60_000);
// If this regresses, a parent that empties its skill list in place keeps its copy of the old list in memory for as long
// as the list lives, even once no child holds that copy.
it.skipIf(OWN_PROCESS_PROBE !== undefined)(
	"lets the copy of a parent's skill list go once a child spawns from the emptied list",
	async () => {
		await checkReleaseInItsOwnProcess("skills", "dropped");
	},
	60_000,
);

it.skipIf(OWN_PROCESS_PROBE !== undefined)(
	"finds the copy of a parent's skill list alive while something else still holds it (control)",
	async () => {
		await checkReleaseInItsOwnProcess("skills", "held");
	},
	60_000,
);

// Runs only in the process checkReleaseInItsOwnProcess starts. With `held`, the row keeps the copy itself and must
// find it alive, so a check that cannot see a reference fails.
it.skipIf(!RELEASE_PROBE?.startsWith("skills:"))(
	"parked skills probe",
	async () => {
		const alpha = skillNamed("alpha");
		const beta = skillNamed("beta");
		const parentSkills = [alpha, beta];
		const parent = await skillParent(() => parentSkills);
		try {
			const first = await parent.spawn("EvictedFirst");
			const copy = observeLiveSkills("EvictedFirst");
			if (RELEASE_PROBE === "skills:held") heldByProbe.push(copy.ref.deref() ?? {});
			// End the only child holding the copy, with its reviver.
			const released = await AgentLifecycleManager.global().release("EvictedFirst");
			parentSkills.length = 0;
			const emptied = await parent.spawn("EvictedSecond");
			parent.releaseRecordings();
			// The parent's list is still live here, so the copy is collected only if nothing keeps it for that list.
			await collectFromFreshTurns();
			const copyCollected = copy.ref.deref() === undefined;
			// Refilled with the same skills, in the same order.
			parentSkills.push(alpha, beta);
			const refilled = await parent.spawn("EvictedThird");
			expect({ first, frozen: copy.frozen, released, emptied, copyCollected, refilled }).toEqual({
				first: ["alpha", "beta"],
				frozen: true,
				released: true,
				emptied: [],
				copyCollected: RELEASE_PROBE === "skills:dropped",
				refilled: ["alpha", "beta"],
			});
		} finally {
			parent.close();
		}
	},
	60_000,
);

// If this regresses, a Vibe worker lists a skill its parent's session hid from the listing (`ctx.hideSkill`), though
// docs/extensions.md says subagents spawned afterwards see it hidden too, or it can no longer read that skill.
it("keeps a skill its parent session hid out of a vibe worker's listing, and still lets the worker read it", async () => {
	const alpha = skillNamed("alpha");
	const beta = skillNamed("beta");
	await Bun.write(beta.filePath, "---\nname: beta\ndescription: The beta skill\n---\nhidden-beta-body\n");
	const parent = await vibeParent(() => [alpha, beta], new Set(["beta"]));
	try {
		const id = await parent.spawn("HiddenSkillWorker");
		// The worker's first request, as its model received it. A listing names each skill as `- <name>:` (default
		// prompt) or `<skill name="<name>">` (custom prompt); alpha's row is the control that the listing is there.
		const prompt = parent.workerPrompts()[0] ?? "";
		const lists = (name: string) => [`- ${name}:`, `<skill name="${name}">`].some(row => prompt.includes(row));
		const read = localSession(AgentRegistry.global().get(id)?.session).getToolByName("read");
		if (!read) throw new Error("expected the worker's read tool");
		const hidden = await read.execute("read-hidden-skill", { path: "skill://beta" });
		expect({
			alpha: lists("alpha"),
			alphaDescription: prompt.includes("The alpha skill"),
			beta: lists("beta"),
			betaDescription: prompt.includes("The beta skill"),
			betaRead: JSON.stringify(hidden.content).includes("hidden-beta-body"),
		}).toEqual({ alpha: true, alphaDescription: true, beta: false, betaDescription: false, betaRead: true });
	} finally {
		await parent.close();
	}
}, 60_000);

/** Skills in the parent's list in the retention tests, and in the calibration lists the test holds itself. */
const MARKED_SKILLS = 128;
/** Children parked before the first census, so the second one sees only what further children add. */
const WARMUP_CHILDREN = 8;
/** Children parked between the two censuses. */
const MEASURED_CHILDREN = 32;
/**
 * Lists a census may count that no parked child keeps: an object let go just before a census can stay reachable for a
 * few seconds (see `COLLECT_DEADLINE_MS` in `test/helpers/gc.ts`). A copy for each child adds {@link MEASURED_CHILDREN}
 * lists.
 */
const TRANSIENT_LISTS = MEASURED_CHILDREN / 4;

/** Skills that each carry a property no other object in the process has, so a census can find them. */
interface MarkedSkills {
	/** The name of the property each of these skills carries. */
	marker: string;
	/** The one list that holds these skills when they are made. */
	skills: Skill[];
}

function markedSkills(kind: string): MarkedSkills {
	const marker = `${kind}Marker-${crypto.randomUUID()}`;
	// Not enumerable, so a spread of a skill makes an unmarked object. The value is a string, a heap cell that the
	// snapshot links each skill to.
	const skills = Array.from({ length: MARKED_SKILLS }, (_, index) =>
		Object.defineProperty(skillNamed(`${kind}-${index}`), marker, { value: marker }),
	);
	return { marker, skills };
}

/**
 * Counts, in one heap snapshot, the lists that hold every skill of each set in `sets`, whatever keeps those lists.
 * `Bun.generateHeapSnapshot()` returns JavaScriptCore's heap snapshot, in JavaScriptCore's own format, not V8's: each
 * node is [id, size, class name index, flags] and each edge is [from id, to id, edge type index, property name index or
 * element index]. It counts lists, not bytes: the snapshot does not size the storage of a frozen array's entries.
 */
function markedListCensus(sets: readonly MarkedSkills[]): number[] {
	Bun.gc(true);
	const { nodes, nodeClassNames, edges, edgeTypes, edgeNames } = Bun.generateHeapSnapshot();
	const property = edgeTypes.indexOf("Property");
	const markers = sets.map(set => edgeNames.indexOf(set.marker));
	expect([property, ...markers]).not.toContain(-1);
	// Each marked skill, by the set whose marker property it has.
	const setOf = new Map<number, number>();
	for (let at = 0; at < edges.length; at += 4) {
		if (edges[at + 2] !== property) continue;
		const set = markers.indexOf(edges[at + 3]);
		if (set !== -1) setOf.set(edges[at], set);
	}
	const found = sets.map(() => 0);
	for (const set of setOf.values()) found[set]++;
	expect(found).toEqual(sets.map(set => set.skills.length));
	// The distinct marked skills each node holds, by set.
	const held = sets.map(() => new Map<number, Set<number>>());
	for (let at = 0; at < edges.length; at += 4) {
		const set = setOf.get(edges[at + 1]);
		if (set === undefined) continue;
		const holder = edges[at];
		const skills = held[set].get(holder) ?? new Set<number>();
		skills.add(edges[at + 1]);
		held[set].set(holder, skills);
	}
	// Lists only: a plain array holds its entries itself; a frozen one, through the sparse map it points to.
	const listClasses = ["Array", "SparseArrayValueMap"].map(name => nodeClassNames.indexOf(name));
	expect(listClasses).not.toContain(-1);
	const lists = sets.map(() => 0);
	for (let at = 0; at < nodes.length; at += 4) {
		if (!listClasses.includes(nodes[at + 2])) continue;
		for (const [set, holders] of held.entries()) {
			if (holders.get(nodes[at])?.size === sets[set].skills.length) lists[set]++;
		}
	}
	return lists;
}

/** One snapshot's count of the lists that hold every fixture skill, and of those that hold every calibration skill. */
interface ListCounts {
	fixture: number;
	calibration: number;
}

/** Censuses taken as a parent's children park. */
interface ParkedRetention {
	/** After {@link WARMUP_CHILDREN} children parked. */
	before: ListCounts;
	/** After {@link MEASURED_CHILDREN} more children parked. */
	after: ListCounts;
}

/**
 * Spawns children through `spawnChild`, which returns each child's id, and parks each one. After parking, the registry
 * has no live child session (`session: null`). Takes a census once {@link WARMUP_CHILDREN} children are parked and again
 * once {@link MEASURED_CHILDREN} more are. The snapshot counts skill-list holders in the process, regardless of what
 * retains them.
 *
 * Census control: through both censuses the test holds a calibration set of skills in exactly two lists, one plain and
 * one frozen, and each census must count exactly those two. The fixture's count leaves them out: they hold other skills.
 */
async function parkedChildRetention(
	fixture: MarkedSkills,
	spawnChild: (name: string) => Promise<string>,
	releaseRecordings: () => void,
): Promise<ParkedRetention> {
	const calibration = markedSkills("calibration");
	const frozenCalibration = Object.freeze([...calibration.skills]);
	const census = (): ListCounts => {
		const [fixtureLists, calibrationLists] = markedListCensus([fixture, calibration]);
		return { fixture: fixtureLists, calibration: calibrationLists };
	};
	let spawned = 0;
	const parkChildren = async (count: number) => {
		const parked: Array<{ status: string | undefined; live: boolean }> = [];
		for (let child = 0; child < count; child++) parked.push(await park(await spawnChild(`Parked${spawned++}`)));
		expect(parked).toEqual(Array.from({ length: count }, () => ({ status: "parked", live: false })));
		releaseRecordings();
	};
	await parkChildren(WARMUP_CHILDREN);
	const before = census();
	await parkChildren(MEASURED_CHILDREN);
	const after = census();
	// Reads both calibration lists after the last census, so that they are live while it runs.
	expect(
		{
			calibration: [before.calibration, after.calibration],
			calibrationLists: [calibration.skills.length, frozenCalibration.length],
		},
		JSON.stringify({ before, after }),
	).toEqual({ calibration: [2, 2], calibrationLists: [MARKED_SKILLS, MARKED_SKILLS] });
	return { before, after };
}

/** The census probe rows: each snapshots its process's heap, so each runs in a process of its own. */
const TASK_CHILDREN_PROBE = "parked task children census probe";
const TASK_CHILDREN_OWN_LISTS_PROBE = "parked task children with own lists census probe";
const VIBE_WORKERS_PROBE = "parked vibe workers census probe";
const VIBE_WORKERS_OWN_LISTS_PROBE = "parked vibe workers with own lists census probe";

// If this regresses, each `task` child a parent spawns on its thread gets a copy of the parent's whole skill list of its
// own, and a parked one keeps it for as long as it can be revived.
it.skipIf(OWN_PROCESS_PROBE !== undefined)(
	"keeps no copy of its parent's skill list for each parked task child",
	() => runInOwnProcess(import.meta.path, TASK_CHILDREN_PROBE, envAtLoad),
	120_000,
);

it.skipIf(OWN_PROCESS_PROBE !== TASK_CHILDREN_PROBE)(
	TASK_CHILDREN_PROBE,
	async () => {
		const fixture = markedSkills("fixture");
		const parent = await skillParent(() => fixture.skills);
		try {
			const spawnChild = async (id: string) => {
				await parent.spawn(id);
				return id;
			};
			const retention = await parkedChildRetention(fixture, spawnChild, parent.releaseRecordings);
			expect(retention.after.fixture - retention.before.fixture, JSON.stringify(retention)).toBeLessThan(
				TRANSIENT_LISTS,
			);
		} finally {
			parent.close();
		}
	},
	120_000,
);

// Control for the case above: if the census missed the copies parked children keep, both cases would pass.
it.skipIf(OWN_PROCESS_PROBE !== undefined)(
	"counts one skill list for each parked task child given a list of its own",
	() => runInOwnProcess(import.meta.path, TASK_CHILDREN_OWN_LISTS_PROBE, envAtLoad),
	120_000,
);

it.skipIf(OWN_PROCESS_PROBE !== TASK_CHILDREN_OWN_LISTS_PROBE)(
	TASK_CHILDREN_OWN_LISTS_PROBE,
	async () => {
		const fixture = markedSkills("fixture");
		// A new array on each read with one skill of its own: each child keeps a list of its own. A copy of the same
		// skills would not do, since the parked children of one parent share a list of the same elements.
		let lists = 0;
		const parent = await skillParent(() => [...fixture.skills, skillNamed(`own-${++lists}`)]);
		try {
			const spawnChild = async (id: string) => {
				await parent.spawn(id);
				return id;
			};
			const retention = await parkedChildRetention(fixture, spawnChild, parent.releaseRecordings);
			expect(retention.after.fixture - retention.before.fixture, JSON.stringify(retention)).toBeGreaterThan(
				MEASURED_CHILDREN - TRANSIENT_LISTS,
			);
		} finally {
			parent.close();
		}
	},
	120_000,
);

// If this regresses, each vibe worker a parent spawns on its thread gets a copy of the parent's whole skill list of its
// own, and a parked one keeps it for as long as it can be revived.
it.skipIf(OWN_PROCESS_PROBE !== undefined)(
	"keeps no copy of its parent's skill list for each parked vibe worker",
	() => runInOwnProcess(import.meta.path, VIBE_WORKERS_PROBE, envAtLoad),
	120_000,
);

it.skipIf(OWN_PROCESS_PROBE !== VIBE_WORKERS_PROBE)(
	VIBE_WORKERS_PROBE,
	async () => {
		const fixture = markedSkills("fixture");
		const parent = await vibeParent(() => fixture.skills);
		try {
			const retention = await parkedChildRetention(fixture, parent.spawn, parent.releaseRecordings);
			expect(retention.after.fixture - retention.before.fixture, JSON.stringify(retention)).toBeLessThan(
				TRANSIENT_LISTS,
			);
			expect(await parent.tempArtifactDirs()).toEqual({ made: [], registered: [] });
		} finally {
			await parent.close();
		}
	},
	120_000,
);

// Control for the case above: if the census missed the copies parked workers keep, both cases would pass.
it.skipIf(OWN_PROCESS_PROBE !== undefined)(
	"counts one skill list for each parked vibe worker given a list of its own",
	() => runInOwnProcess(import.meta.path, VIBE_WORKERS_OWN_LISTS_PROBE, envAtLoad),
	120_000,
);

it.skipIf(OWN_PROCESS_PROBE !== VIBE_WORKERS_OWN_LISTS_PROBE)(
	VIBE_WORKERS_OWN_LISTS_PROBE,
	async () => {
		const fixture = markedSkills("fixture");
		// A new array on each read with one skill of its own: each worker keeps a list of its own. A copy of the same
		// skills would not do, since the parked children of one parent share a list of the same elements.
		let lists = 0;
		const parent = await vibeParent(() => [...fixture.skills, skillNamed(`own-${++lists}`)]);
		try {
			const retention = await parkedChildRetention(fixture, parent.spawn, parent.releaseRecordings);
			expect(retention.after.fixture - retention.before.fixture, JSON.stringify(retention)).toBeGreaterThan(
				MEASURED_CHILDREN - TRANSIENT_LISTS,
			);
			expect(await parent.tempArtifactDirs()).toEqual({ made: [], registered: [] });
		} finally {
			await parent.close();
		}
	},
	120_000,
);

/** The warm revive states the lifecycle adopted kept-alive subagents with, by subagent id. */
interface ObservedReviveStates {
	states: Map<string, WarmReviveState>;
	/** Ends the recording and keeps no reference to a state. */
	stop(): void;
}

/** Records the warm revive state each kept-alive spawn hands the lifecycle to adopt its subagent with. */
function observeWarmReviveStates(): ObservedReviveStates {
	const lifecycle = AgentLifecycleManager.global();
	const adopt = lifecycle.adopt.bind(lifecycle);
	const states = new Map<string, WarmReviveState>();
	const spy = vi.spyOn(lifecycle, "adopt").mockImplementation((id, opts, expected) => {
		const revive = opts.revive;
		// The warm reviver is called with this state, so the state is the warm revive's.
		if (typeof revive === "object" && revive.reviver === reviveWarmSubagent) {
			states.set(id, revive.state as WarmReviveState);
		}
		adopt(id, opts, expected);
	});
	return {
		states,
		stop: () => {
			spy.mockClear();
			spy.mockRestore();
			states.clear();
		},
	};
}

function reviveStateOf(observed: ObservedReviveStates, id: string): WarmReviveState {
	const state = observed.states.get(id);
	if (!state) throw new Error(`subagent ${id} was adopted with no warm revive state`);
	return state;
}

/** Observes weakly the live inputs `id`'s revive state holds, then ends the recording (outside the test body). */
function weakRefToReviveLiveInputs(observed: ObservedReviveStates, id: string): WeakRef<object> {
	const live = new WeakRef(reviveStateOf(observed, id).live);
	observed.stop();
	return live;
}

/** A model agent the parent session's user authorized: each spawn passes it in a new list (`getSessionAgents()`). */
const SESSION_AGENT: AgentDefinition = {
	name: "mention",
	description: "test",
	systemPrompt: "test",
	source: "bundled",
};

// If this regresses, every kept-alive child of a parent keeps its own copy of the parent's live inputs for as long as
// it stays parked, or a parked child woken for a follow-up answers without the conversation it had.
it("keeps one frozen live-input object for every parked child of one parent that takes the same live inputs, and revives each child from it", async () => {
	const parent = keptAliveParent({ handler: recallingHandler, outputSchema: {} });
	try {
		const observed = observeWarmReviveStates();
		for (const id of SIBLING_IDS) await parent.spawn(id, { inheritedSessionAgents: [SESSION_AGENT] });
		for (const id of SIBLING_IDS) await AgentLifecycleManager.global().park(id);
		parent.release();

		const first = reviveStateOf(observed, SIBLING_IDS[0]);
		expect(reviveStateOf(observed, SIBLING_IDS[1]).live).toBe(first.live);
		// Shared by every child, so a revive that wrote its live inputs in place would throw.
		expect(Object.isFrozen(first.live)).toBe(true);

		for (const id of SIBLING_IDS) {
			const followUp = await runSubagentFollowUpTurn({
				id,
				agent: TASK_AGENT,
				message: "what did you report?",
				storeMaskCwd: workspace.join("home", "work"),
			});
			expect(followUp.exitCode).toBe(0);
			expect(followUp.output).toContain("recalled report done");
		}
	} finally {
		parent.close();
	}
}, 60_000);

// If this regresses, every child of a parent with telemetry keeps its own copy of the parent's live inputs while
// parked; or a revived child reports its spans under another child's identity, or runs on the inputs of another of its
// parent's spawns.
it("keeps one shared live object for children that differ only in the fields made for each agent, with each child's own telemetry beside it", async () => {
	const spanAgents: (string | undefined)[] = [];
	const parentTelemetry: AgentTelemetryConfig = {
		onSpanStart: ({ agent }) => {
			spanAgents.push(agent?.id);
		},
	};
	const skills = [skillNamed("parent-skill")];
	const laterId = "ParkedSiblingLater";
	const parent = keptAliveParent();
	try {
		const observed = observeWarmReviveStates();
		for (const id of SIBLING_IDS) await parent.spawn(id, { parentTelemetry, skills });
		// The parent's inputs change before its next spawn: it loaded another skill.
		await parent.spawn(laterId, { parentTelemetry, skills: [...skills, skillNamed("later-skill")] });
		for (const id of [...SIBLING_IDS, laterId]) await AgentLifecycleManager.global().park(id);
		parent.release();

		const first = reviveStateOf(observed, SIBLING_IDS[0]);
		const second = reviveStateOf(observed, SIBLING_IDS[1]);
		expect(second.live).toBe(first.live);
		expect(first.liveOwn?.telemetry?.agent?.id).toBe(SIBLING_IDS[0]);
		expect(second.liveOwn?.telemetry?.agent?.id).toBe(SIBLING_IDS[1]);
		expect(reviveStateOf(observed, laterId).live).not.toBe(first.live);

		for (const [id, skillNames] of [
			[SIBLING_IDS[0], ["parent-skill"]],
			[SIBLING_IDS[1], ["parent-skill"]],
			[laterId, ["parent-skill", "later-skill"]],
		] as const) {
			spanAgents.length = 0;
			const revived = localSession(await AgentLifecycleManager.global().ensureLive(id));
			expect(namesOf(revived.skills)).toEqual([...skillNames]);
			const followUp = await runSubagentFollowUpTurn({
				id,
				agent: TASK_AGENT,
				message: "anything else?",
				storeMaskCwd: workspace.join("home", "work"),
			});
			expect(followUp.exitCode).toBe(0);
			expect(new Set(spanAgents)).toEqual(new Set([id]));
		}
	} finally {
		parent.close();
	}
}, 90_000);

// If this regresses, the live inputs that a parent's parked children shared stay in memory for the rest of the process
// once the last of those children is released.
it.skipIf(OWN_PROCESS_PROBE !== undefined)(
	"drops the shared live inputs once no parked child uses them",
	async () => {
		await checkReleaseInItsOwnProcess("live", "dropped");
	},
	60_000,
);

it.skipIf(OWN_PROCESS_PROBE !== undefined)(
	"finds the shared live inputs alive while something else still holds them (control)",
	async () => {
		await checkReleaseInItsOwnProcess("live", "held");
	},
	60_000,
);

// Runs only in the process checkReleaseInItsOwnProcess starts. With `held`, the row keeps the live inputs itself and
// must find them alive, so a check that cannot see a reference fails.
it.skipIf(!RELEASE_PROBE?.startsWith("live:"))(
	"parked live probe",
	async () => {
		const parent = keptAliveParent();
		try {
			const observed = observeWarmReviveStates();
			for (const id of SIBLING_IDS) await parent.spawn(id);
			const live = weakRefToReviveLiveInputs(observed, SIBLING_IDS[0]);
			if (RELEASE_PROBE === "live:held") heldByProbe.push(live.deref() ?? {});
			for (const id of SIBLING_IDS) await AgentLifecycleManager.global().park(id);
			parent.release();
			for (const id of SIBLING_IDS) await AgentLifecycleManager.global().release(id);
			await collectFromFreshTurns();
			expect(live.deref() === undefined).toBe(RELEASE_PROBE === "live:dropped");
		} finally {
			parent.close();
		}
	},
	30_000,
);

/** The account pools `task.agentAccountPools` gives the `task` agent when its children spawn. */
const SPAWN_POOLS = { anthropic: ["email:spawn@example.com|org:org-spawn"] };
/** The account pools an operator's settings edit gives the `task` agent once its children are parked. */
const REPLACED_POOLS = { anthropic: ["email:replaced@example.com|org:org-replaced"] };

/** Parent settings whose `task.agentAccountPools` gives the `task` agent {@link SPAWN_POOLS}. */
function spawnPoolSettings(): Readonly<Record<string, unknown>> {
	return { [cfgTaskAgentAccountPools.id]: { [TASK_AGENT.name]: SPAWN_POOLS } };
}

/**
 * Spawns `id` with the account pools that dispatch selects for it from the parent's live settings, as a `task` call
 * does, and observes that object weakly (outside the test body).
 */
async function spawnWithSelectedPools(parent: KeptAliveParent, id: string): Promise<WeakRef<OAuthAccountPools>> {
	const pools = liveAgentAccountPools(parent.settings, TASK_AGENT.name);
	if (!pools) throw new Error(`task.agentAccountPools gives ${TASK_AGENT.name} no account pools`);
	await parent.spawn(id, { oauthAccountPools: pools });
	return new WeakRef(pools);
}

/** Gives the `task` agent {@link REPLACED_POOLS} in the parent's settings, as an operator's settings edit does. */
function replaceAgentPools(parent: KeptAliveParent): void {
	cfgTaskAgentAccountPools.override(parent.settings, { [TASK_AGENT.name]: REPLACED_POOLS });
}

/** The account pools each session build from here on is given, in order. */
function observeBuildPools(): Array<OAuthAccountPools | undefined> {
	const pools: Array<OAuthAccountPools | undefined> = [];
	const create = sdkModule.createAgentSession;
	vi.spyOn(sdkModule, "createAgentSession").mockImplementation(options => {
		pools.push(options?.oauthAccountPools);
		return create(options);
	});
	return pools;
}

// If this regresses, a parked child keeps the account pools its spawn was given for as long as it stays parked, or a
// revived child authenticates with accounts the operator has since taken out of `task.agentAccountPools`.
it("keeps no spawn-time account pools in a parked child's live inputs, and revives it on the pools the settings give now", async () => {
	const parent = keptAliveParent({ settings: spawnPoolSettings() });
	try {
		const observed = observeWarmReviveStates();
		await spawnWithSelectedPools(parent, AGENT_ID);
		await AgentLifecycleManager.global().park(AGENT_ID);
		parent.release();
		replaceAgentPools(parent);
		const buildPools = observeBuildPools();
		await AgentLifecycleManager.global().ensureLive(AGENT_ID);
		expect({
			parkedPools: Object.hasOwn(reviveStateOf(observed, AGENT_ID).live, "oauthAccountPools"),
			revivedPools: buildPools.at(-1),
		}).toEqual({ parkedPools: false, revivedPools: REPLACED_POOLS });
	} finally {
		parent.close();
	}
}, 30_000);

// If this regresses, every parked child keeps the account pools its spawn was given for as long as it stays parked,
// also once the operator replaced them in `task.agentAccountPools` and nothing else uses them.
it.skipIf(OWN_PROCESS_PROBE !== undefined)(
	"lets a parked child's spawn-time account pools go once the settings replace them",
	async () => {
		await checkReleaseInItsOwnProcess("pools", "dropped");
	},
	60_000,
);

it.skipIf(OWN_PROCESS_PROBE !== undefined)(
	"finds replaced spawn-time account pools alive while something else still holds them (control)",
	async () => {
		await checkReleaseInItsOwnProcess("pools", "held");
	},
	60_000,
);

// Runs only in the process checkReleaseInItsOwnProcess starts. With `held`, the row keeps the spawn-time pools itself
// and must find them alive, so a check that cannot see a reference fails.
it.skipIf(!RELEASE_PROBE?.startsWith("pools:"))(
	"parked pools probe",
	async () => {
		const parent = keptAliveParent({ settings: spawnPoolSettings() });
		try {
			const pools = await spawnWithSelectedPools(parent, AGENT_ID);
			if (RELEASE_PROBE === "pools:held") heldByProbe.push(pools.deref() ?? {});
			await AgentLifecycleManager.global().park(AGENT_ID);
			replaceAgentPools(parent);
			parent.release();
			await collectFromFreshTurns();
			expect(pools.deref() === undefined).toBe(RELEASE_PROBE === "pools:dropped");
			// Still adopted after collection: the release did not come from dropping the reviver.
			expect(AgentLifecycleManager.global().has(AGENT_ID)).toBe(true);
		} finally {
			parent.close();
		}
	},
	30_000,
);
