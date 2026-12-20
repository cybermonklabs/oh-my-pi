/**
 * Interactive startup on a session `SessionManager.open` read from its newest compaction's cut on (`omp --resume` of a
 * long session) stays partial and restores what a full open restores: the to-do list, its HUD choice and the Vibe
 * workers recorded before the cut come from the core reducers' stored states, and no entry before the cut is read.
 * The link browser, a user action that lists the whole branch, reads those entries then.
 */
import { afterAll, afterEach, beforeAll, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	TODO_HUD_STATE_CUSTOM_TYPE,
	USER_TODO_EDIT_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import {
	createTodoHudStateData,
	getLatestTodoPhasesFromEntries,
	getTodoHudVisibility,
} from "@oh-my-pi/pi-coding-agent/tools/todo";
import { VIBE_TOOL_NAMES } from "@oh-my-pi/pi-coding-agent/tools/vibe";
import { VIBE_LIFECYCLE_CUSTOM_TYPE, VIBE_LIFECYCLE_VERSION } from "@oh-my-pi/pi-coding-agent/vibe/lifecycle";
import { readVibeLifecycle } from "@oh-my-pi/pi-coding-agent/vibe/lifecycle-records";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { setExtensionLinks } from "@oh-my-pi/pi-tui/render/extension-links";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistant, KiB, MiB, openFullReference, user } from "./session/resume-tail-fixture";

const PHASES = [{ name: "Implementation", tasks: [{ content: "Dismissed fixture task", status: "pending" as const }] }];
/** A worker the session spawned and ran a turn of: startup restores it parked. */
const PARKED = "VibeParked";
/** A worker the session spawned, ran a turn of, then killed: startup registers it aborted. */
const KILLED = "VibeKilled";

let tempDir: TempDir;
let authStorage: AuthStorage;

beforeAll(async () => {
	await initTheme();
	resetSettingsForTest();
	tempDir = TempDir.createSync("@omp-partial-startup-");
	await Settings.init({ inMemory: true, cwd: tempDir.path() });
	authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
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

/** A lifecycle record of the main agent's worker `id`, spawned in the session `manager` writes. */
function vibeRecord(manager: SessionManager, id: string, fields: object): object {
	return {
		version: VIBE_LIFECYCLE_VERSION,
		id,
		ownerId: MAIN_AGENT_ID,
		parentSessionId: manager.getSessionId(),
		...fields,
	};
}

/** The spawn and first settled turn of worker `id`, and beside `file` the transcript a restore accepts for it. */
async function spawnVibeWorker(manager: SessionManager, file: string, id: string): Promise<void> {
	manager.appendCustomEntry(
		VIBE_LIFECYCLE_CUSTOM_TYPE,
		vibeRecord(manager, id, {
			action: "spawn",
			cli: "good",
			agent: "task",
			childSessionFile: `${id}.jsonl`,
			createdAt: 1,
		}),
	);
	manager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, vibeRecord(manager, id, { action: "turn-settled", turn: 1 }));
	const childFile = path.join(file.slice(0, -".jsonl".length), `${id}.jsonl`);
	await fs.mkdir(path.dirname(childFile), { recursive: true });
	const timestamp = "2026-11-02T00:00:00.000Z";
	await Bun.write(
		childFile,
		[
			{ type: "session", version: 3, id, timestamp, cwd: path.dirname(file) },
			{ type: "session_init", id: "i1", parentId: null, timestamp, systemPrompt: "", task: "work", tools: [] },
		]
			.map(record => `${JSON.stringify(record)}\n`)
			.join(""),
	);
}

/**
 * A session of about 1.25 MiB whose to-do list and its HUD choice (`dismissed`), with `vibe` the records of
 * {@link PARKED} and {@link KILLED}, with `crowd` those of 200 stopped workers and 5 running ones, with `inVibe` the
 * switch into Vibe mode, and with `link` a reply drawing a `demo:` link, lie before its newest compaction's cut:
 * those, request and reply pairs of about 3.9 KB each, then a compaction that keeps the last 100 KB.
 */
async function longSession(
	dir: string,
	{ vibe = false, crowd = false, inVibe = false, link = false } = {},
): Promise<string> {
	const manager = SessionManager.create(dir, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
	manager.appendModelChange("anthropic/claude-sonnet-4-5");
	await manager.ensureOnDisk();
	const file = manager.getSessionFile()!;
	if (link) manager.appendMessage(assistant("See [the docs](demo:page) before the cut.", "anthropic"));
	manager.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, { phases: PHASES });
	manager.appendCustomEntry(
		TODO_HUD_STATE_CUSTOM_TYPE,
		createTodoHudStateData(manager.getBranch(), PHASES, "dismissed"),
	);
	if (inVibe) manager.appendModeChange("vibe", { previousTools: [] });
	if (vibe) {
		await spawnVibeWorker(manager, file, PARKED);
		await spawnVibeWorker(manager, file, KILLED);
		manager.appendCustomEntry(
			VIBE_LIFECYCLE_CUSTOM_TYPE,
			vibeRecord(manager, KILLED, { action: "tombstone", reason: "explicit-kill" }),
		);
	}
	if (crowd) {
		for (let n = 0; n < 200; n++) {
			await spawnVibeWorker(manager, file, `Stopped${n}`);
			const reason = n % 2 === 0 ? "mode-exit" : "explicit-kill";
			manager.appendCustomEntry(
				VIBE_LIFECYCLE_CUSTOM_TYPE,
				vibeRecord(manager, `Stopped${n}`, { action: "tombstone", reason }),
			);
		}
		for (let n = 0; n < 5; n++) await spawnVibeWorker(manager, file, `Live${n}`);
	}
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
	await manager.close();
	return file;
}

function stubTool(name: string): AgentTool {
	return {
		name,
		label: name,
		description: `${name} tool`,
		parameters: type({ value: "string" }),
		strict: true,
		async execute() {
			return { content: [{ type: "text", text: `${name} executed` }] };
		},
	};
}

/** An interactive mode on an agent session over `manager`, which can enter Vibe mode. */
function openMode(manager: SessionManager): { session: AgentSession; mode: InteractiveMode } {
	const modelRegistry = new ModelRegistry(authStorage);
	const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
	const session = new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
		sessionManager: manager,
		settings: Settings.isolated(),
		modelRegistry,
		toolRegistry: new Map([["read", stubTool("read")]]),
		builtInToolNames: ["read"],
		createVibeTools: () => VIBE_TOOL_NAMES.map(stubTool),
	});
	return { session, mode: new InteractiveMode(session, "test") };
}

