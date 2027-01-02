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

	it("rejects a write whose stream closes the connection inside write(), and every write after it", async () => {
		const input = new TransformStream<AnyMessage, AnyMessage>();
		// The connection the stream closes, once it exists.
		const opened: { connection?: RpcConnection } = {};
		let sinkWrites = 0;
		// Sizing the first message closes the connection inside write() itself; the sink then settles no write.
		const output = new WritableStream<AnyMessage>(
			{
				write() {
					sinkWrites++;
					return Promise.withResolvers<void>().promise;
				},
			},
			{
				highWaterMark: 1,
				size() {
					opened.connection?.close(new Error("peer gone"));
					return 1;
				},
			},
		);
		const connection = new RpcConnection({ writable: output, readable: input.readable }, async () => ({}));
		opened.connection = connection;
		const outcome = (write: Promise<void>) =>
			write.then(
				() => "written",
				(error: unknown) => String(error),
			);
		const first = outcome(connection.notify("session/update", { sessionId: "session-1" }));
		const late = outcome(connection.notify("session/update", { sessionId: "session-1" }));
		// A real wait, only for writes still pending: both have settled within it.
		const settled = await Promise.race([
			Promise.all([first, late]),
			Bun.sleep(50).then(() => ["still pending", "still pending"]),
		]);

		expect(settled).toEqual(["Error: peer gone", "Error: peer gone"]);
		expect(sinkWrites).toBeLessThanOrEqual(1);
	});
});
