/**
 * A configuration sync turns `grep.enabled` on under a parked-to-be subagent whose prompt is bound: the session holds
 * the change, and as it parks it stores the prompt that goes out with the change (one that lists `grep`) for a cold
 * revive. A later sync sets the change back before the revive. The revive sends the stored prompt as its fixed prompt
 * and declares the tools its settings give, which no longer include `grep`, so its prompt tells the model of a tool
 * it can never call, on every request it makes. A session that made no model call after the change and stored the
 * prompt it last sent lists only what it declares. The same holds for a synced change to the task
 * agents (`task.disabledAgents` disabling `scout`): set back, the revived prompt still tells the model `scout` cannot
 * be spawned although its settings allow it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { PersistedSessionInit } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { __saveDirsForTests, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage, RELOAD_CALLS, reloadOverlay } from "../helpers/agent-session-setup";
import {
	answer,
	gatewayModelsYml,
	type MessagesRequest,
	mockGatewayFetch,
	textOf,
	toolCallAnswer,
} from "../helpers/anthropic-gateway";
import { localSession } from "../helpers/local-session";
import { restoreEnvValue } from "../helpers/settings-test-state";

const MINUTE_MS = 60_000;
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
const AGENT_ID = "HeldGateWorker";

/** One-hour cache entries without warming, background jobs on, and subagents that stay until parked. */
const INITIAL = [
	"providers:\n  cacheRetention: long\n  cacheWarming: off",
	"modelRoles:\n  default: anthropic/claude-opus-5-5",
	"async:\n  enabled: true",
	"marketplace:\n  autoUpdate: off",
	"compaction:\n  enabled: false",
	"retry:\n  enabled: false",
	"todo:\n  enabled: false",
	"advisor:\n  enabled: false",
	"task:\n  enableLsp: false\n  agentIdleTtlMs: 0",
	"",
].join("\n");

/** {@link INITIAL} with `grep` gated off: where the subagent starts, and what the second sync sets back. */
const GREP_OFF = `${INITIAL}grep:\n  enabled: false\n`;

/**
 * {@link INITIAL} with one more level of task recursion, so the subagent itself gets the `task` tool and its spawn
 * roster (the default depth of 1 gives a subagent no `task` tool at all).
 */
const SPAWNING = INITIAL.replace("agentIdleTtlMs: 0", "agentIdleTtlMs: 0\n  maxRecursionDepth: 2");

/** {@link SPAWNING} with the `scout` agent disabled by a synced task setting. */
const SCOUT_OFF = SPAWNING.replace("agentIdleTtlMs: 0", "agentIdleTtlMs: 0\n  disabledAgents: [scout]");

/** The real clock, read before the test moves it. */
const realNow = Date.now.bind(Date);

function setClock(offsetMs: number): void {
	vi.spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
}

/** The tool names the prompt's tool inventory lists. */
function inventory(request: Pick<MessagesRequest, "system"> | undefined): string[] {
	const lines = textOf(request?.system).split("\n");
	const start = lines.indexOf("# Tool Inventory");
	if (start === -1) throw new Error("Expected the prompt's tool inventory");
	return (lines[start + 1] ?? "")
		.split(",")
		.map(name => name.trim())
		.filter(Boolean);
}

function declared(request: MessagesRequest | undefined): string[] {
	return (request?.tools ?? []).map(tool => tool.name);
}

