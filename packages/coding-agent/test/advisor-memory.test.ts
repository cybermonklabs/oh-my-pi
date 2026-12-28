import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getMemoryRoot } from "@oh-my-pi/pi-coding-agent/memories";
import { mnemopiBackend } from "@oh-my-pi/pi-coding-agent/mnemopi/backend";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sharpshooterBackend } from "@oh-my-pi/pi-coding-agent/sharpshooter/backend";
import { sharpshooterMemoryFilePath } from "@oh-my-pi/pi-coding-agent/sharpshooter/paths";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { memoryBlock, namedBuiltinTools } from "./helpers/prompt-tool-names";
import { LEAN_STARTUP } from "./helpers/sdk-lean-session";

const authStorage = createInMemoryAuthStorage();
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage);
const model = getBundledModel("anthropic", "claude-sonnet-4-5");
let tempDir: TempDir;
let session: AgentSession | undefined;

afterAll(() => authStorage.close());
afterEach(async () => {
	vi.restoreAllMocks();
	await session?.dispose();
	session = undefined;
	await tempDir.remove().catch(() => {});
});

async function startAdvised(backend: string, inMemory = false) {
	const settings = Settings.isolated({
		"async.enabled": false,
		"advisor.enabled": true,
		"compaction.enabled": false,
		"memory.backend": backend,
		"mnemopi.noEmbeddings": true,
		"mnemopi.llmMode": "none",
		"mnemopi.autoRecall": false,
		"mnemopi.autoRetain": false,
	});
	settings.setModelRole("advisor", `${model.provider}/${model.id}`);
	await settings.reloadForCwd(tempDir.path());
	const cwd = tempDir.path();
	({ session } = await createAgentSession({
		...LEAN_STARTUP,
		cwd,
		agentDir: cwd,
		sessionManager: inMemory ? SessionManager.inMemory(cwd) : SessionManager.create(cwd, cwd),
		agentRegistry: new AgentRegistry(),
		authStorage,
		modelRegistry,
		settings,
		model,
		workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
	}));
	const advisor = session.getAdvisorAgent();
	if (!advisor) throw new Error("Expected advisor agent to exist");
	const tools = new Map<string, AgentTool>(advisor.state.tools.map(tool => [tool.name, tool]));
	return { session, advisor, tools };
}

