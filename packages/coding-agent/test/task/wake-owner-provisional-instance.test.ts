/**
 * The spawning conversation a child's wake reports to is read where the spawn starts, from the spawning session, in
 * one read of its instance, its session id and whether it is changing conversation. During a `/new` (held here at its
 * flush) the session's instance id is the one the `/new` would install, which no conversation holds yet: a spawn
 * then names no spawning conversation, so the child's later report reaches the conversation that holds the name as
 * one marked message, never as its task result. Two spawn routes: a real worker reading the main-homed parent through
 * its peer handle ("peer"), and `runStructuredSubagent` started by the parent, its agent discovery held ("structured").
 * The structured spawn reads it where it starts, before it discovers its agent.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../../src/async/job-manager";
import { Settings } from "../../src/config/settings";
import { IrcBus } from "../../src/irc/bus";
import type { OwnerConversation } from "../../src/irc/owner-report";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { AgentSession } from "../../src/session/agent-session";
import * as discoveryModule from "../../src/task/discovery";
import * as executorModule from "../../src/task/executor";
import { attachIrcWakeTurnMonitor } from "../../src/task/executor";
import { runStructuredSubagent } from "../../src/task/structured-subagent";
import type { AgentDefinition } from "../../src/task/types";
import type { ThreadService } from "../../src/thread/services";
import { agentsThreadService } from "../../src/thread/services/agents";
import { asyncJobsThreadService } from "../../src/thread/services/async-jobs";
import { identityThreadService } from "../../src/thread/services/identity";
import { SubagentWorker } from "../../src/thread/subagent-worker";
import type { ToolSession } from "../../src/tools";
import { YieldTool } from "../../src/tools/yield";
import type { ResendProbe, ResendProbeGlobals } from "../fixtures/owner-report-resend-worker";
import { runEach } from "../helpers/cleanup";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "executor-irc-wake-recovery" });
const parent = "WakeParent";
const child = "WakeChild";
const marker = "REPORT-FOR-A-SPAWN-DURING-NEW-3307";
const unconfirmed = "It is not a task result of this conversation.";

const cleanups: Array<() => unknown> = [];

afterEach(
	() =>
		runEach([
			...cleanups.splice(0).reverse(),
			() => vi.restoreAllMocks(),
			() => AgentLifecycleManager.resetGlobalForTests(),
			() => AgentRegistry.resetGlobalForTests(),
			() => IrcBus.resetGlobalForTests(),
		]),
	30_000,
);

/** A real worker with the resend probe, terminated by the case's cleanups. */
async function startWorker(): Promise<ResendProbe> {
	const probe = Promise.withResolvers<ResendProbe>();
	const probeService: ThreadService = {
		name: "resend-probe",
		globals: (): ResendProbeGlobals => ({ ready: received => probe.resolve(received) }),
	};
	const worker = new SubagentWorker({
		entry: new URL("../fixtures/owner-report-resend-worker.ts", import.meta.url),
		services: [identityThreadService, agentsThreadService, asyncJobsThreadService, probeService],
		initTimeoutMs: 20_000,
	});
	cleanups.push(() => worker.terminate("test end"));
	await worker.ready;
	return probe.promise;
}

/** The parent conversation under the owner's name: a main session homed on main. */
function parentSession(manager: AsyncJobManager): AgentSession {
	const { live } = rows.session({
		model: rows.sol,
		extra: { agentId: parent, agentKind: "main", asyncJobManager: manager },
		answer: () => ({ content: ["parent acknowledges"] }),
	});
	AgentRegistry.global().register({ id: parent, kind: "main", displayName: parent, status: "idle", session: live });
	return live;
}

const called = (name: string, args: Record<string, unknown> = {}) => ({
	content: [{ type: "toolCall" as const, name, arguments: args }],
});

/** A kept-alive child of `parent` whose first wake request holds in a tool call, then answers as `reply` says. */
function heldChild(
	manager: AsyncJobManager,
	options: { tools: AgentTool[]; reply: (call: number) => MockResponse; spawner: OwnerConversation | undefined },
) {
	const ready = Promise.withResolvers<void>();
	const go = Promise.withResolvers<void>();
	const step: AgentTool = {
		name: "hold_step",
		label: "hold",
		description: "hold until released",
		parameters: type({}),
		execute: async () => {
			ready.resolve();
			await go.promise;
			return { content: [{ type: "text", text: "done" }] };
		},
	};
	let calls = 0;
	const { live } = rows.session({
		model: rows.sol,
		tools: [step, ...options.tools],
		extra: { agentId: child, agentKind: "sub", asyncJobManager: manager },
		answer: () => {
			const call = ++calls;
			return call === 1 ? called(step.name) : options.reply(call);
		},
	});
	AgentRegistry.global().register({
		id: child,
		displayName: child,
		kind: "sub",
		parentId: parent,
		session: live,
		status: "idle",
	});
	attachIrcWakeTurnMonitor(live, {
		id: child,
		agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
		structured: false,
		storeMaskCwd: rows.dir,
		...(options.spawner ? { spawner: options.spawner } : {}),
	});
	return { live, ready, go };
}

function seenBy(live: AgentSession): { marked: number; unmarked: number } {
	const seen = { marked: 0, unmarked: 0 };
	for (const message of live.agent.state.messages) {
		if (!JSON.stringify(message).includes(marker)) continue;
		const details =
			message.role === "custom" && message.details && typeof message.details === "object"
				? message.details
				: undefined;
		const body = details ? Reflect.get(details, "message") : undefined;
		if (typeof body === "string" && Reflect.get(details!, "wakeRelay") === true && body.includes(unconfirmed)) {
			seen.marked++;
		} else {
			seen.unmarked++;
		}
	}
	return seen;
}

