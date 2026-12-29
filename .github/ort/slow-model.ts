// slow-model.ts: a stub of api.anthropic.com for the Claude subscription slow lane (TLS on PORT, default 443).
// Env: CERT, KEY (PEM files), MODEL_LOG (one JSON line per request). Prints its port.
// The prompt is the newest user text that holds "PID:<id>"; "SLOW=5,40,null" scripts it:
//   its first request without the slow header meets the session-limit wall (a 429 that offers the slow lane);
//   then each slow request is refused once for each entry, "slot_busy", stating the entry (s) in
//   anthropic-ratelimit-unified-slow-retry-after ("null": no such header); then a served answer.
// Every other path answers 404. A request with max_tokens <= 1 or no PID is answered at once.
import { appendFileSync } from "node:fs";

const LOG = process.env.MODEL_LOG!;
const slowSeen = new Map<string, number>();
let n = 0;
const nowSec = () => Math.floor(Date.now() / 1000);

type Block = { type: string; text?: string };
const texts = (m: any): string[] =>
	typeof m.content === "string" ? [m.content] : Array.isArray(m.content) ? m.content.filter((p: Block) => p.type === "text").map((p: Block) => p.text ?? "") : [];

function served(model: string, pid: string): Response {
	const usage = { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
	const events = [
		{ type: "message_start", message: { id: `msg_${n}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage } },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `served for ${pid}` } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage },
		{ type: "message_stop" },
	];
	return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

function refused(message: string, headers: Record<string, string>): Response {
	return Response.json({ type: "error", error: { type: "rate_limit_error", message } }, { status: 429, headers: { "request-id": `req_${n}`, ...headers } });
}

const server = Bun.serve({
	port: Number(process.env.PORT ?? 443),
	hostname: "127.0.0.1",
	idleTimeout: 255,
	tls: { cert: Bun.file(process.env.CERT!), key: Bun.file(process.env.KEY!) },
	async fetch(req) {
		const url = new URL(req.url);
		const t = Date.now();
		const no = ++n;
		const slow = req.headers.get("anthropic-usage-limit") === "slow";
		if (req.method !== "POST" || !url.pathname.startsWith("/v1/messages") || url.pathname.includes("count_tokens")) {
			appendFileSync(LOG, `${JSON.stringify({ t, n: no, path: url.pathname, method: req.method, status: 404 })}\n`);
			return new Response("not found", { status: 404 });
		}
		// omp compresses request bodies for api.anthropic.com (packages/ai/src/utils/request-compression.ts: gzip, zstd).
		const encoding = (req.headers.get("content-encoding") ?? "").toLowerCase();
		let body: any;
		try {
			const raw = new Uint8Array(await req.arrayBuffer());
			const plain = encoding === "gzip" ? Bun.gunzipSync(raw) : encoding === "zstd" ? Bun.zstdDecompressSync(raw) : encoding === "deflate" ? Bun.inflateSync(raw) : raw;
			body = JSON.parse(new TextDecoder().decode(plain));
		} catch (e) {
			appendFileSync(LOG, `${JSON.stringify({ t, n: no, path: url.pathname, method: req.method, status: 400, kind: "unreadable body", encoding, error: String(e).slice(0, 200) })}\n`);
			return Response.json({ type: "error", error: { type: "invalid_request_error", message: "stub could not read the body" } }, { status: 400 });
		}
		const users = (body.messages ?? []).filter((m: any) => m.role === "user");
		const prompt = users.map((m: any) => texts(m).join("\n")).findLast((s: string) => /PID:\w+/.test(s)) ?? "";
		const pid = /PID:(\w+)/.exec(prompt)?.[1] ?? "";
		const plan = /SLOW=(\S+)/.exec(prompt)?.[1]?.split(",") ?? [];
		const warm = typeof body.max_tokens === "number" && body.max_tokens <= 1;
		const log = (status: number, kind: string, stated?: number | null) =>
			appendFileSync(LOG, `${JSON.stringify({ t, n: no, path: url.pathname, model: body.model, warm, slow, status, kind, stated, pid, stream: body.stream === true })}\n`);
		if (warm || !pid || plan.length === 0) {
			log(200, warm ? "warm" : "answer");
			return served(body.model, pid);
		}
		if (!slow) {
			log(429, "wall");
			return refused("This request would exceed your account's rate limit.", {
				"anthropic-ratelimit-unified-slow-offer": "treatment",
				"anthropic-ratelimit-unified-reset": String(nowSec() + 3_600),
				"anthropic-ratelimit-unified-representative-claim": "five_hour",
			});
		}
		const k = slowSeen.get(pid) ?? 0;
		slowSeen.set(pid, k + 1);
		if (k < plan.length) {
			const stated = plan[k] === "null" ? null : Number(plan[k]);
			log(429, "slot_busy", stated);
			return refused("Number of requests has exceeded the rate limit.", {
				"anthropic-ratelimit-unified-slow-status": "slot_busy",
				...(stated !== null && { "anthropic-ratelimit-unified-slow-retry-after": String(stated) }),
			});
		}
		log(200, "answer");
		return served(body.model, pid);
	},
});
console.log(server.port);
