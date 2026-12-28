/**
 * RPC transition commands when a step after the transition's commit fails. RPC passes each transition its own
 * FailuresAfterCommit, so the session emits no notice for the failure: the command answers success, with the failure
 * once in `data.failuresAfterCommit`, and neither `onEvent` nor `onSessionEvent` delivers it. A client sees it whichever
 * listener it uses.
 *
 * The round-5 row here expected one `error` notice on `onSessionEvent`; the transition now reports to the command's
 * response instead, since a client that listens with `onEvent` only got nothing from that notice.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { parseSessionEntries, type SessionHeader } from "@oh-my-pi/pi-coding-agent";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import {
	handleRpcSessionChange,
	openRpcSession,
	type RpcSessionChangeCommand,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { RpcSubagentRegistry } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { failureAfterCommitMessage } from "@oh-my-pi/pi-coding-agent/session/failures-after-commit";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { type SubagentLifecyclePayload, TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "@oh-my-pi/pi-coding-agent/task";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { removeWithRetries, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { A_LATER, A_WHOLE, B_TEXT, writeJournal } from "./helpers/transition-journals";

const COMMITTED_STEP_FAILURE = "COMMITTED-STEP-FAILURE";
const HANDOFF_DOCUMENT = "## Goal\nRPC-HANDOFF-DOCUMENT";

type Fault = "bash" | "model-record" | "handoff-install" | "host-step" | "none";

describe("RPC transition commands with a step that fails after the commit", () => {
	let running: { client: RpcClient; directory: string } | undefined;
	/** Every notice either listener delivered that names the failure. */
	let failureNotices: string[];

	/** A real RPC process whose `fault` step fails after a transition's commit, with both listeners attached. */
	async function start(fault: Fault): Promise<{ client: RpcClient; directory: string }> {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-commit-failure-"));
		const rpc = new RpcClient({
			command: [
				process.execPath,
				path.join(import.meta.dir, "fixtures", "committed-failure-rpc-agent.ts"),
				root,
				COMMITTED_STEP_FAILURE,
				fault,
				HANDOFF_DOCUMENT,
			],
			cwd: root,
			env: { PI_CODING_AGENT_DIR: root, PI_NO_TITLE: "1" },
		});
		const started = { client: rpc, directory: root };
		running = started;
		failureNotices = [];
		rpc.onEvent(event => {
			const notice = event as { type: string; message?: unknown };
			if (notice.type === "notice" && String(notice.message).includes(COMMITTED_STEP_FAILURE)) {
				failureNotices.push(`onEvent: ${notice.message}`);
			}
		});
		rpc.onSessionEvent(event => {
			if (event.type === "notice" && event.message.includes(COMMITTED_STEP_FAILURE)) {
				failureNotices.push(`onSessionEvent: ${event.message}`);
			}
		});
		await rpc.start();
		return started;
	}

	/** The failure message of the step this fixture fails, after a transition that moved the session as `moved` says. */
	function failure(moved: string, transition: string): string {
		return failureAfterCommitMessage(moved, transition, new Error(COMMITTED_STEP_FAILURE));
	}

	async function headerId(file: string): Promise<string> {
		return (parseSessionEntries(await Bun.file(file).text())[0] as SessionHeader).id;
	}

	afterEach(async () => {
		const own = running;
		running = undefined;
		await own?.client.stop();
		if (own) await removeWithRetries(own.directory);
	});

	it("switch_session answers success with the failure once, and no listener gets a notice", async () => {
		const { client, directory } = await start("bash");
		const target = await writeJournal(path.join(directory, "target"), directory, [B_TEXT]);

		const response = await client.switchSession(target);
		// Every frame the agent wrote before this answer has reached the listeners.
		const state = await client.getState();

		expect(state.sessionFile).toBe(target);
		expect(response).toEqual({
			cancelled: false,
			failuresAfterCommit: [failure(`Switched to session ${await headerId(target)}`, "switch")],
		});
		expect(failureNotices).toEqual([]);
	}, 30_000);

	it("new_session answers success with the failure once, and no listener gets a notice", async () => {
		const { client } = await start("bash");
		const before = (await client.getState()).sessionId;

		const response = await client.newSession();
		const state = await client.getState();

		expect(state.sessionId).not.toBe(before);
		expect(response).toEqual({
			cancelled: false,
			failuresAfterCommit: [failure(`Started new session ${state.sessionId}`, "new session")],
		});
		expect(failureNotices).toEqual([]);
	}, 30_000);

	it("fork answers success with the failure once, and no listener gets a notice", async () => {
		const { client, directory } = await start("bash");
		const source = await writeJournal(path.join(directory, "source"), directory, [B_TEXT]);
		await client.switchSession(source);

		const response = await client.fork();
		const state = await client.getState();

		expect(state.sessionFile).not.toBe(source);
		expect(response).toEqual({
			cancelled: false,
			failuresAfterCommit: [failure(`Forked into session ${state.sessionId}`, "fork")],
		});
		// The switch's own failure went to its own response.
		expect(failureNotices).toEqual([]);
	}, 30_000);

	it("branch answers success with the failure once, and no listener gets a notice", async () => {
		const { client, directory } = await start("bash");
		const source = await writeJournal(path.join(directory, "source"), directory, A_WHOLE);
		await client.switchSession(source);
		const later = (await client.getBranchMessages()).find(message => message.text === A_LATER);
		if (!later) throw new Error("Expected the later turn among the branch points");

		const response = await client.branch(later.entryId);
		const state = await client.getState();

		expect(state.sessionFile).not.toBe(source);
		expect(response).toEqual({
			text: A_LATER,
			cancelled: false,
			failuresAfterCommit: [failure(`Branched into session ${state.sessionId}`, "branch")],
		});
		expect(failureNotices).toEqual([]);
	}, 30_000);

	it("navigate_tree answers success with the failure once, and no listener gets a notice", async () => {
		const { client, directory } = await start("bash");
		const source = await writeJournal(path.join(directory, "source"), directory, A_WHOLE);
		await client.switchSession(source);
		const later = (await client.getBranchMessages()).find(message => message.text === A_LATER);
		if (!later) throw new Error("Expected the later turn among the branch points");

		const response = await client.navigateTree(later.entryId);
		const state = await client.getState();

		expect(state.sessionFile).toBe(source);
		expect(response).toEqual({
			cancelled: false,
			editorText: A_LATER,
			failuresAfterCommit: [failure("Moved to another point of the session tree", "navigation")],
		});
		expect(failureNotices).toEqual([]);
	}, 30_000);

	it("open_session of a fresh directory answers success with the failure once, and no listener gets a notice", async () => {
		const { client, directory } = await start("bash");
		const fresh = path.join(directory, "fresh");
		await fs.mkdir(fresh);

		const response = await client.openSession(fresh);
		const state = await client.getState();

		expect(path.dirname(state.sessionFile ?? "")).toBe(fresh);
		expect(response).toEqual({
			cancelled: false,
			resumed: false,
			sessionId: state.sessionId,
			sessionFile: state.sessionFile,
			failuresAfterCommit: [failure(`Started new session ${state.sessionId}`, "new session")],
		});
		expect(failureNotices).toEqual([]);
	}, 30_000);

	it("open_session of a directory with a session answers success with the failure once, and no listener gets a notice", async () => {
		const { client, directory } = await start("bash");
		const target = await writeJournal(path.join(directory, "thread"), directory, [B_TEXT]);

		const response = await client.openSession(path.dirname(target));
		const state = await client.getState();

		expect(state.sessionFile).toBe(target);
		expect(response).toEqual({
			cancelled: false,
			resumed: true,
			sessionId: await headerId(target),
			sessionFile: target,
			failuresAfterCommit: [failure(`Switched to session ${await headerId(target)}`, "switch")],
		});
		expect(failureNotices).toEqual([]);
	}, 30_000);

	it("handoff answers success with the failure once, installs the handed-off conversation, and no listener gets a notice", async () => {
		const { client } = await start("handoff-install");

		const response = await client.handoff();
		const messages = JSON.stringify(await client.getMessages());

		expect(response).toEqual({ failuresAfterCommit: [failure("Handed off the session", "handoff")] });
		// The install that failed was made once more: the agent holds the conversation the journal now holds.
		expect(messages).toContain("RPC-HANDOFF-DOCUMENT");
		expect(failureNotices).toEqual([]);
	}, 30_000);

	it("new_session whose RPC host step fails after the commit answers success with that failure once", async () => {
		const { client } = await start("host-step");
		const before = (await client.getState()).sessionId;

		const response = await client.newSession();
		const state = await client.getState();

		expect(state.sessionId).not.toBe(before);
		expect(response).toEqual({
			cancelled: false,
			failuresAfterCommit: [failure(`Started new session ${state.sessionId}`, "new session")],
		});
		expect(failureNotices).toEqual([]);
	}, 30_000);

	it("open_session whose RPC host step fails after the commit answers success with that failure once", async () => {
		const { client, directory } = await start("host-step");
		const target = await writeJournal(path.join(directory, "thread"), directory, [B_TEXT]);

		const response = await client.openSession(path.dirname(target));
		const state = await client.getState();

		expect(state.sessionFile).toBe(target);
		expect(response).toEqual({
			cancelled: false,
			resumed: true,
			sessionId: await headerId(target),
			sessionFile: target,
			failuresAfterCommit: [failure(`Switched to session ${await headerId(target)}`, "switch")],
		});
		expect(failureNotices).toEqual([]);
	}, 30_000);
});

