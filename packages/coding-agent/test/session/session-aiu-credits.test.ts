import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, StopReason, Usage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as persistedAgents from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	pendingArtifactCopyInto,
	SessionArtifactsPendingError,
} from "@oh-my-pi/pi-coding-agent/session/artifact-copies";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { generateSession } from "./resume-tail-fixture";

/** Usage carrying a billing frame (`aiuNano`), a recorded miss (`missing`), or neither (a legacy transcript). */
function usage(totalTokens: number, aiuNano?: number, missing?: boolean): Usage {
	return {
		input: totalTokens,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens,
		...(aiuNano === undefined ? {} : { aiu: { nano: aiuNano } }),
		...(missing ? { aiuMissing: true } : {}),
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** A Copilot Claude reply unless another provider is named. */
function reply(opts: {
	aiuNano?: number;
	missing?: boolean;
	tokens?: number;
	stopReason?: StopReason;
	provider?: string;
}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "anthropic-messages",
		provider: opts.provider ?? "github-copilot",
		model: "claude-sonnet-4.5",
		stopReason: opts.stopReason ?? "stop",
		timestamp: 1,
		usage: usage(opts.tokens ?? 10, opts.aiuNano, opts.missing),
	};
}

/** A reply billed `total` dollars. */
function priced(total: number): AssistantMessage {
	const message = reply({});
	return { ...message, usage: { ...message.usage, cost: { ...message.usage.cost, total } } };
}

function credits(manager: SessionManager): { nano: number; unknownCalls: number } {
	const stats = manager.getUsageStatistics();
	return { nano: stats.aiuNano, unknownCalls: stats.aiuUnknownCalls };
}

/** Writes a transcript of one user turn followed by `replies` chained in order. */
async function writeSession(file: string, cwd: string, replies: AssistantMessage[]): Promise<void> {
	const timestamp = new Date().toISOString();
	const user = { role: "user", content: "hi", timestamp: 1 };
	const lines = [
		{ type: "session", version: CURRENT_SESSION_VERSION, id: Bun.randomUUIDv7(), timestamp, cwd },
		{ type: "message", id: "e0", parentId: null, timestamp, message: user },
		...replies.map((message, i) => ({ type: "message", id: `e${i + 1}`, parentId: `e${i}`, timestamp, message })),
	];
	await fs.promises.mkdir(path.dirname(file), { recursive: true });
	await Bun.write(file, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`);
}

describe("session AI-credit accounting", () => {
	it("counts credits where calls are recorded and a recorded missing frame as unknown", () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "hi", timestamp: 1 });
		manager.appendMessage(reply({ aiuNano: 500_000_000 }));
		// A side request the transport recorded as frameless: unknown spend, not free.
		manager.appendModelUsage(
			{
				purpose: "recap",
				api: "openai-responses",
				provider: "github-copilot",
				model: "gpt-5.5",
				usage: usage(20, undefined, true),
				stopReason: "stop",
			},
			{ sessionId: manager.getSessionId(), parentId: manager.getLeafId() },
		);
		// A request that failed before any token never reached the frame, so carries no marker.
		manager.appendMessage(reply({ tokens: 0, stopReason: "error" }));
		// Providers without the frame are neither counted nor unknown.
		manager.appendMessage(reply({ provider: "anthropic" }));
		// A completed task result restates its child's calls; the child's own transcript counts them.
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "task",
			content: [{ type: "text", text: "done" }],
			details: { usage: usage(30, 2_000_000_000) },
			isError: false,
			timestamp: 1,
		});

		expect(credits(manager)).toEqual({ nano: 500_000_000, unknownCalls: 1 });
	});

	it("leaves a reset fork's copied calls to its parent, on fork and after reload", async () => {
		using tempDir = TempDir.createSync("@omp-session-aiu-fork-");
		const cwd = path.join(tempDir.path(), "project");
		const sourceFile = path.join(tempDir.path(), "sessions", "source.jsonl");
		await writeSession(sourceFile, cwd, [reply({ aiuNano: 3_000_000_000 }), reply({ missing: true })]);

		const fork = (name: string, resetInheritedCost: boolean) =>
			SessionManager.forkFrom(sourceFile, cwd, path.join(tempDir.path(), name), undefined, {
				suppressBreadcrumb: true,
				resetInheritedCost,
			});
		const plain = await fork("plain", false);
		expect(credits(plain)).toEqual({ nano: 3_000_000_000, unknownCalls: 1 });

		const reset = await fork("reset", true);
		// The copies lost their charge on purpose; they must not read as calls with a missing frame.
		expect(credits(reset)).toEqual({ nano: 0, unknownCalls: 0 });
		reset.appendMessage(reply({ aiuNano: 1_000_000_000 }));
		expect(credits(reset)).toEqual({ nano: 1_000_000_000, unknownCalls: 0 });
		await reset.flush();
		const reopened = await SessionManager.open(reset.getSessionFile()!);
		expect(credits(reopened)).toEqual({ nano: 1_000_000_000, unknownCalls: 0 });
		await Promise.all([plain.close(), reset.close(), reopened.close()]);
	});
});

describe("resumed session AI credits", () => {
	const sessions: AgentSession[] = [];
	const owners: SessionManager[] = [];
	afterEach(async () => {
		await Promise.all(sessions.splice(0).map(session => session.dispose()));
		await Promise.all(owners.splice(0).map(owner => owner.close()));
	});

	// A session switch restores the transcript's model, which needs a credential.
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("github-copilot", "ghu_test");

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
		return session;
	}

	const tempDir = TempDir.createSync("@omp-session-aiu-resume-");
	afterAll(() => tempDir.removeSync());

	/** A root billed `own` whose subagent `Worker` (an id every root uses) made `worker` calls. */
	async function writeRoot(name: string, own: AssistantMessage[], worker: AssistantMessage[] = []): Promise<string> {
		const file = path.join(tempDir.path(), "sessions", `${name}.jsonl`);
		await writeSession(file, tempDir.path(), own);
		await writeSession(path.join(tempDir.path(), "sessions", name, "Worker.jsonl"), tempDir.path(), worker);
		return file;
	}

	async function hydratedAiu(session: AgentSession): Promise<{ nano: number; unknownCalls: number } | undefined> {
		await session.hydratePersistedSubagents();
		return session.getSessionStats().aiu;
	}

	it("shows no credits for a transcript recorded before the billing frame was read", async () => {
		const session = await resume(await writeRoot("legacy", [reply({}), reply({})]));
		// Neither `0.000+ cr` nor two frameless calls: older builds never read the frame.
		expect(await hydratedAiu(session)).toBeUndefined();
	});

	it("counts persisted subagents after a restart and again after switching away and back", async () => {
		const workerA = [reply({ aiuNano: 2_000_000_000 }), reply({ missing: true })];
		const fileA = await writeRoot("a", [reply({ aiuNano: 1_000_000_000 })], workerA);
		const fileB = await writeRoot("b", [reply({ aiuNano: 4_000_000_000 })], [reply({ aiuNano: 8_000_000_000 })]);

		const session = await resume(fileA);
		expect(await hydratedAiu(session)).toEqual({ nano: 3_000_000_000, unknownCalls: 1 });
		// B's scan re-targets the shared `Worker` id at B's transcript.
		expect(await session.switchSession(fileB)).toBe(true);
		expect(await hydratedAiu(session)).toEqual({ nano: 12_000_000_000, unknownCalls: 0 });
		expect(await session.switchSession(fileA)).toBe(true);
		expect(await hydratedAiu(session)).toEqual({ nano: 3_000_000_000, unknownCalls: 1 });
	});

	/**
	 * A resumed root billed 1.0 whose `Worker` cost 0.2, moved to a sibling at its first write because another manager
	 * here holds its journal. The background copy of its artifacts into the sibling waits for `copied`.
	 */
	async function movedWhileCopying(name: string, copied: Promise<void>): Promise<AgentSession> {
		const file = await writeRoot(name, [priced(1)], [priced(0.2)]);
		const owner = await SessionManager.open(file);
		owners.push(owner);
		owner.appendMessage({ role: "user", content: "owner", timestamp: 2 });
		await owner.flush();
		const cp = fs.promises.cp.bind(fs.promises);
		vi.spyOn(fs.promises, "cp").mockImplementation(async (source, destination, options) => {
			if (path.basename(source.toString()) === name) await copied;
			return cp(source, destination, options);
		});
		const session = await resume(file);
		session.sessionManager.appendMessage({ role: "user", content: "resumed", timestamp: 3 });
		await session.sessionManager.ensureOnDisk();
		expect(session.sessionFile).not.toBe(file);
		return session;
	}

	it("counts a moved session's persisted subagents once a copy held past the move wait lands, with no read after it", async () => {
		const copied = Promise.withResolvers<void>();
		const counted = Promise.withResolvers<void>();
		let stop = (): void => {};
		try {
			const session = await movedWhileCopying("held-past-wait", copied.promise);
			const warn = vi.spyOn(logger, "warn");
			await session.hydratePersistedSubagents();
			// The read gave up on the held copy, so the copy is opened only once that is seen.
			const failures = warn.mock.calls
				.filter(([message]) => message === "Persisted subagent cost hydration failed")
				.map(([, context]) => (context as { error?: string } | undefined)?.error);
			expect(failures).toContain(String(new SessionArtifactsPendingError(session.sessionFile!)));
			expect(session.getSubagentTreeSpend().cost).toBe(0);
			// `Worker` is registered before its history, which carries the spend, is read: wait for the count itself.
			stop = AgentRegistry.global().onChange(() => {
				if (Math.abs(session.getSubagentTreeSpend().cost - 0.2) < 1e-10) counted.resolve();
			});
			copied.resolve();
			// Nothing reads the persisted subagents from here: only a scan the session starts when its copy lands can.
			await counted.promise;
			const own = path.join(session.sessionFile!.slice(0, -".jsonl".length), "Worker.jsonl");
			expect(AgentRegistry.global().get("Worker")?.sessionFile).toBe(own);
		} finally {
			stop();
			copied.resolve();
			vi.restoreAllMocks();
		}
	});

	it("registers nothing from a scan that dispose overtakes", async () => {
		const file = await writeRoot("dispose-overtakes", [priced(1)], [priced(0.2)]);
		const session = await resume(file);
		const stem = file.slice(0, -".jsonl".length);
		const reached = Promise.withResolvers<void>();
		const resumed = Promise.withResolvers<void>();
		try {
			// Hold the scan at its listing of the folder, which it reads just before it registers `Worker`.
			const readdir = fs.promises.readdir.bind(fs.promises);
			const listing = async (target: fs.PathLike, options: { withFileTypes: true }) => {
				if (path.resolve(target.toString()) === stem) {
					reached.resolve();
					await resumed.promise;
				}
				return readdir(target, options);
			};
			vi.spyOn(fs.promises, "readdir").mockImplementation(listing as typeof fs.promises.readdir);
			const scan = session.hydratePersistedSubagents();
			await reached.promise;
			// The held listing goes on only once dispose has begun.
			const beginDispose = session.beginDispose.bind(session);
			vi.spyOn(session, "beginDispose").mockImplementation(() => {
				beginDispose();
				resumed.resolve();
			});
			await session.dispose();
			await scan;
			const worker = path.join(stem, "Worker.jsonl");
			expect(
				AgentRegistry.global()
					.list()
					.filter(ref => ref.sessionFile === worker)
					.map(ref => ref.id),
			).toEqual([]);
		} finally {
			resumed.resolve();
			vi.restoreAllMocks();
		}
	});

	it("leaves the main tree's count of a subagent session's parked children as it was once that session's copy lands", async () => {
		const file = await writeRoot("parent", [priced(1)], [reply({})]);
		const sessionsDir = path.join(tempDir.path(), "sessions");
		// `Worker`'s own child, parked under `Worker`'s artifacts: the main tree counts it.
		await writeSession(path.join(sessionsDir, "parent", "Worker", "Grand.jsonl"), tempDir.path(), [priced(0.2)]);
		const main = await resume(file);
		try {
			await main.hydratePersistedSubagents();
			expect(main.getSubagentTreeSpend().cost).toBeCloseTo(0.2, 10);
			const model = getBundledModel("github-copilot", "claude-sonnet-4.5");
			if (!model) throw new Error("Expected a bundled Copilot Claude model");
			const worker = new AgentSession({
				agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
				sessionManager: await SessionManager.open(path.join(sessionsDir, "parent", "Worker.jsonl")),
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry: new ModelRegistry(authStorage),
				evalToolSession: {
					cwd: tempDir.path(),
					taskDepth: 1,
					getRootSessionId: () => main.sessionManager.getSessionId(),
				} as unknown as ToolSession,
			});
			sessions.push(worker);
			const scans = vi.spyOn(persistedAgents, "registerPersistedSubagents");
			// A fork of the subagent session at its reply copies its artifacts, `Grand` among them, into the fork's.
			expect(await worker.fork("e1")).toBe(true);
			await pendingArtifactCopyInto(worker.sessionFile!);
			// A landing scan starts after the copy and any scan already running, which this session has none of, with no
			// I/O in between: one macrotask later it has started if it ever will.
			await setImmediate();
			const landing = scans.mock.calls.flatMap(([, root], call) =>
				root === worker.sessionFile ? [scans.mock.results[call]!.value as Promise<void>] : [],
			);
			await Promise.all(landing);
			expect({ landingScans: landing.length, mainTree: main.getSubagentTreeSpend().cost }).toEqual({
				landingScans: 0,
				mainTree: 0.2,
			});
		} finally {
			vi.restoreAllMocks();
			AgentRegistry.global().unregister("Grand");
		}
	});

	it("scans a root a read skipped, for want of its older entries, at a later read", async () => {
		// Read from its newest compaction on: the entries before the cut stay in the file until something loads them.
		const dir = path.join(tempDir.path(), "partial");
		const generated = await generateSession(dir, 1.25 * 1024 * 1024, { lastBefore: 300 * 1024 });
		await writeSession(path.join(generated.file.slice(0, -".jsonl".length), "Worker.jsonl"), dir, [priced(0.2)]);
		const session = await resume(generated.file);
		expect(session.sessionManager.isHistoryLoaded()).toBe(false);
		// With its file gone from the store, the older entries a scan of it would read are nowhere the scan may read.
		const away = `${generated.file}.away`;
		fs.renameSync(generated.file, away);
		await session.hydratePersistedSubagents();
		expect(session.getSubagentTreeSpend().cost).toBe(0);
		fs.renameSync(away, generated.file);
		await session.hydratePersistedSubagents();
		expect(session.getSubagentTreeSpend().cost).toBeCloseTo(0.2, 10);
	});
});
