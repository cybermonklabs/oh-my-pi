import { expect, it } from "bun:test";
import type { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { addModelCallGuard } from "@oh-my-pi/pi-ai/model-call-guard";
import { streamCursor } from "@oh-my-pi/pi-ai/providers/cursor";
import type { Context, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	AgentClientMessageSchema,
	AgentServerMessageSchema,
	BidiAppendRequestSchema,
	BidiRequestIdSchema,
	InteractionUpdateSchema,
	TextDeltaUpdateSchema,
	TurnEndedUpdateSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";

const CONNECT_END_STREAM_FLAG = 0x02;

function frameConnectMessage(data: Uint8Array, flags = 0): Buffer {
	const frame = Buffer.alloc(5 + data.length);
	frame[0] = flags;
	frame.writeUInt32BE(data.length, 1);
	frame.set(data, 5);
	return frame;
}

function readConnectMessage(frame: Uint8Array): Uint8Array {
	if (frame.length < 5) throw new Error("truncated Connect frame");
	const length = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(1, false);
	if (frame.length !== length + 5) throw new Error("invalid Connect frame length");
	return frame.subarray(5);
}

function textDeltaFrame(text: string): Buffer {
	const message = create(AgentServerMessageSchema, {
		message: {
			case: "interactionUpdate",
			value: create(InteractionUpdateSchema, {
				message: { case: "textDelta", value: create(TextDeltaUpdateSchema, { text }) },
			}),
		},
	});
	return frameConnectMessage(toBinary(AgentServerMessageSchema, message));
}

function turnEndedFrame(): Buffer {
	const message = create(AgentServerMessageSchema, {
		message: {
			case: "interactionUpdate",
			value: create(InteractionUpdateSchema, {
				message: { case: "turnEnded", value: create(TurnEndedUpdateSchema, {}) },
			}),
		},
	});
	return frameConnectMessage(toBinary(AgentServerMessageSchema, message));
}

function connectEndErrorFrame(code: string): Buffer {
	return frameConnectMessage(Buffer.from(JSON.stringify({ error: { code } }), "utf8"), CONNECT_END_STREAM_FLAG);
}

function makeModel(baseUrl: string): Model<"cursor-agent"> {
	return buildModel({
		id: "cursor-http1-fixture",
		name: "Cursor HTTP1 fixture",
		api: "cursor-agent",
		provider: "cursor",
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1,
		maxTokens: 1,
	});
}

const context: Context = { messages: [{ role: "user", content: "transport", timestamp: 1 }] };

/**
 * Serves RunSSE and hands its response controller to `onRunRequest` once the
 * client's first BidiAppend (the run request) arrives.
 */
function startRunSseServer(onRunRequest: (controller: ReadableStreamDefaultController<Uint8Array>) => void) {
	const streamReady = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
	let runRequestSeen = false;
	return Bun.serve({
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			await request.arrayBuffer();
			if (url.pathname === "/agent.v1.AgentService/RunSSE") {
				return new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							streamReady.resolve(controller);
						},
					}),
					{ headers: { "content-type": "application/connect+proto" } },
				);
			}
			if (url.pathname === "/aiserver.v1.BidiService/BidiAppend") {
				if (!runRequestSeen) {
					runRequestSeen = true;
					onRunRequest(await streamReady.promise);
				}
				return new Response(null, { headers: { "content-type": "application/proto" } });
			}
			return new Response(null, { status: 404 });
		},
	});
}

/** A turn that never settles fails the test at this bound instead of hanging the suite. */
const SETTLE_TIMEOUT_MS = 2_000;

/** Drains the stream, recording every terminal event it emits. */
async function drain(response: AssistantMessageEventStream, onEvent?: (type: string) => void) {
	const terminalEvents: string[] = [];
	for await (const event of response) {
		onEvent?.(event.type);
		if (event.type === "done" || event.type === "error") terminalEvents.push(event.type);
	}
	return { result: await response.result(), terminalEvents };
}

