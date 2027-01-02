import { afterEach, describe, expect, it, vi } from "bun:test";
import { type AnyMessage, RpcConnection } from "../src/acp/transport";

describe("an ACP JSON-RPC connection whose peer stops reading", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("closes at the inbound drain bound after input EOF, and a write still pending ends with the connection", async () => {
		const input = new TransformStream<AnyMessage, AnyMessage>();
		const peer = input.writable.getWriter();
		const written: AnyMessage[] = [];
		const firstWrite = Promise.withResolvers<void>();
		// The peer reads nothing: no write to its pipe ever settles.
		const output = new WritableStream<AnyMessage>({
			write(message) {
				written.push(message);
				firstWrite.resolve();
				return Promise.withResolvers<void>().promise;
			},
		});
		let replay: Promise<void> | undefined;
		let replayOutcome: string | undefined;
		vi.useFakeTimers();
		const connection = new RpcConnection({ writable: output, readable: input.readable }, async method => {
			if (method !== "session/load") return {};
			// As a load's history replay: the handler waits for its update to be written.
			replay = connection.notify("session/update", { sessionId: "session-1" });
			replay.then(
				() => {
					replayOutcome = "written";
				},
				(error: unknown) => {
					replayOutcome = String(error);
				},
			);
			await replay;
			return {};
		});
		await peer.write({ jsonrpc: "2.0", id: 1, method: "session/load", params: {} });
		await firstWrite.promise;
		// The peer closes its end of the input and leaves the output unread.
		await peer.close();
		let closed = false;
		void connection.closed.then(() => {
			closed = true;
		});

		// 30 s for the handlers, then 5 s for the error answers, which go out behind the pending update.
		for (let second = 0; second < 60 && !closed; second++) {
			vi.advanceTimersByTime(1_000);
			for (let turn = 0; turn < 20; turn++) await Promise.resolve();
		}

		expect(closed).toBe(true);
		expect(replayOutcome).toBe("Error: Connection closed");
		expect(written).toEqual([{ jsonrpc: "2.0", method: "session/update", params: { sessionId: "session-1" } }]);
	});
});
