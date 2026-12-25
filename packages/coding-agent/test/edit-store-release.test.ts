/**
 * Every in-process subagent has its own read-snapshot stores, so their ceiling is paid once per live store (32
 * subagents reading seventy 1 MB files each held about 2.6 GB). The native ceiling is 16 MiB a store, a finished
 * run empties its session's stores while the subagent idles, and an edit whose snapshot went re-reads first. Only
 * snapshots go: a named cut stays for a later turn, and an advisor's review keeps its reads until it settles. A
 * call cancelled with its run, or abandoned at its deadline, records nothing when its read finishes late.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockHandler, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import {
	type EditStoreOwner,
	editStoreForCall,
	estimateEditStoreBytes,
	getEditStore,
	trackEditStores,
} from "@oh-my-pi/pi-coding-agent/edit/store";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { type ExecutorOptions, runSubagentFollowUpTurn, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { EditStore } from "@oh-my-pi/pi-natives";
import { formatHashlineHeader } from "@oh-my-pi/pi-tui/tools/hashline-format";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { localSession } from "./helpers/local-session";

const MEGABYTE = 1024 * 1024;
/** One more mebibyte of other reads than the 16 MiB ceiling holds. */
const FILLERS = 17;
const AGENT_ID = "SnapshotReader";
const MOCK_API_SOURCE = "test/edit-store-release";
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
const SOURCE = "export function value(): number {\n\treturn 1;\n}\n";

let savedEnv: Record<string, string | undefined> = {};
let root: string;

function restoreEnvValue(key: string, value: string | undefined): void {
	if (value === undefined) {
		delete process.env[key];
		delete Bun.env[key];
		return;
	}
	process.env[key] = value;
	Bun.env[key] = value;
}

beforeEach(() => {
	savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-edit-store-release-"));
	const home = path.join(root, "home");
	fs.mkdirSync(home, { recursive: true });
	restoreEnvValue("HOME", home);
	vi.spyOn(os, "homedir").mockReturnValue(home);
	setAgentDir(path.join(home, ".omp", "agent"));
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	registerMockApi(MOCK_API_SOURCE);
});

afterEach(async () => {
	await AgentLifecycleManager.global().dispose();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	unregisterCustomApis(MOCK_API_SOURCE);
	vi.restoreAllMocks();
	resetSettingsForTest();
	for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
	__resetDirsFromEnvForTests();
	AgentStorage.close();
	closeModelCache();
	await removeWithRetries(root);
});

describe("read-snapshot store ceiling", () => {
	it("a store keeps at most 16 MiB, evicting the least recently read file first", () => {
		const store = new EditStore();
		try {
			const megabyte = `${"x".repeat(MEGABYTE - 1)}\n`;
			for (let index = 0; index < FILLERS; index++) store.recordSnapshot(`/tmp/omp-ceiling-${index}.txt`, megabyte);
			expect(store.headHash("/tmp/omp-ceiling-0.txt")).toBeNull();
			expect(store.headHash(`/tmp/omp-ceiling-${FILLERS - 1}.txt`)).not.toBeNull();
			expect(store.retainedBytes()).toBeLessThanOrEqual(16 * MEGABYTE);
		} finally {
			store.close();
		}
	});

	it("a call records in the session's store while its signal is live, and keeps nothing once it aborted", () => {
		const owner: EditStoreOwner = {};
		const call = new AbortController();
		try {
			expect(editStoreForCall(owner, undefined)).toBe(getEditStore(owner));
			expect(editStoreForCall(owner, call.signal)).toBe(getEditStore(owner));
			call.abort();
			const late = editStoreForCall(owner, call.signal);
			expect(late).not.toBe(getEditStore(owner));
			expect(late.recordSnapshot("/tmp/omp-aborted-call.txt", "late\n")).toEqual(expect.any(String));
			expect(late.retainedBytes()).toBe(0);
			expect(getEditStore(owner).retainedBytes()).toBe(0);
		} finally {
			getEditStore(owner).close();
		}
	});

	it("an edit whose snapshot was evicted from a file changed since is refused, and goes through after a re-read", async () => {
		const cwd = path.join(root, "work");
		fs.mkdirSync(cwd, { recursive: true });
		const target = path.join(cwd, "value.ts");
		fs.writeFileSync(target, SOURCE);
		const settings = await Settings.loadIsolated({ cwd, agentDir: path.join(root, "agent"), inMemory: true });
		const session = {
			cwd,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getActiveModelString: () => "openai/gpt-5.6",
			enableLsp: false,
			settings,
			getArtifactsDir: () => null,
			getSessionId: () => null,
			getPlanModeState: () => undefined,
		} as unknown as ToolSession;
		const read = new ReadTool(session);
		const edit = new EditTool(session, "hashline");
		const store = getEditStore(session);
		try {
			await read.execute("read-1", { path: "value.ts" });
			const tag = store.headHash(target);
			if (!tag) throw new Error("Expected the read to record a snapshot");
			// Other reads fill the ceiling; the target is the least recently read.
			const filler = `${"y".repeat(MEGABYTE - 1)}\n`;
			for (let index = 0; index < FILLERS; index++) {
				store.recordSnapshot(path.join(cwd, `filler-${index}.txt`), filler);
			}
			expect(store.headHash(target)).toBeNull();
			// Someone else moves the line. With the snapshot kept, the edit would be carried to its new place;
			// without it, the edit must not land on line 2 of the new text.
			const shifted = `// one\n// two\n${SOURCE}`;
			fs.writeFileSync(target, shifted);

			const stale = `${formatHashlineHeader("value.ts", tag)}\nPUT 2-2:\n+\treturn 2;`;
			await edit.execute("edit-1", { input: stale }).catch(() => undefined);
			expect(fs.readFileSync(target, "utf8")).toBe(shifted);

			await read.execute("read-2", { path: "value.ts" });
			const reread = store.headHash(target);
			if (!reread) throw new Error("Expected the re-read to record a snapshot");
			expect(reread).not.toBe(tag);
			await edit.execute("edit-2", { input: `${formatHashlineHeader("value.ts", reread)}\nPUT 4-4:\n+\treturn 2;` });
			expect(fs.readFileSync(target, "utf8")).toBe(shifted.replace("return 1;", "return 2;"));
		} finally {
			store.close();
		}
	});
});

