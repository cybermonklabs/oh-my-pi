// vision-model.ts: a scripted Anthropic Messages server on 127.0.0.1 for H87 of the payload lane (INFRA-8609,
// SmallLossesTester). Prints its port. Env: MODEL_LOG (one JSON line per request), FAIL_FIRST ("1": the first
// description request is refused with HTTP 400, the later ones are answered).
//   Model `v` (the vision model): a request that carries a picture is a description request; the k-th one answers
//   "A red square, description number k." so two requests give two different texts.
//   Model `a` (sees no pictures): the first request of a prompt "PID:<id> ASKCALL" answers with one call of the `ask`
//   tool holding one radio question. The request after that tool's result is logged with the blocks of the result
//   (the descriptions arrive there as text), then answered "done". A prompt "PID:<id> PICPROMPT" (pictures pasted
//   into the composer) is logged with the text blocks of its last user message, then answered "done". Anything else
//   (a warm-up, a title) answers "ok". A request of model `a` that still carries a picture is logged as such.
import { appendFileSync } from "node:fs";

interface Block {
	type: string;
	text?: string;
	content?: string | Block[];
	source?: { data?: string };
}
interface Message {
	role: string;
	content: string | Block[];
}
interface MessagesRequest {
	model?: string;
	max_tokens?: number;
	stream?: boolean;
	messages?: Message[];
	tools?: { name: string }[];
}
interface TextOut {
	type: "text";
	text: string;
}
interface ToolOut {
	type: "tool_use";
	id: string;
	name: string;
	input: Record<string, unknown>;
}
type Out = TextOut | ToolOut;
interface Event {
	type: string;
	[key: string]: unknown;
}

const LOG = process.env.MODEL_LOG ?? "/dev/null";
const FAIL_FIRST = process.env.FAIL_FIRST === "1";
const FORM =
	'<form><fieldset><legend>Which picture is right?</legend><label><input type="radio" name="pick" value="alpha" checked> Alpha choice</label><label><input type="radio" name="pick" value="beta"> Beta choice</label></fieldset></form>';
let n = 0;
let visionRequests = 0;
let described = 0;
const called = new Set<string>();

const blocksOf = (content: string | Block[] | undefined): Block[] =>
	typeof content === "string" ? [{ type: "text", text: content }] : (content ?? []);
const enc = new TextEncoder();
const frame = (e: Event) => enc.encode(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);

function decode(raw: Uint8Array, encoding: string): Uint8Array {
	if (encoding === "gzip") return Bun.gunzipSync(raw);
	if (encoding === "zstd") return Bun.zstdDecompressSync(raw);
	if (encoding === "deflate") return Bun.inflateSync(raw);
	return raw;
}

const server = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	idleTimeout: 0,
	async fetch(req) {
		const t = Date.now();
		const no = ++n;
		const raw = new Uint8Array(await req.arrayBuffer());
		const body = JSON.parse(new TextDecoder().decode(decode(raw, (req.headers.get("content-encoding") ?? "").toLowerCase()))) as MessagesRequest;
		const msgs = body.messages ?? [];
		const userTexts = msgs
			.filter(m => m.role === "user")
			.map(m =>
				blocksOf(m.content)
					.filter(b => b.type === "text")
					.map(b => b.text ?? "")
					.join("\n"),
			);
		const prompt = userTexts.find(s => /PID:\w+/.test(s)) ?? "";
		const pid = /PID:(\w+)/.exec(prompt)?.[1] ?? "";
		const results = blocksOf(msgs.at(-1)?.content).filter(b => b.type === "tool_result");
		const tools = (body.tools ?? []).map(x => x.name);
		const pictures = msgs.flatMap(m => blocksOf(m.content)).filter(b => b.type === "image");
		const warm = typeof body.max_tokens === "number" && body.max_tokens <= 1;
		const log = (kind: string, extra: object = {}) =>
			appendFileSync(
				LOG,
				`${JSON.stringify({ t, n: no, kind, model: body.model, warm, pid, tools: tools.length, maxTokens: body.max_tokens, stream: body.stream, messages: msgs.length, ...extra })}\n`,
			);
		const usage = { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
		const message = { id: `m${no}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage };
		const reply = (out: Out, stop: string): Response => {
			if (body.stream !== true) return Response.json({ ...message, content: [out], stop_reason: stop });
			const first: Event =
				out.type === "tool_use"
					? { type: "content_block_start", index: 0, content_block: { ...out, input: {} } }
					: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } };
			const delta: Event =
				out.type === "tool_use"
					? { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(out.input) } }
					: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: out.text } };
			const events: Event[] = [
				{ type: "message_start", message },
				first,
				delta,
				{ type: "content_block_stop", index: 0 },
				{ type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage },
				{ type: "message_stop" },
			];
			return new Response(new Blob(events.map(frame)), { headers: { "content-type": "text/event-stream" } });
		};
		const text = (s: string) => reply({ type: "text", text: s }, "end_turn");
		if (warm) {
			log("warm");
			return text("ok");
		}
		if (pictures.length > 0 && body.model !== "v") log("a-with-pictures", { pictures: pictures.length });
		if (pictures.length > 0 && body.model === "v") {
			const r = ++visionRequests;
			const data = pictures.map(p => p.source?.data ?? "");
			const facts = { r, pictures: pictures.length, pictureChars: data.map(d => d.length), sameData: new Set(data).size === 1 };
			if (FAIL_FIRST && r === 1) {
				log("vision-refused", facts);
				return Response.json({ type: "error", error: { type: "invalid_request_error", message: "scripted refusal" } }, { status: 400 });
			}
			const k = ++described;
			log("vision", { ...facts, k });
			return text(`A red square, description number ${k}.`);
		}
		if (results.length > 0) {
			const inner = results.flatMap(r => blocksOf(r.content));
			const texts = inner.filter(b => b.type === "text").map(b => b.text ?? "");
			log("after-tool", {
				resultBlocks: inner.map(b => b.type),
				imageBlocks: inner.filter(b => b.type === "image").length,
				imageTexts: texts.filter(s => s.includes("<image")),
				allText: texts.join("\n---\n").slice(0, 6000),
			});
			return text(`done for ${pid}`);
		}
		const lastUser = msgs.at(-1)?.role === "user" ? blocksOf(msgs.at(-1)?.content) : [];
		const lastTexts = lastUser.filter(b => b.type === "text").map(b => b.text ?? "");
		if (/PICPROMPT/.test(prompt) && tools.length > 0 && lastTexts.some(s => s.includes("PICPROMPT"))) {
			log("pic-prompt", {
				userBlocks: lastUser.map(b => b.type),
				imageTexts: lastTexts.filter(s => s.includes("<image")),
				allText: lastTexts.join("\n---\n").slice(0, 6000),
			});
			return text(`done for ${pid}`);
		}
		if (/ASKCALL/.test(prompt) && !called.has(pid)) {
			// The program may put a prefix on tool names on the wire (`_ask`).
			const askName = tools.find(x => x === "ask" || x === "_ask");
			if (!askName) {
				log("no-ask", { toolNames: tools });
				return text("ok");
			}
			called.add(pid);
			log("ask-call", { toolNames: tools, askName });
			return reply({ type: "tool_use", id: `toolu_${no}`, name: askName, input: { html: FORM } }, "tool_use");
		}
		log("answer", { toolNames: tools });
		return text("ok");
	},
});
console.log(server.port);
