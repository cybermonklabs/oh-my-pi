/**
 * Every open of a session whose newest compaction carries a resume record reads the whole session: `omp --resume`
 * (`SessionManager.open`), `/resume` (`AgentSession.switchSession`) and a parked subagent's revive
 * (`reopenParkedSubagent`), and every history admission after them (`SessionManager.admitHistory`, from the SDK's
 * session build, its extension runner and a switch) meets the whole session. If this regresses, such an open holds the
 * session from the compaction's cut on, and a reader that needs an entry before the cut throws
 * SessionHistoryNotLoadedError: the interactive start of the session fails in its to-do HUD sync. The switch that
 * keeps the tests of reads from a cut running (`PI_SESSION_READ_FROM_CUT`) is ignored outside a test runtime.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "bun:test";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { handleRpcSessionChange } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	TODO_HUD_STATE_CUSTOM_TYPE,
	USER_TODO_EDIT_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { reopenParkedSubagent } from "@oh-my-pi/pi-coding-agent/task/subagent-revive";
import { createTodoHudStateData } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { EVAL_STATE_CONTEXT_TYPE, isEvalStateContext } from "@oh-my-pi/pi-coding-agent/eval/state";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import type { TodoPhase } from "@oh-my-pi/pi-tui/tools/todo";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistant, recordsWithOffsets, user } from "./resume-tail-fixture";

const KiB = 1024;
const MiB = 1024 * KiB;
/** An open list, dismissed from the HUD before the cut. */
const PHASES: TodoPhase[] = [
	{ name: "Implementation", tasks: [{ content: "Dismissed fixture task", status: "pending" }] },
];

let tempDir: TempDir;
let authStorage: AuthStorage;

beforeAll(async () => {
	await initTheme();
	resetSettingsForTest();
	tempDir = TempDir.createSync("@omp-resume-whole-open-");
	await Settings.init({ inMemory: true, cwd: tempDir.path() });
	authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
});

beforeEach(() => {
	// The production default; only the tests of the logic that reads from a cut turn it on (readFromCutInThisCase).
	// Undefined on a build without the switch, where every open may read from a cut.
	expect(SessionManager.readFromCut ?? false).toBe(false);
});

afterEach(() => {
	AgentRegistry.resetGlobalForTests();
	VibeSessionRegistry.resetGlobalForTests();
});

afterAll(() => {
	authStorage?.close();
	tempDir?.removeSync();
	resetSettingsForTest();
});

/**
 * A session of about 1.25 MiB whose to-do list and its `dismissed` HUD choice lie before its newest compaction's cut:
 * those, request and reply pairs of about 3.9 KB each, then a compaction that keeps the last 100 KiB, written with
 * its resume record. With `evalCall`, an `eval` call and its result follow the compaction. Returns the file and the
 * number of entries it holds.
 */
async function longSession(dir: string, options?: { evalCall?: boolean }): Promise<{ file: string; entries: number }> {
	const manager = SessionManager.create(dir, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
	// No model record: a switch keeps the live model, which a test home holds no credentials for restoring.
	await manager.ensureOnDisk();
	const file = manager.getSessionFile()!;
	manager.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, { phases: PHASES });
	manager.appendCustomEntry(
		TODO_HUD_STATE_CUSTOM_TYPE,
		createTodoHudStateData(manager.getBranch(), PHASES, "dismissed"),
	);
	const stat = new FileSessionStorage();
	const size = () => stat.statSync(file).size;
	const offsets: { id: string; at: number }[] = [];
	for (let n = 0; size() < 1.25 * MiB; n++) {
		const at = size();
		const text = `pad${n} `.repeat(500);
		offsets.push({ id: manager.appendMessage(n % 2 === 0 ? user(text) : assistant(text, "anthropic")), at });
	}
	const kept = offsets.findLast(entry => entry.at <= size() - 100 * KiB) ?? offsets[0]!;
	manager.appendCompaction("summary of the padding", undefined, kept.id, 1000);
	if (options?.evalCall) {
		manager.appendMessage({
			...assistant("", "anthropic"),
			content: [{ type: "toolCall", id: "call-eval", name: "eval", arguments: { code: "1 + 1" } }],
			stopReason: "toolUse",
		});
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "call-eval",
			toolName: "eval",
			content: [{ type: "text", text: "2" }],
			isError: false,
			timestamp: Date.now(),
		});
	}
	const entries = manager.getEntries().length;
	await manager.close();
	// The newest compaction carries its resume record, from which an open could read the session from the cut on.
	const records = await recordsWithOffsets(file);
	const compaction = records.findLast(record => record.entry.type === "compaction");
	expect(compaction?.line).toContain('"resume":{');
	expect(compaction!.offset).toBeGreaterThan(size() / 2);
	return { file, entries };
}

/** An interactive mode on an agent session over `manager`; with `evalToolSession`, the session reports eval state. */
function openMode(
	manager: SessionManager,
	evalToolSession?: ToolSession,
): { session: AgentSession; mode: InteractiveMode } {
	const modelRegistry = new ModelRegistry(authStorage);
	const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
	const session = new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
		sessionManager: manager,
		settings: Settings.isolated(),
		modelRegistry,
		...(evalToolSession && { evalToolSession }),
	});
	return { session, mode: new InteractiveMode(session, "test") };
}