/** The to-do list, HUD choice and Vibe workers of a full open of `file`: every entry read whole, no record admitted. */
async function fullOpen(file: string, dir: string) {
	const manager = await openFullReference(file, dir, await Bun.file(file).bytes());
	try {
		const branch = manager.getBranch();
		const phases = getLatestTodoPhasesFromEntries(branch);
		const scope = { ownerId: MAIN_AGENT_ID, parentSessionId: manager.getSessionId() };
		return { phases, hud: getTodoHudVisibility(branch, phases), vibe: await readVibeLifecycle(manager, scope) };
	} finally {
		await manager.close();
	}
}

for (const vibe of [false, true]) {
	it(`starts partially on a long session ${vibe ? "with" : "without"} Vibe records, restoring what a full open restores`, async () => {
		const dir = tempDir.join(vibe ? "vibe-sessions" : "sessions");
		const file = await longSession(dir, { vibe });
		const full = await fullOpen(file, dir);
		expect(full.phases).toEqual(PHASES);
		expect(full.hud).toBe("dismissed");
		expect(full.vibe.candidates.map(candidate => candidate.spawn.id)).toEqual(vibe ? [PARKED] : []);
		expect(full.vibe.terminal.map(worker => worker.id)).toEqual(vibe ? [KILLED] : []);
		const manager = await SessionManager.open(file, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
		expect(manager.isHistoryLoaded()).toBe(false);
		const { session, mode } = openMode(manager);
		const historyLoads = SessionManager.transcriptLoads.history;
		const historyFallbacks = { ...SessionManager.historyFallbacks };
		try {
			await mode.init();
			const scope = { ownerId: MAIN_AGENT_ID, parentSessionId: manager.getSessionId() };
			expect(await readVibeLifecycle(manager, scope)).toEqual(full.vibe);
			expect(manager.isHistoryLoaded()).toBe(false);
			expect(SessionManager.transcriptLoads.history).toBe(historyLoads);
			expect(SessionManager.historyFallbacks).toEqual(historyFallbacks);
			expect(mode.todoPhases).toEqual(full.phases);
			// The mode holds the list and hides it: the `dismissed` choice holds.
			expect(Bun.stripANSI(mode.todoContainer.render(120).join("\n"))).not.toContain("Dismissed fixture task");
			const workers = AgentRegistry.global()
				.list()
				.filter(ref => ref.id === PARKED || ref.id === KILLED)
				.map(ref => [ref.id, ref.status]);
			expect(Object.fromEntries(workers)).toEqual(vibe ? { [PARKED]: "parked", [KILLED]: "aborted" } : {});
		} finally {
			mode.stop();
			await session.dispose();
		}
	}, 60_000);
}

it("starts partially on a long session whose own Vibe scope stopped 200 workers and runs 5, restoring them all", async () => {
	const dir = tempDir.join("crowd-sessions");
	const file = await longSession(dir, { crowd: true });
	const full = await fullOpen(file, dir);
	expect(full.vibe.terminal).toHaveLength(200);
	expect(full.vibe.candidates.map(candidate => candidate.spawn.id)).toEqual([
		"Live0",
		"Live1",
		"Live2",
		"Live3",
		"Live4",
	]);
	const manager = await SessionManager.open(file, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
	expect(manager.isHistoryLoaded()).toBe(false);
	const { session, mode } = openMode(manager);
	const historyFallbacks = { ...SessionManager.historyFallbacks };
	try {
		await mode.init();
		const scope = { ownerId: MAIN_AGENT_ID, parentSessionId: manager.getSessionId() };
		expect(await readVibeLifecycle(manager, scope)).toEqual(full.vibe);
		expect(manager.isHistoryLoaded()).toBe(false);
		expect(SessionManager.historyFallbacks).toEqual(historyFallbacks);
		const statuses: Record<string, number> = {};
		for (const ref of AgentRegistry.global().list()) {
			if (/^(Stopped|Live)\d+$/.test(ref.id)) statuses[ref.status] = (statuses[ref.status] ?? 0) + 1;
		}
		expect(statuses).toEqual({ aborted: 200, parked: 5 });
	} finally {
		mode.stop();
		await session.dispose();
	}
}, 120_000);

it("leaves Vibe mode with no live worker on a partially opened session once it has read the entries before the cut, counted, and a partial resume then stays out of it", async () => {
	const dir = tempDir.join("vibe-mode-sessions");
	const file = await longSession(dir, { inVibe: true });
	const manager = await SessionManager.open(file, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
	const first = openMode(manager);
	let errors: unknown[][] = [];
	let loaded = false;
	let counted: string[] = [];
	try {
		await first.mode.init();
		expect(first.mode.vibeModeEnabled).toBe(true);
		expect(manager.isHistoryLoaded()).toBe(false);
		const historyFallbacks = { ...SessionManager.historyFallbacks };
		const showError = vi.spyOn(first.mode, "showError");
		await executeBuiltinSlashCommand("/vibe", { ctx: first.mode });
		errors = showError.mock.calls;
		loaded = manager.isHistoryLoaded();
		counted = Object.keys(SessionManager.historyFallbacks).filter(
			reason => SessionManager.historyFallbacks[reason] !== (historyFallbacks[reason] ?? 0),
		);
	} finally {
		first.mode.stop();
		await first.session.dispose();
	}
	const reopened = await SessionManager.open(file, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
	expect(reopened.isHistoryLoaded()).toBe(false);
	const second = openMode(reopened);
	try {
		await second.mode.init();
		expect(second.mode.vibeModeEnabled).toBe(false);
	} finally {
		second.mode.stop();
		await second.session.dispose();
	}
	expect({ vibe: first.mode.vibeModeEnabled, errors }).toEqual({ vibe: false, errors: [] });
	expect(loaded).toBe(true);
	expect(counted).toEqual([expect.stringContaining("walk a branch past the newest compaction's cut")]);
}, 60_000);

it("opens the link browser on a link before the cut once it has read the entries before the cut, counted", async () => {
	const dir = tempDir.join("link-sessions");
	const file = await longSession(dir, { link: true });
	const manager = await SessionManager.open(file, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
	const { session, mode } = openMode(manager);
	try {
		await mode.init();
		expect(manager.isHistoryLoaded()).toBe(false);
		// Startup routes the schemes the session's extensions register, none here: route one an extension would.
		setExtensionLinks(["demo"]);
		const historyFallbacks = { ...SessionManager.historyFallbacks };
		const withHistory = vi.spyOn(manager, "withHistory");
		expect(mode.openLinkBrowser()).toBe(true);
		expect(mode.ui.hasOverlay()).toBe(false);
		await withHistory.mock.results[0]!.value;
		expect(manager.isHistoryLoaded()).toBe(true);
		const counted = Object.keys(SessionManager.historyFallbacks).filter(
			reason => SessionManager.historyFallbacks[reason] !== (historyFallbacks[reason] ?? 0),
		);
		expect(counted).toEqual([expect.stringContaining("walk a branch past the newest compaction's cut")]);
		expect(mode.ui.hasOverlay()).toBe(true);
	} finally {
		setExtensionLinks([]);
		mode.stop();
		await session.dispose();
	}
}, 60_000);
