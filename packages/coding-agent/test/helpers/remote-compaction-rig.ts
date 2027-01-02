import { vi } from "bun:test";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { type Context, type ImageContent, type Model, streamSimple } from "@oh-my-pi/pi-ai";
import { dispatchWhenOpen } from "@oh-my-pi/pi-ai/utils/dispatch-hold";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import type { SendPolicy } from "@oh-my-pi/pi-ai/utils/send-policy";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as settingsStream from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { assistantMsg, userMsg } from "../utilities";
import { createAssistantMessage } from "./agent-session-setup";
import { writeFakeExecutable } from "./fake-executable";
import { mockFetch } from "./fetch-mock";

/** About 6,500 tokens: makes each seeded message large. */
export const FILLER = ` ${"conversation ".repeat(2_000)}`;

/** Compaction settings of the remote rows: manual and idle passes try remote, then soft. */
export const REMOTE_THEN_SOFT = {
	"compaction.enabled": false,
	"compaction.autoContinue": false,
	"compaction.keepRecentTokens": 1,
	"compaction.methodOrder": ["remote", "soft"],
	"compaction.idleMethodOrder": ["remote", "soft"],
	"retry.enabled": false,
} as const;

/** A distinct PNG whose size is that of its raw pixels. */
export function png(seed: number, side = 16): ImageContent {
	const pixels = new Uint8Array(side * side * 3);
	pixels[0] = seed;
	pixels[1] = seed >> 8;
	return {
		type: "image",
		data: Buffer.from(encodeRawPng(pixels, side, side, 3, 0)).toString("base64"),
		mimeType: "image/png",
	};
}

/** The text a {@link contextImageHook} puts beside the image it adds. */
export const CONTEXT_MARKER = "CONTEXT-CALLBACK-IMAGE";

/**
 * A `context` extension that, while `during()` holds (a remote attempt runs), adds a user message with `image` to the
 * messages it gets, after it runs `join`: a reader can join inside the callback, after the candidate was chosen. The
 * message goes last, or with `first` before the history: a native request whose retained tail the host cuts off (the
 * Anthropic lane) keeps only what the callback put in the summarized range.
 */
export function contextImageHook(
	image: ImageContent,
	during: () => boolean,
	join: () => void = () => {},
	first = false,
): ExtensionFactory {
	return pi =>
		pi.on("context", event => {
			if (!during()) return;
			join();
			const added = {
				role: "user" as const,
				content: [{ type: "text" as const, text: CONTEXT_MARKER }, image],
				timestamp: 1,
			};
			return { messages: first ? [added, ...event.messages] : [...event.messages, added] };
		});
}

/**
 * Two exchanges on `model`'s provider, each message about 6,500 tokens. `image` goes into the first question (the
 * summarized prefix); `tailImage` into the second (the retained tail).
 */
export function seededExchanges(
	dir: string,
	model: Model,
	options: { image?: ImageContent; tailImage?: ImageContent } = {},
): SessionManager {
	const manager = SessionManager.inMemory(dir);
	for (const [index, text] of ["first question", "first answer", "second question", "second answer"].entries()) {
		const image = index === 0 ? options.image : index === 2 ? options.tailImage : undefined;
		if (index % 2 === 1) {
			manager.appendMessage({
				...assistantMsg(text + FILLER),
				api: model.api,
				provider: model.provider,
				model: model.id,
			});
		} else if (image) {
			manager.appendMessage({
				role: "user",
				content: [{ type: "text", text: text + FILLER }, image],
				timestamp: index,
			});
		} else {
			manager.appendMessage(userMsg(text + FILLER));
		}
	}
	return manager;
}

/** A stream that says `text`, completed once `after` (default: nothing) settles. */
export function replyStream(model: Model, text = "ok", after?: Promise<unknown>): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	const message = { ...createAssistantMessage(text), api: model.api, provider: model.provider, model: model.id };
	const done = () => stream.push({ type: "done", reason: "stop", message });
	if (after) void after.then(done, done);
	else queueMicrotask(done);
	return stream;
}

export interface RecordedSend {
	transport: "plain" | "guarded";
	model: Model;
	context: Context;
	text: string;
	policy?: SendPolicy;
}

