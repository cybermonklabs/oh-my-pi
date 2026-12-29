// model.ts: a scripted Anthropic Messages server on 127.0.0.1 for the payload lane (INFRA-8609, SmallLossesTester).
// Prints its port. Env: MODEL_LOG (one JSON line per request), SCHEMA_FILE (the output schema the task call carries).
//   A cache warm-up (max_tokens <= 1) is answered at once.
//   A request whose user text holds "SUBTASK" (the subagent's) is logged, then held open: message_start at once, then
//   a ping every 5 s and nothing else, until the client goes away. The driver measures while it is held.
//   The first request of a prompt "PID:<id> TASKCALL" answers with one call of the `task` tool that carries the
//   schema of SCHEMA_FILE as its outputSchema (batch or single form, as the tool's input schema says).
//   Anything else answers "done".
//   SUB_MODE=yield (for the sequence of finished calls): the subagent's request is not held; it answers with one call
//   of `yield` carrying {"data":{"p00000":"x"}} (a valid result for both schemas the driver sends), and the request
//   after that call's result answers "done". Each task call then names its subagent `Probe<request number>`.
import { appendFileSync, readFileSync } from "node:fs";

interface Block {
	type: string;
	text?: string;
}
interface Message {
	role: string;
	content: string | Block[];
}
interface SchemaNode {
	properties?: Record<string, SchemaNode>;
	items?: SchemaNode;
}
interface Tool {
	name: string;
	input_schema?: SchemaNode;
}
/** The fields of a Messages request this stub reads; the client is the program under test. */
interface MessagesRequest {
	model?: string;
	max_tokens?: number;
	stream?: boolean;
	system?: string | Block[];
	messages?: Message[];
	tools?: Tool[];
}

const LOG = process.env.MODEL_LOG ?? "/dev/null";
const SCHEMA: unknown = process.env.SCHEMA_FILE ? JSON.parse(readFileSync(process.env.SCHEMA_FILE, "utf8")) : undefined;
const YIELD_MODE = process.env.SUB_MODE === "yield";
const called = new Set<string>();
let n = 0;

const texts = (m: Message): string[] =>
	typeof m.content === "string" ? [m.content] : m.content.filter(p => p.type === "text").map(p => p.text ?? "");
const enc = new TextEncoder();
const frame = (e: { type: string }) => enc.encode(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
const sse = (events: { type: string }[]) =>
	new Response(new Blob(events.map(frame)), { headers: { "content-type": "text/event-stream" } });

const server = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	idleTimeout: 0,
	async fetch(req) {
		const t = Date.now();
		const no = ++n;
		const encoding = (req.headers.get("content-encoding") ?? "").toLowerCase();
		const raw = new Uint8Array(await req.arrayBuffer());
		let body: MessagesRequest;
		try {
			const plain =
				encoding === "gzip"
					? Bun.gunzipSync(raw)
					: encoding === "zstd"
						? Bun.zstdDecompressSync(raw)
						: encoding === "deflate"
							? Bun.inflateSync(raw)
							: raw;
			body = JSON.parse(new TextDecoder().decode(plain)) as MessagesRequest;
		} catch (e) {
			appendFileSync(LOG, `${JSON.stringify({ t, n: no, status: 400, kind: "unreadable", encoding, error: String(e).slice(0, 200) })}\n`);
			return Response.json({ type: "error", error: { type: "invalid_request_error", message: "unreadable" } }, { status: 400 });
		}
		const msgs = body.messages ?? [];
		const users = msgs.filter(m => m.role === "user");
		const allText = users.flatMap(texts).join("\n");
		const prompt = users.map(m => texts(m).join("\n")).findLast(s => /PID:\w+/.test(s)) ?? "";
		const pid = /PID:(\w+)/.exec(prompt)?.[1] ?? "";
		const last = msgs.at(-1);
		const afterTool = Array.isArray(last?.content) && last.content.some(p => p.type === "tool_result");
		const tools = body.tools ?? [];
		const warm = typeof body.max_tokens === "number" && body.max_tokens <= 1;
		// The subagent's turn (it has tools); a request without tools (a title, a summary) is not held.
		const sub = /SUBTASK/.test(allText) && tools.length > 0;
		const sys = typeof body.system === "string" ? body.system : (body.system ?? []).map(b => b.text ?? "").join("");
		const log = (kind: string, extra: object = {}) =>
			appendFileSync(
				LOG,
				`${JSON.stringify({ t, n: no, kind, model: body.model, warm, sub, pid, afterTool, bodyBytes: raw.byteLength, encoding, sysLen: sys.length, tools: tools.map(x => x.name), ...extra })}\n`,
			);
		const usage = { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
		const start = { type: "message_start", message: { id: `m${no}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } };
		const answer = (text: string) => {
			if (body.stream !== true) return Response.json({ ...start.message, content: [{ type: "text", text }], stop_reason: "end_turn" });
			return sse([
				start,
				{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
				{ type: "content_block_stop", index: 0 },
				{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { ...usage, output_tokens: 3 } },
				{ type: "message_stop" },
			] as { type: string }[]);
		};
		const toolCall = (name: string, input: Record<string, unknown>) =>
			sse([
				start,
				{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${no}`, name, input: {} } },
				{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } },
				{ type: "content_block_stop", index: 0 },
				{ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { ...usage, output_tokens: 5 } },
				{ type: "message_stop" },
			] as { type: string }[]);
		if (warm) {
			log("warm");
			return answer("ok");
		}
		if (sub && YIELD_MODE) {
			if (afterTool) {
				log("sub-done");
				return answer("done");
			}
			if (tools.some(x => x.name === "yield")) {
				log("sub-yield");
				return toolCall("yield", { data: { p00000: "x" } });
			}
			log("sub-noyield");
			return answer("done");
		}
		if (sub) {
			log("sub-held");
			let timer: Timer | undefined;
			return new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(frame(start));
						timer = setInterval(() => {
							try {
								controller.enqueue(frame({ type: "ping" }));
							} catch {
								clearInterval(timer);
							}
						}, 5000);
					},
					cancel() {
						clearInterval(timer);
					},
				}),
				{ headers: { "content-type": "text/event-stream" } },
			);
		}
		if (/TASKCALL/.test(prompt) && !afterTool && !called.has(pid) && SCHEMA !== undefined && tools.some(x => x.name === "task")) {
			called.add(pid);
			const props = tools.find(x => x.name === "task")?.input_schema?.properties ?? {};
			const item: Record<string, unknown> = { name: YIELD_MODE ? `Probe${no}` : "Probe", agent: "task", task: `PID:${pid} SUBTASK: reply with one word.`, solutionSpace: "one word" };
			let input: Record<string, unknown>;
			let form: string;
			if (props.tasks) {
				const itemProps = props.tasks.items?.properties ?? {};
				form = props.outputSchema ? "batch-top" : itemProps.outputSchema ? "batch-item" : "batch-none";
				input = { context: "A memory probe.", tasks: [form === "batch-item" ? { ...item, outputSchema: SCHEMA } : item] };
				if (form === "batch-top") input.outputSchema = SCHEMA;
			} else {
				form = props.outputSchema ? "single" : "single-none";
				input = form === "single" ? { ...item, outputSchema: SCHEMA } : item;
			}
			log("task-call", { form, taskKeys: Object.keys(props) });
			return toolCall("task", input);
		}
		log("answer");
		return answer(`done for ${pid}`);
	},
});
console.log(server.port);
