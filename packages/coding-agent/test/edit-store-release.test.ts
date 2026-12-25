/**
 * Every in-process subagent has its own read-snapshot store, so its ceiling is paid once per live session (32
 * subagents reading seventy 1 MB files each held about 2.6 GB). The native ceiling is 16 MiB, a finished run
 * empties its session's stores while the subagent idles, and an edit whose snapshot went re-reads first.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { getEditStore } from "@oh-my-pi/pi-coding-agent/edit/store";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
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
	it("a session's store keeps at most 16 MiB, evicting the least recently read file first", () => {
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
