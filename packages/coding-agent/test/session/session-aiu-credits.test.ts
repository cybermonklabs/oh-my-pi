import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, StopReason, Usage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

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
	 * here holds its journal. The background copy of its artifacts to the sibling waits for `copied`.
	 */
	async function movedWhileCopying(name: string, copied: Promise<void>): Promise<AgentSession> {
		const priced = (total: number): AssistantMessage => ({
			...reply({}),
			usage: { ...usage(10), cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total } },
		});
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
		expect(session.sessionFile).not.toBe(file);
		return session;
	}

	it("counts a moved session's persisted subagents on the first read after its artifacts are copied", async () => {
		const copied = Promise.withResolvers<void>();
		try {
			const session = await movedWhileCopying("copying", copied.promise);
			// A read while the copy is held counts short; it must not stand for the rest of the stay.
			await session.hydratePersistedSubagents();
			copied.resolve();
			// A flush returns once the copy has landed.
			await session.sessionManager.flush();
			await session.hydratePersistedSubagents();
			expect(session.getSubagentTreeSpend().cost).toBeCloseTo(0.2, 10);
		} finally {
			copied.resolve();
			vi.restoreAllMocks();
		}
	});

	it("counts a moved session's persisted subagents from its own artifacts once they are copied", async () => {
		const copied = Promise.withResolvers<void>();
		try {
			const session = await movedWhileCopying("copied", copied.promise);
			copied.resolve();
			// A flush returns once the copy has landed.
			await session.sessionManager.flush();
			await session.hydratePersistedSubagents();
			expect(session.getSubagentTreeSpend().cost).toBeCloseTo(0.2, 10);
			const own = path.join(session.sessionFile!.slice(0, -".jsonl".length), "Worker.jsonl");
			expect(AgentRegistry.global().get("Worker")?.sessionFile).toBe(own);
		} finally {
			copied.resolve();
			vi.restoreAllMocks();
		}
	});

	it("points no subagent record at the file a moved session left, before or after its copy lands", async () => {
		const copied = Promise.withResolvers<void>();
		const left = `${path.join(tempDir.path(), "sessions", "left")}${path.sep}`;
		const namingLeft = (): string[] => {
			const ids: string[] = [];
			for (const ref of AgentRegistry.global().list()) {
				if (ref.sessionFile?.startsWith(left)) ids.push(ref.id);
			}
			return ids;
		};
		try {
			const session = await movedWhileCopying("left", copied.promise);
			await session.hydratePersistedSubagents();
			expect(namingLeft()).toEqual([]);
			copied.resolve();
			await session.sessionManager.flush();
			await session.hydratePersistedSubagents();
			expect(namingLeft()).toEqual([]);
		} finally {
			copied.resolve();
			vi.restoreAllMocks();
		}
	});

	it("counts a moved session's persisted subagents when its copy lands, with no read after it", async () => {
		const copied = Promise.withResolvers<void>();
		const counted = Promise.withResolvers<void>();
		let stop = (): void => {};
		try {
			const session = await movedWhileCopying("landing", copied.promise);
			// `Worker` is registered before its history, which carries the spend, is read: wait for the count itself.
			stop = AgentRegistry.global().onChange(() => {
				if (Math.abs(session.getSubagentTreeSpend().cost - 0.2) < 1e-10) counted.resolve();
			});
			copied.resolve();
			// Nothing here reads the persisted subagents: only a scan the session starts when its copy lands can.
			await counted.promise;
			const own = path.join(session.sessionFile!.slice(0, -".jsonl".length), "Worker.jsonl");
			expect(AgentRegistry.global().get("Worker")?.sessionFile).toBe(own);
		} finally {
			stop();
			copied.resolve();
			vi.restoreAllMocks();
		}
	});

	it("ends the scan its copy's landing started once the session is disposed, registering nothing after", async () => {
		const copied = Promise.withResolvers<void>();
		const reached = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		try {
			const session = await movedWhileCopying("disposed", copied.promise);
			const stem = session.sessionFile!.slice(0, -".jsonl".length);
			// Hold the landing's scan at its read of the copied folder, after it listed the transcripts there.
			const readdir = fs.promises.readdir.bind(fs.promises);
			const listing = async (target: fs.PathLike, options: { withFileTypes: true }) => {
				if (path.resolve(target.toString()) === stem) {
					reached.resolve();
					await resume.promise;
				}
				return readdir(target, options);
			};
			vi.spyOn(fs.promises, "readdir").mockImplementation(listing as typeof fs.promises.readdir);
			copied.resolve();
			await reached.promise;
			const scan = session.hydratePersistedSubagents();
			// Released any earlier, the held read could register its transcripts before dispose, and the case would
			// not reach the scan's dispose check.
			const beginDispose = session.beginDispose.bind(session);
			vi.spyOn(session, "beginDispose").mockImplementation(() => {
				beginDispose();
				resume.resolve();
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
			resume.resolve();
			copied.resolve();
			vi.restoreAllMocks();
		}
	});
});
