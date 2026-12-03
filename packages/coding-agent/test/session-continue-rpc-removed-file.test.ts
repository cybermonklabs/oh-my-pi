/**
 * `--continue`, RPC `switch_session` and RPC `open_session` when the session file they picked is removed just
 * before `SessionManager#setSessionFile` opens it: the open must fail with a session-not-found error or start the
 * new session at its own path, and never write a session with a new random id into the old
 * `<timestamp>_<id>.jsonl` path.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Args } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import * as rpcMode from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

const stubSettings = { get: () => undefined } as unknown as Settings;

let temp: TempDir;
let cwd: string;
let sessionDir: string;
const opened: SessionManager[] = [];
const sessions: AgentSession[] = [];

let shared: TempDir;
let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;

beforeAll(async () => {
	shared = TempDir.createSync("@omp-continue-rpc-removed-file-shared-");
	authStorage = await AuthStorage.create(path.join(shared.path(), "auth.db"));
	modelRegistry = new ModelRegistry(authStorage, path.join(shared.path(), "models.yml"));
});

afterAll(() => {
	authStorage.close();
	shared.removeSync();
});

beforeEach(() => {
	temp = TempDir.createSync("@omp-continue-rpc-removed-file-");
	cwd = temp.path();
	sessionDir = path.join(cwd, "sessions");
});

afterEach(async () => {
	for (const session of sessions.splice(0)) await session.dispose();
	for (const manager of opened.splice(0)) await manager.close();
	temp.removeSync();
});

interface Stored {
	file: string;
	id: string;
}

/** Saves one turn in `sessionDir` and gives up its ownership lease, as an exited process would. */
async function storeSession(): Promise<Stored> {
	const manager = SessionManager.create(cwd, sessionDir);
	manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
	await manager.rewriteEntries();
	await manager.close();
	return { file: manager.getSessionFile()!, id: manager.getSessionId() };
}

/** A live RPC session in the same project, whose own file is in another directory. */
function liveSession(): AgentSession {
	const agent = new Agent({ initialState: { systemPrompt: ["Test"], tools: [], messages: [] } });
	const sessionManager = SessionManager.create(cwd, path.join(cwd, "live"));
	const session = new AgentSession({ agent, sessionManager, settings: Settings.isolated(), modelRegistry });
	sessions.push(session);
	return session;
}

/** Removes `file` the moment `SessionManager#setSessionFile` is about to open it. */
function removeOnOpen(file: string): { removed: string[]; restore: () => void } {
	const setSessionFile = SessionManager.prototype.setSessionFile;
	const removed: string[] = [];
	const spy = spyOn(SessionManager.prototype, "setSessionFile").mockImplementation(async function (
		this: SessionManager,
		sessionFile: string,
	) {
		if (removed.length === 0 && path.resolve(sessionFile) === path.resolve(file)) {
			await fsp.unlink(sessionFile);
			removed.push(path.basename(sessionFile));
		}
		return setSessionFile.call(this, sessionFile);
	});
	return { removed, restore: () => spy.mockRestore() };
}

/** The id in the session header at `file`, or undefined when no file is there. */
async function headerIdAt(file: string): Promise<string | undefined> {
	let text: string;
	try {
		text = await fsp.readFile(file, "utf8");
	} catch {
		return undefined;
	}
	for (const line of text.split("\n")) {
		try {
			const entry = JSON.parse(line) as { type?: string; id?: string };
			if (entry.type === "session") return entry.id;
		} catch {}
	}
	return "<file without a session header>";
}

/** `open_session { sessionDir }` as the RPC dispatcher runs it; trees without `findRpcOpenSessionTarget` take the directory. */
async function openSessionDir(session: AgentSession, dir: string): Promise<unknown> {
	const api = rpcMode as unknown as {
		findRpcOpenSessionTarget?: (session: AgentSession, params: { sessionDir: string }) => Promise<unknown>;
		openRpcSession: (session: AgentSession, target: unknown) => Promise<unknown>;
	};
	const target = api.findRpcOpenSessionTarget ? await api.findRpcOpenSessionTarget(session, { sessionDir: dir }) : dir;
	return api.openRpcSession(session, target);
}

async function attempt(run: () => Promise<unknown>): Promise<unknown> {
	try {
		return await run();
	} catch (error) {
		return error;
	}
}

/** The outcome a user would call correct, and no new random-id session at the removed path. */
async function expectNoSessionAtRemovedPath(
	stored: Stored,
	removed: string[],
	outcome: unknown,
	active: { file: string | undefined; id: string },
): Promise<void> {
	expect(removed).toEqual([path.basename(stored.file)]);
	expect({ atRemovedPath: await headerIdAt(stored.file), storedId: stored.id }).toEqual({
		atRemovedPath: undefined,
		storedId: stored.id,
	});
	if (outcome instanceof Error) {
		expect(outcome.message).toMatch(/not found|ENOENT|no such file/i);
	} else {
		expect(active.file).not.toBe(stored.file);
		expect(path.basename(active.file ?? "")).toEndWith(`_${active.id}.jsonl`);
	}
}

describe("open of a session file removed just before setSessionFile", () => {
	it("--continue does not recreate the removed path", async () => {
		const stored = await storeSession();
		const args: Args = {
			messages: [],
			fileArgs: [],
			unknownFlags: new Map(),
			unrecognizedFlags: [],
			invalidFlagValues: [],
			sessionDir,
			continue: true,
		};
		const hook = removeOnOpen(stored.file);
		let outcome: unknown;
		try {
			outcome = await attempt(() => createSessionManager(args, cwd, stubSettings));
		} finally {
			hook.restore();
		}
		if (outcome instanceof SessionManager) opened.push(outcome);
		const manager = outcome instanceof SessionManager ? outcome : undefined;
		await expectNoSessionAtRemovedPath(stored, hook.removed, outcome, {
			file: manager?.getSessionFile(),
			id: manager?.getSessionId() ?? "",
		});
	});

	it("RPC switch_session does not recreate the removed path", async () => {
		const stored = await storeSession();
		const session = liveSession();
		const hook = removeOnOpen(stored.file);
		let outcome: unknown;
		try {
			outcome = await attempt(() =>
				rpcMode.handleRpcSessionChange(session, { type: "switch_session", sessionPath: stored.file }),
			);
		} finally {
			hook.restore();
		}
		await expectNoSessionAtRemovedPath(stored, hook.removed, outcome, {
			file: session.sessionFile,
			id: session.sessionId,
		});
	});

	it("RPC open_session { sessionDir } does not recreate the removed path", async () => {
		const stored = await storeSession();
		const session = liveSession();
		const hook = removeOnOpen(stored.file);
		let outcome: unknown;
		try {
			outcome = await attempt(() => openSessionDir(session, sessionDir));
		} finally {
			hook.restore();
		}
		await expectNoSessionAtRemovedPath(stored, hook.removed, outcome, {
			file: session.sessionFile,
			id: session.sessionId,
		});
	});
});
