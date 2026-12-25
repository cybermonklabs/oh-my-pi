/**
 * Readers of a resumed session's tree spend that a host reaches before, or while, its scan of the session's persisted
 * subagents runs: each counts those subagents as a read after the scan does.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { formatAiuCredits } from "@oh-my-pi/pi-coding-agent/session/aiu-billing";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { buildUsageReportText } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/usage-report";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import { TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "../../src/ui/theme/service";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { createModeTerminal } from "../helpers/mode-terminal";

/** The root's own call and its persisted subagent `Worker`'s, in dollars and AI credits. */
const OWN = { cost: 1, nano: 1_000_000_000 };
const WORKER = { cost: 0.2, nano: 2_000_000_000 };
const TREE_AIU = { nano: OWN.nano + WORKER.nano, unknownCalls: 0 };

function reply(cost: number, nano: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "anthropic-messages",
		provider: "github-copilot",
		model: "claude-sonnet-4.5",
		stopReason: "stop",
		timestamp: 1,
		usage: {
			input: 10,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 10,
			aiu: { nano },
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
		},
	};
}

async function writeSession(file: string, cwd: string, message: AssistantMessage): Promise<void> {
	const timestamp = new Date().toISOString();
	const lines = [
		{ type: "session", version: CURRENT_SESSION_VERSION, id: Bun.randomUUIDv7(), timestamp, cwd },
		{ type: "message", id: "e0", parentId: null, timestamp, message: { role: "user", content: "hi", timestamp: 1 } },
		{ type: "message", id: "e1", parentId: "e0", timestamp, message },
	];
	await fs.promises.mkdir(path.dirname(file), { recursive: true });
	await Bun.write(file, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`);
}

describe("readers of a resumed session's tree spend", () => {
	const tempDir = TempDir.createSync("@omp-subagent-spend-readers-");
	const sessions: AgentSession[] = [];
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("github-copilot", "ghu_test");

	beforeAll(() => initTheme());
	afterEach(async () => {
		await Promise.all(sessions.splice(0).map(session => session.dispose()));
		vi.restoreAllMocks();
		resetSettingsForTest();
		AgentRegistry.global().unregister("Worker");
	});
	afterAll(() => tempDir.removeSync());

	/** A root that spent {@link OWN} whose persisted subagent `Worker` spent {@link WORKER}. */
	async function writeRoot(name: string): Promise<string> {
		const file = path.join(tempDir.path(), "sessions", `${name}.jsonl`);
		await writeSession(file, tempDir.path(), reply(OWN.cost, OWN.nano));
		await writeSession(
			path.join(tempDir.path(), "sessions", name, "Worker.jsonl"),
			tempDir.path(),
			reply(WORKER.cost, WORKER.nano),
		);
		return file;
	}

	async function resume(file: string): Promise<AgentSession> {
		const model = getBundledModel("github-copilot", "claude-sonnet-4.5");
		if (!model) throw new Error("Expected a bundled Copilot Claude model");
		const session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: await SessionManager.open(file),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage),
		});
		sessions.push(session);
		// No provider reports: `/usage` reads the session's own tallies.
		vi.spyOn(session, "fetchUsageReports").mockResolvedValue(null);
		return session;
	}

	/**
	 * Holds every scan of `file`'s persisted subagents at its listing of the artifacts folder, which it reads just before
	 * it registers `Worker`, until `open()`.
	 */
	function holdScanAt(file: string): { reached: Promise<void>; open: () => void } {
		const stem = file.slice(0, -".jsonl".length);
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const readdir = fs.promises.readdir.bind(fs.promises);
		const listing = async (target: fs.PathLike, options: { withFileTypes: true }) => {
			if (path.resolve(target.toString()) === stem) {
				reached.resolve();
				await gate.promise;
			}
			return readdir(target, options);
		};
		vi.spyOn(fs.promises, "readdir").mockImplementation(listing as typeof fs.promises.readdir);
		return { reached: reached.promise, open: () => gate.resolve() };
	}

	/** Resolves at the next call of `session.hydratePersistedSubagents()`, which goes on as before. */
	function nextHydrate(session: AgentSession): Promise<void> {
		const called = Promise.withResolvers<void>();
		const hydrate = session.hydratePersistedSubagents.bind(session);
		vi.spyOn(session, "hydratePersistedSubagents").mockImplementation(() => {
			called.resolve();
			return hydrate();
		});
		return called.promise;
	}

	/**
	 * Runs `command` in an interactive host whose own first read started the scan, held at its listing; reports whether
	 * the command waited for that scan, then lets the scan go on and waits for the command.
	 */
	async function whileHostScanIsHeld(name: string, command: (mode: InteractiveMode) => Promise<void>) {
		const file = await writeRoot(name);
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		const session = await resume(file);
		const held = holdScanAt(file);
		const terminal = createModeTerminal();
		const mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, terminal.frame);
		try {
			// As the host's startup badge sync does.
			const hostScan = session.hydratePersistedSubagents();
			await held.reached;
			const read = nextHydrate(session);
			const running = command(mode);
			const waited = await Promise.race([running.then(() => false), read.then(() => true)]);
			held.open();
			await running;
			await hostScan;
			return { waited };
		} finally {
			held.open();
			mode.stop();
			await mode.shell.stop();
			terminal.dispose();
		}
	}

	it("/usage text counts a resumed session's persisted subagents on its first read", async () => {
		const session = await resume(await writeRoot("usage-text"));
		const runtime = {
			session,
			sessionManager: session.sessionManager,
			settings: session.settings,
			cwd: tempDir.path(),
			output: () => {},
			refreshCommands: () => {},
			reloadPlugins: async () => {},
		} satisfies SlashCommandRuntime;
		const text = await buildUsageReportText(runtime);
		expect(text.split("\n")).toContain(`AI credits (reported): ${formatAiuCredits(TREE_AIU, 4)}`);
	});

	it.each([
		["whole", undefined],
		["at an entry", "e1"],
	] as const)(
		"a fork of a resumed session (%s) records its tree's spend in its header on its first read",
		async (_, entryId) => {
			const session = await resume(await writeRoot(`fork-${entryId ?? "whole"}`));
			expect(await session.fork(entryId)).toBe(true);
			const baseline = { own: OWN.cost, subagents: WORKER.cost, aiu: TREE_AIU };
			expect(session.sessionManager.getForkBaseline()).toEqual(baseline);
			// Read as the loader reads it: a title slot line can come before the header.
			const [header] = await loadEntriesFromFile(session.sessionFile!);
			expect(header).toMatchObject({ type: "session", forkBaseline: baseline });
		},
	);

	it("TUI /session waits for the scan its host started and shows the tree's AI credits", async () => {
		const shown: string[] = [];
		const { waited } = await whileHostScanIsHeld("tui-session", mode => {
			vi.spyOn(mode, "showSessionInfo").mockImplementation(info => void shown.push(Bun.stripANSI(info)));
			return mode.handleSessionCommand();
		});
		expect(waited).toBe(true);
		expect(shown.join("\n").split("\n")).toContain(`AI Credits (reported): ${formatAiuCredits(TREE_AIU, 4)}`);
	});

	it("TUI /usage waits for the scan its host started and shows the tree's AI credits", async () => {
		const shown: unknown[] = [];
		const { waited } = await whileHostScanIsHeld("tui-usage", mode => {
			vi.spyOn(mode, "showUsageDashboard").mockImplementation((_reports, sessionAiu) => void shown.push(sessionAiu));
			return mode.handleUsageCommand();
		});
		expect(waited).toBe(true);
		expect(shown).toEqual([TREE_AIU]);
	});
});
