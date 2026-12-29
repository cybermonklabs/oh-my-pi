import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { formatAiuCredits } from "@oh-my-pi/pi-coding-agent/session/aiu-billing";
import { pendingArtifactCopyInto } from "@oh-my-pi/pi-coding-agent/session/artifact-copies";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sessionSpend, spendSinceFork } from "@oh-my-pi/pi-coding-agent/session/session-spend";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	type BuiltinSlashCommandRuntime,
	executeViewedBuiltinSlashCommand,
} from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { buildUsageReportText } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/usage-report";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "../../src/ui/theme/service";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { createModeTerminal } from "../helpers/mode-terminal";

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
	const owners: SessionManager[] = [];
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("github-copilot", "ghu_test");

	beforeAll(() => initTheme());
	afterEach(async () => {
		await Promise.all(sessions.splice(0).map(session => session.dispose()));
		await Promise.all(owners.splice(0).map(owner => owner.close()));
		vi.restoreAllMocks();
		resetSettingsForTest();
		AgentRegistry.global().unregister("Worker");
		AgentRegistry.global().unregister("Grand");
	});
	afterAll(() => tempDir.removeSync());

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

	async function resume(
		file: string,
		extensionRunner?: ExtensionRunner,
		storage?: SessionStorage,
	): Promise<AgentSession> {
		const model = getBundledModel("github-copilot", "claude-sonnet-4.5");
		if (!model) throw new Error("Expected a bundled Copilot Claude model");
		const session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: await SessionManager.open(file, undefined, storage),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage),
			extensionRunner,
		});
		sessions.push(session);
		// No provider reports: `/usage` reads the session's own tallies.
		vi.spyOn(session, "fetchUsageReports").mockResolvedValue(null);
		return session;
	}

	function holdScanAt(file: string | (() => string | undefined)): { reached: Promise<void>; open: () => void } {
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const readdir = fs.promises.readdir.bind(fs.promises);
		const listing = async (target: fs.PathLike, options: { withFileTypes: true }) => {
			const current = typeof file === "string" ? file : file();
			const stem = current?.slice(0, -".jsonl".length);
			if (path.resolve(target.toString()) === stem) {
				reached.resolve();
				await gate.promise;
			}
			return readdir(target, options);
		};
		vi.spyOn(fs.promises, "readdir").mockImplementation(listing as typeof fs.promises.readdir);
		return { reached: reached.promise, open: () => gate.resolve() };
	}

	function nextHydrate(session: AgentSession): Promise<void> {
		const called = Promise.withResolvers<void>();
		const hydrate = session.hydratePersistedSubagents.bind(session);
		vi.spyOn(session, "hydratePersistedSubagents").mockImplementation(() => {
			called.resolve();
			return hydrate();
		});
		return called.promise;
	}

	async function whileHostScanIsHeld(name: string, command: (mode: InteractiveMode) => Promise<void>) {
		const file = await writeRoot(name);
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		const session = await resume(file);
		const held = holdScanAt(file);
		const terminal = createModeTerminal();
		const mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, terminal.frame);
		try {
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

	it("focused Worker /usage leaves Grand owned and counted by the main session", async () => {
		const file = await writeRoot("focused-usage");
		const workerFile = path.join(file.slice(0, -".jsonl".length), "Worker.jsonl");
		await writeSession(
			path.join(workerFile.slice(0, -".jsonl".length), "Grand.jsonl"),
			tempDir.path(),
			reply(0.4, 4_000_000_000),
		);
		const main = await resume(file);
		await main.hydratePersistedSubagents();
		const mainId = main.sessionManager.getSessionId();
		const model = getBundledModel("github-copilot", "claude-sonnet-4.5");
		if (!model) throw new Error("Expected a bundled Copilot Claude model");
		const worker = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: await SessionManager.open(workerFile),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage),
			evalToolSession: {
				cwd: tempDir.path(),
				taskDepth: 1,
				getRootSessionId: () => mainId,
			} as unknown as ToolSession,
		});
		sessions.push(worker);
		vi.spyOn(worker, "fetchUsageReports").mockResolvedValue(null);
		const runtime = {
			ctx: {
				viewSession: worker,
				showStatus: () => {},
				showCommandReport: () => {},
			},
		} as unknown as BuiltinSlashCommandRuntime;
		const assertMainSpend = () => {
			expect(AgentRegistry.global().get("Grand")?.history?.rootSessionId).toBe(mainId);
			expect(main.sessionManager.getUsageStatistics().cost).toBe(1);
			expect(main.getSubagentTreeSpend().cost).toBeCloseTo(0.6, 10);
			expect(main.getSessionAiu()).toEqual({ nano: 7_000_000_000, unknownCalls: 0 });
		};
		assertMainSpend();
		expect(await executeViewedBuiltinSlashCommand("/usage", runtime)).toBe(true);
		await main.hydratePersistedSubagents();
		assertMainSpend();
	});

	it("whole fork recaptures a source moved during the manager's final drain after its new tree hydrates", async () => {
		const file = await writeRoot("inner-drain-move");
		const storage = new FileSessionStorage();
		let loseSourceClaim: (() => void) | undefined;
		const claim = storage.claimSession.bind(storage);
		vi.spyOn(storage, "claimSession").mockImplementation((id, target, options) => {
			const release = claim(id, target, options);
			if (path.resolve(target) === file && release) loseSourceClaim = options?.onLost;
			return release;
		});
		const draining = Promise.withResolvers<void>();
		const releaseDrain = Promise.withResolvers<void>();
		let insideManagerFork = false;
		let held = false;
		const openWriter = storage.openWriter.bind(storage);
		vi.spyOn(storage, "openWriter").mockImplementation((target, options) => {
			const writer = openWriter(target, options);
			const close = writer.close.bind(writer);
			vi.spyOn(writer, "close").mockImplementation(async () => {
				if (insideManagerFork && !held) {
					held = true;
					draining.resolve();
					await releaseDrain.promise;
				}
				await close();
			});
			return writer;
		});
		const session = await resume(file, undefined, storage);
		const manager = session.sessionManager;
		manager.appendCustomEntry("open-source-writer", {});
		manager.appendCustomEntry("append-through-source-writer", {});
		await manager.flush();
		const scan = holdScanAt(() => (session.sessionFile !== file ? session.sessionFile : undefined));
		const fork = manager.fork.bind(manager);
		vi.spyOn(manager, "fork").mockImplementation(async (tree, options) => {
			insideManagerFork = true;
			try {
				return await fork(tree, options);
			} finally {
				insideManagerFork = false;
			}
		});
		const running = session.fork();
		try {
			await Promise.race([
				draining.promise,
				running.then(() => {
					throw new Error("Fork replaced the transcript before reaching the held writer drain");
				}),
			]);
			if (!loseSourceClaim) throw new Error("Expected the source writer's claim-loss callback");
			loseSourceClaim();
			const movedFile = session.sessionFile!;
			const movedId = manager.getSessionId();
			expect(movedFile).not.toBe(file);
			await pendingArtifactCopyInto(movedFile);
			await scan.reached;
			const movedWorker = path.join(movedFile.slice(0, -".jsonl".length), "Worker.jsonl");
			await writeSession(movedWorker, tempDir.path(), reply(0.4, 4_000_000_000));
			scan.open();
			await session.hydratePersistedSubagents();
			expect(AgentRegistry.global().get("Worker")?.history?.rootSessionId).toBe(movedId);
			expect(session.getSubagentTreeSpend().cost).toBe(0.4);
			releaseDrain.resolve();
			expect(await running).toBe(true);
			const baseline = {
				own: 1,
				subagents: 0.4,
				aiu: { nano: 5_000_000_000, unknownCalls: 0 },
			};
			const [header] = await loadEntriesFromFile(session.sessionFile!, storage);
			expect(header).toMatchObject({ type: "session", parentSession: movedId, forkBaseline: baseline });
			expect(session.sessionFile).not.toBe(movedFile);
			expect(manager.getForkBaseline()).toEqual(baseline);
			expect(AgentRegistry.global().get("Worker")?.history?.rootSessionId).toBe(manager.getSessionId());
			const copiedWorker = await loadEntriesFromFile(
				path.join(session.sessionFile!.slice(0, -".jsonl".length), "Worker.jsonl"),
				storage,
			);
			const copiedReply = copiedWorker.find(entry => entry.type === "message" && entry.message.role === "assistant");
			expect(copiedReply).toMatchObject({
				type: "message",
				message: { usage: { cost: { total: 0.4 }, aiu: { nano: 4_000_000_000 } } },
			});
			const tree = session.getSubagentTreeSpend();
			expect(tree.cost).toBe(0.4);
			expect(session.getSessionAiu()).toEqual({ nano: 5_000_000_000, unknownCalls: 0 });
			const usage = manager.getUsageStatistics();
			expect(
				spendSinceFork(
					sessionSpend(usage.cost, usage.subagentCost ?? 0, tree.cost, session.getSessionAiu()),
					manager.getForkBaseline(),
				),
			).toEqual({ own: 0, subagents: 0 });
		} finally {
			scan.open();
			releaseDrain.resolve();
			await running;
		}
	});

	it.each([
		["whole", undefined],
		["at an entry", "e1"],
	] as const)(
		"a fork of a resumed session (%s) waits for a hook-moved source's scan before recording its tree's spend",
		async (_, entryId) => {
			const file = await writeRoot(`fork-${entryId ?? "whole"}`);
			const owner = await SessionManager.open(file);
			owners.push(owner);
			owner.appendMessage({ role: "user", content: "owner", timestamp: 2 });
			await owner.flush();
			const sourceReady = Promise.withResolvers<Promise<void>>();
			let sourceFile: string | undefined;
			const held = holdScanAt(() => sourceFile);
			const before = entryId ? "session_before_branch" : "session_before_switch";
			const extensionRunner = {
				hasHandlers: (type: string) => type === before,
				emit: async (event: { type: string }) => {
					if (event.type !== before) return;
					session.sessionManager.appendCustomEntry("fork-hook", {});
					sourceFile = session.sessionFile;
					await session.sessionManager.ensureOnDisk();
					expect(sourceFile).not.toBe(file);
					await held.reached;
					sourceReady.resolve(nextHydrate(session));
				},
			} as unknown as ExtensionRunner;
			const session = await resume(file, extensionRunner);
			const running = session.fork(entryId);
			try {
				const read = await Promise.race([sourceReady.promise.then(() => true), running.then(() => false)]);
				held.open();
				expect(await running).toBe(true);
				const baseline = { own: OWN.cost, subagents: WORKER.cost, aiu: TREE_AIU };
				expect(session.sessionManager.getForkBaseline()).toEqual(baseline);
				// Read as the loader reads it: a title slot line can come before the header.
				const [header] = await loadEntriesFromFile(session.sessionFile!);
				expect(header).toMatchObject({ type: "session", forkBaseline: baseline });
				expect(read).toBe(true);
				expect(session.sessionFile).not.toBe(sourceFile);
				expect(AgentRegistry.global().get("Worker")?.history?.rootSessionId).toBe(
					session.sessionManager.getSessionId(),
				);
				const tree = session.getSubagentTreeSpend();
				expect(tree.cost).toBe(WORKER.cost);
				expect(session.getSessionAiu()).toEqual(TREE_AIU);
				const usage = session.sessionManager.getUsageStatistics();
				expect(
					spendSinceFork(
						sessionSpend(usage.cost, usage.subagentCost ?? 0, tree.cost, session.getSessionAiu()),
						session.sessionManager.getForkBaseline(),
					),
				).toEqual({ own: 0, subagents: 0 });
			} finally {
				held.open();
				await running;
			}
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
