/**
 * What an ACP client hears from the session store, beside the other modes' persistence surfaces
 * (`registerRpcPersistenceSurface`, print and interactive modes):
 * - P1: a write the store refuses during a prompt (`onPersistenceError`, `formatPersistenceFailure`).
 * - P2: the store moves the session off a journal another writer in this process holds and keeps saving in a sibling
 *   (`onPersistenceNotice`, reason `open-elsewhere`, `formatPersistenceNotice`).
 * Control in each: the answer reaches the client, and the store did report what the row expects the client to hear.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";
import { useKeptTurnSessions } from "./helpers/kept-turn-session";

const APPEND_REFUSED = "ACP probe: the store refused the append";

interface Update {
	kind: string;
	text?: string;
}

function recordingConnection(updates: Update[]): AgentSideConnection {
	return {
		sessionUpdate: async (notification: { update: { sessionUpdate: string; content?: { text?: string } } }) => {
			updates.push({ kind: notification.update.sessionUpdate, text: notification.update.content?.text });
		},
		extNotification: async (method: string, params: unknown) => {
			updates.push({ kind: method, text: JSON.stringify(params) });
		},
		signal: new AbortController().signal,
		closed: Promise.withResolvers<void>().promise,
	} as unknown as AgentSideConnection;
}

const chunkTexts = (updates: Update[]) =>
	updates.flatMap(update => (update.kind === "agent_message_chunk" && update.text !== undefined ? [update.text] : []));

class RefusingAppendStorage extends MemorySessionStorage {
	refuse = false;
	override appendSync(...args: Parameters<MemorySessionStorage["appendSync"]>): void {
		if (this.refuse) throw new Error(APPEND_REFUSED);
		super.appendSync(...args);
	}
}

describe("ACP: what the session store reports reaches the client", () => {
	const sessions = useKeptTurnSessions();

	async function agentDir(): Promise<void> {
		const dir = path.join(sessions.tempDir.path(), "acp-agent");
		await fs.promises.mkdir(dir, { recursive: true });
		setAgentDir(dir);
		await Settings.init({ agentDir: dir, inMemory: true });
	}

	/** An ACP agent over a session on `manager` whose one request answers "Probe answer." after `during` runs. */
	async function promptOnce(manager: SessionManager, during: () => void = () => {}) {
		await agentDir();
		const mock = createMockModel({
			handler: () => {
				during();
				return { content: ["Probe answer."] };
			},
		});
		const session: AgentSession = await sessions.startSession(manager, {
			streamFn: (model, context, options) => mock.stream(model, context, options),
		});
		const updates: Update[] = [];
		const agent = new AcpAgent(recordingConnection(updates), async () => session);
		const created = await agent.newSession({ cwd: sessions.tempDir.path(), mcpServers: [] });
		const response = await agent.prompt({ sessionId: created.sessionId, prompt: [{ type: "text", text: "go" }] });
		await session.waitForIdle();
		await Bun.sleep(50);
		return { response, updates, chunks: chunkTexts(updates) };
	}

	it("P1: a write the store refuses during a prompt reaches the client", async () => {
		const storage = new RefusingAppendStorage();
		const dir = sessions.tempDir.path();
		const manager = SessionManager.create(dir, path.join(dir, "p1-sessions"), storage);
		await manager.ensureOnDisk();
		const run = await promptOnce(manager, () => {
			storage.refuse = true;
		});
		const failure = manager.getPersistenceFailure();
		storage.refuse = false;
		console.log("P1", JSON.stringify({ failure: failure?.message, chunks: run.chunks }));
		// Control: the store latched the failure, and the answer reached the client.
		expect(failure?.message ?? "").toContain(APPEND_REFUSED);
		expect(run.response.stopReason).toBe("end_turn");
		expect(run.chunks.some(text => text.includes("Probe answer."))).toBe(true);
		expect(
			run.chunks.filter(text => text.includes(APPEND_REFUSED) && text.includes("Session persistence failed")),
		).toHaveLength(1);
	}, 30_000);

	it("P2: the store's move off a journal another writer holds reaches the client", async () => {
		const dir = sessions.tempDir.path();
		const sessionDir = path.join(dir, "p2-sessions");
		// The first writer: it holds the journal for this process.
		const owner = SessionManager.create(dir, sessionDir, new FileSessionStorage());
		await owner.ensureOnDisk();
		owner.appendMessage({ role: "user", content: "owner turn", timestamp: Date.now() });
		await owner.flush();
		const original = owner.getSessionFile();
		if (!original) throw new Error("The row needs the owner's session file");
		// The ACP session reopens the same journal: its first write moves it to a sibling.
		const manager = await SessionManager.open(original, sessionDir, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		const notices: SessionPersistenceNotice[] = [];
		manager.onPersistenceNotice(notice => notices.push(notice));
		try {
			const run = await promptOnce(manager);
			await manager.flush();
			console.log("P2", JSON.stringify({ notices, chunks: run.chunks, savedTo: manager.getSessionFile() }));
			// Control: the store moved the session and said so to its own observers; the answer reached the client.
			expect(notices.map(notice => notice.reason)).toEqual(["open-elsewhere"]);
			expect(manager.getSessionFile()).not.toBe(original);
			expect(run.response.stopReason).toBe("end_turn");
			expect(run.chunks.some(text => text.includes("Probe answer."))).toBe(true);
			expect(
				run.chunks.filter(
					text => text.includes("is open for writing in another omp process") && text.includes("now saves to"),
				),
			).toHaveLength(1);
		} finally {
			await manager.close();
			await owner.close();
		}
	}, 30_000);
});