describe("advisor memory context", () => {
	it("injects the sharpshooter summary into main and advisor prompts without a recall tool", async () => {
		tempDir = TempDir.createSync("@pi-advisor-memory-");
		const decision = "Keep storage project-scoped for advisor memory test.";
		const memoryFile = sharpshooterMemoryFilePath(tempDir.path(), tempDir.path(), "architecture.md");
		await Bun.write(memoryFile, `- ${decision}\n`);

		const { session, advisor, tools } = await startAdvised("sharpshooter");
		expect(session.agent.state.systemPrompt.join("\n")).toContain(decision);
		const advisorPrompt = advisor.state.systemPrompt.join("\n");
		expect(advisorPrompt).toContain("<memory-context>");
		expect(advisorPrompt).toContain(decision);
		expect(tools.has("recall")).toBe(false);
	});

	it("hands the advisor the decisions the primary prompt carries, from one read of the files", async () => {
		tempDir = TempDir.createSync("@pi-advisor-memory-snapshot-");
		const memoryFile = sharpshooterMemoryFilePath(tempDir.path(), tempDir.path(), "architecture.md");
		await Bun.write(memoryFile, "- Decision marker 0.\n");
		// The decisions change after every read, as a consolidation may rewrite them while a prompt builds.
		let reads = 0;
		const build = sharpshooterBackend.buildDeveloperInstructions;
		vi.spyOn(sharpshooterBackend, "buildDeveloperInstructions").mockImplementation(async (...args) => {
			const instructions = await build.apply(sharpshooterBackend, args);
			await Bun.write(memoryFile, `- Decision marker ${++reads}.\n`);
			return instructions;
		});
		const { session, advisor } = await startAdvised("sharpshooter");
		const decision = (text: string) => /Decision marker \d+\./.exec(text)?.[0];
		const primary = decision(session.agent.state.systemPrompt.join("\n"));
		expect(primary).toBeDefined();
		const context = /<memory-context>\n[\s\S]*?\n<\/memory-context>/.exec(
			advisor.state.systemPrompt.join("\n\n"),
		)?.[0];
		expect(decision(context ?? "")).toBe(primary);
	});

	it("grants the default advisor roster a recall tool when the backend builds one", async () => {
		tempDir = TempDir.createSync("@pi-advisor-memory-");
		// Hindsight without apiUrl is inert at runtime but still builds the recall tool.
		const { tools } = await startAdvised("hindsight");
		expect(["recall", "read", "retain", "edit"].map(name => tools.has(name))).toEqual([true, true, false, false]);
	});

	it("names no tool in the advisor's memory block: the advisor calls only its own", async () => {
		tempDir = TempDir.createSync("@pi-advisor-memory-tools-");
		const { session, advisor, tools } = await startAdvised("mnemopi");
		// The primary can call `retain` and `reflect`, so its own block names them; the advisor's tools do not hold them.
		expect(namedBuiltinTools(memoryBlock(session.agent.state.systemPrompt.join("\n\n")))).toEqual(
			expect.arrayContaining(["recall", "retain", "reflect"]),
		);
		expect(["recall", "retain", "reflect"].map(name => tools.has(name))).toEqual([true, false, false]);
		const context = /<memory-context>\n[\s\S]*?\n<\/memory-context>/.exec(
			advisor.state.systemPrompt.join("\n\n"),
		)?.[0];
		// The advisor gets the backend's memory block, rendered to name no tool.
		expect(context).toContain("# Memory");
		expect(namedBuiltinTools(context ?? "")).toEqual([]);
	});

	it("names an advisor's own tools in its memory tool descriptions, not the primary's replacements", async () => {
		tempDir = TempDir.createSync("@pi-advisor-memory-registry-");
		await Bun.write(
			`${tempDir.path()}/WATCHDOG.yml`,
			"advisors:\n  - name: memory\n    tools: [read, recall, memory_edit]\n",
		);
		const { session, tools } = await startAdvised("mnemopi");
		// The primary's `read` goes by another wire name, as a replacement tool may; the advisor's `read` is its own built-in.
		const primaryRead = session.getToolByName("read");
		if (!primaryRead) throw new Error("expected the primary's read tool");
		Object.defineProperty(primaryRead, "customWireName", { value: "read_project", configurable: true });
		expect(["read", "recall", "memory_edit"].map(name => tools.has(name))).toEqual([true, true, true]);
		for (const name of ["recall", "memory_edit"]) {
			const description = tools.get(name)?.description ?? "";
			expect(description).toContain("`read memory://<id>`");
			expect(description).not.toContain("read_project");
		}
	});

	it.each(["hindsight", "mnemopi"])("keeps in-memory advisor URL tools bound to the %s session", async backend => {
		tempDir = TempDir.createSync("@pi-advisor-memory-urls-");
		const previousAgentDir = getAgentDir();
		setAgentDir(tempDir.path());
		try {
			const memoryRoot = getMemoryRoot(tempDir.path(), tempDir.path());
			await fs.mkdir(memoryRoot, { recursive: true });
			await Bun.write(`${memoryRoot}/memory_summary.md`, "Advisor project summary marker.\n");

			// The SDK starts the memory backend without waiting for it, and settling the session's memory does not wait
			// for that start either: the Mnemopi state is installed when the start itself ends.
			const mnemopiStarted = Promise.withResolvers<void>();
			const start = mnemopiBackend.start;
			vi.spyOn(mnemopiBackend, "start").mockImplementation(async options => {
				try {
					await start.call(mnemopiBackend, options);
				} finally {
					mnemopiStarted.resolve();
				}
			});
			const { session, tools } = await startAdvised(backend, true);
			expect(session.sessionFile).toBeUndefined();
			const call = (name: string, args: Record<string, string>) => tools.get(name)!.execute(name, args);
			const unavailableRoot = `active backend: ${backend}`;
			for (const [name, args] of [
				["read", { path: "memory://root" }],
				["grep", { path: "memory://root", pattern: "Advisor project summary marker" }],
				["glob", { path: "memory://root" }],
				["glob", { path: "memory://root/*.md" }],
			] as const) {
				await expect(call(name, args)).rejects.toThrow(unavailableRoot);
			}

			if (backend === "hindsight") {
				await expect(call("read", { path: "memory://some-id" })).rejects.toThrow(
					"Hindsight memories are not addressable via memory://",
				);
				return;
			}
			await mnemopiStarted.promise;
			expect(session.getMnemopiSessionState()).toBeDefined();
			const id = await session.getMnemopiSessionState()?.rememberInScope("Advisor scoped memory marker.");
			const marker = "Advisor scoped memory marker";
			for (const result of [
				await call("read", { path: `memory://${id}` }),
				await call("grep", { path: `memory://${id}`, pattern: marker }),
			]) {
				expect(JSON.stringify(result.content)).toContain(`${marker}.`);
			}
		} finally {
			setAgentDir(previousAgentDir);
		}
	});
});
