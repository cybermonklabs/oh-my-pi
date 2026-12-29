// model.ts: a scripted model server on 127.0.0.1 for the fast-policy lane. Prints its port. It answers OpenAI chat
// completions (`.../chat/completions`) and Anthropic Messages (`.../v1/messages`). Every request (any method, any
// path) is logged as one JSON line to MODEL_LOG; with BODY_DIR set, the body of each model request is also written
// there as <n>.json. The log names the account of an Anthropic OAuth token "sk-ant-oat01-acc<N>-..." as `acc<N>`.
//
// REFUSE=<suffix>:<shape>  every request whose model id ends with <suffix> is answered HTTP 503
//                          (shape `plain`: a body only; shape `final`: also `x-should-retry: false`).
//
// The prompt of a request is the newest user text that holds "PID:<id>". Its directives:
//   SPAWN=<agent>:<name>:<subpid>  the first request of the prompt answers with a call of the `task` tool whose
//                                  assignment is "PID:<subpid> ...", built for the tool's own schema.
//   MSG=<agent id>:<revpid>[:<agent>]  the first request of the prompt answers with a call of the `write` tool to
//                                  agent://<agent id> with the text "PID:<revpid> ..."; with <agent>, that text asks
//                                  the recipient to start one <agent> subagent ("SPAWN=<agent>:Inner:<revpid>i").
// Every other request is answered with the text "served by <model> for <pid>".
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";

const LOG = process.env.MODEL_LOG!;
const BODY_DIR = process.env.BODY_DIR;
if (BODY_DIR) mkdirSync(BODY_DIR, { recursive: true });
const [refuseSuffix, refuseShape] = (process.env.REFUSE ?? "").split(":");
const done = new Set<string>();
let n = 0;

type Part = { type?: string; text?: string; content?: unknown };
const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content.map((p: Part) => (p?.type === "text" ? (p.text ?? "") : "")).join("\n")
			: "";
const rootsIn = (text: string): string[] => [...new Set([...text.matchAll(/extra-(?:alpha|beta)-\w+/g)].map(m => m[0]))];

interface Tool {
	name: string;
	schema: any;
}

/** The tool whose name is `base`, or else the shortest one ending with it (a wire prefix such as Claude Code's). */
function findTool(tools: Tool[], base: string): Tool | undefined {
	return (
		tools.find(t => t.name === base) ??
		tools.filter(t => t.name.toLowerCase().endsWith(base)).sort((a, b) => a.name.length - b.name.length)[0]
	);
}

/** The input of a `task` call that the tool's own schema takes. */
function taskInput(tool: Tool | undefined, agent: string, name: string, subpid: string): Record<string, unknown> {
	const props = tool?.schema?.properties ?? {};
	const item: Record<string, unknown> = { name, agent, task: `PID:${subpid} SUBTASK: answer with one word.`, solutionSpace: "one word" };
	if (props.tasks) return { context: "A test of the fast-policy lane.", tasks: [item] };
	if (props.context) item.context = "A test of the fast-policy lane.";
	return item;
}

