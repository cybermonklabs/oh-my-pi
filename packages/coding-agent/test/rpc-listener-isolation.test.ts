import { expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { registerLogSink } from "@oh-my-pi/pi-utils/logger";
import { fakeRpcAgent } from "./helpers/fake-rpc-agent";

const routes: Array<{
	name: string;
	frame: object;
	payload: unknown;
	register: (client: RpcClient, listener: (payload?: unknown) => void) => void;
}> = [
	{
		name: "subagent lifecycle",
		frame: { type: "subagent_lifecycle", payload: { id: "sub" } },
		payload: { id: "sub" },
		register: (client, listener) => client.onSubagentLifecycle(listener),
	},
	{
		name: "subagent progress",
		frame: { type: "subagent_progress", payload: { id: "sub" } },
		payload: { id: "sub" },
		register: (client, listener) => client.onSubagentProgress(listener),
	},
	{
		name: "subagent event",
		frame: { type: "subagent_event", payload: { id: "sub" } },
		payload: { id: "sub" },
		register: (client, listener) => client.onSubagentEvent(listener),
	},
	{
		name: "live",
		frame: { type: "live_end" },
		payload: { type: "live_end" },
		register: (client, listener) => client.onLive(listener),
	},
	{
		name: "dictation",
		frame: { type: "dictation_end" },
		payload: { type: "dictation_end" },
		register: (client, listener) => client.onDictation(listener),
	},
	{
		name: "prompt result",
		frame: { type: "prompt_result", agentInvoked: true },
		payload: { type: "prompt_result", agentInvoked: true },
		register: (client, listener) => client.onPromptResult(listener),
	},
	{
		name: "available commands",
		frame: { type: "available_commands_update", commands: [{ name: "test" }] },
		payload: [{ name: "test" }],
		register: (client, listener) => client.onAvailableCommandsUpdate(listener),
	},
	{
		name: "side exchange delta",
		frame: { type: "btw_delta", recordId: "id", delta: "piece" },
		payload: { type: "btw_delta", recordId: "id", delta: "piece" },
		register: (client, listener) => client.onBtwDelta(listener),
	},
	{
		name: "side exchange record",
		frame: { type: "btw_record", record: { id: "id" }, inject: true },
		payload: [{ id: "id" }, true],
		register: (client, listener) => client.onBtwRecord((record, inject) => listener([record, inject])),
	},
	{
		name: "loop update",
		frame: { type: "loop_updated", loop: null },
		payload: null,
		register: (client, listener) => client.onLoopUpdated(listener),
	},
	{
		name: "agent event",
		frame: { type: "agent_start" },
		payload: { type: "agent_start" },
		register: (client, listener) => client.onEvent(listener),
	},
];

for (const { name, frame, payload, register } of routes) {
	test(`RPC ${name} delivers a sibling and the next reply after a throw`, async () => {
		const agent = fakeRpcAgent();
		const client = new RpcClient({ spawn: () => agent.proc });
		const calls: unknown[] = [];
		try {
			await client.start();
			register(client, () => {
				calls.push("first");
				throw new Error(`${name} observer sentinel`);
			});
			register(client, value => calls.push(value));
			const state = client.getState().catch((error: Error) => error.message);
			agent.emit(frame);
			agent.reply(agent.requests[0], { isSettled: true });
			expect([calls, await state]).toEqual([["first", payload], expect.objectContaining({ isSettled: true })]);
		} finally {
			await client.stop();
		}
	});
}

test("RPC extension UI delivers both login observers and their independent replies", async () => {
	const agent = fakeRpcAgent();
	const client = new RpcClient({ spawn: () => agent.proc });
	const urls: string[] = [];
	try {
		await client.start();
		const first = client
			.login("first", {
				onOpenUrl(url) {
					urls.push(`first ${url}`);
					throw new Error("extension UI observer sentinel");
				},
			})
			.catch((error: Error) => error.message);
		const second = client
			.login("second", { onOpenUrl: url => urls.push(`second ${url}`) })
			.catch((error: Error) => error.message);
		agent.emit({ type: "extension_ui_request", id: "ui", method: "open_url", url: "https://example.test" });
		agent.reply(agent.requests[0], { providerId: "first" });
		agent.reply(agent.requests[1], { providerId: "second" });
		expect([urls, await first, await second]).toEqual([
			["first https://example.test", "second https://example.test"],
			{ providerId: "first" },
			{ providerId: "second" },
		]);
	} finally {
		await client.stop();
	}
});

for (const throws of [false, true]) {
	test(`RPC session settlement preserves both listeners and both waiters (${throws ? "throw" : "healthy"})`, async () => {
		const agent = fakeRpcAgent();
		const client = new RpcClient({ spawn: () => agent.proc });
		const calls: string[] = [];
		try {
			await client.start();
			client.onSessionSettled(() => {
				calls.push("first");
				if (throws) throw new Error("settled listener sentinel");
			});
			client.onSessionSettled(() => calls.push("second"));
			const settled = client.waitForSettled(150).then(
				() => "resolved",
				(error: Error) => error.message,
			);
			const state = client.getState().then(
				result => result.isSettled,
				(error: Error) => error.message,
			);
			agent.reply(agent.requests[0], { isSettled: false });
			agent.emit({ type: "session_settled" });
			agent.reply(agent.requests[1], { isSettled: true });
			expect([calls, await settled, await state]).toEqual([["first", "second"], "resolved", true]);
			const next = client.getState();
			agent.reply(agent.requests[2], { isSettled: false });
			expect((await next).isSettled).toBe(false);
		} finally {
			await client.stop();
		}
	});
}

test("RPC session events retain live arrays and reach the agent phase on the same turn", async () => {
	const agent = fakeRpcAgent();
	const client = new RpcClient({ spawn: () => agent.proc });
	const calls: string[] = [];
	try {
		await client.start();
		client.onSessionEvent(() => {
			calls.push("session first");
			remove();
			client.onSessionEvent(() => calls.push("session appended"));
			queueMicrotask(() => calls.push("microtask"));
			throw new Error("session observer sentinel");
		});
		const remove = client.onSessionEvent(() => calls.push("removed"));
		const duplicate = () => calls.push("session duplicate");
		client.onSessionEvent(duplicate);
		client.onSessionEvent(duplicate);
		client.onEvent(() => calls.push("agent"));
		const state = client.getState().catch((error: Error) => error.message);
		agent.emit({ type: "agent_start" });
		agent.reply(agent.requests[0], { isSettled: true });
		expect([calls, await state]).toEqual([
			["session first", "session duplicate", "session duplicate", "session appended", "agent", "microtask"],
			expect.objectContaining({ isSettled: true }),
		]);
	} finally {
		await client.stop();
	}
});

test("RPC Set membership stays live and deduplicated", async () => {
	const agent = fakeRpcAgent();
	const client = new RpcClient({ spawn: () => agent.proc });
	const calls: string[] = [];
	try {
		await client.start();
		client.onLive(() => {
			calls.push("first");
			remove();
			client.onLive(() => calls.push("appended"));
			throw new Error("live membership sentinel");
		});
		const remove = client.onLive(() => calls.push("removed"));
		const duplicate = () => calls.push("duplicate");
		client.onLive(duplicate);
		client.onLive(duplicate);
		const state = client.getState().catch((error: Error) => error.message);
		agent.emit({ type: "live_end" });
		agent.reply(agent.requests[0], { isSettled: true });
		expect([calls, await state]).toEqual([
			["first", "duplicate", "appended"],
			expect.objectContaining({ isSettled: true }),
		]);
	} finally {
		await client.stop();
	}
});

test("RPC prompt waiter resolves before an observer stops the client", async () => {
	const agent = fakeRpcAgent();
	const client = new RpcClient({ spawn: () => agent.proc });
	try {
		await client.start();
		client.onPromptResult(() => {
			void client.stop();
		});
		const prompt = client.promptAndWait("test", undefined, 150);
		const request = agent.requests[0];
		agent.reply(request, { agentInvoked: true });
		agent.emit({ type: "prompt_result", id: request.id, agentInvoked: true, status: "success" });
		expect(await prompt).toEqual([]);
	} finally {
		await client.stop();
	}
});

test("RPC diagnostics contain throws and rejections even with a throwing log sink", async () => {
	const agent = fakeRpcAgent();
	const client = new RpcClient({ spawn: () => agent.proc });
	const diagnostics: unknown[] = [];
	const unhandled: unknown[] = [];
	const onUnhandled = (value: unknown) => unhandled.push(value);
	let sibling = 0;
	const disposeBroken = registerLogSink(event => {
		if (event.message.startsWith("RPC session_settled")) throw new Error("broken log sink");
	});
	const dispose = registerLogSink(event => {
		if (event.message.startsWith("RPC session_settled")) diagnostics.push(event.context?.error);
	});
	process.on("unhandledRejection", onUnhandled);
	try {
		await client.start();
		client.onSessionSettled(() => {
			throw new Error("observer sentinel");
		});
		client.onSessionSettled(() => {
			throw Object.create(null);
		});
		client.onSessionSettled(async () => {
			throw new Error("rejected observer sentinel");
		});
		let thenGetterCalls = 0;
		client.onSessionSettled(() => ({
			get then() {
				thenGetterCalls++;
				throw new Error("then getter sentinel");
			},
		}));
		client.onSessionSettled(() => sibling++);
		const state = client.getState().catch((error: Error) => error.message);
		agent.emit({ type: "session_settled" });
		agent.reply(agent.requests[0], { isSettled: true });
		expect(await state).toEqual(expect.objectContaining({ isSettled: true }));
		await setImmediate();
		expect(sibling).toBe(1);
		expect(diagnostics).toEqual(["observer sentinel", "<unprintable thrown value>", "rejected observer sentinel"]);
		expect(thenGetterCalls).toBe(0);
		expect(unhandled).toEqual([]);
	} finally {
		process.off("unhandledRejection", onUnhandled);
		dispose();
		disposeBroken();
		await client.stop();
	}
});

test("RPC leaves a listener's lazy thenable untouched", async () => {
	const agent = fakeRpcAgent();
	const client = new RpcClient({ spawn: () => agent.proc });
	let thenCalls = 0;
	const lazyThenable = {
		// oxlint-disable-next-line unicorn/no-thenable -- exercise a return value with a callable then
		then(resolve: () => void) {
			thenCalls++;
			resolve();
		},
	};
	try {
		await client.start();
		client.onSessionSettled(() => lazyThenable);
		agent.emit({ type: "session_settled" });
		await setImmediate();
		expect(thenCalls).toBe(0);
	} finally {
		await client.stop();
	}
});

test("RPC observes the rejection of a native promise with a throwing own then getter", async () => {
	const agent = fakeRpcAgent();
	const client = new RpcClient({ spawn: () => agent.proc });
	const observer = Promise.withResolvers<void>();
	const diagnostics: unknown[] = [];
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	const dispose = registerLogSink(event => {
		if (event.message.startsWith("RPC session_settled")) diagnostics.push(event.context?.error);
	});
	let sibling = false;
	Object.defineProperty(observer.promise, "then", {
		get() {
			throw new Error("poisoned native then getter");
		},
	});
	process.on("unhandledRejection", onUnhandled);
	try {
		await client.start();
		client.onSessionSettled(() => observer.promise);
		client.onSessionSettled(() => {
			sibling = true;
		});
		const state = client.getState();
		agent.emit({ type: "session_settled" });
		agent.reply(agent.requests[0], { isSettled: true });
		expect((await state).isSettled).toBe(true);
		expect(sibling).toBe(true);
		observer.reject(new Error("native rejection sentinel"));
		await setImmediate();
		expect(diagnostics).toEqual(["native rejection sentinel"]);
		expect(unhandled).toEqual([]);
	} finally {
		process.off("unhandledRejection", onUnhandled);
		dispose();
		await client.stop();
	}
});

for (const mode of ["species", "own then and species", "hostile reason", "unclaimed pair", "unclaimed"] as const) {
	test(`RPC process rejection handling keeps the correct exit policy (${mode})`, async () => {
		const child = Bun.spawn([process.execPath, `${import.meta.dir}/fixtures/rpc-observer-rejection-child.ts`, mode], {
			stdout: "pipe",
			stderr: "pipe",
		});
		const [code, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		if (mode === "unclaimed") {
			expect(code).toBe(1);
			expect(stderr).toContain("unclaimed rejection sentinel");
			return;
		}
		const expected = mode === "hostile reason" ? "<unprintable thrown value>" : "underlying observer rejection";
		expect([code, stdout]).toEqual([
			mode === "unclaimed pair" ? 1 : 0,
			`${JSON.stringify({
				diagnostics: ["observer promise species getter", expected],
				getterCalls: 1,
				handledEvents: 1,
				settled: true,
				sibling: true,
			})}\n`,
		]);
		if (mode === "unclaimed pair") expect(stderr).toContain("underlying observer rejection");
		else expect(stderr).toBe("");
	});
}

for (const [fault, message] of [
	["exit", /Agent process exited with code 37/],
	["protocol", /RPC chunk received before protocol negotiation/],
] as const) {
	test(`RPC ${fault} still faults the reader and rejects pending requests`, async () => {
		const agent = fakeRpcAgent();
		const client = new RpcClient({ spawn: () => agent.proc });
		try {
			await client.start();
			const pending = client.getState();
			if (fault === "exit") agent.exit(37);
			else agent.emit({ type: "rpc_chunk" });
			await expect(pending).rejects.toThrow(message);
			await expect(client.getState()).rejects.toThrow("Client not started");
		} finally {
			await client.stop();
		}
	});
}
