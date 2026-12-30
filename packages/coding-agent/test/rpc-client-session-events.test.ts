import { describe, expect, test } from "bun:test";
import { type RpcAgentProcess, RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";

function fakeAgent() {
	const exited = Promise.withResolvers<number>();
	const encoder = new TextEncoder();
	let output!: ReadableStreamDefaultController<Uint8Array>;
	const proc: RpcAgentProcess = {
		stdin: { write: () => 0 },
		stdout: new ReadableStream<Uint8Array>({
			start(controller) {
				output = controller;
				controller.enqueue(encoder.encode('{"type":"ready"}\n'));
			},
		}),
		peekStderr: () => "",
		kill: () => exited.resolve(0),
		exited: exited.promise,
	};
	return {
		proc,
		emit(frame: unknown) {
			output.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`));
		},
	};
}

describe("RpcClient session event filter", () => {
	test("forwards every wire session event type to onSessionEvent listeners", async () => {
		const agent = fakeAgent();
		const client = new RpcClient({ spawn: () => agent.proc });
		try {
			await client.start();
			const types: string[] = [];
			const drained = Promise.withResolvers<void>();
			client.onSessionEvent(event => {
				types.push(event.type);
				if (event.type === "queue_update") drained.resolve();
			});

			// The three event types the filter used to drop, followed by an
			// already-accepted type as an in-order drain barrier.
			agent.emit({ type: "config_warnings_changed" });
			agent.emit({ type: "advisor_cost_changed" });
			agent.emit({ type: "advisor_yielded" });
			agent.emit({ type: "queue_update", steering: [], followUp: [], liveSteered: 0 });
			await drained.promise;

			expect(types).toEqual(["config_warnings_changed", "advisor_cost_changed", "advisor_yielded", "queue_update"]);
		} finally {
			await client.stop();
		}
	});
});

describe("RpcClient waits for the agent's turn", () => {
	const retried = { type: "agent_end", messages: [], isTerminal: false, yielded: false };
	for (const [name, end] of [
		["the run's end", { type: "agent_end", messages: [], isTerminal: true, yielded: true }],
		["a wait for a background job", { type: "agent_end", messages: [], isTerminal: false, yielded: true }],
		["the end an older runtime sends", { type: "agent_end", messages: [] }],
	] as const) {
		for (const wait of ["waitForIdle", "collectEvents"] as const) {
			test(`${wait} passes over a retry and resolves at ${name}`, async () => {
				const agent = fakeAgent();
				const client = new RpcClient({ spawn: () => agent.proc });
				try {
					await client.start();
					let resolved = false;
					const waiting = client[wait]().then(events => {
						resolved = true;
						return events?.map(event => event.type);
					});
					// Subscribed after the wait, so a wait that resolves at an event has set `resolved` before this one goes on.
					const nextAttempt = Promise.withResolvers<void>();
					client.onEvent(event => {
						if (event.type === "agent_start") nextAttempt.resolve();
					});

					agent.emit(retried);
					agent.emit(retried);
					agent.emit({ type: "agent_start" });
					await nextAttempt.promise;
					expect(resolved).toBe(false);

					agent.emit(end);
					const types = await waiting;
					if (wait === "collectEvents")
						expect(types).toEqual(["agent_end", "agent_end", "agent_start", "agent_end"]);
				} finally {
					await client.stop();
				}
			});
		}
	}

	test("two waits at once both resolve at the same end", async () => {
		const agent = fakeAgent();
		const client = new RpcClient({ spawn: () => agent.proc });
		try {
			await client.start();
			const waits = Promise.all([client.waitForIdle(), client.collectEvents()]);
			agent.emit({ type: "agent_end", messages: [], isTerminal: true, yielded: true });
			const [, events] = await waits;
			expect(events.map(event => event.type)).toEqual(["agent_end"]);
		} finally {
			await client.stop();
		}
	});
});