const AGENT: AgentDefinition = {
	name: "worker",
	description: "Test worker",
	systemPrompt: "Do the assigned work.",
	source: "bundled",
	tools: ["read"],
	output: { type: "object", properties: { agent: { type: "boolean" } } },
};

/** The tool session of the parent's structured spawn: it gives the parent's session handle and agent id. */
function spawningToolSession(main: AgentSession): ToolSession {
	return {
		cwd: rows.dir,
		hasUI: false,
		settings: Settings.isolated({ "task.maxRecursionDepth": 2, "task.isolation.enabled": false }),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getSessionAgents: () => [],
		getPlanModeState: () => undefined,
		getAgentSession: () => main,
		getAgentId: () => parent,
	} as unknown as ToolSession;
}

function spawnResult(): SingleResult {
	return {
		index: 0,
		id: "Worker",
		agent: "worker",
		agentSource: "bundled",
		task: "Inspect the target.",
		exitCode: 0,
		output: '{"ok":true}',
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		requests: 1,
	};
}

/**
 * When the spawn reads the spawning conversation, against the parent's `/new`: "after" (the spawn is over before the
 * `/new` starts), "during" (the spawn starts while the `/new` is held at its flush), "discovering" (the `/new` starts
 * while the structured spawn discovers its agent and is still held when discovery ends), "committed" (the `/new`
 * starts and commits while the structured spawn discovers its agent). The spawn names the conversation that ran
 * where it started, or none when it started inside the `/new`.
 */
const CASES = [
	["peer", "after"],
	["peer", "during"],
	["structured", "after"],
	["structured", "during"],
	["structured", "discovering"],
	["structured", "committed"],
] as const;

for (const [route, when] of CASES) {
	it(`names the conversation that ran where the spawn started, never the /new's: ${route}, ${when}`, async () => {
		const worker = route === "peer" ? await startWorker() : undefined;
		const manager = new AsyncJobManager({});
		cleanups.push(() => manager.dispose({ timeoutMs: 1_000 }));
		const main = parentSession(manager);
		const asked = main.instanceId;
		const flushing = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		cleanups.push(() => resume.resolve());
		const flush = main.sessionManager.flush.bind(main.sessionManager);
		vi.spyOn(main.sessionManager, "flush").mockImplementation(async () => {
			flushing.resolve();
			await resume.promise;
			return flush();
		});
		let renewal: Promise<boolean> | undefined;
		const startNew = async () => {
			renewal = main.newSession();
			await withTimeout(flushing.promise, 4_000, "the /new did not reach its flush");
			// Held inside its instance change: the session runs the id the /new would install.
			expect(main.instanceId).not.toBe(asked);
		};
		const commitNew = async () => {
			resume.resolve();
			expect(await renewal).toBe(true);
		};
		let spawner: OwnerConversation | undefined;
		if (worker) {
			if (when === "during") await startNew();
			spawner = await worker.conversationOf(parent);
		} else {
			const discovering = Promise.withResolvers<void>();
			const discovered = Promise.withResolvers<void>();
			vi.spyOn(discoveryModule, "discoverAgents").mockImplementation(async () => {
				discovering.resolve();
				await discovered.promise;
				return { agents: [AGENT], projectAgentsDir: null };
			});
			vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
				spawner = options.spawner;
				return spawnResult();
			});
			if (when === "during") await startNew();
			const spawning = runStructuredSubagent({
				session: spawningToolSession(main),
				invocationKind: "task",
				assignment: "Inspect the target.",
				agent: "worker",
			});
			await withTimeout(Promise.race([discovering.promise, spawning]), 4_000, "the spawn did not discover");
			if (when === "discovering" || when === "committed") await startNew();
			if (when === "committed") await commitNew();
			discovered.resolve();
			await spawning;
		}
		if (when === "after") await startNew();
		// A spawn that started inside the /new names no conversation; any other names the one that ran then, which
		// the /new ends.
		expect(spawner?.instanceId).toBe(when === "during" ? undefined : asked);
		if (when !== "committed") await commitNew();
		expect(main.instanceId).not.toBe(asked);
		const { live, ready, go } = heldChild(manager, {
			spawner,
			tools: [new YieldTool({} as never)],
			reply: call => (call === 2 ? called("yield", { data: { result: marker } }) : { content: ["stop"] }),
		});
		cleanups.push(() => go.resolve());
		const woken = await IrcBus.global().send({
			from: parent,
			to: child,
			body: "progress for everyone",
			progress: true,
			fromInstance: main.instanceId,
		});
		expect(woken.outcome).toBe("woken");
		await withTimeout(ready.promise, 3_000, "the progress note did not wake the child");
		go.resolve();
		await withTimeout(live.waitForIdle(), 5_000, "the child did not finish");
		await withTimeout(live.waitForIrcReplies(), 5_000, "the child's relay did not settle");
		await manager.waitForAll();
		await manager.drainDeliveries({ filter: { ownerId: parent } });
		await withTimeout(main.waitForIdle(), 5_000, "the parent did not finish");
		// The conversation after the /new did not spawn the child: the report reaches it once, marked.
		expect({
			boundToCurrent: manager.getJob(child)?.ownerInstanceId === main.instanceId,
			seen: seenBy(main),
		}).toEqual({ boundToCurrent: false, seen: { marked: 1, unmarked: 0 } });
	}, 30_000);
}
