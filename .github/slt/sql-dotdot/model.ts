// model.ts: a scripted Anthropic Messages server on 127.0.0.1 for the sql-dotdot lane. Prints its port.
// Each request is one JSON line in MODEL_LOG. The prompt is the newest user message that holds text "PID:<id>" and
// no tool result. Directives in the prompt (only where the request offers the tool):
//   SUB=<Name>          first request of the turn: a call of the `task` tool that starts one subagent <Name>, whose
//                       assignment is "PID:<Name>T ... answer with one word"; then a plain answer.
//   READS=<u1>|<u2>|... the k-th request of the turn (k = tool results after the prompt) calls `read` with path u_k;
//                       after the last one, a plain answer.
// Every request logs the tool results of its last message (results) and all tool results of the turn (turnResults).
import { appendFileSync, writeFileSync } from "node:fs";

const LOG = process.env.MODEL_LOG!;
const TOOLS_DUMP = process.env.TOOLS_DUMP;
let n = 0;
let dumped = false;

type Block = { type: string; text?: string; content?: unknown; is_error?: boolean; tool_use_id?: string };
const blocks = (m: any): Block[] =>
	typeof m?.content === "string" ? [{ type: "text", text: m.content }] : Array.isArray(m?.content) ? m.content : [];
const textOf = (c: unknown): string =>
	typeof c === "string"
		? c
		: Array.isArray(c)
			? c.map((b: any) => (b?.type === "text" ? (b.text ?? "") : `[${b?.type}]`)).join("")
			: "";
const sse = (events: object[]) =>
	new Response(events.map((e: any) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});

/** The input of a `task` call that starts one subagent, shaped by the tool's own schema. */
function taskInput(tool: any, name: string): Record<string, unknown> {
	const schema = tool?.input_schema ?? {};
	const item = schema?.properties?.tasks?.items?.properties ?? {};
	const assignment = `PID:${name}T SUBTASK: answer with one word.`;
	const one: Record<string, unknown> = {};
	if ("name" in item) one.name = name;
	if ("id" in item) one.id = name;
	if ("agent" in item) one.agent = "task";
	if ("assignment" in item) one.assignment = assignment;
	if ("task" in item || !("assignment" in item)) one.task = assignment;
	if ("solutionSpace" in item) one.solutionSpace = "one word";
	if ("description" in item) one.description = "one word";
	const input: Record<string, unknown> = { tasks: [one] };
	if (schema?.properties?.context) input.context = "A test of stored session paths.";
	if (schema?.properties?.agent && !("agent" in item)) input.agent = "task";
	return input;
}

const server = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	idleTimeout: 255,
	async fetch(req) {
		const t = Date.now();
		const no = ++n;
		const encoding = (req.headers.get("content-encoding") ?? "").toLowerCase();
		let body: any;
		try {
			const raw = new Uint8Array(await req.arrayBuffer());
			const plain =
				encoding === "gzip"
					? Bun.gunzipSync(raw)
					: encoding === "zstd"
						? Bun.zstdDecompressSync(raw)
						: encoding === "deflate"
							? Bun.inflateSync(raw)
							: raw;
			body = JSON.parse(new TextDecoder().decode(plain));
		} catch (e) {
			appendFileSync(LOG, `${JSON.stringify({ t, n: no, status: 400, kind: "unreadable", encoding, error: String(e).slice(0, 200) })}\n`);
			return Response.json({ type: "error", error: { type: "invalid_request_error", message: "unreadable" } }, { status: 400 });
		}
		const msgs: any[] = body.messages ?? [];
		const tools: any[] = body.tools ?? [];
		if (TOOLS_DUMP && !dumped && tools.length) {
			dumped = true;
			writeFileSync(TOOLS_DUMP, JSON.stringify(tools, null, 1));
		}
		let at = -1;
		for (let i = msgs.length - 1; i >= 0; i--) {
			const m = msgs[i];
			if (m.role !== "user") continue;
			const bs = blocks(m);
			if (bs.some(b => b.type === "tool_result")) continue;
			if (bs.some(b => b.type === "text" && /PID:\w+/.test(b.text ?? ""))) {
				at = i;
				break;
			}
		}
		const prompt = at >= 0 ? blocks(msgs[at]).filter(b => b.type === "text").map(b => b.text ?? "").join("\n") : "";
		const pid = /PID:(\w+)/.exec(prompt)?.[1] ?? "";
		const after = at >= 0 ? msgs.slice(at + 1) : [];
		const results = after.flatMap(m => (m.role === "user" ? blocks(m).filter(b => b.type === "tool_result") : []));
		const lastResults = blocks(msgs.at(-1)).filter(b => b.type === "tool_result");
		const toolNames = tools.map(x => x.name);
		const warm = typeof body.max_tokens === "number" && body.max_tokens <= 1;
		const usage = { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
		const start = {
			type: "message_start",
			message: { id: `m${no}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage },
		};
		const log = (kind: string, extra: Record<string, unknown> = {}) =>
			appendFileSync(
				LOG,
				`${JSON.stringify({
					t,
					n: no,
					model: body.model,
					warm,
					kind,
					pid,
					tools: toolNames.length,
					resultsInTurn: results.length,
					results: lastResults.map(b => ({ isError: b.is_error === true, text: textOf(b.content).slice(0, 20000) })),
					turnResults: results.map(b => {
						const text = textOf(b.content);
						const rows = text.split("\n").filter(line => /^(?:\d+:)?\| (?!id \|)(?!-)/.test(line)).length;
						return { isError: b.is_error === true, chars: text.length, rows, text: text.slice(0, 20000) };
					}),
					...extra,
				})}\n`,
			);
		const answer = (text: string) => {
			log("answer");
			if (body.stream !== true) return Response.json({ ...start.message, content: [{ type: "text", text }], stop_reason: "end_turn" });
			return sse([
				start,
				{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
				{ type: "content_block_stop", index: 0 },
				{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { ...usage, output_tokens: 3 } },
				{ type: "message_stop" },
			]);
		};
		const toolCall = (name: string, input: Record<string, unknown>) => {
			log(`tool:${name}`, { input });
			return sse([
				start,
				{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${no}`, name, input: {} } },
				{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } },
				{ type: "content_block_stop", index: 0 },
				{ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { ...usage, output_tokens: 5 } },
				{ type: "message_stop" },
			]);
		};
		if (warm || !pid) return answer("ok");
		const sub = /\bSUB=(\w+)/.exec(prompt)?.[1];
		if (sub && results.length === 0 && toolNames.includes("task")) {
			return toolCall("task", taskInput(tools.find(x => x.name === "task"), sub));
		}
		const reads = /\bREADS=(\S+)/.exec(prompt)?.[1]?.split("|") ?? [];
		if (reads.length > 0 && toolNames.includes("read") && results.length < reads.length) {
			return toolCall("read", { path: reads[results.length] });
		}
		return answer(`served for ${pid}`);
	},
});
console.log(server.port);
