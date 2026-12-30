/**
 * A marked owner report the owner's session refuses during its `/new` is sent again once the `/new` ends, also when
 * the sender and the owner live on different threads: a worker child's report to a main-homed owner waits through
 * the worker's peer handle, and main's report to a worker-homed owner waits through main's mirror of it. Real
 * worker, real `AgentSession`s, the real IRC bus on main and its proxy on the worker.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { IrcBus, transitionRefusalReason } from "../../src/irc/bus";
import { sendUnconfirmedOwnerReport } from "../../src/irc/owner-report";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { AgentSession } from "../../src/session/agent-session";
import { AuthStorage } from "../../src/session/auth-storage";
import { convertToLlm } from "../../src/session/messages";
import type { IrcSessionDelivery } from "../../src/session/session-instance";
import { SessionManager } from "../../src/session/session-manager";
import type { ThreadService } from "../../src/thread/services";
import { agentsThreadService } from "../../src/thread/services/agents";
import { asyncJobsThreadService } from "../../src/thread/services/async-jobs";
import { identityThreadService } from "../../src/thread/services/identity";
import { SubagentWorker } from "../../src/thread/subagent-worker";
import type { ResendProbe, ResendProbeGlobals } from "../fixtures/owner-report-resend-worker";
import { runEach } from "../helpers/cleanup";

const marker = "REPORT-SENT-AGAIN-ACROSS-THREADS-8812";
const unconfirmed = "It is not a task result of this conversation.";
/** How the owner refuses a message while its `/new` runs: with the transition's reason, which a resend reads. */
const refusedDuringNew: IrcSessionDelivery = { refused: transitionRefusalReason("a /new") };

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

/** A resend-probe worker, terminated by the case's cleanups. */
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

function seenBy(session: AgentSession): { marked: number; unmarked: number } {
	const seen = { marked: 0, unmarked: 0 };
	for (const message of session.agent.state.messages) {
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

describe("a marked owner report refused during the owner's /new, across threads", () => {
	it("is sent again from a worker, through its peer handle, once the main-homed owner's /new ends", async () => {
		const probe = await startWorker();
		const owner = await mainSession("Owner");
		const reached = Promise.withResolvers<void>();
		const go = Promise.withResolvers<void>();
		const flush = owner.sessionManager.flush.bind(owner.sessionManager);
		let armed = true;
		vi.spyOn(owner.sessionManager, "flush").mockImplementation(async () => {
			if (armed) {
				armed = false;
				reached.resolve();
				await go.promise;
			}
			return flush();
		});
		const refused = Promise.withResolvers<IrcSessionDelivery>();
		const deliver = owner.deliverIrcMessage.bind(owner);
		vi.spyOn(owner, "deliverIrcMessage").mockImplementation(async msg => {
			const delivery = await deliver(msg);
			// Each refusal, plain or with the reason the session gives ({ refused }): the row reads which it was.
			if (delivery !== "injected" && delivery !== "woken") refused.resolve(delivery);
			return delivery;
		});
		const newing = owner.newSession();
		cleanups.push(() => {
			go.resolve();
			return newing.catch(() => false);
		});
		await withTimeout(reached.promise, 10_000, "the /new did not reach its flush");
		const reporting = probe.report("Child", "Owner", marker);
		expect(await withTimeout(refused.promise, 10_000, "the owner refused no report during its /new")).toEqual(
			refusedDuringNew,
		);
		go.resolve();
		expect(await newing).toBe(true);
		await withTimeout(reporting, 10_000, "the worker's report did not end");
		await withTimeout(owner.waitForIdle(), 10_000, "the owner did not finish");
		expect(seenBy(owner)).toEqual({ marked: 1, unmarked: 0 });
	}, 60_000);

	it("is sent again from main, through its mirror, once the worker-homed owner's /new ends", async () => {
		const probe = await startWorker();
		await probe.open("Owner");
		cleanups.push(() => probe.disposeLocal("Owner"));
		const refused = probe.refused("Owner");
		await withTimeout(probe.holdNew("Owner"), 10_000, "the /new did not reach its flush");
		const reporting = sendUnconfirmedOwnerReport("Child", "Owner", marker);
		expect(await withTimeout(refused, 10_000, "the owner refused no report during its /new")).toEqual(
			refusedDuringNew,
		);
		expect(await probe.releaseNew("Owner")).toBe(true);
		await withTimeout(reporting, 10_000, "main's report did not end");
		expect(await probe.seen("Owner", marker, unconfirmed)).toEqual({ marked: 1, unmarked: 0 });
	}, 60_000);
});