it("opens a session whose newest compaction carries a resume record whole, and the interactive start comes up on it", async () => {
	const dir = tempDir.join("open");
	const { file, entries } = await longSession(dir);
	const partialLoads = SessionManager.transcriptLoads.partial;
	const manager = await SessionManager.open(file, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
	expect(manager.isHistoryLoaded()).toBe(true);
	expect(SessionManager.transcriptLoads.partial).toBe(partialLoads);
	expect(manager.getEntries()).toHaveLength(entries);
	const { session, mode } = openMode(manager);
	try {
		await mode.init();
		expect(mode.todoPhases).toEqual(PHASES);
		// The `dismissed` choice before the compaction holds: the mode holds the list and hides it.
		expect(Bun.stripANSI(mode.todoContainer.render(120).join("\n"))).not.toContain("Dismissed fixture task");
	} finally {
		mode.stop();
		await session.dispose();
	}
}, 60_000);

it("switches to a session whose newest compaction carries a resume record whole (/resume)", async () => {
	const dir = tempDir.join("switch");
	const { file, entries } = await longSession(dir);
	const manager = SessionManager.create(dir, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
	const { session } = openMode(manager);
	const partialLoads = SessionManager.transcriptLoads.partial;
	// The switch restores the model the session's replies name; no request ever reaches the provider.
	const key = process.env.ANTHROPIC_API_KEY;
	process.env.ANTHROPIC_API_KEY = "test-key";
	try {
		await session.switchSession(file);
		expect(session.sessionManager.getSessionFile()).toBe(file);
		expect(session.sessionManager.isHistoryLoaded()).toBe(true);
		expect(SessionManager.transcriptLoads.partial).toBe(partialLoads);
		// Every stored entry, the to-do edit before the cut among them; the switch appends its own after them.
		const held = session.sessionManager.getEntries();
		expect(held.length).toBeGreaterThanOrEqual(entries);
		expect(held.some(entry => entry.type === "custom" && entry.customType === USER_TODO_EDIT_CUSTOM_TYPE)).toBe(true);
	} finally {
		if (key === undefined) delete process.env.ANTHROPIC_API_KEY;
		else process.env.ANTHROPIC_API_KEY = key;
		await session.dispose();
	}
}, 60_000);

it("reopens a parked subagent's transcript whose newest compaction carries a resume record whole (revive)", async () => {
	const dir = tempDir.join("revive");
	const { file, entries } = await longSession(dir);
	const partialLoads = SessionManager.transcriptLoads.partial;
	const reopened = await reopenParkedSubagent("Parked", file, new FileSessionStorage());
	try {
		expect(reopened.isHistoryLoaded()).toBe(true);
		expect(SessionManager.transcriptLoads.partial).toBe(partialLoads);
		expect(reopened.getEntries()).toHaveLength(entries);
	} finally {
		await reopened.close();
	}
}, 60_000);

type Admission = { site: string; line: number; loaded: boolean };

/**
 * Each `admitHistory` call on `manager`, under the operation `phase()` names when it was made: the calling function
 * and its file (`site`), the line, and whether the manager held the whole session.
 */
function recordAdmissions(manager: SessionManager, phase: () => string): Map<string, Admission[]> {
	const byPhase = new Map<string, Admission[]>();
	const admit = manager.admitHistory.bind(manager);
	manager.admitHistory = () => {
		const frame = new Error().stack?.split("\n")[2] ?? "";
		const at = /at (?:async )?(\S+) \(.*\/src\/([^:]+\.ts):(\d+):\d+\)/.exec(frame);
		const calls = byPhase.get(phase()) ?? [];
		calls.push({
			site: at ? `${at[2]} ${at[1]}` : frame.trim(),
			line: at ? Number(at[3]) : 0,
			loaded: manager.isHistoryLoaded(),
		});
		byPhase.set(phase(), calls);
		return admit();
	};
	return byPhase;
}

it("meets the whole session at every history admission: the SDK's session build, its extension runner and a switch", async () => {
	const dir = tempDir.join("admissions");
	const { file } = await longSession(dir);
	const target = await longSession(tempDir.join("admissions-target"));
	const loads = { ...SessionManager.transcriptLoads };
	const manager = await SessionManager.open(file, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
	let phase = "build";
	const admissions = recordAdmissions(manager, () => phase);
	// The SDK build and the switch restore the model the session's replies name; no request ever reaches the provider.
	const key = process.env.ANTHROPIC_API_KEY;
	process.env.ANTHROPIC_API_KEY = "test-key";
	const { session } = await createAgentSession({
		cwd: dir,
		agentDir: dir,
		authStorage,
		modelRegistry: new ModelRegistry(authStorage),
		settings: Settings.isolated(),
		sessionManager: manager,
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
	});
	try {
		phase = "session_start";
		await session.extensionRunner?.emit({ type: "session_start" });
		phase = "resources_discover";
		await session.extensionRunner?.emitResourcesDiscover(dir, "startup");
		phase = "switch";
		await session.switchSession(target.file);
		phase = "dispose";
	} finally {
		if (key === undefined) delete process.env.ANTHROPIC_API_KEY;
		else process.env.ANTHROPIC_API_KEY = key;
		await session.dispose();
	}
	// Every admission, by operation: removing any one of the five leaves its operation's list short. The command
	// line's admission (main.ts) runs only in the CLI, and the runner's startup fallback (#admitStartup) only on a
	// manager that holds the session from a cut on.
	const sites = Object.fromEntries([...admissions].map(([name, calls]) => [name, calls.map(call => call.site)]));
	expect(sites).toEqual({
		build: ["sdk.ts createAgentSessionScoped", "sdk.ts createAgentSessionScoped"],
		session_start: ["extensibility/extensions/runner.ts #emitTo"],
		resources_discover: ["extensibility/extensions/runner.ts emitResourcesDiscover"],
		switch: ["session/agent-session.ts switchSession"],
	});
	// Each call site admits once per operation, so two calls in one function are two lines.
	for (const calls of admissions.values()) {
		expect(new Set(calls.map(call => `${call.site}:${call.line}`)).size).toBe(calls.length);
	}
	expect([...admissions.values()].flat().filter(call => !call.loaded)).toEqual([]);
	// No open read from a cut, and no admission had to read the entries before one.
	expect(SessionManager.transcriptLoads.partial).toBe(loads.partial);
	expect(SessionManager.transcriptLoads.history).toBe(loads.history);
}, 60_000);

// The RPC `switch_session` (handleRpcSessionChange) runs this switch. A context rebuilt from a history that ran `eval`
// ends in an eval state snapshot, which the switch saves under the leaf after looking for one among the leaf's
// children: on a session held from the cut on, that look threw "Cannot read entry children" when no extension had
// loaded the whole session.
it("switches whole to a session whose history ran eval, and saves its eval state snapshot (RPC switch_session)", async () => {
	const dir = tempDir.join("switch-eval");
	const { file } = await longSession(dir, { evalCall: true });
	const manager = SessionManager.create(dir, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
	const { session } = openMode(manager, {
		cwd: dir,
		getEvalSessionId: () => "resume-whole-open-eval",
	} as unknown as ToolSession);
	const key = process.env.ANTHROPIC_API_KEY;
	process.env.ANTHROPIC_API_KEY = "test-key";
	try {
		expect(await handleRpcSessionChange(session, { type: "switch_session", sessionPath: file })).toEqual({
			type: "switch_session",
			data: { cancelled: false },
		});
		expect(session.sessionManager.isHistoryLoaded()).toBe(true);
		expect(isEvalStateContext(session.agent.state.messages.at(-1))).toBe(true);
		// The fixture holds no snapshot: the one on the branch is the one the switch saved.
		const saved = session.sessionManager
			.getBranch()
			.filter(entry => entry.type === "custom_message" && entry.customType === EVAL_STATE_CONTEXT_TYPE);
		expect(saved).toHaveLength(1);
	} finally {
		if (key === undefined) delete process.env.ANTHROPIC_API_KEY;
		else process.env.ANTHROPIC_API_KEY = key;
		await session.dispose();
	}
}, 60_000);

/** Opens `file` in a child process started with `PI_SESSION_READ_FROM_CUT=1`, as a test child or as production. */
async function openInChild(file: string, testChild: boolean): Promise<{ exitCode: number; report: unknown }> {
	const child = fileURLToPath(new URL("../fixtures/read-from-cut-child.ts", import.meta.url));
	const proc = Bun.spawn([process.execPath, child, file], {
		env: {
			...process.env,
			HOME: tempDir.join("child-home"),
			PI_CODING_AGENT_DIR: tempDir.join("child-agent"),
			PI_SESSION_READ_FROM_CUT: "1",
			// The child is no test entrypoint, so without the marker it runs as production.
			PI_TEST_RUNTIME: testChild ? "1" : undefined,
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [output, errors, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	const line = output.split("\n").find(entry => entry.startsWith("OPEN "));
	return { exitCode, report: line ? JSON.parse(line.slice("OPEN ".length)) : errors };
}

it("reads from a cut on PI_SESSION_READ_FROM_CUT=1 only in a test runtime", async () => {
	const testChild = await longSession(tempDir.join("env-test-child"));
	const production = await longSession(tempDir.join("env-production"));
	// A test child honours the variable: its open reads from the cut, which shows the child can see such an open.
	expect(await openInChild(testChild.file, true)).toEqual({
		exitCode: 0,
		report: { testRuntime: true, readFromCut: true, whole: false, partialLoads: 1 },
	});
	// A process with no test marker ignores it and reads the whole session.
	expect(await openInChild(production.file, false)).toEqual({
		exitCode: 0,
		report: { testRuntime: false, readFromCut: false, whole: true, partialLoads: 0 },
	});
}, 60_000);
