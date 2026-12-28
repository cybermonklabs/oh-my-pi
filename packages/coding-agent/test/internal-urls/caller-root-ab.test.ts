/**
 * A/B caller-root resolution contracts for the internal URL tools.
 *
 * Two top-level roots (A and B) both contain a same-named parked `Worker`
 * (transcript + `.md` output). The process-global registry's single `Main`
 * ref belongs to B, and B's roster scan ran first, so every global-first
 * lookup points at B. When a session rooted in A resolves `history://Worker`
 * or `agent://Worker` through the tool paths — read, grep, find, and the bash
 * shell filesystem — the caller's own root must win:
 *
 * - `history://Worker` treats B's ref, parked or live, as a miss until A's tree
 *   has none, and scans for A's transcript,
 * - `agent://Worker` scans A's canonical artifact directory first, and serves
 *   A's progress over B's agent or output while A's tree has a Worker,
 * - a read chooses once, from snapshots taken after its last wait, and renders
 *   that choice: the superseded banner marks only an output whose own agent ran
 *   then, a ref that moves afterwards changes nothing, and one tool call (a
 *   grep's several file operations) reads one choice,
 * - a ref with no transcript yet belongs to its nearest ancestor's tree,
 * - repeated reads of the caller root's known transcript or output do not rescan the roster,
 * - a caller root with no artifacts falls back gracefully to the global scan,
 * - no caller session file keeps the pre-existing global behavior.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
// The SDK first, as the session runtime loads it: the thread services below import it back.
import "@oh-my-pi/pi-coding-agent/sdk";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AgentProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/agent-protocol";
import {
	registerArtifactsDir,
	resetRegisteredArtifactDirsForTests,
} from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { InternalUrlFilesystem } from "@oh-my-pi/pi-coding-agent/internal-urls/url-filesystem";
import { AgentRegistry, type AgentRegistryApi, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as persistedAgents from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { ensurePersistedRoster } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { registerLocalSession } from "@oh-my-pi/pi-coding-agent/thread/session-directory";
import { agentsThreadService } from "@oh-my-pi/pi-coding-agent/thread/services/agents";
import { identityThreadService } from "@oh-my-pi/pi-coding-agent/thread/services/identity";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { ShellFsOp } from "@oh-my-pi/pi-natives";
import type { UrlReadProbe } from "../fixtures/url-read-worker";
import { startServiceWorker } from "../helpers/service-worker";

function sessionHeader(id: string): string {
	return JSON.stringify({
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id,
		timestamp: "2026-08-13T17:14:48.125Z",
		cwd: "/tmp",
	});
}

/** Transcript with a distinguishable user line: header + session_init + message. */
async function writeTranscriptWithLine(sessionFile: string, id: string, secret: string): Promise<void> {
	await Bun.write(
		sessionFile,
		`${[
			sessionHeader(id),
			JSON.stringify({
				type: "session_init",
				id: `si-${id}`,
				parentId: null,
				timestamp: "2026-08-13T17:14:49.000Z",
				systemPrompt: "review",
				task: `task-${secret}`,
				tools: ["read"],
			}),
			JSON.stringify({
				type: "message",
				id: `m-${id}`,
				parentId: null,
				timestamp: "2026-08-13T17:14:50.000Z",
				message: { role: "user", content: `secret-${secret}-line`, timestamp: 1 },
			}),
		].join("\n")}\n`,
	);
}

/** Directory a roster scan reads for a root (`<sessionFile>` minus `.jsonl`). */
function scanDir(sessionFile: string): string {
	return sessionFile.slice(0, -".jsonl".length);
}

function countReaddirs(readdirs: string[], dir: string): number {
	return readdirs.filter(target => target === dir).length;
}

/** Spy on `fs.promises.readdir` (the binding the roster scan uses), recording each scanned directory. */
function spyOnReaddirs(readdirs: string[]): void {
	const realReaddir = fs.promises.readdir;
	spyOn(fs.promises, "readdir").mockImplementation((async (target: fs.PathLike) => {
		readdirs.push(String(target));
		return realReaddir(target, { withFileTypes: true });
	}) as unknown as typeof fs.promises.readdir);
}

function makeSession(cwd: string, sessionFile: string | null = null): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => sessionFile,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "grep.contextBefore": 0, "grep.contextAfter": 0 }),
	};
}

function getResultText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter(c => c.type === "text")
		.map(c => c.text ?? "")
		.join("\n");
}

/**
 * Lay out the A/B trees: both roots hold a same-named `Worker`. The caller's
 * session file is `rootA` unless a test overrides it.
 */
async function setupAbRoots(
	dir: string,
): Promise<{ rootA: string; rootB: string; childA: string; childB: string; artifactA: string; artifactB: string }> {
	const rootA = path.join(dir, "a", "main.jsonl");
	const rootB = path.join(dir, "b", "main.jsonl");
	const childA = path.join(dir, "a", "main", "Worker.jsonl");
	const childB = path.join(dir, "b", "main", "Worker.jsonl");
	const artifactA = path.join(dir, "a", "main", "Worker.md");
	const artifactB = path.join(dir, "b", "main", "Worker.md");
	await Bun.write(rootA, `${sessionHeader("a")}\n`);
	await Bun.write(rootB, `${sessionHeader("b")}\n`);
	await writeTranscriptWithLine(childA, "worker", "A");
	await writeTranscriptWithLine(childB, "worker", "B");
	await Bun.write(artifactA, "A OUTPUT");
	await Bun.write(artifactB, "B OUTPUT");
	return { rootA, rootB, childA, childB, artifactA, artifactB };
}

/** Install the A/B trap: B's roster scan ran first AND the global Main ref is B. */
async function installGlobalMainB(registry: AgentRegistryApi, rootB: string): Promise<void> {
	await ensurePersistedRoster(registry, rootB);
	registry.register({
		id: MAIN_AGENT_ID,
		displayName: MAIN_AGENT_ID,
		kind: "main",
		session: null,
		sessionFile: rootB,
		status: "running",
	});
}

/**
 * Lay out `Lead` and its nested child `id` under both roots: each side has its
 * own transcripts and a `<id>.md` output reading `<side> NESTED OUTPUT`.
 */
async function layOutNestedAb(rootA: string, rootB: string, id: string): Promise<{ nestedA: string; nestedB: string }> {
	const nestedA = path.join(scanDir(rootA), "Lead");
	const nestedB = path.join(scanDir(rootB), "Lead");
	for (const [root, nested, side] of [
		[rootA, nestedA, "A"],
		[rootB, nestedB, "B"],
	]) {
		await writeTranscriptWithLine(path.join(scanDir(root), "Lead.jsonl"), `lead-${side}`, side);
		await writeTranscriptWithLine(path.join(nested, `${id}.jsonl`), `helper-${side}`, side);
		await Bun.write(path.join(nested, `${id}.md`), `${side} NESTED OUTPUT`);
	}
	return { nestedA, nestedB };
}

