// rl-model.ts: a scripted Anthropic Messages server on 127.0.0.1 for the rate-limit round. Prints its port.
// Each request is logged to MODEL_LOG. The prompt is the newest user text block that holds "PID:<id>"; its
// directives (all optional) script the answers:
//   RL=a:2/3,b:-1/3   per prompt and model: refuse the first n requests (-1: every one) with HTTP 429 stating s s.
//   SEQ=r3,t,m3,a     per prompt, over its successive requests to any model: r<s> 429 stating s; m<s> a text that
//                     stops with a mid-stream rate_limit_error stating s (mt<s>: a thinking block first); t a tool call; a an answer;
//                     x<code>:<s> HTTP <code> (529 overloaded_error, 400 invalid_request_error, else api_error; the
//                     message names the prompt's PID) stating s (none without :<s>).
//                     Then answers.
//   SLOW=ms           an answer to this prompt sends its first event at once and the rest ms later.
//   THINK             an answer to this prompt has a thinking block (with a signature) before its text.
//   COOL=a:14#k       global: from the first request that carries COOL...#k, model a refuses every request for 14 s,
//                     stating the time left (whole seconds, rounded up). Shared by every session and process.
//   SUB=<pid> SUBRL=<plan>  the prompt's first request answers with a call of the `task` tool whose assignment is
//                     "PID:<pid> RL=<plan> ..."; SUBARGS is a JSON object merged into the tool input.
//   HDR=ms            state waits in a `retry-after-ms` header instead of `retry-after`.
//   BG=<s>            the prompt's first request answers with a call of `bash` that runs `sleep <s>` as a background
//                     job (`async: true`); after its result, an answer.
//   SUBPEER=<s>       with SUB: the child's assignment carries PEER=<s>.
//   PEER=<s>          the prompt's first request waits s s, then answers with a call of `write` to agent://Main whose
//                     content is "PID:pm1 a peer message from the child" (a peer message to the main agent); after
//                     its result, an answer.
// A compaction's summary request (its prompt holds "<conversation>") is answered with a text at once, or after the
// SLOW=ms of its "Additional focus:" part; no other directive applies to it. SLOW also delays a non-streamed answer.
// A cache warm-up (max_tokens <= 1) is answered at once and never refused.
import { appendFileSync, writeFileSync } from "node:fs";

const LOG = process.env.MODEL_LOG!;
const TOOLS_DUMP = process.env.TOOLS_DUMP;
const refusedFor = new Map<string, number>();
const seqAt = new Map<string, number>();
const coolUntil = new Map<string, number>();
const coolSeen = new Set<string>();
const subDone = new Set<string>();
const bgDone = new Set<string>();
const peerDone = new Set<string>();
let n = 0;
let dumped = false;

type Block = { type: string; text?: string; content?: unknown };
const texts = (m: any): string[] =>
	typeof m.content === "string" ? [m.content] : Array.isArray(m.content) ? m.content.filter((p: Block) => p.type === "text").map((p: Block) => p.text ?? "") : [];