/**
 * The session's model transports, as primitives that record each request they put on the wire. Each waits at the
 * request's dispatch hold as a real transport does; the guarded one then asks the request's send policy as its last
 * step. `answer` says what a request gets back (default "ok"); a reply waits for the promise `hold` returns for it.
 * `beforeAdmit` runs on a guarded request after its hold, just before its policy is asked.
 */
export function fakeTransports(
	answer: (send: RecordedSend) => string = () => "ok",
	hold?: (send: RecordedSend) => Promise<unknown> | undefined,
	beforeAdmit?: (policy: SendPolicy) => void,
): RecordedSend[] {
	const sends: RecordedSend[] = [];
	const send = (entry: Omit<RecordedSend, "text">) => {
		const recorded = { ...entry, text: JSON.stringify(entry.context.messages) };
		sends.push(recorded);
		return replyStream(entry.model, answer(recorded), hold?.(recorded));
	};
	const createStreamFn = settingsStream.createSettingsAwareStreamFn;
	vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((streamSettings, _base, slowMode) =>
		createStreamFn(
			streamSettings,
			(model, context, options) =>
				dispatchWhenOpen(options?.beforeDispatch, options?.signal, () =>
					send({ transport: "plain", model, context }),
				),
			slowMode,
			(policy, model, context, options) =>
				dispatchWhenOpen(options?.beforeDispatch, options?.signal, () => {
					beforeAdmit?.(policy);
					policy.admit();
					return send({ transport: "guarded", model, context, policy });
				}),
		),
	);
	return sends;
}

/**
 * An `images.urls.command` value for a fake uploader in `dir` that prints `url` and appends each upload's size to
 * `log`.
 */
export function commandUploader(dir: string, log: string, url: string): string {
	const stub = writeFakeExecutable(
		dir,
		"uploader",
		`import * as fs from "node:fs";
const [file] = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, \`\${fs.statSync(file).size}\\n\`);
console.log(${JSON.stringify(url)});
`,
	);
	return `"${stub}" {file}`;
}

/** What the local Messages API answers: text, a signed compaction block, or a 400 that rejects the request's image. */
/** How the local API answers a request: a reply, a rejection, or a fetch that fails as an aborted fetch does. */
export type WireReply = "ok" | "compaction" | "reject" | "aborted";

/** A Messages API request the provider put on the wire, as the local API received it. */
export interface WireRequest {
	transport: "plain" | "guarded";
	policy?: SendPolicy;
	body: string;
}

/** A Messages API event stream; the usage writes the prompt cache, so the cache warmer arms a refresh. */
function messagesStream(reply: "ok" | "compaction"): Response {
	const block =
		reply === "ok"
			? [
					{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
					{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
				]
			: [
					{
						type: "content_block_start",
						index: 0,
						content_block: { type: "compaction", content: "summary", signature: "sig-compact" },
					},
				];
	const events: Record<string, unknown>[] = [
		{
			type: "message_start",
			message: {
				id: "msg_1",
				type: "message",
				role: "assistant",
				model: "claude",
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 1 },
			},
		},
		...block,
		{ type: "content_block_stop", index: 0 },
		{
			type: "message_delta",
			delta: { stop_reason: reply === "ok" ? "end_turn" : "compaction", stop_sequence: null },
			usage: { output_tokens: 1 },
		},
		{ type: "message_stop" },
	];
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream", "request-id": "req_1" },
	});
}

/**
 * The Messages API answer to a non-streaming request: the provider sends its prompt-cache pre-warm with
 * `max_tokens: 0` and `stream: false`, and reads a message, not an event stream.
 */
const prewarmAnswer = () =>
	Response.json(
		{
			id: "msg_2",
			type: "message",
			role: "assistant",
			model: "claude",
			content: [],
			stop_reason: "max_tokens",
			stop_sequence: null,
			usage: { input_tokens: 1, output_tokens: 0, cache_read_input_tokens: 1 },
		},
		{ headers: { "request-id": "req_3" } },
	);

/** Whether `body` asks for a non-streaming reply. */
function nonStreaming(body: string): boolean {
	try {
		const parsed: unknown = JSON.parse(body);
		return typeof parsed === "object" && parsed !== null && "stream" in parsed && parsed.stream === false;
	} catch {
		return false;
	}
}

