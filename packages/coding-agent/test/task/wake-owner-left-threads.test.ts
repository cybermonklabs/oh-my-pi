/**
 * A marked owner report for the conversation that asked, sent after that conversation moved its leaf back past the
 * asking turn, says so also when the sender and the owner live on different threads. Both directions occur: main
 * reports to a worker-homed owner (the wake turn of a child revived on main whose parent is homed on a worker), and a
 * worker reports to a main-homed owner (the wake turn of a child main placed on a worker). Whether the owner still
 * holds the asking turn is then read on the owner's thread: from main through its mirror of the session, from a
 * worker through its peer handle. Real worker, real `AgentSession`s, the real IRC bus on main and its proxy on the
 * worker; the worker fixture is owner-report-resend-threads.test.ts's.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { IrcBus } from "../../src/irc/bus";
import { conversationOf, type OwnerConversation, sendUnconfirmedOwnerReport } from "../../src/irc/owner-report";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { AgentSession } from "../../src/session/agent-session";
import { AuthStorage } from "../../src/session/auth-storage";
import { convertToLlm } from "../../src/session/messages";
import { SessionManager } from "../../src/session/session-manager";
import type { ThreadService } from "../../src/thread/services";
import { agentsThreadService } from "../../src/thread/services/agents";
import { asyncJobsThreadService } from "../../src/thread/services/async-jobs";
import { identityThreadService } from "../../src/thread/services/identity";
import { SubagentWorker } from "../../src/thread/subagent-worker";
import type { ResendProbe, ResendProbeGlobals } from "../fixtures/owner-report-resend-worker";
import { runEach } from "../helpers/cleanup";

const owner = "Owner";
const child = "Child";
const marker = "REPORT-FOR-A-TURN-LEFT-ACROSS-THREADS-5307";
const unconfirmed = "It is not a task result of this conversation.";
const askingPrompt = "The question the child was asked in";

/** What each case acquired, released newest first by `afterEach`, each on its own. */
const cleanups: Array<() => unknown> = [];

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
});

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

/** A probe worker, terminated by the case's cleanups. */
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

/** A real session homed on main under `id`, registered in main's registry. */
async function mainSession(id: string): Promise<AgentSession> {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("bundled model missing");
	const mock = createMockModel({ handler: () => ({ content: ["Done"] }) });
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [] },
		convertToLlm,
		streamFn: mock.stream,
	});
	const authStorage = await AuthStorage.create(":memory:");
	cleanups.push(() => authStorage.close());
	authStorage.keys.setRuntime("anthropic", "test-key");
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated(),
		modelRegistry: new ModelRegistry(authStorage),
		agentId: id,
	});
	cleanups.push(() => session.dispose());
	AgentRegistry.global().register({ id, displayName: id, kind: "main", session, status: "idle" });
	return session;
}

/** The bodies of the IRC relay messages `session` holds that carry the marker. */
function reportBodies(session: AgentSession): string[] {
	const bodies: string[] = [];
	for (const message of session.agent.state.messages) {
		if (message.role !== "custom" || !message.details || typeof message.details !== "object") continue;
		const body = Reflect.get(message.details, "message");
		if (Reflect.get(message.details, "wakeRelay") !== true || typeof body !== "string") continue;
		if (body.includes(marker)) bodies.push(body);
	}
	return bodies;
}

/**
 * The first paragraph of the report the asking conversation `asked` gets once it moved back past the turn that
 * asked, as this file expects it.
 */
function leftReport(asked: OwnerConversation): string {
	const named = asked.sessionId
		? `session ${asked.sessionId}${asked.title ? ` ("${asked.title}")` : ""}`
		: `instance ${asked.instanceId}`;
	return (
		`Report from ${child} for a turn this conversation (${named}) moved back past, so it could not be delivered ` +
		`here. ${unconfirmed}`
	);
}

describe("a marked owner report to an owner that moved back past the asking turn, across threads", () => {
	it("says so from main, which reads the worker-homed owner's turn through its mirror", async () => {
		const probe = await startWorker();
		await probe.open(owner);
		cleanups.push(() => probe.disposeLocal(owner));
		await withTimeout(probe.prompt(owner, askingPrompt), 10_000, "the owner's turn did not end");
		const asked = await probe.localConversation(owner);
		if (asked?.entryId === undefined) throw new Error("the owner's conversation named no asking entry");
		expect(await probe.moveBefore(owner, askingPrompt)).toBe(false);
		// The leaf move keeps the conversation instance: the owner still holds the name as the conversation that asked.
		expect((await probe.localConversation(owner))?.instanceId).toBe(asked.instanceId);
		await withTimeout(
			sendUnconfirmedOwnerReport(child, owner, marker, { conversation: asked }),
			10_000,
			"main's report did not end",
		);
		const bodies = await probe.reportBodies(owner, marker);
		expect(bodies.map(body => body.split("\n\n")[0])).toEqual([leftReport(asked)]);
	}, 60_000);

	it("says so from a worker, which reads the main-homed owner's turn through its peer handle", async () => {
		const probe = await startWorker();
		const session = await mainSession(owner);
		await session.prompt(askingPrompt);
		await withTimeout(session.waitForIdle(), 10_000, "the owner's turn did not end");
		const asked = conversationOf(session);
		if (asked?.entryId === undefined) throw new Error("the owner's conversation named no asking entry");
		const prompt = session.getUserMessagesForBranching().find(message => message.text === askingPrompt);
		if (!prompt) throw new Error("the owner holds no asking prompt");
		expect((await session.navigateTree(prompt.entryId, { origin: "outside" })).cancelled).toBe(false);
		// The leaf move keeps the conversation instance: the owner still holds the name as the conversation that asked.
		expect(session.instanceId).toBe(asked.instanceId);
		await withTimeout(probe.report(child, owner, marker, asked), 10_000, "the worker's report did not end");
		await withTimeout(session.waitForIdle(), 10_000, "the owner did not finish");
		expect(reportBodies(session).map(body => body.split("\n\n")[0])).toEqual([leftReport(asked)]);
	}, 60_000);
});