it("streams through RunSSE and sends AgentClientMessage frames through BidiAppend", async () => {
	const streamReady = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
	const runRequestIds: string[] = [];
	const appendRequestIds: string[] = [];
	const appendSeqnos: bigint[] = [];
	const appendedCases: string[] = [];
	const streamingHeaders: string[] = [];

	const server = Bun.serve({
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			streamingHeaders.push(request.headers.get("x-cursor-streaming") ?? "");
			const body = new Uint8Array(await request.arrayBuffer());
			if (url.pathname === "/agent.v1.AgentService/RunSSE") {
				const requestId = fromBinary(BidiRequestIdSchema, readConnectMessage(body));
				runRequestIds.push(requestId.requestId);
				return new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							streamReady.resolve(controller);
						},
					}),
					{ headers: { "content-type": "application/connect+proto" } },
				);
			}
			if (url.pathname === "/aiserver.v1.BidiService/BidiAppend") {
				// BidiAppend is a unary RPC: the live service answers 415 to a
				// streaming-framed `application/connect+proto` body and accepts only
				// an unframed `application/proto` message.
				if (request.headers.get("content-type") !== "application/proto") {
					return new Response(null, { status: 415 });
				}
				const append = fromBinary(BidiAppendRequestSchema, body);
				appendRequestIds.push(append.requestId?.requestId ?? "");
				appendSeqnos.push(append.appendSeqno);
				appendedCases.push(fromBinary(AgentClientMessageSchema, append.dataBinary).message.case ?? "");
				const controller = await streamReady.promise;
				controller.enqueue(textDeltaFrame("http1 ok"));
				controller.enqueue(turnEndedFrame());
				controller.close();
				return new Response(null, { headers: { "content-type": "application/proto" } });
			}
			return new Response(null, { status: 404 });
		},
	});

	try {
		const response = streamCursor(makeModel(server.url.toString()), context, {
			apiKey: "test-token",
			transport: "http1",
		});
		const { result, terminalEvents } = await drain(response);

		expect(terminalEvents).toEqual(["done"]);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([expect.objectContaining({ type: "text", text: "http1 ok" })]);
		expect(runRequestIds).toHaveLength(1);
		expect(appendRequestIds).toEqual(runRequestIds);
		expect(appendSeqnos).toEqual([0n]);
		expect(appendedCases).toEqual(["runRequest"]);
		expect(streamingHeaders).toEqual(["true", "true"]);
	} finally {
		server.stop(true);
	}
});

it(
	"settles a turn with the error an end-stream frame carries",
	async () => {
		const server = startRunSseServer(controller => {
			controller.enqueue(textDeltaFrame("partial"));
			controller.enqueue(connectEndErrorFrame("resource_exhausted"));
			controller.close();
		});

		try {
			const response = streamCursor(makeModel(server.url.toString()), context, {
				apiKey: "test-token",
				transport: "http1",
			});
			const { result, terminalEvents } = await drain(response);

			expect(terminalEvents).toEqual(["error"]);
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain("resource_exhausted");
		} finally {
			server.stop(true);
		}
	},
	SETTLE_TIMEOUT_MS,
);

it(
	"settles a caller abort on a live RunSSE stream as aborted",
	async () => {
		const server = startRunSseServer(controller => {
			// `turnEnded` arrives but the transport never ends, so the turn is still
			// waiting on a clean end when the caller aborts. Closing the transport
			// must not turn that abort into a successful completion.
			controller.enqueue(Buffer.concat([textDeltaFrame("partial"), turnEndedFrame()]));
		});
		const abort = new AbortController();

		try {
			const response = streamCursor(makeModel(server.url.toString()), context, {
				apiKey: "test-token",
				transport: "http1",
				signal: abort.signal,
			});
			const { result, terminalEvents } = await drain(response, type => {
				if (type === "text_delta") abort.abort();
			});

			expect(terminalEvents).toEqual(["error"]);
			expect(result.stopReason).toBe("aborted");
		} finally {
			server.stop(true);
		}
	},
	SETTLE_TIMEOUT_MS,
);

// The HTTP/1 transport reads the model-call guards right before its RunSSE request opens, after the `onPayload`
// hooks, as the HTTP/2 transport does. A hold that begins in the hook holds the request: nothing reaches the
// server, and the call ends on the hold's error. The control sends the same request.
it.each([
	["holds the HTTP/1 request when a model-call hold begins in its onPayload hook", true, 0],
	["sends the HTTP/1 request when no hold begins (control)", false, 1],
] as const)(
	"%s",
	async (_label, holdInHook, expectedRuns) => {
		let runs = 0;
		const server = Bun.serve({
			port: 0,
			async fetch(request) {
				const url = new URL(request.url);
				await request.arrayBuffer();
				if (url.pathname === "/agent.v1.AgentService/RunSSE") {
					runs++;
					return new Response(
						new ReadableStream<Uint8Array>({
							start(controller) {
								controller.enqueue(textDeltaFrame("http1 ok"));
								controller.enqueue(turnEndedFrame());
								controller.close();
							},
						}),
						{ headers: { "content-type": "application/connect+proto" } },
					);
				}
				if (url.pathname === "/aiserver.v1.BidiService/BidiAppend") {
					return new Response(null, { headers: { "content-type": "application/proto" } });
				}
				return new Response(null, { status: 404 });
			},
		});
		const model = makeModel(server.url.toString());
		let held = false;
		const removeGuard = addModelCallGuard({
			refuse: candidate => (held && candidate.id === model.id ? "held: cyber_policy" : undefined),
		});

		try {
			const { result, terminalEvents } = await drain(
				streamCursor(model, context, {
					apiKey: "not-a-secret",
					transport: "http1",
					onPayload: async () => {
						held = holdInHook;
						return undefined;
					},
				}),
			);

			expect(runs).toBe(expectedRuns);
			if (holdInHook) {
				expect(terminalEvents).toEqual(["error"]);
				expect(result.errorMessage).toContain("held: cyber_policy");
			} else {
				expect(terminalEvents).toEqual(["done"]);
				expect(result.stopReason).toBe("stop");
			}
		} finally {
			removeGuard();
			server.stop(true);
		}
	},
	SETTLE_TIMEOUT_MS,
);