const REJECTION = { type: "error", error: { type: "invalid_request_error", message: "The image could not be read." } };
const rejection = () =>
	new Response(JSON.stringify(REJECTION), {
		status: 400,
		headers: { "content-type": "application/json", "request-id": "req_2" },
	});

/**
 * The session's model transports as the real provider streams, each with a local fetch: the provider builds and sends
 * every request as it does in production, and the local Messages API answers it (`answer`, default "ok"). The guarded
 * form asks the request's send policy in that fetch, as the owned transport does as its last step; `beforeAdmit` runs
 * there first, after the request's hold. `guarded` may answer a guarded request with a stream of its own instead, and
 * nothing is sent. Returns every request the local API received.
 */
export function anthropicWire(
	options: {
		answer?: (request: WireRequest) => WireReply;
		beforeAdmit?: (policy: SendPolicy) => void;
		guarded?: (policy: SendPolicy, model: Model, context: Context) => AssistantMessageEventStream | undefined;
	} = {},
): WireRequest[] {
	const requests: WireRequest[] = [];
	const wire = (transport: WireRequest["transport"], policy?: SendPolicy) =>
		mockFetch((_input, init) => {
			if (policy) {
				options.beforeAdmit?.(policy);
				policy.admit();
			}
			const request: WireRequest = { transport, policy, body: requestBodyText(init) ?? "" };
			requests.push(request);
			const reply = options.answer?.(request) ?? "ok";
			if (reply === "reject") return rejection();
			if (reply === "aborted") throw new DOMException("The operation was aborted.", "AbortError");
			return nonStreaming(request.body) ? prewarmAnswer() : messagesStream(reply);
		});
	const createStreamFn = settingsStream.createSettingsAwareStreamFn;
	vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((streamSettings, _base, slowMode) =>
		createStreamFn(
			streamSettings,
			(model, context, streamOptions) =>
				streamSimple(model, context, { ...streamOptions, statefulResponses: false, fetch: wire("plain") }),
			slowMode,
			(policy, model, context, streamOptions) =>
				options.guarded?.(policy, model, context) ??
				streamSimple(model, context, {
					...streamOptions,
					statefulResponses: false,
					fetch: wire("guarded", policy),
				}),
		),
	);
	return requests;
}

/**
 * Engages the user pause, and lets it go as soon as something waits on it (or after 2 s). The release follows no
 * particular send: a request the pause holds, or any later one, is what waits.
 */
export function pauseUntilAWait(): void {
	agentPauseGate.pause();
	const wait = agentPauseGate.waitUntilResumed.bind(agentPauseGate);
	const bound = setTimeout(() => agentPauseGate.resume(), 2_000);
	const spy = vi.spyOn(agentPauseGate, "waitUntilResumed").mockImplementation(signal => {
		spy.mockRestore();
		clearTimeout(bound);
		queueMicrotask(() => agentPauseGate.resume());
		return wait(signal);
	});
}

/** Tracks the remote attempts compact() runs: the policy of the one running now, and every attempt's policy. */
export function watchAttempts() {
	let current: SendPolicy | undefined;
	const policies = new Set<SendPolicy>();
	const realCompact = compactionModule.compact;
	vi.spyOn(compactionModule, "compact").mockImplementation(async (...args: Parameters<typeof realCompact>) => {
		const previous = current;
		current = args[5]?.attempt?.policy;
		if (current) policies.add(current);
		try {
			return await realCompact(...args);
		} finally {
			current = previous;
		}
	});
	return {
		/** The running remote attempt's policy, if compact() runs one now. */
		current: () => current,
		policies,
		/** Whether `send` went out under a remote attempt's policy. */
		ofAttempt: (send: RecordedSend) => send.policy !== undefined && policies.has(send.policy),
	};
}

/** The methods of the compactions `manager` holds, in order. */
export function compactionMethods(manager: SessionManager): CompactionEntry["method"][] {
	return manager
		.getEntries()
		.filter((entry): entry is CompactionEntry => entry.type === "compaction")
		.map(entry => entry.method);
}
