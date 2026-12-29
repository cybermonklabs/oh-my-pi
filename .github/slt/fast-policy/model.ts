// model.ts: a scripted OpenAI chat-completions server on 127.0.0.1 for the fast-policy lane. Prints its port.
// Every request (any method, any path) is logged as one JSON line to MODEL_LOG; with BODY_DIR set, the body of each
// chat request is also written there as <n>.json.
//
// REFUSE=<suffix>:<shape>  every request whose model id ends with <suffix> is answered HTTP 503
//                          (shape `plain`: a body only; shape `final`: also `x-should-retry: false`).
//
// The prompt of a request is the newest user text that holds "PID:<id>". Its directives:
//   SPAWN=<agent>:<name>:<subpid>  the first request of the prompt answers with a call of the `task` tool whose
//                                  assignment is "PID:<subpid> ...", built for the tool's own schema.
//   MSG=<agent id>:<revpid>        the first request of the prompt answers with a call of the `write` tool to
//                                  agent://<agent id> with the text "PID:<revpid> ...".
// Every other request is answered with the text "served by <model> for <pid>".
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";

const LOG = process.env.MODEL_LOG!;
const BODY_DIR = process.env.BODY_DIR;
if (BODY_DIR) mkdirSync(BODY_DIR, { recursive: true });
const [refuseSuffix, refuseShape] = (process.env.REFUSE ?? "").split(":");
const done = new Set<string>();
let n = 0;

type Part = { type?: string; text?: string };
const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content.map((p: Part) => (p?.type === "text" || typeof p?.text === "string" ? (p.text ?? "") : "")).join("\n")
			: "";
const rootsIn = (text: string): string[] => [...new Set([...text.matchAll(/extra-(?:alpha|beta)-\w+/g)].map(m => m[0]))];
const section = (text: string): string | undefined => /<workspace-roots>[\s\S]*?<\/workspace-roots>/.exec(text)?.[0];

/** The input of a `task` call that the tool's own schema takes. */
function taskInput(tools: any[], agent: string, name: string, subpid: string): Record<string, unknown> {
	const task = tools.find(t => (t.function?.name ?? t.name) === "task");
	const params = task?.function?.parameters ?? task?.parameters ?? {};
	const props = params.properties ?? {};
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
		if (!url.pathname.endsWith("/chat/completions")) {
			appendFileSync(LOG, `${JSON.stringify({ t, n: no, method: req.method, path: url.pathname, kind: "other" })}\n`);
			if (url.pathname.endsWith("/models")) return Response.json({ object: "list", data: [] });
			return new Response("not here", { status: 404 });
		}
		const model: string = String(body.model ?? "");
		const short = model.split("/").pop() ?? model;
		const msgs: any[] = body.messages ?? [];
		const system = msgs.filter(m => m.role === "system" || m.role === "developer").map(m => textOf(m.content)).join("\n");
		const users = msgs.filter(m => m.role === "user").map(m => textOf(m.content));
		const prompt = users.findLast(s => /PID:\w+/.test(s)) ?? "";
		const pid = /PID:(\w+)/.exec(prompt)?.[1] ?? "";
		const last = msgs.at(-1);
		const afterTool = last?.role === "tool";
		const toolResult = afterTool ? textOf(last.content).slice(0, 600) : undefined;
		const others = msgs.filter(m => m.role !== "system" && m.role !== "developer").map(m => textOf(m.content)).join("\n");
		const tools: any[] = body.tools ?? [];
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
					status,
					kind,
					pid,
					afterTool,
					toolResult,
					stream: body.stream === true,
					tools: tools.map(x => x.function?.name ?? x.name),
					sysRoots: rootsIn(system),
					sysSection: section(system),
					msgRoots: rootsIn(others),
					sysLen: system.length,
				})}\n`,
			);
		const id = `chatcmpl-${no}`;
		const chunk = (delta: object, finish: string | null, extra: object = {}) =>
			`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: Math.floor(t / 1000), model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
		const usage = { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 };
		const sse = (parts: string[]) =>
			new Response(`${parts.join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
		const answer = (text: string) => {
			log(200, "answer");
			if (body.stream !== true) {
				return Response.json({ id, object: "chat.completion", created: Math.floor(t / 1000), model, choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage });
			}
			return sse([chunk({ role: "assistant", content: text }, null), chunk({}, "stop"), `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: Math.floor(t / 1000), model, choices: [], usage })}\n\n`]);
		};
		const toolCall = (name: string, input: Record<string, unknown>) => {
			log(200, `tool:${name}`);
			const call = { index: 0, id: `call_${no}`, type: "function", function: { name, arguments: JSON.stringify(input) } };
			return sse([chunk({ role: "assistant", content: null, tool_calls: [call] }, null), chunk({}, "tool_calls"), `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: Math.floor(t / 1000), model, choices: [], usage })}\n\n`]);
		};

		if (refuseSuffix && short.endsWith(refuseSuffix)) {
			log(503, `refuse-${refuseShape}`);
			const headers: Record<string, string> = refuseShape === "final" ? { "x-should-retry": "false" } : {};
			return Response.json({ error: { message: "overloaded_error: provider returned error 503", type: "overloaded_error", code: 503 } }, { status: 503, headers });
		}
		const spawn = /SPAWN=(\w+):(\w+):(\w+)/.exec(prompt);
		if (spawn && !afterTool && !done.has(pid)) {
			done.add(pid);
			return toolCall("task", taskInput(tools, spawn[1], spawn[2], spawn[3]));
		}
		const msg = /MSG=([\w.-]+):(\w+)/.exec(prompt);
		if (msg && !afterTool && !done.has(pid)) {
			done.add(pid);
			return toolCall("write", { path: `agent://${msg[1]}`, content: `PID:${msg[2]} answer with one word.` });
		}
		return answer(`served by ${short} for ${pid || "nobody"}`);
	},
});
console.log(server.port);
