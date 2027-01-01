/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { CORPUS_NOW } from "@oh-my-pi/pi-tui/testing/corpus";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import { type KillableSession, KILLED_AGENT_DRAIN_MS } from "../../../../src/async/job-control";
import type { AsyncJob, AsyncJobCancelOptions, AsyncJobFilter } from "../../../../src/async/job-manager";
import type { AgentHubSession, AgentRecordLike } from "../../../../src/registry/agent-hub-types";
import { AgentHub } from "../../../../src/ui/overlays/pickers/agent-hub";
import { nativeShell } from "../../../helpers/native-shell";

test("a kill shows the agent aborted at once and names the tool calls of it and its helper that still run", async () => {
	await using ui = await nativeShell();
	const aborts: Array<string | undefined> = [];
	const releases: unknown[] = [];
	const call = { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "sleep 600" } };
	const session = {
		thinkingLevel: undefined,
		model: undefined,
		agent: {
			state: {
				messages: [{ role: "assistant", content: [call] }] as unknown as AgentMessage[],
				pendingToolCalls: new Set(["call-1"]),
			},
		},
		getSessionStats: () => ({
			tokens: { input: 0, output: 0, cacheWrite: 0 },
			assistantMessages: 1,
			toolCalls: 1,
			cost: 0,
		}),
		abort: async (options?: { reason?: string }) => {
			aborts.push(options?.reason);
		},
	} satisfies AgentHubSession & KillableSession;
	const worker: AgentRecordLike = {
		id: "Worker",
		displayName: "Worker",
		kind: "sub",
		parentId: "Main",
		status: "running",
		session,
		sessionFile: null,
		createdAt: CORPUS_NOW - 60_000,
		lastActivity: CORPUS_NOW - 1_000,
	};
	// A helper of the killed agent whose own tool still runs.
	const helperCall = { type: "toolCall", id: "call-2", name: "stuck", arguments: {} };
	const helperSession = {
		...session,
		agent: {
			state: {
				messages: [{ role: "assistant", content: [helperCall] }] as unknown as AgentMessage[],
				pendingToolCalls: new Set(["call-2"]),
			},
		},
	} satisfies AgentHubSession & KillableSession;
	const helper: AgentRecordLike = {
		...worker,
		id: "Worker.Nested",
		displayName: "Worker.Nested",
		parentId: "Worker",
		session: helperSession,
	};
	// The parent owns the job that runs the killed agent.
	const cancels: Array<{ id: string; filter?: AsyncJobFilter; options?: AsyncJobCancelOptions }> = [];
	const workerJob = { id: "Worker", type: "task", agentId: "Worker", ownerId: "Main" } as AsyncJob;
	const mainSession = {
		...session,
		agent: { state: { messages: [] as AgentMessage[], pendingToolCalls: new Set<string>() } },
		asyncJobManager: {
			getRunningJobs: () => [workerJob],
			cancel: (id: string, filter?: AsyncJobFilter, options?: AsyncJobCancelOptions) => {
				cancels.push({ id, filter, options });
				return true;
			},
		},
	} satisfies AgentHubSession & KillableSession;
	const agents: AgentRecordLike[] = [
		{ ...worker, id: "Main", displayName: "Main", kind: "main", parentId: undefined, session: mainSession },
		worker,
		helper,
	];
	ui.shell.overlays.show(() => (
		<AgentHub
			registry={{ list: () => agents, get: id => agents.find(agent => agent.id === id), onChange: () => () => {} }}
			observers={{ getSessions: () => [], getSession: () => undefined, onChange: () => () => {} }}
			activity={{ setLive: () => {}, sync: async () => {}, query: () => [], recent: () => [] }}
			irc={{ unreadCount: () => 0 }}
			lifecycle={() => ({
				ensureLive: async () => {},
				// As the lifecycle does, the release detaches the session and marks the ref aborted in its first step.
				release: async (_id, expected, options) => {
					releases.push(options);
					expected.status = "aborted";
					expected.session = null;
					return true;
				},
			})}
			loadPersisted={async () => {}}
			hubKeys={[]}
			rows={() => 30}
			onDone={() => {}}
		/>
	));
	const picker = ui.node("picker");
	const props = (): TspPickerProps => ui.node("picker").p;
	const item = () => props().items!.find(entry => entry.id === "Worker")!;
	ui.send({ ev: "select", sf: ui.sf, id: picker.id, item: item().id });
	// A killed agent's row carries the error dot.
	expect(item().dot).not.toBe("error");

	ui.send({ ev: "action", sf: ui.sf, id: picker.id, act: "kill" });

	// The row changes in the step of the kill, before its close ends.
	expect(aborts).toEqual(["Interrupted by user"]);
	expect(releases).toEqual([
		{ tombstone: true, dispose: { drainTimeoutMs: KILLED_AGENT_DRAIN_MS, stoppedTurnReason: "Interrupted by user" } },
	]);
	// In the same step the job running the agent ends, cancelled by the user, and its parent is to be told.
	expect(cancels).toEqual([
		{ id: "Worker", filter: { ownerId: "Main" }, options: { by: "the user", tellOwner: true } },
	]);
	expect(item().dot).toBe("error");
	// Once the close ends, the preview's notice names the tool calls that the abort did not stop.
	const notice = (): string | undefined => {
		try {
			return String(ui.node("text", "notice").p.text);
		} catch {
			return undefined;
		}
	};
	for (let turn = 0; turn < 50 && notice() === undefined; turn++) await Promise.resolve();
	expect(notice()).toContain(
		'tool calls of it still run: bash {"command":"sleep 600"}; stuck {} (in its helper Worker.Nested).',
	);
});