const toolChoice = (tools: any[]): { name: string; input: Record<string, unknown> } => {
	const names = tools.map(t => t.name);
	if (names.includes("bash")) return { name: "bash", input: { command: "echo tool-ran" } };
	if (names.includes("read")) return { name: "read", input: { path: "note.txt" } };
	return { name: names[0], input: {} };
};
const sse = (events: object[], tail = "") =>
	new Response(events.map((e: any) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("") + tail, { headers: { "content-type": "text/event-stream" } });

const server = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	idleTimeout: 255,
	async fetch(req) {
		const body: any = await req.json();
		const t = Date.now();
		const no = ++n;
		const msgs: any[] = body.messages ?? [];
		const users = msgs.filter(m => m.role === "user");
		const allText = users.flatMap(texts).join("\n");
		const prompt = users.map(m => texts(m).join("\n")).findLast(s => /PID:\w+/.test(s)) ?? "";
		const pid = /PID:(\w+)/.exec(prompt)?.[1] ?? "";
		const hist = [...allText.matchAll(/PID:(\w+)/g)].map(m => m[1]);
		const last = msgs.at(-1);
		const afterTool = Array.isArray(last?.content) && last.content.some((p: Block) => p.type === "tool_result");
		const tools: any[] = body.tools ?? [];
		if (TOOLS_DUMP && !dumped && tools.length) {
			dumped = true;
			writeFileSync(TOOLS_DUMP, JSON.stringify(tools, null, 1));
		}
		const sys = typeof body.system === "string" ? body.system : Array.isArray(body.system) ? body.system.map((b: Block) => b.text ?? "").join("") : "";
		const warm = typeof body.max_tokens === "number" && body.max_tokens <= 1;
		const ms = /\bHDR=ms\b/.test(prompt);
		const log = (status: number, kind: string, stated?: number) =>
			appendFileSync(
				LOG,
				`${JSON.stringify({ t, n: no, model: body.model, warm, status, kind, stated, pid, hist, afterTool, sub: /PID:\w+ RL=\S+ SUBTASK/.test(prompt), sysLen: sys.length, tools: tools.length, stream: body.stream === true })}\n`,
			);
		const refuse = (s: number) => {
			log(429, "refuse", s);
			const headers: Record<string, string> = ms ? { "retry-after-ms": String(Math.round(s * 1000)) } : { "retry-after": String(s) };
			return Response.json({ type: "error", error: { type: "rate_limit_error", message: `stub rate limit on ${body.model}` } }, { status: 429, headers });
		};
		const usage = { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 0 };
		const start = { type: "message_start", message: { id: `m${no}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } };
		const summary = /<conversation>/.test(prompt);
		const slowFrom = summary ? (prompt.split("Additional focus:").at(-1) ?? "") : prompt;
		const slow = summary && !prompt.includes("Additional focus:") ? 0 : Number(/\bSLOW=(\d+)/.exec(slowFrom)?.[1] ?? 0);
		const answer = (text: string): Response | Promise<Response> => {
			log(200, warm ? "warm" : summary ? "summary" : "answer");
			if (body.stream !== true) {
				const plain = () => Response.json({ ...start.message, content: [{ type: "text", text }], stop_reason: "end_turn" });
				return !slow || warm ? plain() : Bun.sleep(slow).then(plain);
			}
			// THINK in the prompt: a thinking block (with its signature) comes before the text.
			const think = !warm && !summary && /\bTHINK\b/.test(prompt);
			const at = think ? 1 : 0;
			const events = [
				start,
				...(think
					? [
							{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
							{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: `thinking about ${pid}` } },
							{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: `sig-${pid}-${no}` } },
							{ type: "content_block_stop", index: 0 },
						]
					: []),
				{ type: "content_block_start", index: at, content_block: { type: "text", text: "" } },
				{ type: "content_block_delta", index: at, delta: { type: "text_delta", text } },
				{ type: "content_block_stop", index: at },
				{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { ...usage, output_tokens: 3 } },
				{ type: "message_stop" },
			];
			if (!slow || warm) return sse(events);
			const enc = new TextEncoder();
			const frame = (e: any) => enc.encode(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
			return new Response(
				new ReadableStream({
					async start(controller) {
						controller.enqueue(frame(events[0]));
						await Bun.sleep(slow);
						try {
							for (const e of events.slice(1)) controller.enqueue(frame(e));
							controller.close();
						} catch {}
					},
				}),
				{ headers: { "content-type": "text/event-stream" } },
			);
		};
		const toolCall = (name: string, input: Record<string, unknown>) => {
			log(200, `tool:${name}`);
			return sse([
				start,
				{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${no}`, name, input: {} } },
				{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } },
				{ type: "content_block_stop", index: 0 },
				{ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { ...usage, output_tokens: 5 } },
				{ type: "message_stop" },
			]);
		};
		if (warm) return answer("ok");
		if (summary) return answer(`summary of the conversation for ${pid}`);

		const cool = /COOL=(\w+):([\d.]+)#(\w+)/.exec(prompt);
		if (cool && !coolSeen.has(cool[3])) {
			coolSeen.add(cool[3]);
			coolUntil.set(cool[1], t + Number(cool[2]) * 1000);
		}
		const until = coolUntil.get(body.model) ?? 0;
		if (until > t) return refuse(Math.ceil((until - t) / 1000));

		const seq = /SEQ=(\S+)/.exec(prompt)?.[1]?.split(",");
		if (seq) {
			const at = seqAt.get(pid) ?? 0;
			if (at < seq.length) {
				seqAt.set(pid, at + 1);
				const step = seq[at];
				if (step.startsWith("r")) return refuse(Number(step.slice(1)));
				if (step.startsWith("x")) {
					const [code, s] = step.slice(1).split(":").map(Number);
					log(code, "server-error", s);
					const type = code === 529 ? "overloaded_error" : code === 400 ? "invalid_request_error" : "api_error";
					return Response.json(
						{ type: "error", error: { type, message: `stub ${type} on ${body.model} for ${pid}` } },
						{ status: code, headers: Number.isFinite(s) ? { "retry-after": String(s) } : {} },
					);
				}
				if (step.startsWith("m")) {
					// mt<s>: the partial answer starts with a thinking block (with its signature), then the text.
					const thinking = step.startsWith("mt");
					const s = Number(step.slice(thinking ? 2 : 1));
					log(200, thinking ? "mid-refuse-thinking" : "mid-refuse", s);
					const textAt = thinking ? 1 : 0;
					return sse(
						[
							start,
							...(thinking
								? [
										{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
										{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: `thinking about ${pid} before the refusal` } },
										{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: `sig-${pid}-${no}` } },
										{ type: "content_block_stop", index: 0 },
									]
								: []),
							{ type: "content_block_start", index: textAt, content_block: { type: "text", text: "" } },
							{ type: "content_block_delta", index: textAt, delta: { type: "text_delta", text: "partial answer before the refusal" } },
						],
						`event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: `Rate limited. Please retry after ${s} seconds.` } })}\n\n`,
					);
				}
				if (step === "t") {
					const c = toolChoice(tools);
					return toolCall(c.name, c.input);
				}
				return answer(`served by ${body.model} for ${pid}`);
			}
		}

		const plan = /(?<!SUB)RL=(\S+)/.exec(prompt)?.[1];
		if (plan) {
			for (const part of plan.split(",")) {
				const [m, rest] = part.split(":");
				if (m !== body.model) continue;
				const [count, s] = rest.split("/").map(Number);
				const key = `${pid}|${m}`;
				const done = refusedFor.get(key) ?? 0;
				if (count === -1 || done < count) {
					refusedFor.set(key, done + 1);
					return refuse(s);
				}
			}
		}

		const sub = /SUB=(\w+)/.exec(prompt);
		if (sub && !afterTool && !subDone.has(pid)) {
			subDone.add(pid);
			const subPlan = /SUBRL=(\S+)/.exec(prompt)?.[1] ?? "a:0/1";
			const extra = /SUBARGS=(\{\S*\})/.exec(prompt)?.[1];
			return toolCall("task", {
				context: "A test of rate limits.",
				tasks: [{ name: "RlSub", agent: "task", task: `PID:${sub[1]} RL=${subPlan} SUBTASK: answer with one word.${/\bSUBPEER=(\d+)/.test(prompt) ? ` PEER=${/\bSUBPEER=(\d+)/.exec(prompt)![1]}` : ""}`, solutionSpace: "one word" }],
				...(extra ? JSON.parse(extra) : {}),
			});
		}
		const bg = /\bBG=(\d+)/.exec(prompt);
		if (bg && !afterTool && !bgDone.has(pid)) {
			bgDone.add(pid);
			return toolCall("bash", { command: `sleep ${bg[1]}; echo bg-done-${pid}`, async: true });
		}
		const peer = /\bPEER=(\d+)/.exec(prompt);
		if (peer && !/SUBPEER=/.test(prompt) && !afterTool && !peerDone.has(pid)) {
			peerDone.add(pid);
			await Bun.sleep(Number(peer[1]) * 1000);
			return toolCall("write", { path: "agent://Main", content: "PID:pm1 a peer message from the child" });
		}
		return answer(`served by ${body.model} for ${pid}`);
	},
});
console.log(server.port);
