/**
 * ACP and a session transition that committed while a step after the commit failed. The transition resolves, and the
 * ACP host is the one party that shows the client each such failure, once: the session's notices reach no ACP client.
 * A failure of the switch or fork that opens a session goes out once the client can attribute updates to its id (the
 * bootstrap updates, after the history `session/load` replays); one of an extension's transition goes out when the
 * transition returns.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { failureAfterCommitMessage } from "@oh-my-pi/pi-coding-agent/session/failures-after-commit";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getConfigRootDir, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection, SessionNotification } from "@oh-my-pi/pi-utils/acp";
import { COMMITTED_STEP_FAILURE, createFileSession, failStepAfterCommit } from "./helpers/failure-after-commit-session";

const A_ROOT = "MARK_A_ROOT";
const A_LATER = "MARK_A_LATER";
const B_TEXT = "MARK_B_TEXT";
const SETUP_FAILURE = "SETUP-FAILURE";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const fallbackAgentDir = path.join(getConfigRootDir(), "agent");

/** A stored session in `cwd`'s default session directory with one user turn per text; its id, path and entry ids. */
async function storeSession(cwd: string, texts: readonly string[]) {
	const manager = SessionManager.create(cwd);
	const entryIds = texts.map(text =>
		manager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() }),
	);
	await manager.ensureOnDisk();
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("Expected a stored session file");
	return { manager, id: manager.getSessionId(), file, entryIds };
}

/** The text of an update, when it is an agent message chunk of text. */
function chunkText(notification: SessionNotification): string | undefined {
	const update = notification.update;
	if (update.sessionUpdate !== "agent_message_chunk" || update.content.type !== "text") return undefined;
	return update.content.text;
}

