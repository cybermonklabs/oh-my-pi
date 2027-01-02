import { describe, expect, it } from "bun:test";
import type { Context, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { type SendPolicy, type SendRefusedError, UnownedTransportError } from "@oh-my-pi/pi-ai/utils/send-policy";
import { Agent, type AgentOptions } from "../src/agent";
import type { SideRequestGuard } from "../src/types";

const sideRequest = [
	{ role: "user" as const, content: [{ type: "text" as const, text: "Q?" }], timestamp: Date.now() },
];

/** A send policy that records its refusal, and a guard over it whose completion is never called here. */
function guardUnderTest(): SideRequestGuard {
	let refusal: SendRefusedError | undefined;
	const policy: SendPolicy = {
		admit() {
			if (refusal) throw refusal;
		},
		admitCredential() {},
		refuse(error) {
			refusal ??= error;
			throw refusal;
		},
		refusal: () => refusal,
	};
	return {
		policy,
		signal: new AbortController().signal,
		complete: () => Promise.reject(new Error("the guard's completion is not called by these rows")),
	};
}

/** The calls each host transform gets: ordinary (context, model) and guarded (guard, context, model). */
function hostTransforms(options: { ordinary?: "side" | "provider"; guarded?: boolean }) {
	const ordinary: Model[] = [];
	const guarded: SideRequestGuard[] = [];
	const transform = (context: Context, model: Model) => {
		ordinary.push(model);
		return context;
	};
	const agentOptions: Partial<AgentOptions> = {
		...(options.ordinary === "side" && { transformSideProviderContext: transform }),
		...(options.ordinary === "provider" && { transformProviderContext: transform }),
		...(options.guarded && {
			transformGuardedSideProviderContext: (guard: SideRequestGuard, context: Context) => {
				guarded.push(guard);
				return context;
			},
		}),
	};
	const agent = new Agent({
		initialState: { model: createMockModel({ responses: [] }), systemPrompt: ["system"], tools: [] },
		...agentOptions,
	});
	return { agent, ordinary, guarded };
}

describe("Agent — buildGuardedSideRequestContext", () => {
	for (const ordinary of ["side", "provider"] as const) {
		it(`(P1h) an ordinary-only ${ordinary} transform is not run on the guarded entry: the guard's policy refuses first`, async () => {
			const host = hostTransforms({ ordinary });
			const guard = guardUnderTest();
			const built = host.agent.buildGuardedSideRequestContext(guard, sideRequest);
			await expect(built).rejects.toBeInstanceOf(UnownedTransportError);
			expect(host.ordinary).toHaveLength(0);
			expect(guard.policy.refusal()).toBeInstanceOf(UnownedTransportError);
		});

		it(`(P1h) control: the ordinary entry still runs the ordinary-only ${ordinary} transform once`, async () => {
			const host = hostTransforms({ ordinary });
			await host.agent.buildSideRequestContext(sideRequest);
			expect(host.ordinary).toHaveLength(1);
		});
	}

	it("(P1h) the guarded entry runs the guarded transform with its guard and never the ordinary one", async () => {
		const host = hostTransforms({ ordinary: "side", guarded: true });
		const guard = guardUnderTest();
		const context = await host.agent.buildGuardedSideRequestContext(guard, sideRequest);
		expect(context.messages).toHaveLength(1);
		expect({ ordinary: host.ordinary.length, guarded: host.guarded }).toEqual({ ordinary: 0, guarded: [guard] });
		expect(guard.policy.refusal()).toBeUndefined();
	});

	it("(P1h) the ordinary entry runs the ordinary transform and never the guarded one", async () => {
		const host = hostTransforms({ ordinary: "side", guarded: true });
		await host.agent.buildSideRequestContext(sideRequest);
		expect({ ordinary: host.ordinary.length, guarded: host.guarded.length }).toEqual({ ordinary: 1, guarded: 0 });
	});

	it("(P1h) with no host transform at all the guarded entry builds the context and refuses nothing", async () => {
		const host = hostTransforms({});
		const guard = guardUnderTest();
		const context = await host.agent.buildGuardedSideRequestContext(guard, sideRequest);
		expect(context.messages).toHaveLength(1);
		expect(guard.policy.refusal()).toBeUndefined();
	});
});
