import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getConfigRootDir, setAgentDir } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection, PromptResponse } from "@oh-my-pi/pi-utils/acp";

const WORD = "MARIGOLD41";
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

let root: string;
let authStorage: AuthStorage;

beforeEach(async () => {
	root = fs.realpathSync(await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-acp-reopen-")));
	for (const dir of ["agent", "work", "work2"]) await fs.promises.mkdir(path.join(root, dir));
	setAgentDir(path.join(root, "agent"));
	await Settings.init({ agentDir: path.join(root, "agent"), inMemory: true });
	authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("anthropic", "test-key");
});

afterEach(async () => {
	authStorage.close();
	if (originalAgentDir) {
		setAgentDir(originalAgentDir);
	} else {
		setAgentDir(path.join(getConfigRootDir(), "agent"));
		delete process.env.PI_CODING_AGENT_DIR;
	}
	resetSettingsForTest();
	closeSessionIndex();
	await fs.promises.rm(root, { recursive: true, force: true });
});

/** One `omp acp` process. */
interface AcpProcess {
	agent: AcpAgent;
	/** The session that the last request opened. */
	lastSession(): AgentSession;
	/** The text of the newest model request. */
	lastRequest(): string;
	prompt(sessionId: string, text: string): Promise<PromptResponse>;
	stop(): Promise<void>;
}

/** An `omp acp` process with real sessions on disk and a scripted model that answers OK and keeps every request. */
function startAcp(sessionDir: string | undefined): AcpProcess {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected bundled Anthropic test model to exist");
	// Answers as the session's model, so a reopened session restores a model the registry knows.
	const mock = createMockModel({ provider: model.provider, id: model.id, handler: { content: ["OK"] } });
	const modelRegistry = new ModelRegistry(authStorage, path.join(root, "agent", "models.yml"));
	const sessions: AgentSession[] = [];
	const abortController = new AbortController();
	const connection = {
		sessionUpdate: async () => {},
		extNotification: async () => {},
		requestPermissionWithCancel: () => ({
			promise: Promise.resolve({ outcome: { outcome: "cancelled" } }),
			cancel: () => {},
		}),
		signal: abortController.signal,
		closed: Promise.withResolvers<void>().promise,
	} as unknown as AgentSideConnection;
	// As `omp acp` creates a session for a cwd: in `--session-dir` when it is given, else in the cwd's own directory.
	const createSession = async (cwd: string) => {
		const sessionManager = SessionManager.create(
			cwd,
			sessionDir ?? (await SessionManager.getDefaultSessionDirAsync(cwd)),
		);
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: mock.stream,
			}),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry,
		});
		sessions.push(session);
		return session;
	};
	const agent = new AcpAgent(connection, createSession, undefined, { sessionDir });
	return {
		agent,
		lastSession: () => sessions.at(-1)!,
		lastRequest: () => JSON.stringify(mock.calls.at(-1)?.context.messages ?? []),
		prompt: (sessionId, text) => agent.prompt({ sessionId, prompt: [{ type: "text", text }] }),
		stop: async () => {
			abortController.abort();
			await agent.dispose();
		},
	};
}

