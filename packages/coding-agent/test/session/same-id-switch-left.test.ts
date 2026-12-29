/**
 * A switch, as `AgentSession.switchSession` makes it, from a session's file to another file that holds the same session
 * id, while a subagent's write under the first file still waits for the store. These cases record the paths the program
 * takes; no code changed for them:
 * - On a store that claims sessions (PostgreSQL, MySQL), the second file's claim is refused while this process holds the
 *   id at the first file: the session goes on under a new id and records the first file as left, so the last close
 *   waits for the subagent's write there.
 * - On a store that claims nothing, with the file names the program gives (`<time stamp>_<id>.jsonl`), the session keeps
 *   its id and records nothing as left. The last close still waits: the subagent's key holds the session's id, which
 *   the close's scope holds as the second file's lease id.
 * Two files of one id with other names, on a store that claims nothing, are not covered: the close's scope then holds
 * only the second file, and a subagent's write under the first is not waited for.
 * PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { endsMeanwhile, HeldBackend, heldClient, holdOn } from "./held-session-backend";
import { openLeaseDb, ROW_LEASE_BACKENDS, STILL, transcript, userTurn } from "./sql-session-lease-fixture";

const ID = "01a1f000-0000-7000-8000-0000000000a1";
const HELD = "written by the subagent while its parent switches";

/**
 * Two files of session {@link ID}, named as the program names session files, the first opened as `session` and written
 * by it, with a subagent of it under the first file's artifacts directory that has written its first answer.
 */
async function sameIdFiles(
	storage: SessionStorage,
	dir: string,
	authStorage: AuthStorage,
): Promise<{ first: string; second: string; child: string; worker: SessionManager; session: AgentSession }> {
	const project = path.join(dir, "project");
	const sessions = path.join(dir, "sessions", "-project-");
	const first = path.join(sessions, `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
	const second = path.join(sessions, `2026-11-18T00-00-00-000Z_${ID}.jsonl`);
	// The headers' cwd exists, so the open takes it and the switch finds no cwd change.
	await mkdir(project, { recursive: true });
	await storage.writeText(first, transcript(ID, "the session's first file", project));
	await storage.writeText(second, transcript(ID, "the same session under another name", project));
	const parent = await SessionManager.open(first, undefined, storage, { suppressBreadcrumb: true });
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (parent.getSessionFile() !== first || !model)
		throw new Error("expected the first file open and the bundled model");
	// The turn that starts the subagent: the parent writes the first file, and takes its claim there.
	parent.appendMessage(userTurn("start a subagent"));
	parent.appendMessage(createAssistantMessage("it runs"));
	await parent.flush();
	const child = path.join(first.slice(0, -".jsonl".length), "Worker.jsonl");
	const worker = await SessionManager.open(child, undefined, storage, {
		initialCwd: project,
		parentSession: first,
		suppressBreadcrumb: true,
	});
	worker.appendMessage(userTurn("the subagent's task"));
	worker.appendMessage(createAssistantMessage("the subagent's first answer"));
	await worker.flush();
	const session = new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [] } }),
		sessionManager: parent,
		settings: Settings.isolated(),
		modelRegistry: new ModelRegistry(authStorage, path.join(dir, "models.yml")),
		agentId: "Main",
		asyncJobManager: new AsyncJobManager({}),
	});
	return { first, second, child, worker, session };
}

/**
 * Switch `session` to `second` while the subagent's write is held, then close it: what the switch did, and whether the
 * close returned before the held write was let go. `held` resolves once the write waits; `release` lets it go.
 */
async function switchThenClose(
	session: AgentSession,
	second: string,
	held: Promise<void>,
	release: () => void,
): Promise<{
	switchReturnedWhileHeld: boolean;
	sessionId: string;
	file: string | undefined;
	left: Array<{ id: string; file: string }>;
	closeReturnedWhileHeld: boolean;
}> {
	await held;
	const switching = session.switchSession(second);
	const switchReturnedWhileHeld = await endsMeanwhile(switching);
	if (!switchReturnedWhileHeld) release();
	expect(await switching).toBe(true);
	const manager = session.sessionManager;
	const state = { sessionId: manager.getSessionId(), file: manager.getSessionFile(), left: manager.getLeftSessions() };
	const closing = session.dispose();
	const closeReturnedWhileHeld = switchReturnedWhileHeld && (await endsMeanwhile(closing));
	release();
	await closing;
	return { switchReturnedWhileHeld, ...state, closeReturnedWhileHeld };
}

describe("a switch to another file of the same session id, on a store that claims nothing", () => {
	let authStorage: AuthStorage;
	let dir: string;

	beforeEach(async () => {
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "runtime-key");
		AgentRegistry.resetGlobalForTests();
		dir = await mkdtemp(path.join(tmpdir(), "same-id-switch-left-"));
	});

	afterEach(async () => {
		AgentRegistry.resetGlobalForTests();
		AsyncJobManager.resetForTests();
		authStorage.close();
		await rm(dir, { recursive: true, force: true });
	});

	it("keeps the id, records the file it left, and its last close waits for a subagent write under that file", async () => {
		// The record is keyed by the file, not by the session id, so a switch between two files of one id leaves
		// the first file behind in the record: a subagent of it writes there, and this close waits for that write.
		// (This cell read `left: []` when the record was keyed by id; that expectation was the loss, not the fix.)
		const backend = new HeldBackend(HELD);
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const { first, second, child, worker, session } = await sameIdFiles(storage, dir, authStorage);
		worker.appendMessage(createAssistantMessage(HELD));
		const switched = await switchThenClose(session, second, backend.issued.promise, () => backend.release());
		expect({ ...switched, stored: backend.files.get(child)?.includes(HELD) ?? false }).toEqual({
			switchReturnedWhileHeld: true,
			sessionId: ID,
			file: second,
			left: [{ id: ID, file: first }],
			closeReturnedWhileHeld: false,
			stored: true,
		});
		await worker.close();
	}, 30_000);
});

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`a switch to another file of the same session id (${adapter})`, () => {
		let authStorage: AuthStorage;

		beforeEach(() => {
			authStorage = createInMemoryAuthStorage();
			authStorage.keys.setRuntime("anthropic", "runtime-key");
			AgentRegistry.resetGlobalForTests();
		});

		afterEach(() => {
			AgentRegistry.resetGlobalForTests();
			AsyncJobManager.resetForTests();
			authStorage.close();
		});

		it("is refused the id: the session goes on under a new id, records the first file as left, and its last close waits for a subagent write there", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const hold = holdOn(HELD);
			const storage = await db.open({ lease: STILL, wrap: client => heldClient(client, hold) });
			const { first, second, child, worker, session } = await sameIdFiles(storage, db.dir.path(), authStorage);
			worker.appendMessage(createAssistantMessage(HELD));
			const switched = await switchThenClose(session, second, hold.met, () => hold.open());
			const stored = (await db.row(child))?.content ?? "";
			expect({
				switchReturnedWhileHeld: switched.switchReturnedWhileHeld,
				newId: switched.sessionId !== ID,
				ownNewFile: switched.file !== second && (switched.file?.endsWith(`_${switched.sessionId}.jsonl`) ?? false),
				left: switched.left,
				closeReturnedWhileHeld: switched.closeReturnedWhileHeld,
				stored: stored.includes(HELD),
			}).toEqual({
				switchReturnedWhileHeld: true,
				newId: true,
				ownNewFile: true,
				left: [{ id: ID, file: first }],
				closeReturnedWhileHeld: false,
				stored: true,
			});
			await worker.close();
		}, 120_000);
	});
}
