import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { PersistedSessionInit } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { extractSessionInit, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	MemorySessionStorage,
	type SessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SubagentSpawnSpec } from "@oh-my-pi/pi-coding-agent/task/spawn-spec";
import { TempDir } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "../session-manager/helpers";

const tempDirs: TempDir[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
});

function tempDir(): string {
	const dir = TempDir.createSync("pi-peek-");
	tempDirs.push(dir);
	return dir.path();
}

/**
 * Plain file storage reporting a 9 MiB file and refusing a full read, so only streaming can load it.
 * Instance overrides keep it plain: a subclass counts as a custom backend, which never streams.
 */
function largeFileStorage(): FileSessionStorage {
	const storage = new FileSessionStorage();
	const statSync = storage.statSync.bind(storage);
	storage.statSync = filePath => ({ ...statSync(filePath), size: 9 * 1024 * 1024 });
	storage.readText = async () => {
		throw new Error("Large sessions must stream");
	};
	return storage;
}

/** A persisted session holding `inits`, flushed to storage by a trailing assistant message. */
function persistedSession(inits: PersistedSessionInit[], storage?: SessionStorage) {
	const cwd = tempDir();
	const manager = SessionManager.create(cwd, path.join(cwd, "sessions"), storage);
	for (const init of inits) manager.appendSessionInit(init);
	manager.appendMessage(makeAssistantMessage());
	return { cwd, file: manager.getSessionFile()! };
}

async function writeJsonl(entries: object[]): Promise<string> {
	const file = path.join(tempDir(), "fixture.jsonl");
	await Bun.write(file, `${entries.map(e => JSON.stringify(e)).join("\n")}\n`);
	return file;
}

function spawnSpec(model: string): SubagentSpawnSpec {
	return {
		v: 1,
		model,
		thinkingLevel: null,
		perCallModel: false,
		settings: { layers: { global: {}, overrides: {}, derived: false } },
		tools: { mountedToolNames: [], keepTodo: false, customTools: [] },
		policy: { cwd: "/work" },
		identity: { agentId: "Task" },
		prompt: {
			id: "Task",
			agentSystemPrompt: "test",
			context: "",
			planReference: "",
			planReferencePath: "",
			worktree: "",
			cwd: "/work",
			structured: false,
			outputSchemaOverridesAgent: false,
			ircEnabled: false,
		},
		wake: { agent: { name: "task", description: "test", source: "bundled" } },
	};
}

describe("SessionManager.peekSessionInit", () => {
	it.each([
		{ name: "the default file storage", makeStorage: () => undefined, owns: false },
		{
			name: "large file storage, streaming without a full read",
			makeStorage: largeFileStorage,
			owns: false,
		},
		{ name: "non-file storage", makeStorage: () => new MemorySessionStorage(), owns: true },
	])("returns the latest session_init contract and the header cwd from $name", async ({ makeStorage, owns }) => {
		const storage = makeStorage();
		const latest: PersistedSessionInit = {
			systemPrompt: ["second", "rules"],
			task: "t2",
			context: "shared goal",
			tools: ["read", "bash", "yield"],
			spawns: "task",
			readSummarize: false,
			restrictToolNames: true,
			systemPromptRequestSwitches: { pruneToolDescriptions: false, intentTracing: true },
			systemPromptSources: [
				{
					id: "rules",
					kind: "instruction-files",
					label: "rules",
					block: 1,
					start: 0,
					end: 5,
				},
			],
		};
		const { cwd, file } = persistedSession([{ systemPrompt: ["first"], task: "t1", tools: [] }, latest], storage);
		expect(await SessionManager.peekSessionInit(file, storage)).toEqual({ cwd, init: latest });
		expect(await Bun.file(file).exists()).toBe(!owns);
	});

	it("takes the latest spawn spec and keeps it across a rebased session_init", async () => {
		const cwd = tempDir();
		const manager = SessionManager.create(cwd, path.join(cwd, "sessions"));
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session file path");
		try {
			manager.appendSessionInit({
				systemPrompt: ["first"],
				task: "t1",
				tools: [],
				spawnSpec: spawnSpec("provider/first"),
			});
			manager.appendSessionInit({
				systemPrompt: ["second"],
				task: "t2",
				tools: [],
				spawnSpec: spawnSpec("provider/second"),
			});
			const init = extractSessionInit(manager.getEntries());
			if (!init) throw new Error("Expected a session_init");
			expect(init.spawnSpec?.model).toBe("provider/second");
			manager.appendSessionInit({ ...init, systemPrompt: ["rebased"] });
			manager.appendMessage(makeAssistantMessage());
			await manager.flush();
		} finally {
			await manager.close();
		}
		const peek = await SessionManager.peekSessionInit(file);
		expect(peek?.init?.systemPrompt).toEqual(["rebased"]);
		expect(peek?.init?.spawnSpec?.model).toBe("provider/second");
	});

	it("returns init: null for a session file with no session_init (a main/legacy session)", async () => {
		const { cwd, file } = persistedSession([]);
		expect(await SessionManager.peekSessionInit(file)).toEqual({ cwd, init: null });
	});

	it("reads a legacy joined-string system prompt as one block", async () => {
		const file = await writeJsonl([
			{ type: "session", id: "legacy", cwd: "/tmp" },
			{ type: "session_init", id: "init", systemPrompt: "base\n\nrules" },
		]);
		expect((await SessionManager.peekSessionInit(file))?.init?.systemPrompt).toEqual(["base\n\nrules"]);
	});

	it("returns null when the first entry is not a session header, or the file cannot be read", async () => {
		const file = await writeJsonl([
			{ type: "session_init", id: "invalid-first", systemPrompt: "invalid" },
			{ type: "session", id: "late-header", cwd: "/wrong" },
			{ type: "session_init", id: "late-init", parentId: "late-header", systemPrompt: "late" },
		]);
		expect(await SessionManager.peekSessionInit(file)).toBeNull();
		expect(await SessionManager.peekSessionInit(file, largeFileStorage())).toBeNull();
		expect(await SessionManager.peekSessionInit(path.join(tempDir(), "nope.jsonl"))).toBeNull();
	});
});
