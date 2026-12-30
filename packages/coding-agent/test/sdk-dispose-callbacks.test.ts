import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import * as dsmPrelude from "@oh-my-pi/pi-coding-agent/disasm/prelude-definition";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as sessionAdvisors from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

/** The tool session a tool runs against: the sdk-built host context, not the AgentSession's own lazy field. */
const toolSessionOf = (session: AgentSession): ToolSession =>
	Reflect.get(session.getToolByName("read") ?? {}, "session");

describe("an SDK session's dispose callbacks", () => {
	const kit = new LeanSessionKit("pi-sdk-dispose-callbacks-");
	afterEach(async () => {
		await kit.disposeSessions();
		vi.restoreAllMocks();
	});
	afterAll(() => kit[Symbol.asyncDispose]());

	it("run once, at dispose, unless removed first", async () => {
		const session = await kit.start();
		const toolSession = toolSessionOf(session);
		const calls: string[] = [];
		toolSession.registerDisposeCallback?.(() => calls.push("kept"));
		const remove = toolSession.registerDisposeCallback?.(() => calls.push("removed"));
		remove?.();
		expect(calls).toEqual([]);
		await session.dispose();
		await session.dispose();
		expect(calls).toEqual(["kept"]);
	});

	it("runs cleanup registered during shutdown after the hook finishes", async () => {
		const hookStarted = Promise.withResolvers<void>();
		const finishHook = Promise.withResolvers<void>();
		const calls: string[] = [];
		const session = await kit.start({
			extensions: [
				pi =>
					pi.on("session_shutdown", async () => {
						hookStarted.resolve();
						await finishHook.promise;
						calls.push("shutdown");
					}),
			],
		});
		const toolSession = toolSessionOf(session);
		const disposing = session.dispose();
		try {
			await Promise.race([hookStarted.promise, disposing]);
			expect(toolSession.isDisposed?.()).toBe(true);
			toolSession.registerDisposeCallback?.(() => calls.push("late"));
			expect(calls).toEqual([]);
		} finally {
			finishHook.resolve();
			await disposing;
		}
		expect(calls).toEqual(["shutdown", "late"]);
	});

	it("run the rest when one of them throws, even a value `String()` cannot convert", async () => {
		const session = await kit.start();
		const toolSession = toolSessionOf(session);
		const calls: string[] = [];
		toolSession.registerDisposeCallback?.(() => {
			throw Object.create(null);
		});
		toolSession.registerDisposeCallback?.(() => calls.push("after the failure"));
		await session.dispose();
		expect(calls).toEqual(["after the failure"]);
	});

	it("leave a session whose disposal was refused at its start whole, for the disposal that ends it", async () => {
		// A disposal refused at its start (a project move under way) leaves the session live and in use.
		const session = await kit.start();
		const agentId = session.getAgentId()!;
		const toolSession = toolSessionOf(session);
		const calls: string[] = [];
		toolSession.registerDisposeCallback?.(() => calls.push("before"));
		// The disassembly prelude's references go with the session too.
		const releaseDsm = vi.spyOn(dsmPrelude, "releaseDsmReferences");
		vi.spyOn(session, "beginDispose").mockImplementationOnce(() => {
			throw new Error("project move under way");
		});
		await expect(session.dispose()).rejects.toThrow("project move under way");
		expect(session.isDisposed).toBe(false);
		expect(AgentRegistry.global().get(agentId)?.session).toBe(session);
		expect(releaseDsm).not.toHaveBeenCalled();
		toolSession.registerDisposeCallback?.(() => calls.push("after"));
		expect(calls).toEqual([]);
		await session.dispose();
		expect(calls).toEqual(["before", "after"]);
		expect(releaseDsm).toHaveBeenCalledWith(toolSession);
		expect(AgentRegistry.global().get(agentId)).toBeUndefined();
	});

	it("run one registered after dispose ran them at once, and keep its failure from the code that registered it", async () => {
		const session = await kit.start();
		const toolSession = toolSessionOf(session);
		await session.dispose();
		const calls: string[] = [];
		toolSession.registerDisposeCallback?.(() => calls.push("after"));
		expect(calls).toEqual(["after"]);
		expect(() =>
			toolSession.registerDisposeCallback?.(() => {
				throw new Error("late cleanup failed");
			}),
		).not.toThrow();
	});

	it("on an advisor's tool slate, run when the slate is released, and at once once it was", async () => {
		const RealSessionAdvisors = sessionAdvisors.SessionAdvisors;
		let factory: sessionAdvisors.AdvisorToolFactory | undefined;
		vi.spyOn(sessionAdvisors, "SessionAdvisors").mockImplementation(function (
			host: sessionAdvisors.SessionAdvisorsHost,
			options: sessionAdvisors.SessionAdvisorsOptions,
		) {
			factory = options.tools;
			return new RealSessionAdvisors(host, options);
		} as never);
		await kit.start();
		const slate = factory!.create(new Set(["read"]));
		const [wrapped] = slate.tools;
		// The slate's tools are wrapped; the inner tool holds the slate's own tool session.
		const slateSession: ToolSession = Reflect.get(Reflect.get(wrapped ?? {}, "tool") ?? {}, "session");
		const calls: string[] = [];
		slateSession.registerDisposeCallback?.(() => {
			throw new Error("cleanup failed");
		});
		slateSession.registerDisposeCallback?.(() => calls.push("before"));
		expect(calls).toEqual([]);
		slate.release?.();
		expect(calls).toEqual(["before"]);
		slateSession.registerDisposeCallback?.(() => calls.push("after"));
		expect(calls).toEqual(["before", "after"]);
	});
});