describe("a finished subagent's read snapshots", () => {
	it("are gone while it idles, and a later read records again", async () => {
		const cwd = path.join(root, "home", "work");
		fs.mkdirSync(cwd, { recursive: true });
		const target = path.join(cwd, "data.txt");
		fs.writeFileSync(target, `${"z".repeat(MEGABYTE - 1)}\n`);
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("mock", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		let turn = 0;
		let heldDuringRun: string | null | undefined;
		let bytesDuringRun = 0;
		const mock = createMockModel({
			handler: context => {
				if (!(context.tools ?? []).some(tool => tool.name === "yield")) return { content: ["label"] };
				turn++;
				if (turn === 1) return { content: [{ type: "toolCall", name: "read", arguments: { path: "data.txt" } }] };
				const live = localSession(AgentRegistry.global().get(AGENT_ID)?.session);
				const toolSession: ToolSession = Reflect.get(live.getToolByName("read") ?? {}, "session");
				heldDuringRun = toolSession.editStore?.headHash(target);
				bytesDuringRun = toolSession.editStore?.retainedBytes() ?? 0;
				return { content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data: "done" } }] };
			},
		});
		const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
		vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
		try {
			const result = await runSubprocess({
				cwd,
				artifactsDir: path.join(root, "artifacts"),
				agent: {
					name: "task",
					description: "test",
					systemPrompt: "test",
					tools: ["read", "edit"],
					source: "bundled",
				},
				task: "read data.txt",
				index: 0,
				id: AGENT_ID,
				modelOverride: "mock/mock-model",
				authStorage,
				modelRegistry,
				settings: Settings.isolated({
					// Never parked: the subagent idles with its session for the whole test.
					"task.agentIdleTtlMs": 0,
					// Reads mint hashline tags, and so record snapshots.
					"edit.mode": "hashline",
					"async.enabled": false,
					"compaction.enabled": false,
					"retry.enabled": false,
					"todo.enabled": false,
					"todo.reminders": false,
					"advisor.enabled": false,
					modelRoles: { default: "mock/mock-model" },
				}),
				enableLsp: false,
				enableMCP: false,
				enableIrc: false,
			});
			expect({ exitCode: result.exitCode, error: result.error }).toEqual({ exitCode: 0, error: undefined });
		} finally {
			authStorage.close();
		}
		// Control: the run's read recorded its snapshot while the run went on.
		expect(heldDuringRun).toEqual(expect.any(String));
		expect(bytesDuringRun).toBeGreaterThanOrEqual(MEGABYTE);
		const ref = AgentRegistry.global().get(AGENT_ID);
		expect(ref?.status).toBe("idle");
		const idle = localSession(ref?.session);
		const toolSession: ToolSession = Reflect.get(idle.getToolByName("read") ?? {}, "session");
		const store = getEditStore(toolSession);
		expect(store.headHash(target)).toBeNull();
		expect(store.retainedBytes()).toBe(0);
		// Emptied, not closed: the next turn's read records again.
		expect(store.recordSnapshotFile(target)).toBe(heldDuringRun ?? "");
		expect(store.headHash(target)).toBe(heldDuringRun ?? "");
	}, 30_000);
});