/** The agents a `task` tool description lists as spawnable, sorted. */
function taskRoster(description: string | undefined): string[] {
	if (description === undefined) throw new Error("Expected a task tool description");
	const lines = description.split("\n");
	const start = lines.indexOf("# Available Agents");
	if (start === -1) throw new Error("Expected the task tool's agent roster");
	return lines
		.slice(start + 1)
		.flatMap(line => /^- `([^`]+)`/.exec(line)?.[1] ?? [])
		.sort();
}

describe("a cold revive after a held change is set back", () => {
	let savedEnv: Record<string, string | undefined> = {};
	let root: string;
	let restoreDirs: () => void;
	const cleanups: (() => Promise<void> | void)[] = [];

	beforeEach(async () => {
		savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
		restoreDirs = __saveDirsForTests();
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-revive-set-back-"));
		const home = path.join(root, "home");
		await fs.mkdir(path.join(home, "work"), { recursive: true });
		restoreEnvValue("HOME", home);
		vi.spyOn(os, "homedir").mockReturnValue(home);
		setAgentDir(path.join(home, ".omp", "agent"));
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		await Bun.write(path.join(root, "models.yml"), gatewayModelsYml());
		await Bun.write(path.join(root, "overlay.yml"), INITIAL);
	});

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		await AgentLifecycleManager.global().dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		vi.restoreAllMocks();
		for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
		restoreDirs();
		AgentStorage.close();
		closeModelCache();
		await removeWithRetries(root);
	});

	async function loadSettings(): Promise<{ cwd: string; overlay: string; settings: Settings }> {
		const cwd = path.join(root, "home", "work");
		const overlay = path.join(root, "overlay.yml");
		const settings = await Settings.loadIsolated({
			cwd,
			agentDir: path.join(root, "home", ".omp", "agent"),
			configFiles: [overlay],
		});
		return { cwd, overlay, settings };
	}

	/**
	 * Starts a subagent under `start`, lets a sync write `changed` while it waits on a bound prompt, parks it, sets the
	 * change back, and revives it cold at +7 min. Returns the subagent's first request and the revived one's.
	 */
	async function parkSetBackRevive(
		start: string,
		changed: string,
		tools: string[],
	): Promise<{
		first: MessagesRequest | undefined;
		parked: PersistedSessionInit;
		/** The `task` description the subagent declares while it holds the change, and the one its settings give. */
		heldTask: { declared: string | undefined; settingsGive: string | undefined };
		woken: MessagesRequest;
	}> {
		const { cwd, overlay, settings } = await loadSettings();
		await Bun.write(overlay, start);
		await settings.reloadFromDisk();
		let requested = Promise.withResolvers<void>();
		const gateway = mockGatewayFetch(turn => {
			requested.resolve();
			if (turn === 1) {
				return toolCallAnswer(turn, "yield", { type: "result", data: "done" }, { cacheWriteTokens: 100 });
			}
			return answer(turn, { cacheWriteTokens: 100 });
		});
		cleanups.push(() => gateway.restore());
		const authStorage = createInMemoryAuthStorage();
		cleanups.push(() => authStorage.close());
		const modelRegistry = new ModelRegistry(authStorage, path.join(root, "models.yml"));
		setClock(0);
		const result = await runSubprocess({
			cwd,
			artifactsDir: path.join(root, "artifacts"),
			agent: {
				name: "task",
				description: "test",
				systemPrompt: "test",
				source: "bundled",
				tools,
				spawns: ["scout", "reviewer"],
			},
			task: "report done",
			outputSchema: { type: "string" },
			index: 0,
			id: AGENT_ID,
			modelOverride: "anthropic/claude-opus-5-5",
			authStorage,
			modelRegistry,
			settings,
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
		});
		expect(result.exitCode).toBe(0);
		// Structured output makes the scripted `yield` a supported terminal tool, not an unknown-tool retry.
		expect(gateway.requests).toHaveLength(1);
		// The sync changes the setting while the subagent waits with a bound prompt; it parks holding the change.
		setClock(MINUTE_MS);
		const subagent = localSession(AgentRegistry.global().get(AGENT_ID)?.session);
		await reloadOverlay({ session: subagent, settings, overlay }, changed, RELOAD_CALLS);
		const held = subagent.withheldPromptBuildState;
		const sessionFile = subagent.sessionManager.getSessionFile();
		if (!held || !sessionFile) throw new Error("Expected a held prompt build in a persisted session");
		// The held change sends nothing before the park.
		expect(gateway.requests).toHaveLength(1);
		// While the change is held the `task` tool declares what the bound request sent; its settings give the change.
		const heldTask = {
			declared: subagent.getToolByName("task")?.description,
			settingsGive: subagent.getAllToolInfos().find(tool => tool.name === "task")?.description,
		};
		await AgentLifecycleManager.global().park(AGENT_ID);
		const stored = await SessionManager.peekSessionInit(sessionFile);
		if (!stored?.init) throw new Error("Expected the parked session's revival contract");
		expect(stored.init.systemPrompt).toEqual(held.systemPrompt);
		// A later sync sets the change back before anything revives the subagent.
		await Bun.write(overlay, start);
		await settings.reloadFromDisk();

		setClock(7 * MINUTE_MS);
		const owner = {
			sessionManager: {
				getCwd: () => cwd,
				getArtifactManager: () => undefined,
				getSessionId: () => "root-session",
			},
			effectiveExtensionRoots: { explicit: [], mode: "merge", configured: [], configuredLevel: "user" },
		} as unknown as AgentSession;
		const ref = AgentRegistry.global().get(AGENT_ID);
		if (!ref) throw new Error(`${AGENT_ID} is not registered`);
		const reviver = await createPersistedSubagentReviverFactory({
			session: owner,
			authStorage,
			modelRegistry,
			settings,
			enableLsp: false,
		})(ref);
		if (typeof reviver !== "function") throw new Error("Expected a persisted reviver");
		const revived = localSession(await reviver(ref));
		cleanups.push(() => revived.dispose());
		const before = gateway.requests.length;
		requested = Promise.withResolvers<void>();
		await revived.deliverIrcMessage({ id: "irc-wake", from: "Main", to: AGENT_ID, body: "one more", ts: before });
		await requested.promise;
		await revived.agent.waitForIdle();

		const [first] = gateway.requests;
		const woken = gateway.requests[before];
		if (!woken) throw new Error("Expected the revived subagent's request");
		return { first, parked: stored.init, heldTask, woken };
	}

	it("revives a parked subagent on a prompt that lists only the tools it declares", async () => {
		const { first, parked, woken } = await parkSetBackRevive(GREP_OFF, INITIAL, ["read", "grep"]);
		// Preconditions: the subagent started without `grep`, and the revived one, under the gate set back, declares no
		// `grep`.
		expect(declared(first)).not.toContain("grep");
		expect(inventory(first)).not.toContain("grep");
		expect(inventory({ system: parked.systemPrompt })).toContain("grep");
		expect(parked.heldChangeBase?.settings).toContainEqual({ id: "grep.enabled", value: false });
		expect(inventory({ system: parked.heldChangeBase?.systemPrompt })).not.toContain("grep");
		expect(declared(woken)).not.toContain("grep");

		expect(inventory(woken).filter(name => !declared(woken).includes(name))).toEqual([]);
	}, 60_000);

	it("revives a parked subagent on the prompt its settings give once a held task.disabledAgents change is set back", async () => {
		const { first, heldTask, woken } = await parkSetBackRevive(SPAWNING, SCOUT_OFF, ["read", "grep", "task"]);
		const firstLines = textOf(first?.system).split("\n");
		const firstTask = first?.tools?.find(tool => tool.name === "task")?.description;
		const wokenTask = woken.tools?.find(tool => tool.name === "task")?.description;
		// Preconditions: the subagent started with `scout` spawnable beside the `reviewer` control its spawn list also
		// names. The synced change disables `scout`: its settings give `reviewer` alone, while the held tool still
		// declares what the bound request sent. The revived one declares the tools it started with, `scout` again.
		expect(taskRoster(firstTask)).toEqual(["reviewer", "scout"]);
		expect(taskRoster(heldTask.settingsGive)).toEqual(["reviewer"]);
		expect(taskRoster(heldTask.declared)).toEqual(["reviewer", "scout"]);
		expect(taskRoster(wokenTask)).toEqual(["reviewer", "scout"]);
		expect(declared(woken)).toEqual(declared(first));

		// The settings are those it started under again, so its prompt is the one it started on.
		expect(
			textOf(woken.system)
				.split("\n")
				.filter(line => !firstLines.includes(line)),
		).toEqual([]);
	}, 60_000);
});
