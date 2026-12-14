import { afterEach, expect, it } from "bun:test";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import * as AIError from "@oh-my-pi/pi-ai/error";
import {
	bindSendCredential,
	createSendCredentialSource,
	isCredentialFailure,
	readCredentialFailure,
} from "@oh-my-pi/pi-utils";
import { type RpcApi, type RpcEndpoint, type RpcFrame, RpcLink, type RpcMethod } from "../../src/thread/rpc";

let channel: MessageChannel | undefined;

afterEach(() => {
	channel?.port1.close();
	channel = undefined;
});

function portEndpoint(port: MessagePort): RpcEndpoint {
	return {
		send: frame => port.postMessage(frame),
		listen: handler => {
			const listener = (frame: RpcFrame): void => handler(frame);
			port.on("message", listener);
			return () => port.off("message", listener);
		},
	};
}

type SenderApi = { send: RpcMethod<[], Promise<number>> };

/** A call's later send whose key command fails: the send step's final preparation marks the failure. */
async function laterSendWithFailingKey(): Promise<number> {
	const source = createSendCredentialSource({
		admitted: "admitted-key",
		reread: async () => {
			throw new Error("503 Service Unavailable: key command backend overloaded");
		},
	});
	const send = bindSendCredential(
		async () => new Response("ok"),
		source,
		apiKey => ({
			headers: { set: { authorization: `Bearer ${apiKey}` } },
		}),
	);
	await send("https://provider.test/v1/chat/completions", { method: "POST" });
	return (await send("https://provider.test/v1/chat/completions", { method: "POST" })).status;
}

it("a credential preparation failure that crosses a thread link keeps its mark, so classify still sets the bit", async () => {
	const pair = new MessageChannel();
	channel = pair;
	const worker = new RpcLink<SenderApi, RpcApi>(portEndpoint(pair.port1), { name: "worker" });
	const main = new RpcLink<RpcApi, SenderApi>(portEndpoint(pair.port2), { name: "main" });
	worker.handle("send", laterSendWithFailingKey);

	const hopped = await main.call("send").then(
		() => {
			throw new Error("the send resolved");
		},
		(error: unknown) => error,
	);

	expect(hopped).toBeInstanceOf(Error);
	expect((hopped as Error).message).toBe("503 Service Unavailable: key command backend overloaded");
	expect(isCredentialFailure(hopped)).toBe(true);
	expect(readCredentialFailure(hopped)).toEqual({ sendWentOut: true });
	expect(AIError.is(AIError.classify(hopped), AIError.Flag.CredentialPreparation)).toBe(true);
	expect(AIError.isProviderRetryableError(hopped)).toBe(false);
});