describe("a subagent's read snapshots across its turns", () => {
	const TEXT = "alpha\nbravo\ncharlie\n";
	const READER: AgentDefinition = {
		name: "task",
		description: "test",
		systemPrompt: "test",
		tools: ["read", "edit"],
		source: "bundled",
	};
	const readCall = { type: "toolCall", name: "read", arguments: { path: "data.txt" } } as const;
	let cwd: string;
	let target: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeEach(() => {
		cwd = path.join(root, "home", "work");
		fs.mkdirSync(cwd, { recursive: true });
		target = path.join(cwd, "data.txt");
		fs.writeFileSync(target, TEXT);
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("mock", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(() => {
		authStorage.close();
	});

	const liveSession = () => localSession(AgentRegistry.global().get(AGENT_ID)?.session);
	const liveStore = () => {
		const toolSession: ToolSession = Reflect.get(liveSession().getToolByName("read") ?? {}, "session");
		return getEditStore(toolSession);
	};

	function script(handler: MockHandler): void {
		const mock = createMockModel({ handler });
		const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
		vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
	}

	function spawn(overrides: Partial<ExecutorOptions> = {}) {
		return runSubprocess({
			cwd,
			artifactsDir: path.join(root, "artifacts"),
			agent: READER,
			structured: false,
			task: "read data.txt",
			index: 0,
			id: AGENT_ID,
			modelOverride: "mock/mock-model",
			authStorage,
			modelRegistry,
			settings: Settings.isolated({
				"task.agentIdleTtlMs": 0,
				"edit.mode": "hashline",
				"async.enabled": false,
				"compaction.enabled": false,
				"retry.enabled": false,
				"todo.enabled": false,
				"todo.reminders": false,
				"advisor.enabled": false,
				// A run does not wait for its advisor's review, so one can outlast it.
				"advisor.syncBacklog": "off",
				modelRoles: { default: "mock/mock-model" },
			}),
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
			...overrides,
		});
	}

	function followUp() {
		return runSubagentFollowUpTurn({
			id: AGENT_ID,
			agent: READER,
			message: "read data.txt again",
			structured: false,
			storeMaskCwd: cwd,
		});
	}

	it("keep a named cut from a finished run for a later turn to paste", async () => {
		let step = 0;
		script(context => {
			if (!(context.tools ?? []).some(tool => tool.name === "read")) return { content: ["label"] };
			step++;
			if (step === 1 || step === 4) return { content: [readCall] };
			if (step === 2 || step === 5) {
				const tag = liveStore().headHash(target);
				if (!tag) throw new Error("Expected the read to record a snapshot");
				const op = step === 2 ? "CUT 2 @carry" : "PUT >2 @carry";
				const input = `${formatHashlineHeader("data.txt", tag)}\n${op}`;
				return { content: [{ type: "toolCall", name: "edit", arguments: { input } }] };
			}
			return { content: ["done"] };
		});
		expect((await spawn()).exitCode).toBe(0);
		expect(fs.readFileSync(target, "utf8")).toBe("alpha\ncharlie\n");
		// Control: the run's end still released its snapshots.
		expect(liveStore().headHash(target)).toBeNull();
		expect(liveStore().retainedBytes()).toBe(0);

		expect((await followUp()).exitCode).toBe(0);
		expect(step).toBe(6);
		expect(fs.readFileSync(target, "utf8")).toBe("alpha\ncharlie\nbravo\n");
	}, 30_000);

	it("are gone after a setup that failed once a startup turn had read a file", async () => {
		const extension = path.join(cwd, "read-at-startup.ts");
		fs.writeFileSync(
			extension,
			'export default function (pi) {\n\tpi.on("session_start", () => {\n\t\tvoid pi.sendUserMessage("read data.txt");\n\t});\n}\n',
		);
		let calls = 0;
		const heldDuringStartup: number[] = [];
		script(context => {
			if (!(context.tools ?? []).some(tool => tool.name === "read")) return { content: ["label"] };
			if (calls++ === 0) return { content: [readCall] };
			heldDuringStartup.push(liveStore().retainedBytes());
			return { content: ["done"] };
		});
		const missing = path.join(cwd, "missing-skill", "SKILL.md");
		const result = await spawn({
			preloadedExtensionPaths: [extension],
			autoloadSkills: [
				{
					name: "missing-skill",
					description: "never written",
					filePath: missing,
					baseDir: path.dirname(missing),
					source: "project",
				},
			],
		});
		expect(result.exitCode).toBe(1);
		expect(result.error).toContain("ENOENT");
		// Control: the startup turn's read recorded a snapshot before the setup failed.
		expect(heldDuringStartup).toEqual([expect.any(Number)]);
		expect(heldDuringStartup[0]).toBeGreaterThan(0);
		expect(AgentRegistry.global().get(AGENT_ID)?.status).toBe("idle");
		expect(liveStore().retainedBytes()).toBe(0);
	}, 30_000);

	it("of an advisor stay while its review outlasts a follow-up, and go when the review settles", async () => {
		const allowAdvisorRead = Promise.withResolvers<void>();
		const advisorRead = Promise.withResolvers<void>();
		const allowReviewEnd = Promise.withResolvers<void>();
		let advisorCalls = 0;
		script(async context => {
			if (!(context.tools ?? []).some(tool => tool.name === "advise")) return { content: ["done"] };
			advisorCalls++;
			if (advisorCalls === 1) {
				await allowAdvisorRead.promise;
				return { content: [readCall] };
			}
			if (advisorCalls === 2) {
				advisorRead.resolve();
				await allowReviewEnd.promise;
			}
			return { content: ["reviewed"] };
		});
		// Counts every store the subagent's sessions make: its own, its tools' and its advisors'.
		const releaseTracking = trackEditStores();
		try {
			expect((await spawn({ agent: { ...READER, advisor: "mock/mock-model" } })).exitCode).toBe(0);
			const live = liveSession();
			// The advisor reads after the first run ended, then holds its review open.
			allowAdvisorRead.resolve();
			await advisorRead.promise;
			const held = estimateEditStoreBytes();
			expect(held).toBeGreaterThan(0);

			expect((await followUp()).exitCode).toBe(0);
			expect(advisorCalls).toBe(2);
			expect(estimateEditStoreBytes()).toBe(held);

			allowReviewEnd.resolve();
			await live.waitForAdvisorCatchup(5_000);
			expect(estimateEditStoreBytes()).toBe(0);
		} finally {
			allowAdvisorRead.resolve();
			allowReviewEnd.resolve();
			releaseTracking();
		}
	}, 30_000);

	/** Holds every read of `data.txt` at the filesystem call until `release` runs. */
	function holdReads() {
		const started = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		const readFile = fsPromises.readFile;
		vi.spyOn(fsPromises, "readFile").mockImplementation((async (...args: Parameters<typeof fsPromises.readFile>) => {
			if (args[0] === target) {
				started.resolve();
				await released.promise;
			}
			return readFile(...args);
		}) as typeof fsPromises.readFile);
		return { started: started.promise, release: () => released.resolve() };
	}

	/** Resolves once the read tool's call returns, with whether its signal had aborted by then. */
	function watchReadCall(): Promise<boolean | undefined> {
		const finished = Promise.withResolvers<boolean | undefined>();
		const execute = ReadTool.prototype.execute;
		vi.spyOn(ReadTool.prototype, "execute").mockImplementation(async function (this: ReadTool, ...args) {
			try {
				return await execute.apply(this, args);
			} finally {
				finished.resolve(args[2]?.aborted);
			}
		});
		return finished.promise;
	}

	/** Resolves once `session` empties its snapshot stores. */
	function watchClear(session: AgentSession): Promise<void> {
		const cleared = Promise.withResolvers<void>();
		const clear = session.clearEditSnapshots.bind(session);
		vi.spyOn(session, "clearEditSnapshots").mockImplementation(() => {
			clear();
			cleared.resolve();
		});
		return cleared.promise;
	}

	/** An extension that gives every tool call a 200 ms deadline. */
	function deadlineExtension(): string {
		const extension = path.join(cwd, "deadline.ts");
		fs.writeFileSync(
			extension,
			'export default function (pi) {\n\tpi.on("tool_call", () => ({ deadlineMs: 200 }));\n}\n',
		);
		return extension;
	}

	it("are gone after a cancelled follow-up whose read finishes after the run's end emptied them", async () => {
		let readNext = false;
		script(context => {
			if ((context.tools ?? []).some(tool => tool.name === "read") && readNext) {
				readNext = false;
				return { content: [readCall] };
			}
			return { content: ["done"] };
		});
		// Before the spawn: the session's tools bind their calls when it is built.
		const reads = holdReads();
		const readEnded = watchReadCall();
		expect((await spawn()).exitCode).toBe(0);
		const session = liveSession();
		const store = liveStore();
		const cleared = watchClear(session);
		const cancel = new AbortController();
		readNext = true;
		const result = runSubagentFollowUpTurn({
			id: AGENT_ID,
			agent: READER,
			message: "read data.txt again",
			structured: false,
			storeMaskCwd: cwd,
			signal: cancel.signal,
		});
		try {
			await reads.started;
			cancel.abort("cancelled by the test");
			// The read outlasts the run's wait for its abort: it finishes only after the run's end emptied the store.
			await cleared;
			reads.release();
			expect(await readEnded).toBe(true);
			expect((await result).exitCode).toBe(1);
			await session.waitForIdle();
			expect(AgentRegistry.global().get(AGENT_ID)?.status).toBe("idle");
			expect(store.retainedBytes()).toBe(0);
		} finally {
			reads.release();
			await result;
		}
	}, 30_000);

	it("are gone after a cancelled first run whose read finishes after the run's end emptied them", async () => {
		let readNext = true;
		script(context => {
			if ((context.tools ?? []).some(tool => tool.name === "read") && readNext) {
				readNext = false;
				return { content: [readCall] };
			}
			return { content: ["done"] };
		});
		const reads = holdReads();
		const readEnded = watchReadCall();
		const cancel = new AbortController();
		// A short cleanup grace: the run stops waiting for its abort while the read still runs.
		const result = spawn({ signal: cancel.signal, cleanupGraceMs: 300 });
		try {
			await reads.started;
			const session = liveSession();
			const store = liveStore();
			const cleared = watchClear(session);
			cancel.abort("cancelled by the test");
			await cleared;
			reads.release();
			expect(await readEnded).toBe(true);
			expect((await result).exitCode).toBe(1);
			await session.waitForIdle();
			expect(AgentRegistry.global().get(AGENT_ID)?.status).toBe("idle");
			expect(store.retainedBytes()).toBe(0);
		} finally {
			reads.release();
			await result;
		}
	}, 30_000);

	it("are gone after a run whose read, abandoned at its deadline, finishes once the run ended", async () => {
		let readNext = true;
		script(context => {
			if ((context.tools ?? []).some(tool => tool.name === "read") && readNext) {
				readNext = false;
				return { content: [readCall] };
			}
			return { content: ["done"] };
		});
		const reads = holdReads();
		const readEnded = watchReadCall();
		const run = spawn({ preloadedExtensionPaths: [deadlineExtension()] });
		try {
			await reads.started;
			// The deadline detaches the read: the run ends with it still held.
			expect((await run).exitCode).toBe(0);
			const store = liveStore();
			expect(AgentRegistry.global().get(AGENT_ID)?.status).toBe("idle");
			expect(store.retainedBytes()).toBe(0);
			reads.release();
			expect(await readEnded).toBe(true);
			expect(store.retainedBytes()).toBe(0);
		} finally {
			reads.release();
			await run;
		}
	}, 30_000);

	it("of an advisor are gone after its settled review's read, abandoned at its deadline, finishes", async () => {
		let readNext = true;
		script(context => {
			if ((context.tools ?? []).some(tool => tool.name === "advise") && readNext) {
				readNext = false;
				return { content: [readCall] };
			}
			return { content: ["done"] };
		});
		const reads = holdReads();
		const readEnded = watchReadCall();
		const releaseTracking = trackEditStores();
		const run = spawn({
			preloadedExtensionPaths: [deadlineExtension()],
			agent: { ...READER, advisor: "mock/mock-model" },
		});
		try {
			await reads.started;
			expect((await run).exitCode).toBe(0);
			expect(await liveSession().waitForAdvisorCatchup(5_000)).toBeTrue();
			expect(AgentRegistry.global().get(AGENT_ID)?.status).toBe("idle");
			expect(estimateEditStoreBytes()).toBe(0);
			reads.release();
			expect(await readEnded).toBe(true);
			expect(estimateEditStoreBytes()).toBe(0);
		} finally {
			reads.release();
			await run;
			releaseTracking();
		}
	}, 30_000);
});