/** A live session of `side`'s agent: its in-memory transcript names that root. */
function liveSessionOf(side: "A" | "B", streaming: boolean): AgentSession {
	return {
		isStreaming: streaming,
		messages: [
			{ role: "user", content: `secret-${side}-live-line`, timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "text", text: `${side} live progress` }],
				stopReason: "stop",
				timestamp: 2,
			},
		],
	} as unknown as AgentSession;
}

/**
 * Make another root's `id`, parked after its roster scan, `status`: with a
 * live session when that status has one. Returns that session.
 */
function makeForeign(
	registry: AgentRegistryApi,
	id: string,
	foreignFile: string,
	status: "idle" | "running" | "aborted" | "parked",
): AgentSession | null {
	expect(registry.get(id)).toMatchObject({ sessionFile: foreignFile, status: "parked" });
	if (status === "parked") return null;
	const liveSession = status === "aborted" ? null : liveSessionOf("B", status === "running");
	if (liveSession) expect(registry.attachSession(id, liveSession, foreignFile)).toBe(true);
	expect(registry.setStatus(id, status)).toBe(true);
	return liveSession;
}

describe("internal URL tools resolve against the caller root (A/B same ids)", () => {
	let dir: string;
	let readdirs: string[];
	let rootA: string;
	let rootB: string;
	let childA: string;
	let childB: string;
	let artifactA: string;
	let artifactB: string;

	beforeEach(async () => {
		AgentRegistry.resetGlobalForTests();
		InternalUrlRouter.resetForTests();
		resetRegisteredArtifactDirsForTests();
		dir = path.join(await fsp.mkdtemp(path.join(os.tmpdir(), "caller-root-ab-")));
		({ rootA, rootB, childA, childB, artifactA, artifactB } = await setupAbRoots(dir));
		readdirs = [];
		spyOnReaddirs(readdirs);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		AgentRegistry.resetGlobalForTests();
		InternalUrlRouter.resetForTests();
		resetRegisteredArtifactDirsForTests();
		await fsp.rm(dir, { recursive: true, force: true });
	});

	it("grep history://Worker serves the caller root's transcript when the global Main is the other root", async () => {
		const registry = AgentRegistry.global();
		await installGlobalMainB(registry, rootB);
		expect(registry.get("Worker")?.sessionFile).toBe(childB);

		const tool = new GrepTool(makeSession(dir, rootA));
		const result = await tool.execute("grep-history-a", { pattern: "secret-A-line", path: "history://Worker" });
		const text = getResultText(result);
		expect(text).toContain("secret-A-line");
		expect(text).not.toContain("secret-B-line");
		expect(registry.get("Worker")?.sessionFile).toBe(childA);

		// A's parked ref now answers directly, without another roster scan.
		const again = await tool.execute("grep-history-a-again", { pattern: "secret-A-line", path: "history://Worker" });
		expect(getResultText(again)).toContain("secret-A-line");
		// A known output also resolves without another roster scan.
		const agent = await tool.execute("grep-agent-a", { pattern: "A OUTPUT", path: "agent://Worker" });
		expect(getResultText(agent)).toContain("A OUTPUT");
		expect(getResultText(agent)).not.toContain("B OUTPUT");
		expect(countReaddirs(readdirs, scanDir(rootA))).toBe(1);
		expect(countReaddirs(readdirs, scanDir(rootB))).toBe(1);
	});

	it("grep agent://Worker serves the caller root's output artifact when the global Main is the other root", async () => {
		const registry = AgentRegistry.global();
		await installGlobalMainB(registry, rootB);

		const tool = new GrepTool(makeSession(dir, rootA));
		const result = await tool.execute("grep-agent-a", { pattern: "A OUTPUT", path: "agent://Worker" });
		expect(getResultText(result)).toContain("A OUTPUT");
		expect(getResultText(result)).not.toContain("B OUTPUT");
	});

	it.each(["parked", "idle"] as const)(
		"discovers the caller root's nested output before a foreign %s match",
		async status => {
			const id = "Lead.Helper";
			const { nestedA, nestedB } = await layOutNestedAb(rootA, rootB, id);
			const registry = AgentRegistry.global();
			await installGlobalMainB(registry, rootB);
			const foreignFile = path.join(nestedB, `${id}.jsonl`);
			expect(registry.get(id)?.sessionFile).toBe(foreignFile);
			expect(registry.get("Lead")).toMatchObject({
				sessionFile: path.join(scanDir(rootB), "Lead.jsonl"),
				status: "parked",
			});
			const liveSession =
				status === "idle" ? ({ isStreaming: false, messages: [] } as unknown as AgentSession) : null;
			if (liveSession) {
				expect(registry.attachSession(id, liveSession, foreignFile)).toBe(true);
				expect(registry.setStatus(id, "idle")).toBe(true);
			}

			const result = await InternalUrlRouter.instance().resolve(`agent://${id}`, { sessionFile: rootA });

			expect({ content: result.content, sourcePath: result.sourcePath }).toEqual({
				content: "A NESTED OUTPUT",
				sourcePath: path.join(nestedA, `${id}.md`),
			});
			if (liveSession) expect(registry.get(id)?.session).toBe(liveSession);
		},
	);

	it.each(["idle", "running", "aborted", "parked"] as const)(
		"history://Lead.Helper serves the caller root's transcript over a foreign %s ref of that id",
		async status => {
			const id = "Lead.Helper";
			const { nestedA, nestedB } = await layOutNestedAb(rootA, rootB, id);
			const registry = AgentRegistry.global();
			await installGlobalMainB(registry, rootB);
			const foreignFile = path.join(nestedB, `${id}.jsonl`);
			const liveSession = makeForeign(registry, id, foreignFile, status);

			const router = InternalUrlRouter.instance();
			const context = { sessionFile: rootA };
			const result = await router.resolve(`history://${id}`, context);
			const localFile = path.join(nestedA, `${id}.jsonl`);

			expect({
				a: result.content.includes("secret-A-line"),
				b: /secret-B-(live-)?line/.test(result.content),
				sourcePath: result.sourcePath,
			}).toEqual({ a: true, b: false, sourcePath: localFile });
			expect(await router.locate(`history://${id}`, context)).toBe(localFile);
			// B's live agent keeps its ref: the caller's read does not take it over.
			if (status !== "parked") {
				expect(registry.get(id)).toMatchObject({ sessionFile: foreignFile, status, session: liveSession });
			}
		},
	);

	it("agent://Lead.Helper serves the caller root's output unmarked while another root's agent of that id runs", async () => {
		const id = "Lead.Helper";
		const { nestedA, nestedB } = await layOutNestedAb(rootA, rootB, id);
		const registry = AgentRegistry.global();
		await installGlobalMainB(registry, rootB);
		const foreignFile = path.join(nestedB, `${id}.jsonl`);
		const liveSession = makeForeign(registry, id, foreignFile, "running");
		expect(registry.isRunning(registry.get(id)!)).toBe(true);

		const router = InternalUrlRouter.instance();
		const context = { sessionFile: rootA };
		const output = path.join(nestedA, `${id}.md`);
		const located = await router.locate(`agent://${id}`, context);
		const result = await router.resolve(`agent://${id}`, context);
		expect({ located, content: result.content, sourcePath: result.sourcePath, notes: result.notes }).toEqual({
			located: output,
			content: "A NESTED OUTPUT",
			sourcePath: output,
			notes: [],
		});
		expect(registry.get(id)?.session).toBe(liveSession);
	});

	it("agent://Lead.Helper marks the caller root's output superseded while the caller root's own agent runs a newer turn", async () => {
		const id = "Lead.Helper";
		const { nestedA } = await layOutNestedAb(rootA, rootB, id);
		const registry = AgentRegistry.global();
		await installGlobalMainB(registry, rootB);
		const ownFile = path.join(nestedA, `${id}.jsonl`);
		registry.register({
			id,
			displayName: id,
			kind: "sub",
			session: liveSessionOf("A", true),
			sessionFile: ownFile,
			status: "running",
		});

		const router = InternalUrlRouter.instance();
		const context = { sessionFile: rootA };
		expect(await router.locate(`agent://${id}`, context)).toBeNull();
		const result = await router.resolve(`agent://${id}`, context);
		expect(result.content).toStartWith(`> \`${id}\` is running a newer turn.`);
		expect(result.content.endsWith("A NESTED OUTPUT")).toBe(true);
		expect(result.sourcePath).toBe(path.join(nestedA, `${id}.md`));
		expect(result.notes).toEqual([`Superseded: ${id} is running a newer turn`]);
	});

	it.each([
		["its output marked superseded", true],
		["its live progress", false],
	] as const)(
		"read agent://Lead.Helper renders the caller agent it chose (%s) though another root's agent takes the name after the choice",
		async (_shape, running) => {
			const id = "Lead.Helper";
			const { nestedA, nestedB } = await layOutNestedAb(rootA, rootB, id);
			if (!running) await fsp.rm(path.join(nestedA, `${id}.md`));
			const registry = AgentRegistry.global();
			await installGlobalMainB(registry, rootB);
			registry.register({
				id,
				displayName: id,
				kind: "sub",
				session: liveSessionOf("A", running),
				sessionFile: path.join(nestedA, `${id}.jsonl`),
				status: running ? "running" : "idle",
			});
			// A lookup after the choice lists A's output dir a second time: B's idle
			// agent holds the name by then.
			const readdirSync = fs.readdirSync;
			let listings = 0;
			spyOn(fs, "readdirSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
				if (String(target) === nestedA && ++listings === 2) {
					registry.unregister(id);
					registry.register({
						id,
						displayName: id,
						kind: "sub",
						session: liveSessionOf("B", false),
						sessionFile: path.join(nestedB, `${id}.jsonl`),
						status: "idle",
					});
				}
				return Reflect.apply(readdirSync, fs, [target, ...rest]);
			}) as typeof fs.readdirSync);

			const tool = new ReadTool({
				...makeSession(dir, rootA),
				getArtifactsDir: () => path.join(dir, "artifacts"),
				allocateOutputArtifact: async toolType => ({
					id: "read-a",
					path: path.join(dir, `read-a.${toolType}.log`),
				}),
			});
			const text = getResultText(await tool.execute("read-agent-a", { path: `agent://${id}` }));
			expect({
				listings,
				superseded: text.includes(`\`${id}\` is running a newer turn.`),
				answer: running ? text.includes("A NESTED OUTPUT") : text.includes(`# ${id} (idle)`),
				own: !running && text.includes("A live progress"),
				foreign: /B live progress|B NESTED OUTPUT/.test(text),
			}).toEqual({ listings: 1, superseded: running, answer: true, own: !running, foreign: false });
		},
	);

	for (const foreignOutput of [false, true]) {
		it.each(["running", "idle", "aborted"] as const)(
			`agent://Lead.Helper shows the caller root's own progress, not another root's %s agent${foreignOutput ? " or its output" : ""}, before the caller's output exists`,
			async status => {
				const id = "Lead.Helper";
				const { nestedA, nestedB } = await layOutNestedAb(rootA, rootB, id);
				const ownFile = path.join(nestedA, `${id}.jsonl`);
				await fsp.rm(path.join(nestedA, `${id}.md`));
				if (!foreignOutput) await fsp.rm(path.join(nestedB, `${id}.md`));
				await fsp.appendFile(
					ownFile,
					`${JSON.stringify({
						type: "message",
						id: "m-progress-A",
						parentId: "m-helper-A",
						timestamp: "2026-08-13T17:14:51.000Z",
						message: {
							role: "assistant",
							content: [{ type: "text", text: "A transcript progress" }],
							stopReason: "stop",
							timestamp: 2,
						},
					})}\n`,
				);
				const registry = AgentRegistry.global();
				await installGlobalMainB(registry, rootB);
				const foreignFile = path.join(nestedB, `${id}.jsonl`);
				const liveSession = makeForeign(registry, id, foreignFile, status);

				const router = InternalUrlRouter.instance();
				const context = { sessionFile: rootA };
				const result = await router.resolve(`agent://${id}`, context);
				expect({
					title: result.content.split("\n", 1)[0],
					own: result.content.includes("A transcript progress"),
					foreign: /B live progress|B NESTED OUTPUT/.test(result.content),
					notes: result.notes,
				}).toEqual({
					title: `# ${id} (on disk)`,
					own: true,
					foreign: false,
					notes: ["No published output; progress from session file (read-only) (on disk)"],
				});
				expect(await router.locate(`agent://${id}`, context)).toBeNull();
				await expect(router.resolve(`agent://${id}/status`, context)).rejects.toThrow(
					`Output ${id} is not published yet (status: on disk)`,
				);
				expect(registry.get(id)).toMatchObject({ sessionFile: foreignFile, status, session: liveSession });
			},
		);
	}

	it.each(["running", "idle", "aborted"] as const)(
		"agent://Lead.Helper serves another root's %s agent once discovery finds no agent of that id in the caller root",
		async status => {
			const id = "Lead.Helper";
			const { nestedA, nestedB } = await layOutNestedAb(rootA, rootB, id);
			await fsp.rm(path.join(nestedA, `${id}.jsonl`));
			await fsp.rm(path.join(nestedA, `${id}.md`));
			const foreignOutput = path.join(nestedB, `${id}.md`);
			await fsp.rm(foreignOutput);
			const registry = AgentRegistry.global();
			await installGlobalMainB(registry, rootB);
			makeForeign(registry, id, path.join(nestedB, `${id}.jsonl`), status);

			const router = InternalUrlRouter.instance();
			const context = { sessionFile: rootA };
			const progress = await router.resolve(`agent://${id}`, context);
			const source = status === "aborted" ? "session file (read-only)" : "live session";
			expect({ title: progress.content.split("\n", 1)[0], notes: progress.notes }).toEqual({
				title: `# ${id} (${status})`,
				notes: [`No published output; progress from ${source} (${status})`],
			});
			// Caller A discovered its tree: A's own Lead was restored over B's.
			expect(registry.get("Lead")?.sessionFile).toBe(path.join(scanDir(rootA), "Lead.jsonl"));

			// The global output fallback serves an id the caller's tree does not
			// have. That output is B's agent's own, so its running turn marks it.
			await Bun.write(foreignOutput, "B NESTED OUTPUT");
			const output = await router.resolve(`agent://${id}`, context);
			expect({
				published: output.content.endsWith("B NESTED OUTPUT"),
				superseded: output.content.startsWith(`> \`${id}\` is running a newer turn.`),
				sourcePath: output.sourcePath,
			}).toEqual({ published: true, superseded: status === "running", sourcePath: foreignOutput });
		},
	);

	it("agent://Worker shows the caller root's header-only Worker, not the output of another root's parked Worker", async () => {
		const registry = AgentRegistry.global();
		await installGlobalMainB(registry, rootB);
		// A header-only transcript is readable, but the roster does not offer it,
		// so B's parked Worker keeps the name after A's discovery.
		await Bun.write(childA, `${sessionHeader("worker-a")}\n`);
		await fsp.rm(artifactA);

		const router = InternalUrlRouter.instance();
		const context = { sessionFile: rootA };
		const result = await router.resolve("agent://Worker", context);
		expect({ title: result.content.split("\n", 1)[0], notes: result.notes }).toEqual({
			title: "# Worker (on disk)",
			notes: ["No published output; progress from session file (read-only) (on disk)"],
		});
		expect(registry.get("Worker")).toMatchObject({ sessionFile: childB, status: "parked" });
		expect((await router.resolve("history://Worker", context)).sourcePath).toBe(childA);
	});

	it("agent://Worker shows the caller root's header-only Worker, not another root's parked Worker that has no output", async () => {
		const registry = AgentRegistry.global();
		await installGlobalMainB(registry, rootB);
		// The roster does not offer A's header-only Worker, so B's parked Worker
		// keeps the name. It is still a different agent from A's own.
		await Bun.write(childA, `${sessionHeader("worker-a")}\n`);
		await fsp.rm(artifactA);
		await fsp.rm(artifactB);

		const router = InternalUrlRouter.instance();
		const context = { sessionFile: rootA };
		const result = await router.resolve("agent://Worker", context);
		expect({ title: result.content.split("\n", 1)[0], notes: result.notes }).toEqual({
			title: "# Worker (on disk)",
			notes: ["No published output; progress from session file (read-only) (on disk)"],
		});
		expect(await router.locate("agent://Worker", context)).toBeNull();
		expect(registry.get("Worker")).toMatchObject({ sessionFile: childB, status: "parked" });
	});

	it("agent://Worker serves another root's output when the caller root has only a differently cased worker", async () => {
		const registry = AgentRegistry.global();
		await installGlobalMainB(registry, rootB);
		makeForeign(registry, "Worker", childB, "idle");
		await fsp.rename(childA, path.join(scanDir(rootA), "worker.jsonl"));
		await fsp.rm(artifactA);

		const result = await InternalUrlRouter.instance().resolve("agent://Worker", { sessionFile: rootA });
		expect({ content: result.content, sourcePath: result.sourcePath }).toEqual({
			content: "B OUTPUT",
			sourcePath: artifactB,
		});
	});

	it("history:// takes an exact id before a differently cased one, and the caller root's case-insensitive match first", async () => {
		const registry = AgentRegistry.global();
		await installGlobalMainB(registry, rootB);
		const lowerA = path.join(scanDir(rootA), "worker.jsonl");
		await fsp.rename(childA, lowerA);

		const router = InternalUrlRouter.instance();
		const context = { sessionFile: rootA };
		expect({
			exactForeign: (await router.resolve("history://Worker", context)).sourcePath,
			exactCaller: (await router.resolve("history://worker", context)).sourcePath,
			looseCaller: (await router.resolve("history://WORKER", context)).sourcePath,
		}).toEqual({ exactForeign: childB, exactCaller: lowerA, looseCaller: lowerA });
	});

	it.each([
		["the child of root A's Planner", "A"],
		["the child of root B's Planner", "B"],
		["with no ancestor that has a transcript", undefined],
	] as const)(
		"a running Worker with no transcript yet, %s, answers agent:// and history:// only for its own tree",
		async (_shape, parentSide) => {
			const side = parentSide ?? "B";
			const registry = AgentRegistry.global();
			await installGlobalMainB(registry, rootB);
			await fsp.rm(artifactA);
			// A ref with no transcript yet is in the tree of its nearest ancestor that has one,
			// and in no tree we know when none has one.
			if (parentSide) {
				registry.register({
					id: "Planner",
					displayName: "Planner",
					kind: "sub",
					session: liveSessionOf(parentSide, false),
					sessionFile: path.join(scanDir(parentSide === "A" ? rootA : rootB), "Planner.jsonl"),
					status: "idle",
				});
			}
			registry.register({
				id: "Worker",
				displayName: "Worker",
				kind: "sub",
				parentId: parentSide ? "Planner" : undefined,
				session: liveSessionOf(side, true),
				sessionFile: null,
				status: "running",
			});

			const router = InternalUrlRouter.instance();
			const context = { sessionFile: rootA };
			const progress = await router.resolve("agent://Worker", context);
			const history = await router.resolve("history://Worker", context);
			expect({
				progress: { title: progress.content.split("\n", 1)[0], notes: progress.notes },
				history: {
					live: history.content.includes(`secret-${side}-live-line`),
					onDisk: history.content.includes("secret-A-line"),
					sourcePath: history.sourcePath,
				},
			}).toEqual(
				side === "A"
					? {
							progress: {
								title: "# Worker (running)",
								notes: ["No published output; progress from live session (running)"],
							},
							history: { live: true, onDisk: false, sourcePath: undefined },
						}
					: {
							progress: {
								title: "# Worker (on disk)",
								notes: ["No published output; progress from session file (read-only) (on disk)"],
							},
							history: { live: false, onDisk: true, sourcePath: childA },
						},
			);
		},
	);

	it("a running Worker with no transcript yet does not mark the caller root's output as a previous run", async () => {
		const registry = AgentRegistry.global();
		await installGlobalMainB(registry, rootB);
		// A ref with no transcript owns no output: nothing shows it published A's Worker.md.
		registry.register({
			id: "Worker",
			displayName: "Worker",
			kind: "sub",
			session: liveSessionOf("A", true),
			sessionFile: null,
			status: "running",
		});

		const router = InternalUrlRouter.instance();
		const context = { sessionFile: rootA };
		const result = await router.resolve("agent://Worker", context);
		expect({
			located: await router.locate("agent://Worker", context),
			content: result.content,
			notes: result.notes,
		}).toEqual({ located: artifactA, content: "A OUTPUT", notes: [] });
	});

	it("agent://Worker shows the caller root's header-only Worker when no agent of that id is registered", async () => {
		const registry = AgentRegistry.global();
		// Only root A is registered, and nothing names a Worker.
		registry.register({
			id: MAIN_AGENT_ID,
			displayName: MAIN_AGENT_ID,
			kind: "main",
			session: null,
			sessionFile: rootA,
			status: "running",
		});
		await Bun.write(childA, `${sessionHeader("worker-a")}\n`);
		await fsp.rm(artifactA);

		const router = InternalUrlRouter.instance();
		const context = { sessionFile: rootA };
		const result = await router.resolve("agent://Worker", context).catch((error: unknown) => String(error));
		expect({
			registered: registry.get("Worker"),
			title: typeof result === "string" ? result : result.content.split("\n", 1)[0],
			history: (await router.resolve("history://Worker", context)).sourcePath,
		}).toEqual({ registered: undefined, title: "# Worker (on disk)", history: childA });
	});

	it("history://Worker takes the caller root's unregistered worker transcript before another root's stored Worker", async () => {
		const registry = AgentRegistry.global();
		registry.register({
			id: MAIN_AGENT_ID,
			displayName: MAIN_AGENT_ID,
			kind: "main",
			session: null,
			sessionFile: rootA,
			status: "running",
		});
		// B's stored Worker is in a searched dir, but no B agent is registered.
		registerArtifactsDir(scanDir(rootB));
		// A's worker has only a header, so the roster registers none.
		const lowerA = path.join(scanDir(rootA), "worker.jsonl");
		await fsp.rm(childA);
		await Bun.write(lowerA, `${sessionHeader("worker-a")}\n`);

		const router = InternalUrlRouter.instance();
		const context = { sessionFile: rootA };
		const caller = (await router.resolve("history://Worker", context)).sourcePath;
		await fsp.rm(lowerA);
		const stored = (await router.resolve("history://Worker", context)).sourcePath;
		expect({ registered: [registry.get("Worker"), registry.get("worker")], caller, stored }).toEqual({
			registered: [undefined, undefined],
			caller: lowerA,
			stored: childB,
		});
	});

	it("history://Worker renders the caller root's Worker it chose though that ref then moves to another root's transcript", async () => {
		const registry = AgentRegistry.global();
		await installGlobalMainB(registry, rootB);
		registry.register({
			id: "Worker",
			displayName: "Worker",
			kind: "sub",
			session: liveSessionOf("A", false),
			sessionFile: childA,
			status: "idle",
		});
		// The lookup checked A's ref; before the read renders, the same ref takes B's transcript and session.
		const lookOnceMore = persistedAgents.lookOnceMore;
		let moved = false;
		spyOn(persistedAgents, "lookOnceMore").mockImplementation((async (...args: Parameters<typeof lookOnceMore>) => {
			const found = await lookOnceMore(...args);
			moved = registry.attachSession("Worker", liveSessionOf("B", false), childB);
			return found;
		}) as typeof lookOnceMore);

		const result = await InternalUrlRouter.instance().resolve("history://Worker", { sessionFile: rootA });
		expect({
			moved,
			sourcePath: result.sourcePath,
			own: result.content.includes("secret-A-live-line"),
			foreign: result.content.includes("secret-B-live-line"),
		}).toEqual({ moved: true, sourcePath: childA, own: true, foreign: false });
	});

	it("agent://Worker marks the caller root's output by what its own agent did at the choice, though that ref then moves to another root's running agent", async () => {
		const registry = AgentRegistry.global();
		await installGlobalMainB(registry, rootB);
		registry.register({
			id: "Worker",
			displayName: "Worker",
			kind: "sub",
			session: liveSessionOf("A", false),
			sessionFile: childA,
			status: "idle",
		});
		// After the choice, as the output is read: the same ref takes B's transcript and runs.
		const file = Bun.file;
		let moved = false;
		spyOn(Bun, "file").mockImplementation(((target: string, ...rest: unknown[]) => {
			if (!moved && target === artifactA) {
				moved =
					registry.attachSession("Worker", liveSessionOf("B", true), childB) &&
					registry.setStatus("Worker", "running");
			}
			return Reflect.apply(file, Bun, [target, ...rest]);
		}) as typeof Bun.file);

		const result = await InternalUrlRouter.instance().resolve("agent://Worker", { sessionFile: rootA });
		expect({ moved, content: result.content, notes: result.notes }).toEqual({
			moved: true,
			content: "A OUTPUT",
			notes: [],
		});
	});

	it.each(["agent://Worker", "agent://Worker:1-100"])(
		"grep %s searches the one agent it chose, though another root's agent takes the name during the call",
		async url => {
			const registry = AgentRegistry.global();
			await installGlobalMainB(registry, rootB);
			await fsp.rm(artifactA);
			await fsp.rm(artifactB);
			await fsp.rm(childA);
			const progressOf = (marker: string) =>
				({
					isStreaming: false,
					messages: [
						{ role: "assistant", content: [{ type: "text", text: marker }], stopReason: "stop", timestamp: 2 },
					],
				}) as unknown as AgentSession;
			const register = (side: "A" | "B") =>
				registry.register({
					id: "Worker",
					displayName: "Worker",
					kind: "sub",
					session: progressOf(`ROUTE_FROM_${side}`),
					sessionFile: side === "A" ? childA : childB,
					status: "idle",
				});
			registry.unregister("Worker");
			register("A");
			// Once the first file operation has chosen A, B's live Worker takes the name.
			const route = AgentProtocolHandler.prototype.route;
			let routes = 0;
			spyOn(AgentProtocolHandler.prototype, "route").mockImplementation(async function (
				this: AgentProtocolHandler,
				...args: Parameters<typeof route>
			) {
				const routed = await Reflect.apply(route, this, args);
				if (++routes === 1) {
					registry.unregister("Worker");
					register("B");
				}
				return routed;
			});

			const tool = new GrepTool(makeSession(dir, rootA));
			const text = getResultText(await tool.execute("grep-route", { pattern: "ROUTE_FROM_[AB]", path: url }));
			expect({ routes, own: text.includes("ROUTE_FROM_A"), foreign: text.includes("ROUTE_FROM_B") }).toEqual({
				routes: 1,
				own: true,
				foreign: false,
			});
		},
	);

	it.each([false, true])(
		"history://Worker read on a real worker answers the caller root's transcript (another root's Worker registers after the registry answered none twice: %p)",
		async swap => {
			const registry = AgentRegistry.global();
			registry.register({
				id: MAIN_AGENT_ID,
				displayName: MAIN_AGENT_ID,
				kind: "main",
				session: null,
				sessionFile: rootA,
				status: "running",
			});
			// A's Worker has only a header, so the roster registers none.
			await Bun.write(childA, `${sessionHeader("worker-a")}\n`);
			await ensurePersistedRoster(registry, rootA);
			expect(registry.get("Worker")).toBeUndefined();
			const fixture = await startServiceWorker<UrlReadProbe>(
				new URL("../fixtures/url-read-worker.ts", import.meta.url),
				[identityThreadService, agentsThreadService],
			);
			const list = registry.list.bind(registry);
			let empty = 0;
			let registered = false;
			spyOn(registry, "list").mockImplementation(() => {
				const refs = list();
				if (swap && !registered && !refs.some(ref => ref.id === "Worker") && ++empty === 2) {
					registered = true;
					registry.register({
						id: "Worker",
						displayName: "Worker",
						kind: "sub",
						session: liveSessionOf("B", false),
						sessionFile: childB,
						status: "idle",
					});
				}
				return refs;
			});
			try {
				const result = await fixture.probe.read("history://Worker", rootA);
				expect({ registered, source: result.source, error: result.error }).toEqual({
					registered: swap,
					source: childA,
					error: undefined,
				});
			} finally {
				await fixture.stop();
			}
		},
	);

	describe("a read renders one snapshot, never a live object", () => {
		/** A conversation: a user line and an assistant reply naming `text`. */
		function conversation(text: string): unknown[] {
			return [
				{ role: "user", content: `asked ${text}`, timestamp: 1 },
				{ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: 2 },
			];
		}

		/**
		 * A live session handle on `sessionFile` holding the conversation `text`.
		 * `moveTo` reattaches the same handle to another conversation in place, as
		 * the SDK does when its transcript changes: same object, new transcript and
		 * messages. It is registered as a session of this thread, so a worker
		 * reaches it through the session bridge.
		 */
		function reattachableSession(sessionFile: string, text: string, instanceKey: string) {
			const handle = {
				instanceKey,
				isStreaming: false,
				sessionFile,
				messages: conversation(text),
				// What a worker's read of the registry asks a session (its artifacts dir) through the bridge.
				sessionManager: { getArtifactsDir: () => null, getSessionFile: () => handle.sessionFile },
			};
			registerLocalSession(handle as unknown as AgentSession);
			return {
				handle: handle as unknown as AgentSession,
				moveTo(file: string, nextText: string): void {
					handle.sessionFile = file;
					// In place: a reference kept to the array is no copy of the conversation chosen.
					handle.messages.splice(0, handle.messages.length, ...conversation(nextText));
				},
			};
		}

		/**
		 * Run `change` right after the registry answers the read's `n`th snapshot
		 * of Worker, ahead of anything else the read does. A snapshot is one
		 * `readSnapshot` call; on a registry without one (this change's earlier
		 * version), it is the `isRunning` call each of its snapshots made.
		 */
		function afterSnapshot(registry: AgentRegistryApi, n: number, change: () => void): void {
			const method = "readSnapshot" in registry ? "readSnapshot" : "isRunning";
			const methods = registry as unknown as Record<string, (arg: { id: string }) => unknown>;
			const original = methods[method]!.bind(registry);
			let calls = 0;
			spyOn(methods, method).mockImplementation((arg: { id: string }) => {
				const answer = original(arg);
				if (arg.id === "Worker" && ++calls === n) queueMicrotask(change);
				return answer;
			});
		}

		/** Register A's live Worker on `session`, with no output of its own, so a read answers with its conversation. */
		async function liveCallerWorker(registry: AgentRegistryApi, key: string) {
			await installGlobalMainB(registry, rootB);
			await fsp.rm(artifactA);
			const session = reattachableSession(childA, "TEXT_ON_A_AT_CHOICE", key);
			registry.register({
				id: "Worker",
				displayName: "Worker",
				kind: "sub",
				session: session.handle,
				sessionFile: childA,
				status: "idle",
			});
			// After the read chose A's Worker, the same handle moves to B's conversation.
			const moveToB = () => {
				session.moveTo(childB, "TEXT_ON_B_AFTER_MOVE");
				registry.attachSession("Worker", session.handle, childB);
			};
			return moveToB;
		}

		it.each([
			["history", 1],
			["agent", 2],
		] as const)(
			"%s://Worker renders the conversation it chose though the same live session then moves to another root's conversation",
			async (scheme, n) => {
				const registry = AgentRegistry.global();
				afterSnapshot(registry, n, await liveCallerWorker(registry, `test-main:reattach-${scheme}`));

				const result = await InternalUrlRouter.instance().resolve(`${scheme}://Worker`, { sessionFile: rootA });
				expect({
					moved: registry.get("Worker")?.sessionFile,
					own: result.content.includes("TEXT_ON_A_AT_CHOICE"),
					foreign: result.content.includes("TEXT_ON_B_AFTER_MOVE"),
					sourcePath: result.sourcePath,
				}).toEqual({
					moved: childB,
					own: true,
					foreign: false,
					sourcePath: scheme === "history" ? childA : undefined,
				});
			},
		);

		it.each([
			["history", 1],
			["agent", 2],
		] as const)(
			"%s://Worker read on a real worker renders the conversation it chose though the same live session then moves to another root's conversation",
			async (scheme, n) => {
				const registry = AgentRegistry.global();
				const moveToB = await liveCallerWorker(registry, `test-main:reattach-worker-${scheme}`);
				const fixture = await startServiceWorker<UrlReadProbe>(
					new URL("../fixtures/url-read-worker.ts", import.meta.url),
					[identityThreadService, agentsThreadService],
				);
				afterSnapshot(registry, n, moveToB);
				try {
					const result = await fixture.probe.read(`${scheme}://Worker`, rootA);
					expect({
						moved: registry.get("Worker")?.sessionFile,
						own: result.content?.includes("TEXT_ON_A_AT_CHOICE"),
						foreign: result.content?.includes("TEXT_ON_B_AFTER_MOVE"),
						sourcePath: result.source,
						error: result.error,
					}).toEqual({
						moved: childB,
						own: true,
						foreign: false,
						sourcePath: scheme === "history" ? childA : undefined,
						error: undefined,
					});
				} finally {
					await fixture.stop();
				}
			},
		);

		it("agent://Worker read on a real worker takes its output's owner and running state in one call, so another root's running agent that takes the ref between calls marks nothing", async () => {
			const registry = AgentRegistry.global();
			await installGlobalMainB(registry, rootB);
			registry.register({
				id: "Worker",
				displayName: "Worker",
				kind: "sub",
				session: liveSessionOf("A", false),
				sessionFile: childA,
				status: "idle",
			});
			const fixture = await startServiceWorker<UrlReadProbe>(
				new URL("../fixtures/url-read-worker.ts", import.meta.url),
				[identityThreadService, agentsThreadService],
			);
			// A call that asks main only for Worker's running state, apart from the call
			// that gave the transcript: as the second reaches main, the same ref moves to
			// B's running agent, which is what may happen between two calls.
			const methods = registry as unknown as Record<string, (...args: unknown[]) => unknown>;
			let inSnapshot = 0;
			if ("readSnapshot" in registry) {
				const readSnapshot = methods.readSnapshot!.bind(registry);
				spyOn(methods, "readSnapshot").mockImplementation((...args: unknown[]) => {
					inSnapshot++;
					try {
						return readSnapshot(...args);
					} finally {
						inSnapshot--;
					}
				});
			}
			const isRunning = registry.isRunning.bind(registry);
			let separateRunningCalls = 0;
			spyOn(registry, "isRunning").mockImplementation(ref => {
				if (inSnapshot === 0 && ref.id === "Worker" && ++separateRunningCalls === 2) {
					registry.attachSession("Worker", liveSessionOf("B", true), childB);
					registry.setStatus("Worker", "running");
				}
				return isRunning(ref);
			});
			try {
				const result = await fixture.probe.read("agent://Worker", rootA);
				expect({
					separateRunningCalls,
					content: result.content,
					notes: result.notes,
					source: result.source,
				}).toEqual({ separateRunningCalls: 0, content: "A OUTPUT", notes: [], source: artifactA });
			} finally {
				await fixture.stop();
			}
		});

		it("a read copies live messages only for the agent it renders: none for a transcript, an output or a located path, one copy for a live render", async () => {
			const registry = AgentRegistry.global();
			await installGlobalMainB(registry, rootB);
			await fsp.rm(artifactA);
			// A's Worker has only a header: the roster registers none, and B's Worker holds the name.
			await Bun.write(childA, `${sessionHeader("worker-a")}\n`);
			// B's Worker is live, with 8 MiB of messages.
			const bigText = `BIG_B_TEXT${"x".repeat(8 * 1024 * 1024)}`;
			const bigMessages = [
				{ role: "assistant", content: [{ type: "text", text: bigText }], stopReason: "stop", timestamp: 2 },
			];
			const bigSession = {
				instanceKey: "test-main:big-b-worker",
				isStreaming: false,
				messages: bigMessages,
				sessionManager: { getArtifactsDir: () => null, getSessionFile: () => childB },
			};
			registerLocalSession(bigSession as unknown as AgentSession);
			expect(registry.attachSession("Worker", bigSession as unknown as AgentSession, childB)).toBe(true);
			expect(registry.setStatus("Worker", "idle")).toBe(true);
			const oneCopy = JSON.stringify(bigMessages).length;

			// The message bytes each snapshot reply of Worker carries to the worker.
			let copied = 0;
			const readSnapshot = registry.readSnapshot.bind(registry);
			spyOn(registry, "readSnapshot").mockImplementation(query => {
				const seen = readSnapshot(query);
				if (query.id === "Worker") {
					for (const snapshot of new Set([seen.exact, ...seen.loose, seen.chosen])) {
						if (snapshot?.messages) copied += JSON.stringify(snapshot.messages).length;
					}
				}
				return seen;
			});
			const fixture = await startServiceWorker<UrlReadProbe>(
				new URL("../fixtures/url-read-worker.ts", import.meta.url),
				[identityThreadService, agentsThreadService],
			);
			try {
				const measure = async (url: string) => {
					copied = 0;
					const result = await fixture.probe.read(url, rootA);
					return {
						source: result.source,
						head: (result.content ?? result.error ?? "").split("\n", 1)[0]!.slice(0, 40),
						copies: copied / oneCopy,
					};
				};
				const historyOfCallerTranscript = await measure("history://Worker");
				await fsp.rm(childA);
				const agentOfForeignOutput = await measure("agent://Worker");
				const historyOfForeignLive = await measure("history://Worker");
				// A located path is the whole answer: nothing renders the live messages.
				const locate = async (url: string) => {
					copied = 0;
					const located = await InternalUrlRouter.instance().locate(url, { sessionFile: rootA });
					return { located, copies: copied / oneCopy };
				};
				const historyLocate = await locate("history://Worker");
				await fsp.rm(artifactB);
				const agentLocate = await locate("agent://Worker");
				// The control: the same agent's progress renders its live messages, once.
				const agentOfForeignLive = await measure("agent://Worker");
				expect({
					historyOfCallerTranscript,
					agentOfForeignOutput,
					historyOfForeignLive,
					historyLocate,
					agentLocate,
					agentOfForeignLive,
				}).toEqual({
					historyOfCallerTranscript: { source: childA, head: "# Worker (on disk)", copies: 0 },
					agentOfForeignOutput: { source: artifactB, head: "B OUTPUT", copies: 0 },
					historyOfForeignLive: { source: childB, head: "# Worker (idle)", copies: 1 },
					historyLocate: { located: childB, copies: 0 },
					agentLocate: { located: null, copies: 0 },
					agentOfForeignLive: { source: undefined, head: "# Worker (idle)", copies: 1 },
				});
			} finally {
				await fixture.stop();
			}
		});

		it("read agent://Worker:img on a progress answer refuses the selector without looking the id up again", async () => {
			const registry = AgentRegistry.global();
			await liveCallerWorker(registry, "test-main:img-progress");
			const route = spyOn(AgentProtocolHandler.prototype, "route");
			const locate = spyOn(AgentProtocolHandler.prototype, "locate");
			const tool = new ReadTool({
				...makeSession(dir, rootA),
				getArtifactsDir: () => path.join(dir, "artifacts"),
				allocateOutputArtifact: async toolType => ({
					id: "read-img",
					path: path.join(dir, `read-img.${toolType}.log`),
				}),
			});
			const outcome = await tool.execute("read-agent-img", { path: "agent://Worker:img" }).then(
				result => getResultText(result),
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			expect({ outcome, routes: route.mock.calls.length, locates: locate.mock.calls.length }).toEqual({
				outcome: "The ':img' selector requires a file-backed path.",
				routes: 1,
				locates: 0,
			});
		});
	});

	it("agent://Worker shows the caller root's own transcript when another root's live Worker registers during the output scan", async () => {
		const registry = AgentRegistry.global();
		// Only root A is registered, so the output scan lists no other root's folder.
		registry.register({
			id: MAIN_AGENT_ID,
			displayName: MAIN_AGENT_ID,
			kind: "main",
			session: null,
			sessionFile: rootA,
			status: "running",
		});
		// A header-only transcript is readable, but the roster does not offer it.
		await Bun.write(childA, `${sessionHeader("worker-a")}\n`);
		await fsp.rm(artifactA);
		await ensurePersistedRoster(registry, rootA);
		expect(registry.get("Worker")).toBeUndefined();
		const readdirSync = fs.readdirSync;
		let registered = false;
		spyOn(fs, "readdirSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
			if (!registered && String(target) === scanDir(rootA)) {
				registered = true;
				registry.register({
					id: "Worker",
					displayName: "Worker",
					kind: "sub",
					session: liveSessionOf("B", false),
					sessionFile: childB,
					status: "idle",
				});
			}
			return Reflect.apply(readdirSync, fs, [target, ...rest]);
		}) as typeof fs.readdirSync);

		const result = await InternalUrlRouter.instance().resolve("agent://Worker", { sessionFile: rootA });
		expect(registered).toBe(true);
		expect({ title: result.content.split("\n", 1)[0], notes: result.notes }).toEqual({
			title: "# Worker (on disk)",
			notes: ["No published output; progress from session file (read-only) (on disk)"],
		});
	});

	it("bash opens the caller root's agent:// output when the global Main is the other root", async () => {
		const registry = AgentRegistry.global();
		await installGlobalMainB(registry, rootB);
		const open = { read: true, write: false, append: false, truncate: false, create: false, createNew: false };
		const openWorker = (context: { cwd: string; sessionFile?: string }) =>
			new InternalUrlFilesystem({ context, tier: "exec" }).handle({
				op: ShellFsOp.Open,
				path: "agent://Worker",
				open,
			});

		expect((await openWorker({ cwd: dir, sessionFile: rootA })).local).toBe(artifactA);

		// No caller session file: keep the pre-existing global behavior (B's
		// Main-owned dir wins) instead of guessing a caller root.
		expect((await openWorker({ cwd: dir })).local).toBe(artifactB);
	});

	it("switching the caller root switches which root's history and agent output win", async () => {
		const registry = AgentRegistry.global();
		await installGlobalMainB(registry, rootB);

		// Caller A: A's refs replace B's and A's output wins.
		const toolA = new GrepTool(makeSession(dir, rootA));
		const aHistory = await toolA.execute("grep-history-a", { pattern: "secret-A-line", path: "history://Worker" });
		expect(getResultText(aHistory)).toContain("secret-A-line");
		expect(getResultText(aHistory)).not.toContain("secret-B-line");
		const aAgent = await toolA.execute("grep-agent-a", { pattern: "A OUTPUT", path: "agent://Worker" });
		expect(getResultText(aAgent)).toContain("A OUTPUT");

		// Caller B: A's re-scan superseded B's latch, so B re-scans exactly
		// once and B's transcript + output win again.
		const toolB = new GrepTool(makeSession(dir, rootB));
		const bHistory = await toolB.execute("grep-history-b", { pattern: "secret-B-line", path: "history://Worker" });
		expect(getResultText(bHistory)).toContain("secret-B-line");
		expect(getResultText(bHistory)).not.toContain("secret-A-line");
		expect(registry.get("Worker")?.sessionFile).toBe(childB);
		const bAgent = await toolB.execute("grep-agent-b", { pattern: "B OUTPUT", path: "agent://Worker" });
		expect(getResultText(bAgent)).toContain("B OUTPUT");
		expect(getResultText(bAgent)).not.toContain("A OUTPUT");

		expect(countReaddirs(readdirs, scanDir(rootA))).toBe(1);
		expect(countReaddirs(readdirs, scanDir(rootB))).toBe(2);
	});

	it("a caller root with no artifacts falls back gracefully to the global registry", async () => {
		const registry = AgentRegistry.global();
		await installGlobalMainB(registry, rootB);

		// Caller C's session file points at a root whose artifacts dir was
		// never created: nothing caller-specific exists, so resolution must
		// not crash and keeps serving the global best effort (B's refs).
		const rootC = path.join(dir, "c", "main.jsonl");
		const tool = new GrepTool(makeSession(dir, rootC));
		const history = await tool.execute("grep-history-c", { pattern: "secret-B-line", path: "history://Worker" });
		expect(getResultText(history)).toContain("secret-B-line");
		const agent = await tool.execute("grep-agent-c", { pattern: "B OUTPUT", path: "agent://Worker" });
		expect(getResultText(agent)).toContain("B OUTPUT");
	});

	it("agent://Worker/<field> pairs the sidecar with the SAME root as the matched Worker.md", async () => {
		const registry = AgentRegistry.global();
		await installGlobalMainB(registry, rootB);

		// Root A has no sidecar; root B has one with a different payload. A's
		// caller must never answer with B's sidecar.
		await fsp.writeFile(path.join(dir, "a", "main", "Worker.md"), JSON.stringify({ count: 1 }));
		await fsp.writeFile(path.join(dir, "b", "main", "Worker.md"), JSON.stringify({ count: 2 }));
		await fsp.writeFile(path.join(dir, "b", "main", "Worker.json"), JSON.stringify({ count: 2 }));

		const router = InternalUrlRouter.instance();
		const resource = await router.resolve("agent://Worker/count", { sessionFile: rootA });
		expect(JSON.parse(resource.content)).toBe(1);
		expect(resource.sourcePath?.endsWith(path.join("a", "main", "Worker.md"))).toBe(true);
	});

	it("agent://Worker/<field> reads the matched Worker.md's own sidecar past a stray Worker.json in an earlier dir", async () => {
		const registry = AgentRegistry.global();
		await installGlobalMainB(registry, rootB);

		// The caller's root A comes first and holds only a stray sidecar (no
		// Worker of its own: no transcript, no Worker.md); the output and its
		// own sidecar are in root B, which the global fallback serves. The
		// lookup must read B's sidecar, not give up on it because the first
		// sidecar it met belongs to another directory.
		await fsp.rm(childA, { force: true });
		await fsp.rm(path.join(dir, "a", "main", "Worker.md"), { force: true });
		await fsp.writeFile(path.join(dir, "a", "main", "Worker.json"), JSON.stringify({ count: 9 }));
		await fsp.writeFile(path.join(dir, "b", "main", "Worker.md"), "B OUTPUT, not JSON");
		await fsp.writeFile(path.join(dir, "b", "main", "Worker.json"), JSON.stringify({ count: 2 }));

		const router = InternalUrlRouter.instance();
		const resource = await router.resolve("agent://Worker/count", { sessionFile: rootA });
		expect(JSON.parse(resource.content)).toBe(2);
		expect(resource.sourcePath?.endsWith(path.join("b", "main", "Worker.json"))).toBe(true);
	});

	it("agent://Worker answers with the caller root's own unpublished Worker, never another root's output and sidecar", async () => {
		const registry = AgentRegistry.global();
		await installGlobalMainB(registry, rootB);

		// A has its own Worker (transcript, no Worker.md yet); B's Worker
		// published an output and a sidecar. B's result is a different agent's.
		await fsp.rm(path.join(dir, "a", "main", "Worker.md"), { force: true });
		await fsp.writeFile(path.join(dir, "a", "main", "Worker.json"), JSON.stringify({ count: 9 }));
		await fsp.writeFile(path.join(dir, "b", "main", "Worker.md"), "B OUTPUT, not JSON");
		await fsp.writeFile(path.join(dir, "b", "main", "Worker.json"), JSON.stringify({ count: 2 }));

		const router = InternalUrlRouter.instance();
		const context = { sessionFile: rootA };
		await expect(router.resolve("agent://Worker/count", context)).rejects.toThrow(
			"Output Worker is not published yet (status: parked)",
		);
		const progress = await router.resolve("agent://Worker", context);
		expect({ title: progress.content.split("\n", 1)[0], notes: progress.notes }).toEqual({
			title: "# Worker (parked)",
			notes: ["No published output; progress from session file (read-only) (parked)"],
		});
		expect(registry.get("Worker")?.sessionFile).toBe(childA);
		expect(await router.locate("agent://Worker", context)).toBeNull();
	});
});