describe("ACP: a step that fails after a session transition committed", () => {
	let root: string;
	let cwd: string;
	let session: AgentSession;
	let acp: AcpAgent;
	let entries: { root: string; later: string };
	/** Every update the client received, in order. */
	let updates: SessionNotification[];
	/** The session's notices that name the failed step: the session shows none when the host owns the report. */
	let sessionNotices: string[];
	let waiters: Array<{ match: (notification: SessionNotification) => boolean; resolve: () => void }>;

	beforeEach(async () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-acp-commit-failure-"));
		const agentDir = path.join(root, "agent");
		cwd = path.join(root, "project");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(cwd, { recursive: true });
		setAgentDir(agentDir);
		await Settings.init({ agentDir, inMemory: true });

		updates = [];
		sessionNotices = [];
		waiters = [];
		const stored = await storeSession(cwd, [A_ROOT, A_LATER]);
		entries = { root: stored.entryIds[0]!, later: stored.entryIds[1]! };
		session = createFileSession(stored.manager, root);
		session.subscribe(event => {
			if (
				event.type === "notice" &&
				(event.message.includes(COMMITTED_STEP_FAILURE) || event.message.includes(SETUP_FAILURE))
			) {
				sessionNotices.push(event.message);
			}
		});
		const connection = {
			sessionUpdate: async (notification: SessionNotification) => {
				updates.push(notification);
				for (const waiter of waiters.filter(candidate => candidate.match(notification))) {
					waiters.splice(waiters.indexOf(waiter), 1);
					waiter.resolve();
				}
			},
			extNotification: async () => {},
			signal: new AbortController().signal,
			closed: Promise.withResolvers<void>().promise,
		} as unknown as AgentSideConnection;
		const acpSession = session;
		acp = new AcpAgent(connection, async () => acpSession);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await acp.dispose();
		await session.dispose();
		if (originalAgentDir) {
			setAgentDir(originalAgentDir);
		} else {
			setAgentDir(fallbackAgentDir);
			delete process.env.PI_CODING_AGENT_DIR;
		}
		resetSettingsForTest();
		closeSessionIndex();
		await removeWithRetries(root);
	});

	/** Settles once the client got `sessionId`'s bootstrap updates, the last of which is its `session_info_update`. */
	function bootstrapped(sessionId: string): Promise<void> {
		const match = (notification: SessionNotification) =>
			notification.sessionId === sessionId && notification.update.sessionUpdate === "session_info_update";
		if (updates.some(match)) return Promise.resolve();
		const { promise, resolve } = Promise.withResolvers<void>();
		waiters.push({ match, resolve });
		return promise;
	}

	/** The chunks `sessionId`'s client got that name a failed step: the session's own, or an extension setup's. */
	function failureChunks(sessionId: string): string[] {
		const texts = updates.filter(notification => notification.sessionId === sessionId).map(chunkText);
		return texts.filter(
			(text): text is string =>
				text !== undefined && (text.includes(COMMITTED_STEP_FAILURE) || text.includes(SETUP_FAILURE)),
		);
	}

	/** The message the contract gives a step of `transition` that failed after its commit. */
	function committed(moved: string, transition: string, cause = COMMITTED_STEP_FAILURE): string {
		return failureAfterCommitMessage(moved, transition, new Error(cause));
	}

	it.each(["load", "resume"] as const)(
		"session/%s: the client gets the switch's failure once, after the history",
		async method => {
			const stored = await storeSession(cwd, [B_TEXT]);
			await stored.manager.close();
			failStepAfterCommit();

			const request = { sessionId: stored.id, cwd, mcpServers: [] };
			if (method === "load") await acp.loadSession(request);
			else await acp.resumeSession(request);
			await bootstrapped(stored.id);

			const failure = committed(`Switched to session ${stored.id}`, "switch");
			expect(session.sessionFile).toBe(stored.file);
			expect(failureChunks(stored.id)).toEqual([failure]);
			expect(sessionNotices).toEqual([]);
			if (method === "load") {
				// The replay still arrives, and the failure follows it.
				const replayed = updates.findIndex(
					notification => notification.sessionId === stored.id && JSON.stringify(notification).includes(B_TEXT),
				);
				const reported = updates.findIndex(notification => chunkText(notification) === failure);
				expect(replayed).toBeGreaterThanOrEqual(0);
				expect(replayed).toBeLessThan(reported);
			}
		},
	);

	it("session/fork: the client gets the failures of the switch to the source and of the fork, each once", async () => {
		const stored = await storeSession(cwd, [B_TEXT]);
		await stored.manager.close();
		failStepAfterCommit();

		const forked = await acp.unstable_forkSession({ sessionId: stored.id, cwd, mcpServers: [] });
		await bootstrapped(forked.sessionId);

		expect(forked.sessionId).not.toBe(stored.id);
		expect(session.sessionId).toBe(forked.sessionId);
		expect(failureChunks(forked.sessionId)).toEqual([
			committed(`Switched to session ${stored.id}`, "switch"),
			committed(`Forked into session ${forked.sessionId}`, "fork"),
		]);
		expect(sessionNotices).toEqual([]);
	});

	/** The session this connection opened, bootstrapped, and its extensions' command context. */
	async function openWithExtensions(): Promise<{ handle: string; context: ExtensionCommandContext }> {
		const created = await acp.newSession({ cwd, mcpServers: [] });
		await bootstrapped(created.sessionId);
		const runner = session.extensionRunner;
		if (!runner) throw new Error("Expected the session's extension runner");
		return { handle: created.sessionId, context: runner.createCommandContext() };
	}

	/** Each command context transition: how the extension calls it, and the failure the client is to get. */
	const extensionTransitions: Record<
		"switchSession" | "reload" | "newSession" | "branch" | "navigateTree",
		{
			run: (context: ExtensionCommandContext, targetFile: string) => Promise<unknown>;
			reported: (targetId: string) => string;
		}
	> = {
		switchSession: {
			run: (context, targetFile) => context.switchSession(targetFile),
			reported: targetId => committed(`Switched to session ${targetId}`, "switch"),
		},
		reload: {
			run: context => context.reload(),
			reported: () => committed("Reloaded the session", "reload"),
		},
		newSession: {
			run: context => context.newSession(),
			reported: () => committed(`Started new session ${session.sessionId}`, "new session"),
		},
		branch: {
			run: context => context.branch(entries.later),
			reported: () => committed(`Branched into session ${session.sessionId}`, "branch"),
		},
		navigateTree: {
			run: context => context.navigateTree(entries.root),
			reported: () => committed("Moved to another point of the session tree", "navigation"),
		},
	};

	it.each(["switchSession", "reload", "newSession", "branch", "navigateTree"] as const)(
		"an extension's %s: the transition resolves and the client gets its failure once",
		async name => {
			const { run, reported } = extensionTransitions[name];
			const target = await storeSession(cwd, [B_TEXT]);
			await target.manager.close();
			const { handle, context } = await openWithExtensions();
			failStepAfterCommit();

			const result = await run(context, target.file);

			// `reload` resolves with nothing; the others say whether a hook cancelled them.
			if (name !== "reload") expect(result).toEqual({ cancelled: false });
			expect(failureChunks(handle)).toEqual([reported(target.id)]);
			expect(sessionNotices).toEqual([]);
		},
	);

	it("an extension's newSession whose setup throws resolves as started, and the client gets each failure once", async () => {
		const { handle, context } = await openWithExtensions();
		const before = session.sessionId;
		failStepAfterCommit();

		const result = await context.newSession({
			setup: async () => {
				throw new Error(SETUP_FAILURE);
			},
		});

		expect(result).toEqual({ cancelled: false });
		expect(session.sessionId).not.toBe(before);
		const started = `Started new session ${session.sessionId}`;
		expect(failureChunks(handle)).toEqual([
			committed(started, "new session"),
			committed(started, "new session", SETUP_FAILURE),
		]);
		expect(sessionNotices).toEqual([]);
	});
});
