/**
 * A subagent's line recorded after its parent went on in another session (`/new`), with the store holding that write.
 * The parent's last close waits for it, so a process that exits once the close returned keeps the subagent's last
 * line. Taken from the `drop: false` arm of the freeze lane's `drop-late-subagent-line.test.ts` at
 * `42cb0149f0cf8e86d2369e03584dd9dd0b696b4e`, whose other arms belong to that lane's delete repair, not here.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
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
import { endsMeanwhile, HeldBackend } from "./held-session-backend";
import { userTurn } from "./sql-session-lease-fixture";

const LATE = "written by the subagent after its parent went on";
const SUBAGENT_TRANSCRIPTS = ["only opened", "written before"] as const;

/** A parent session that has written a turn, as `session`, in `dir`. */
async function parentSession(
	storage: SessionStorage,
	dir: string,
	authStorage: AuthStorage,
): Promise<{ parent: SessionManager; file: string; project: string; session: AgentSession }> {
	const project = path.join(dir, "project");
	const parent = SessionManager.create(project, path.join(dir, "sessions", "-project-"), storage, {
		suppressBreadcrumb: true,
	});
	parent.appendMessage(userTurn("start a subagent"));
	parent.appendMessage(createAssistantMessage("it runs"));
	await parent.flush();
	const file = parent.getSessionFile();
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!file || !model) throw new Error("expected the parent's session file and the bundled model");
	const session = new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [] } }),
		sessionManager: parent,
		settings: Settings.isolated(),
		modelRegistry: new ModelRegistry(authStorage, path.join(dir, "models.yml")),
		agentId: "Main",
		asyncJobManager: new AsyncJobManager({}),
	});
	return { parent, file, project, session };
}

/** The transcript file of a subagent of the session at `file`: under its artifacts directory. */
function subagentFile(file: string): string {
	return path.join(file.slice(0, -".jsonl".length), "Worker.jsonl");
}

/**
 * Open a subagent's transcript as the task executor does, under the parent's artifacts directory. The open writes the
 * file's header; with `written`, the subagent also writes its first answer.
 */
async function openSubagent(
	storage: SessionStorage,
	file: string,
	project: string,
	written: boolean,
): Promise<SessionManager> {
	const worker = await SessionManager.open(subagentFile(file), undefined, storage, {
		initialCwd: project,
		parentSession: file,
		suppressBreadcrumb: true,
	});
	if (written) {
		worker.appendMessage(userTurn("the subagent's task"));
		worker.appendMessage(createAssistantMessage("the subagent's first answer"));
	}
	await worker.flush();
	return worker;
}

/** How `step` settles: `closed`, or `rejected: <error name>`. */
function settled(step: Promise<unknown>): Promise<string> {
	return step.then(
		() => "closed",
		(error: Error) => `rejected: ${error.name}`,
	);
}

describe("a subagent's line recorded after its parent went on", () => {
	let authStorage: AuthStorage;
	let dir: string;

	beforeEach(async () => {
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "runtime-key");
		AgentRegistry.resetGlobalForTests();
		dir = await mkdtemp(path.join(tmpdir(), "late-subagent-line-left-"));
	});

	afterEach(async () => {
		AgentRegistry.resetGlobalForTests();
		AsyncJobManager.resetForTests();
		authStorage.close();
		await rm(dir, { recursive: true, force: true });
	});

	for (const subagent of SUBAGENT_TRANSCRIPTS) {
		it(
			`is written, and the last close waits for it, when the parent left the session by /new and the subagent's transcript was ${subagent}`,
			async () => {
				// If this regresses, the process that exits once the session closed loses the subagent's last line: it
				// is written under the session the parent left, which this close no longer looks at.
				const backend = new HeldBackend(LATE);
				const storage = new IndexedSessionStorage(backend);
				await storage.initialize();
				const { parent, file, project, session } = await parentSession(storage, dir, authStorage);
				const worker = await openSubagent(storage, file, project, subagent === "written before");
				const child = subagentFile(file);
				expect(storage.existsSync(child)).toBe(true);

				expect(await session.newSession({ drop: false })).toBe(true);
				expect(parent.getSessionFile()).not.toBe(file);
				expect({ parent: storage.existsSync(file), child: storage.existsSync(child) }).toEqual({
					parent: true,
					child: true,
				});
				worker.appendMessage(createAssistantMessage(LATE));
				const lateWriteIssued = await endsMeanwhile(backend.issued.promise);
				const closing = session.dispose();
				const closeEndedMeanwhile = await endsMeanwhile(closing);
				backend.release();
				await closing;
				const workerClose = await settled(worker.close());
				expect({
					lateWriteIssued,
					closeEndedMeanwhile,
					lateLineStored: backend.files.get(child)?.includes(LATE) ?? false,
					workerClose,
				}).toEqual({
					lateWriteIssued: true,
					closeEndedMeanwhile: false,
					lateLineStored: true,
					workerClose: "closed",
				});
			},
			30_000,
		);
	}
});