/** Opens stored session `sessionId` in `cwd` with `method`; the open session's id, or the error text. */
async function reopen(
	acp: AcpProcess,
	method: "load" | "resume" | "fork",
	sessionId: string,
	cwd: string,
): Promise<{ sessionId?: string; error?: string }> {
	const request = { sessionId, cwd, mcpServers: [] };
	try {
		if (method === "load") await acp.agent.loadSession(request);
		else if (method === "resume") await acp.agent.resumeSession(request);
		else return { sessionId: (await acp.agent.unstable_forkSession(request)).sessionId };
		return { sessionId };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

describe.each([
	["kept in the directory of its cwd", false],
	["kept under --session-dir", true],
])("ACP opens a stored session %s in the cwd of the request", (_label, withSessionDir) => {
	it("loads, resumes and forks it in another cwd after a restart, and finds it there again", async () => {
		const work = path.join(root, "work");
		const work2 = path.join(root, "work2");
		const sessionDir = withSessionDir ? path.join(root, "sessions") : undefined;

		const first = startAcp(sessionDir);
		const { sessionId } = await first.agent.newSession({ cwd: work, mcpServers: [] });
		expect(await first.prompt(sessionId, `Remember the word ${WORD}.`)).toMatchObject({ stopReason: "end_turn" });
		const storedFile = first.lastSession().sessionManager.getSessionFile()!;
		await first.stop();
		if (sessionDir) expect(path.dirname(storedFile)).toBe(sessionDir);

		for (const method of ["fork", "load", "resume"] as const) {
			// Each open comes after a restart.
			const acp = startAcp(sessionDir);
			try {
				const opened = await reopen(acp, method, sessionId, work2);
				expect(opened).toEqual({ sessionId: expect.any(String) });
				const session = acp.lastSession();
				expect(session.sessionManager.getCwd()).toBe(work2);
				const asked = `Which word did I ask you to remember? (${method})`;
				expect(await acp.prompt(opened.sessionId!, asked)).toMatchObject({ stopReason: "end_turn" });
				expect(acp.lastRequest()).toContain(WORD);
				if (method === "fork") {
					// A fork is a new session of the request's cwd, kept where this process keeps new sessions.
					const forkFile = session.sessionManager.getSessionFile()!;
					expect(path.dirname(forkFile)).toBe(
						sessionDir ?? (await SessionManager.getDefaultSessionDirAsync(work2)),
					);
					expect(session.sessionManager.getRecordedCwd()).toBe(work2);
					expect(fs.readFileSync(storedFile, "utf8")).not.toContain(asked);
				} else {
					// The session stays in its file, and the turn goes there.
					expect(session.sessionManager.getSessionFile()).toBe(storedFile);
					expect(fs.readFileSync(storedFile, "utf8")).toContain(asked);
				}
			} finally {
				await acp.stop();
			}
		}

		// A second load after a restart finds the session again, and the cwd it was recorded in still opens it there.
		for (const cwd of [work2, work]) {
			const acp = startAcp(sessionDir);
			try {
				expect(await reopen(acp, "load", sessionId, cwd)).toEqual({ sessionId });
				expect(acp.lastSession().sessionManager.getCwd()).toBe(cwd);
				expect(acp.lastSession().sessionManager.getRecordedCwd()).toBe(work);
			} finally {
				await acp.stop();
			}
		}
	});

	it("lists it after a restart in the cwd it was recorded in, and a fork in the cwd of the fork", async () => {
		const work = path.join(root, "work");
		const work2 = path.join(root, "work2");
		const sessionDir = withSessionDir ? path.join(root, "sessions") : undefined;

		const first = startAcp(sessionDir);
		const { sessionId } = await first.agent.newSession({ cwd: work, mcpServers: [] });
		expect(await first.prompt(sessionId, `Remember the word ${WORD}.`)).toMatchObject({ stopReason: "end_turn" });
		await first.stop();

		const acp = startAcp(sessionDir);
		try {
			const listed = async (cwd?: string) =>
				(await acp.agent.listSessions(cwd ? { cwd } : {})).sessions.map(session => session.sessionId);
			const listedByCwd = async (cwd: string) => {
				const { sessions } = await acp.agent.extMethod("_omp/chats/byCwd", { cwd });
				return Array.isArray(sessions) ? sessions.map(session => session.sessionId) : [];
			};
			expect(await listed(work)).toEqual([sessionId]);
			expect(await listed()).toEqual([sessionId]);
			expect(await listed(work2)).toEqual([]);
			expect(await listedByCwd(work)).toContain(sessionId);

			const forked = await reopen(acp, "fork", sessionId, work2);
			expect(forked).toEqual({ sessionId: expect.any(String) });
			const forkId = forked.sessionId!;
			expect(await listed(work2)).toEqual([forkId]);
			expect(await listed(work)).toEqual([sessionId]);
			expect((await listed()).sort()).toEqual([sessionId, forkId].sort());
		} finally {
			await acp.stop();
		}
	});
});