const server = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	idleTimeout: 255,
	async fetch(req) {
		const url = new URL(req.url);
		const t = Date.now();
		const no = ++n;
		const encoding = req.headers.get("content-encoding") ?? "";
		const bytes = req.method === "POST" ? new Uint8Array(await req.arrayBuffer()) : new Uint8Array();
		const plain =
			encoding === "gzip" ? Bun.gunzipSync(bytes) : encoding === "deflate" ? Bun.inflateSync(bytes) : encoding === "zstd" ? Bun.zstdDecompressSync(bytes) : bytes;
		const raw = new TextDecoder().decode(plain);
		let body: any = {};
		try {
			body = raw ? JSON.parse(raw) : {};
		} catch {}
		const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "") || (req.headers.get("x-api-key") ?? "");
		const account = /sk-ant-oat01-(acc\d)/.exec(token)?.[1] ?? (token ? "other" : "none");
		const anthropic = url.pathname.endsWith("/v1/messages");
		if (!anthropic && !url.pathname.endsWith("/chat/completions")) {
			appendFileSync(LOG, `${JSON.stringify({ t, n: no, method: req.method, path: url.pathname, account, kind: "other" })}\n`);
			if (url.pathname.endsWith("/count_tokens")) return Response.json({ input_tokens: 10 });
			if (url.pathname.endsWith("/models")) return Response.json({ object: "list", data: [] });
			return new Response("not here", { status: 404 });
		}

		// The request, read the same way for both protocols.
		const model: string = String(body.model ?? "");
		const short = model.split("/").pop() ?? model;
		const msgs: any[] = body.messages ?? [];
		const system = anthropic
			? textOf(typeof body.system === "string" ? body.system : body.system)
			: msgs.filter(m => m.role === "system" || m.role === "developer").map(m => textOf(m.content)).join("\n");
		const users = msgs.filter(m => m.role === "user").map(m => textOf(m.content));
		const prompt = users.findLast(s => /PID:\w+/.test(s)) ?? "";
		const pid = /PID:(\w+)/.exec(prompt)?.[1] ?? "";
		const last = msgs.at(-1);
		const resultBlock = anthropic && Array.isArray(last?.content) ? last.content.find((p: Part) => p?.type === "tool_result") : undefined;
		const afterTool = anthropic ? resultBlock !== undefined : last?.role === "tool";
		const toolResult = afterTool ? textOf(anthropic ? resultBlock.content : last.content).slice(0, 600) : undefined;
		const tools: Tool[] = (body.tools ?? []).map((x: any) => ({
			name: String(x.function?.name ?? x.name ?? ""),
			schema: x.function?.parameters ?? x.input_schema ?? x.parameters,
		}));
		const warm = typeof body.max_tokens === "number" && body.max_tokens <= 1;
		if (BODY_DIR) writeFileSync(path.join(BODY_DIR, `${no}.json`), raw);
		const log = (status: number, kind: string) =>
			appendFileSync(
				LOG,
				`${JSON.stringify({
					t,
					n: no,
					path: url.pathname,
					model: short,
					wire: model,
					account,
					status,
					kind,
					pid,
					warm,
					afterTool,
					toolResult,
					stream: body.stream === true,
					tools: tools.map(x => x.name),
					sysRoots: rootsIn(system),
					sysSection: /<workspace-roots>[\s\S]*?<\/workspace-roots>/.exec(system)?.[0],
					sysLen: system.length,
				})}\n`,
			);

		// The answers, written in the request's protocol.
		const created = Math.floor(t / 1000);
		const id = anthropic ? `msg_${no}` : `chatcmpl-${no}`;
		const sse = (events: string[], tail = "") =>
			new Response(events.join("") + tail, { headers: { "content-type": "text/event-stream" } });
		const aEvent = (e: any) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;
		const aUsage = { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
		const aStart = { type: "message_start", message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: aUsage } };
		const oChunk = (delta: object, finish: string | null) =>
			`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
		const oUsage = { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 };
		const oTail = `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [], usage: oUsage })}\n\ndata: [DONE]\n\n`;
		const answer = (text: string) => {
			log(200, warm ? "warm" : "answer");
			if (anthropic) {
				if (body.stream !== true) return Response.json({ ...aStart.message, content: [{ type: "text", text }], stop_reason: "end_turn" });
				return sse([
					aEvent(aStart),
					aEvent({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
					aEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }),
					aEvent({ type: "content_block_stop", index: 0 }),
					aEvent({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: aUsage }),
					aEvent({ type: "message_stop" }),
				]);
			}
			if (body.stream !== true) {
				return Response.json({ id, object: "chat.completion", created, model, choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: oUsage });
			}
			return sse([oChunk({ role: "assistant", content: text }, null), oChunk({}, "stop")], oTail);
		};
		const toolCall = (base: string, input: Record<string, unknown>) => {
			const name = findTool(tools, base)?.name ?? base;
			log(200, `tool:${name}`);
			if (anthropic) {
				return sse([
					aEvent(aStart),
					aEvent({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${no}`, name, input: {} } }),
					aEvent({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }),
					aEvent({ type: "content_block_stop", index: 0 }),
					aEvent({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: aUsage }),
					aEvent({ type: "message_stop" }),
				]);
			}
			const call = { index: 0, id: `call_${no}`, type: "function", function: { name, arguments: JSON.stringify(input) } };
			return sse([oChunk({ role: "assistant", content: null, tool_calls: [call] }, null), oChunk({}, "tool_calls")], oTail);
		};

		if (warm) return answer("ok");
		if (refuseSuffix && short.endsWith(refuseSuffix)) {
			log(503, `refuse-${refuseShape}`);
			const headers: Record<string, string> = refuseShape === "final" ? { "x-should-retry": "false" } : {};
			const error = anthropic
				? { type: "error", error: { type: "overloaded_error", message: "overloaded_error: provider returned error 503" } }
				: { error: { message: "overloaded_error: provider returned error 503", type: "overloaded_error", code: 503 } };
			return Response.json(error, { status: 503, headers });
		}
		const spawn = /SPAWN=(\w+):(\w+):(\w+)/.exec(prompt);
		if (spawn && !afterTool && !done.has(pid)) {
			done.add(pid);
			return toolCall("task", taskInput(findTool(tools, "task"), spawn[1], spawn[2], spawn[3]));
		}
		const msg = /MSG=([\w.-]+):(\w+)(?::(\w+))?/.exec(prompt);
		if (msg && !afterTool && !done.has(pid)) {
			done.add(pid);
			const inner = msg[3] ? ` SPAWN=${msg[3]}:Inner:${msg[2]}i` : "";
			return toolCall("write", { path: `agent://${msg[1]}`, content: `PID:${msg[2]}${inner} answer with one word.` });
		}
		return answer(`served by ${short} for ${pid || "nobody"}`);
	},
});
console.log(server.port);
