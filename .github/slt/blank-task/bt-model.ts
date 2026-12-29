// bt-model.ts: a scripted Anthropic Messages server on 127.0.0.1 for the blank-task-field case (6dc474489787).
// Prints its port. Every request is logged as one JSON line to MODEL_LOG.
//   The main session's prompt holds "BT-CASE:<n>"; CASES_FILE (JSON) maps <n> to the `task` tool's input. Its first
//   request is answered with that call, streamed in pieces: the input JSON is cut just after the start of each item
//   from the second on (as speculative-launch.test.ts cuts it), with PAUSE_MS between pieces and after the last one;
//   then the block ends. After the tool result it answers "done" and logs the result's text; any later request of
//   the main session is answered with a text.
//   A subagent's request holds "BT-ITEM:<name>" in its user text and no "BT-CASE": logged, held HOLD_MS, then
//   answered with a text (a subagent without an output schema ends with its last message). A request the client
//   drops while held is logged as "sub-abort".
import { appendFileSync, readFileSync } from "node:fs";

const LOG = process.env.MODEL_LOG!;
const CASES: Record<string, unknown> = JSON.parse(readFileSync(process.env.CASES_FILE!, "utf8"));
const PAUSE_MS = Number(process.env.PAUSE_MS ?? 2500);
const HOLD_MS = Number(process.env.HOLD_MS ?? 6000);
let n = 0;
const called = new Set<string>();

type Block = { type: string; text?: string; content?: unknown };
type Msg = { role: string; content: unknown };
const texts = (m: Msg | undefined): string[] =>
	!m
		? []
		: typeof m.content === "string"
			? [m.content]
			: Array.isArray(m.content)
				? (m.content as Block[]).filter(p => p.type === "text").map(p => p.text ?? "")
				: [];
function toolResultText(m: Msg | undefined): string {
	if (!m || !Array.isArray(m.content)) return "";
	return (m.content as Block[])
		.filter(p => p.type === "tool_result")
		.map(p =>
			typeof p.content === "string"
				? p.content
				: Array.isArray(p.content)
					? (p.content as Block[]).map(c => c.text ?? "").join("")
					: "",
		)
		.join("\n");
}
const log = (o: Record<string, unknown>) => appendFileSync(LOG, `${JSON.stringify({ t: Date.now(), ...o })}\n`);
const enc = new TextEncoder();
const frame = (e: object) => enc.encode(`event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`);
const usage = { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const messageStart = (id: string, model: string) => ({
	type: "message_start",
	message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage },
});
function textResponse(id: string, model: string, text: string): Response {
	const events = [
		messageStart(id, model),
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { ...usage, output_tokens: 3 } },
		{ type: "message_stop" },
	];
	return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

/** The input JSON cut just after the start of each item from the second on. */
function pieces(input: { tasks?: { name: string }[] }): string[] {
	const raw = JSON.stringify(input);
	const cuts: number[] = [];
	const items = Array.isArray(input?.tasks) ? input.tasks : [];
	for (let i = 1; i < items.length; i++) {
		const at = raw.indexOf(`{"name":${JSON.stringify(items[i].name)}`);
		if (at > 0) cuts.push(at + 10);
	}
	const out: string[] = [];
	let from = 0;
	for (const c of cuts) {
		out.push(raw.slice(from, c));
		from = c;
	}
	out.push(raw.slice(from));
	return out;
}

function streamCall(no: number, id: string, model: string, caseId: string, input: { tasks?: { name: string }[] }): Response {
	const parts = pieces(input);
	log({ n: no, kind: "main-call", caseId, pieces: parts.length });
	return new Response(
		new ReadableStream({
			async start(controller) {
				try {
					controller.enqueue(frame(messageStart(id, model)));
					controller.enqueue(
						frame({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_bt_${no}`, name: "task", input: {} } }),
					);
					for (let i = 0; i < parts.length; i++) {
						controller.enqueue(frame({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: parts[i] } }));
						log({ n: no, kind: "main-piece", caseId, piece: i, chars: parts[i].length });
						await Bun.sleep(PAUSE_MS);
					}
					controller.enqueue(frame({ type: "content_block_stop", index: 0 }));
					controller.enqueue(
						frame({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { ...usage, output_tokens: 50 } }),
					);
					controller.enqueue(frame({ type: "message_stop" }));
					log({ n: no, kind: "main-call-end", caseId });
					controller.close();
				} catch (e) {
					log({ n: no, kind: "main-call-error", caseId, error: String(e) });
				}
			},
		}),
		{ headers: { "content-type": "text/event-stream" } },
	);
}

const server = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	idleTimeout: 255,
	async fetch(req) {
		const body = (await req.json()) as { model: string; max_tokens?: number; messages?: Msg[] };
		const no = ++n;
		const id = `m${no}`;
		const msgs = body.messages ?? [];
		const users = msgs.filter(m => m.role === "user");
		const allText = users.flatMap(texts).join("\n");
		const lastUserText = texts(users.at(-1)).join("\n");
		const warm = typeof body.max_tokens === "number" && body.max_tokens <= 1;
		const caseId = /BT-CASE:(\w+)/.exec(allText)?.[1];
		const item = /BT-ITEM:(\w+)/.exec(allText)?.[1];
		const last = msgs.at(-1);
		const afterTool = Array.isArray(last?.content) && (last.content as Block[]).some(p => p.type === "tool_result");
		if (warm) {
			log({ n: no, kind: "warm", caseId, item });
			return textResponse(id, body.model, "ok");
		}
		if (caseId) {
			if (afterTool) {
				log({ n: no, kind: "main-after-tool", caseId, toolResult: toolResultText(last).slice(0, 4000) });
				return textResponse(id, body.model, `done ${caseId}`);
			}
			if (called.has(caseId)) {
				log({ n: no, kind: "main-other", caseId, lastUserText: lastUserText.slice(0, 400) });
				return textResponse(id, body.model, `noted ${caseId}`);
			}
			called.add(caseId);
			return streamCall(no, id, body.model, caseId, CASES[caseId] as { tasks?: { name: string }[] });
		}
		if (item) {
			log({ n: no, kind: "sub-request", item, afterTool, firstUser: texts(users[0]).join("\n").slice(0, 300) });
			let aborted = false;
			req.signal.addEventListener("abort", () => {
				aborted = true;
				log({ n: no, kind: "sub-abort", item });
			});
			await Bun.sleep(HOLD_MS);
			if (aborted) return new Response("gone", { status: 499 });
			log({ n: no, kind: "sub-answer", item });
			return textResponse(id, body.model, `result of ${item}`);
		}
		log({ n: no, kind: "other", lastUserText: lastUserText.slice(0, 300) });
		return textResponse(id, body.model, "ok");
	},
});
console.log(server.port);