const heldCursorRefusals = [
	["retry-shaped Error", new Error("503 Service Unavailable")],
	["wire-model-shaped Error", new Error("Connect error not_found: model not found")],
	["string", "503 Service Unavailable"],
	["undefined", undefined],
] as const;

it.each(
	heldCursorRefusals.flatMap(([kind, refusal]) =>
		["no cancellation", "refusal first", "cancellation first"].map(order => ({ kind, refusal, order })),
	),
)("ends a direct HTTP/1 Cursor held send with $kind and $order", async ({ refusal, order }) => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const controller = new AbortController();
	const told: unknown[] = [];
	const wireRequests: string[] = [];
	let parked = true;
	let retryWaits = 0;
	const response = streamCursor(
		buildModel({
			...makeModel("https://cursor-http1.invalid"),
			id: "gpt-5.6-sol",
			requestModelId: "gpt-5.6-sol-none",
		}),
		context,
		{
			apiKey: "not-a-secret",
			transport: "http1",
			signal: controller.signal,
			providerRetryWait: async () => {
				retryWaits++;
			},
			beforeDispatch: () => {
				if (!parked) return;
				entered.resolve();
				return release.promise;
			},
			onDispatchRefusal: error => {
				told.push(error);
				if (order === "refusal first") controller.abort(new Error("later external cancellation"));
			},
			fetch: async (input, init) => {
				const path = new URL(String(input)).pathname;
				wireRequests.push(path);
				if (path === "/agent.v1.AgentService/RunSSE") {
					fromBinary(
						BidiRequestIdSchema,
						readConnectMessage(new Uint8Array(await new Response(init?.body).arrayBuffer())),
					);
					return new Response(Buffer.concat([textDeltaFrame("replayed refused turn"), turnEndedFrame()]), {
						headers: { "content-type": "application/connect+proto" },
					});
				}
				const append = fromBinary(
					BidiAppendRequestSchema,
					new Uint8Array(await new Response(init?.body).arrayBuffer()),
				);
				fromBinary(AgentClientMessageSchema, append.dataBinary);
				return new Response(null, { headers: { "content-type": "application/proto" } });
			},
		},
	);
	const drained = drain(response);
	await entered.promise;
	if (order === "cancellation first") controller.abort(new Error("earlier external cancellation"));
	parked = false;
	release.reject(refusal);
	const { result, terminalEvents } = await drained;

	expect({ wireRequests, retryWaits, told }).toEqual({
		wireRequests: [],
		retryWaits: 0,
		told: order === "cancellation first" ? [] : [refusal],
	});
	expect(terminalEvents).toEqual(["error"]);
	expect(result.stopReason).toBe(order === "cancellation first" ? "aborted" : "error");
});

it("retries a genuine HTTP/1 RunSSE failure and decodes the successful turn (control)", async () => {
	let runs = 0;
	let retries = 0;
	const told: unknown[] = [];
	const appended: string[] = [];
	const { result, terminalEvents } = await drain(
		streamCursor(makeModel("https://cursor-http1-control.invalid"), context, {
			apiKey: "not-a-secret",
			transport: "http1",
			beforeDispatch: () => {},
			onDispatchRefusal: error => told.push(error),
			providerRetryWait: async () => {
				retries++;
			},
			fetch: async (input, init) => {
				if (new URL(String(input)).pathname === "/agent.v1.AgentService/RunSSE") {
					fromBinary(
						BidiRequestIdSchema,
						readConnectMessage(new Uint8Array(await new Response(init?.body).arrayBuffer())),
					);
					if (++runs === 1) return new Response(null, { status: 503 });
					return new Response(Buffer.concat([textDeltaFrame("recovered ordinary failure"), turnEndedFrame()]), {
						headers: { "content-type": "application/connect+proto" },
					});
				}
				const append = fromBinary(
					BidiAppendRequestSchema,
					new Uint8Array(await new Response(init?.body).arrayBuffer()),
				);
				appended.push(fromBinary(AgentClientMessageSchema, append.dataBinary).message.case ?? "");
				return new Response(null, { headers: { "content-type": "application/proto" } });
			},
		}),
	);
	expect({ runs, retries, told }).toEqual({ runs: 2, retries: 1, told: [] });
	expect(appended).toContain("runRequest");
	expect(terminalEvents).toEqual(["done"]);
	expect(result.content).toContainEqual(expect.objectContaining({ type: "text", text: "recovered ordinary failure" }));
});
