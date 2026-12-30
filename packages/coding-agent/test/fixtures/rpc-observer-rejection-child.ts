import { setImmediate } from "node:timers/promises";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { registerLogSink } from "@oh-my-pi/pi-utils/logger";
import { installProcessHandlers } from "@oh-my-pi/pi-utils/postmortem";
import { fakeRpcAgent } from "../helpers/fake-rpc-agent";

installProcessHandlers();
const mode = Bun.argv[2];
if (mode === "unclaimed") {
	void Promise.reject(new Error("unclaimed rejection sentinel"));
} else {
	const agent = fakeRpcAgent();
	const client = new RpcClient({ spawn: () => agent.proc });
	const observer = Promise.withResolvers<void>();
	const diagnostics: unknown[] = [];
	const dispose = registerLogSink(event => {
		if (event.message === "RPC session_settled observer failed") diagnostics.push(event.context?.error);
	});
	let getterCalls = 0;
	let handledEvents = 0;
	let sibling = false;

	const constructor = {};
	Object.defineProperty(constructor, Symbol.species, {
		get() {
			getterCalls++;
			throw new Error("observer promise species getter");
		},
	});
	Object.defineProperty(observer.promise, "constructor", { value: constructor });
	if (mode === "own then and species") {
		Object.defineProperty(observer.promise, "then", {
			get() {
				throw new Error("observer promise own then getter");
			},
		});
	}

	process.on("unhandledRejection", (_reason, promise) => {
		if (promise === observer.promise) handledEvents++;
	});
	try {
		await client.start();
		client.onSessionSettled(() => observer.promise);
		client.onSessionSettled(() => {
			sibling = true;
		});
		const state = client.getState();
		agent.emit({ type: "session_settled" });
		agent.reply(agent.requests[0], { isSettled: true });
		const settled = (await state).isSettled;
		const reason = mode === "hostile reason" ? Object.create(null) : new Error("underlying observer rejection");
		observer.reject(reason);
		await setImmediate();
		console.log(JSON.stringify({ diagnostics, getterCalls, handledEvents, settled, sibling }));
		if (mode === "unclaimed pair") {
			// The same reason on an unrelated promise still belongs to the fatal handler.
			void Promise.reject(reason);
			await setImmediate();
		}
	} finally {
		dispose();
		await client.stop();
	}
}