describe("RPC open_session with a model: the selection is a step after the open's commit", () => {
	let running: { client: RpcClient; directory: string } | undefined;
	let failureNotices: string[];

	async function start(fault: Fault): Promise<{ client: RpcClient; directory: string }> {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-open-model-"));
		const rpc = new RpcClient({
			command: [
				process.execPath,
				path.join(import.meta.dir, "fixtures", "committed-failure-rpc-agent.ts"),
				root,
				COMMITTED_STEP_FAILURE,
				fault,
			],
			cwd: root,
			env: { PI_CODING_AGENT_DIR: root, PI_NO_TITLE: "1" },
		});
		const started = { client: rpc, directory: root };
		running = started;
		failureNotices = [];
		rpc.onSessionEvent(event => {
			if (event.type === "notice" && event.message.includes(COMMITTED_STEP_FAILURE)) {
				failureNotices.push(event.message);
			}
		});
		await rpc.start();
		return started;
	}

	/** An available model other than the one the session starts on. */
	async function otherModel(rpc: RpcClient): Promise<{ provider: string; modelId: string }> {
		const models = await rpc.getAvailableModels();
		const current = (await rpc.getState()).model?.id;
		const model =
			models.find(m => m.provider === "anthropic" && m.id === "claude-opus-4-5") ??
			models.find(m => m.provider === "anthropic" && m.id !== current);
		if (!model) throw new Error("Expected a second anthropic model");
		return { provider: model.provider, modelId: model.id };
	}

	afterEach(async () => {
		const own = running;
		running = undefined;
		await own?.client.stop();
		if (own) await removeWithRetries(own.directory);
	});

	it.each([
		["a fresh directory", "fails", "model-record"],
		["a fresh directory", "succeeds", "none"],
		["a directory with a session", "fails", "model-record"],
		["a directory with a session", "succeeds", "none"],
	] as const)(
		"open_session of %s whose model selection %s",
		async (where, outcome, fault) => {
			const { client, directory } = await start(fault);
			const model = await otherModel(client);
			const before = await client.getState();
			const target =
				where === "a fresh directory"
					? undefined
					: await writeJournal(path.join(directory, "thread"), directory, [B_TEXT]);
			const sessionDir = target ? path.dirname(target) : path.join(directory, "fresh");
			await fs.mkdir(sessionDir, { recursive: true });

			const response = await client.openSession(sessionDir, model);
			const state = await client.getState();

			// The open committed either way: the session is the directory's.
			expect(state.sessionId).not.toBe(before.sessionId);
			expect(path.dirname(state.sessionFile ?? "")).toBe(sessionDir);
			const moved = target ? `Switched to session ${state.sessionId}` : `Started new session ${state.sessionId}`;
			const transition = target ? "switch" : "new session";
			expect(response).toEqual({
				cancelled: false,
				resumed: target !== undefined,
				sessionId: state.sessionId,
				sessionFile: state.sessionFile,
				...(outcome === "fails"
					? {
							failuresAfterCommit: [
								failureAfterCommitMessage(moved, transition, new Error(COMMITTED_STEP_FAILURE)),
							],
						}
					: {}),
			});
			if (outcome === "succeeds") expect(state.model?.id).toBe(model.modelId);
			expect(failureNotices).toEqual([]);
		},
		30_000,
	);
});

