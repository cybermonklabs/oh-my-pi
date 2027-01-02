/**
 * A Cursor run asks the request's `beforeDispatch` hold as it connects. The hold of an admitted request (a pause it
 * waits out) ends when the request's signal aborts as well as at the resume: when its owner went away, the run sends
 * nothing, over HTTP/2 too, whose request takes no signal.
 */
import { afterEach, expect, it } from "bun:test";
import * as http2 from "node:http2";
import { streamCursor } from "@oh-my-pi/pi-ai/providers/cursor";
import { cursorTextFrame, cursorTurnEndedFrame, testModel, userMessage } from "./helpers/uai7";

const RUN_PATH = "/agent.v1.AgentService/Run";

let server: http2.Http2Server | undefined;
const sessions = new Set<http2.ServerHttp2Session>();

afterEach(async () => {
	for (const session of sessions) session.destroy();
	sessions.clear();
	const closing = server;
	server = undefined;
	if (!closing) return;
	const closed = Promise.withResolvers<void>();
	closing.close(() => closed.resolve());
	await closed.promise;
});

/** An HTTP/2 Cursor backend that counts the runs that reach it and answers each with one line of text. */
async function startRunServer() {
	let runs = 0;
	const h2 = http2.createServer();
	server = h2;
	h2.on("session", session => {
		sessions.add(session);
		session.on("close", () => sessions.delete(session));
	});
	h2.on("stream", (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
		stream.on("data", () => {});
		if (headers[":path"] !== RUN_PATH) {
			stream.respond({ ":status": 404 });
			stream.end();
			return;
		}
		runs += 1;
		stream.respond({ ":status": 200, "content-type": "application/connect+proto" });
		stream.write(cursorTextFrame("sent"));
		stream.end(cursorTurnEndedFrame());
	});
	const listening = Promise.withResolvers<void>();
	h2.once("error", listening.reject);
	h2.listen(0, "127.0.0.1", listening.resolve);
	await listening.promise;
	const address = h2.address();
	if (!address || typeof address === "string") throw new Error("expected the HTTP/2 fixture to bind a TCP port");
	const model = testModel({
		id: "cursor-hold-owner-fixture",
		api: "cursor-agent",
		provider: "cursor",
		baseUrl: `http://127.0.0.1:${address.port}`,
		contextWindow: 1,
		maxTokens: 1,
	});
	return { model, runs: () => runs };
}

it.each([false, true])(
	"a Cursor run whose dispatch hold ends with its owner sends nothing (owner goes away: %s)",
	async ownerGoesAway => {
		const { model, runs } = await startRunServer();
		const owner = new AbortController();
		const asked = Promise.withResolvers<void>();
		const resumed = Promise.withResolvers<void>();
		// An admitted request's pause: the wait ends at the resume, or when the owner goes away.
		const beforeDispatch = (): Promise<void> => {
			asked.resolve();
			const ended = Promise.withResolvers<void>();
			owner.signal.addEventListener("abort", () => ended.resolve(), { once: true });
			void resumed.promise.then(ended.resolve);
			return ended.promise;
		};
		const response = streamCursor(
			model,
			{ messages: [userMessage("hold", 1)] },
			{ apiKey: "test-token", transport: "http2", signal: owner.signal, beforeDispatch },
		);
		await asked.promise;
		if (ownerGoesAway) owner.abort(new Error("owner went away"));
		else resumed.resolve();
		for await (const _event of response) {
		}
		const result = await response.result();

		// Control (resumed): the run goes out and the fixture answers it.
		expect({ runs: runs(), stopReason: result.stopReason }).toEqual(
			ownerGoesAway ? { runs: 0, stopReason: "aborted" } : { runs: 1, stopReason: "stop" },
		);
	},
	30_000,
);