describe("RPC transitions with a throwing subagent roster listener", () => {
	const cause = "roster observer failed";

	it.each(["open fresh", "open existing", "new_session", "switch_session", "branch", "fork"] as const)(
		"%s keeps the session change and reports the listener failure once",
		async operation => {
			await using root = await TempDir.create("@omp-rpc-roster-failure-");
			const cwd = root.path();
			const before = await writeJournal(root.join("before"), cwd, A_WHOLE);
			const manager = await SessionManager.open(before, cwd, new FileSessionStorage(), {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			const auth = createInMemoryAuthStorage();
			auth.keys.setRuntime("anthropic", "test-key");
			const session = new AgentSession({
				agent: new Agent({
					initialState: {
						model: getBundledModel("anthropic", "claude-sonnet-4-5"),
						messages: manager.buildSessionContext().messages,
					},
				}),
				sessionManager: manager,
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry: new ModelRegistry(auth, root.join("models.yml")),
			});
			const bus = new EventBus();
			const registry = new RpcSubagentRegistry(bus, () => {});
			bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
				id: "Worker",
				index: 0,
				agent: "task",
				agentSource: "bundled",
				status: "started",
			} satisfies SubagentLifecyclePayload);
			const failureNotices: string[] = [];
			const offNotices = session.subscribe(event => {
				if (event.type === "notice" && event.message.includes(cause)) failureNotices.push(event.message);
			});
			const offThrowing = registry.onChange(() => {
				throw new Error(cause);
			});
			const rosterUpdates: string[][] = [];
			const offObserving = registry.onChange(() => {
				rosterUpdates.push(registry.getSubagents().map(subagent => subagent.id));
			});
			try {
				expect(registry.getSubagents().map(subagent => subagent.id)).toEqual(["Worker"]);
				const target = await writeJournal(root.join("target"), cwd, [B_TEXT]);
				const fresh = root.join("fresh");
				await fs.mkdir(fresh);
				const change = async () => {
					if (operation === "open fresh") return openRpcSession(session, fresh, registry);
					if (operation === "open existing") return openRpcSession(session, path.dirname(target), registry);
					let command: RpcSessionChangeCommand;
					switch (operation) {
						case "switch_session":
							command = { type: operation, sessionPath: target };
							break;
						case "branch": {
							const entryId = manager.getLeafId();
							if (!entryId) throw new Error("Expected a user turn to branch from");
							command = { type: operation, entryId };
							break;
						}
						default:
							command = { type: operation };
					}
					return (await handleRpcSessionChange(session, command, registry)).data;
				};
				const [outcome] = await Promise.allSettled([change()]);

				expect(session.sessionFile).not.toBe(before);
				if (operation === "open fresh") expect(path.dirname(session.sessionFile ?? "")).toBe(fresh);
				if (operation === "open existing" || operation === "switch_session")
					expect(session.sessionFile).toBe(target);
				if (outcome.status === "rejected") throw outcome.reason;
				expect(outcome.value.cancelled).toBe(false);
				expect(outcome.value.failuresAfterCommit).toEqual([expect.stringContaining(cause)]);
				expect(failureNotices).toEqual([]);
				expect(rosterUpdates).toEqual([[]]);
			} finally {
				offObserving();
				offThrowing();
				offNotices();
				registry.dispose();
				await session.dispose();
				await manager.close();
				auth.close();
			}
		},
	);
});
