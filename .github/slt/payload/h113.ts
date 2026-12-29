// h113.ts <tree> <published omp or ""> <commit> <src> <rounds>
// H113 (b6dd44ae13ca): a share, and the HTML export, wrote a value nested past 10,000 levels with JSON.stringify first.
// Real omp, per case and per variant (green, red, published), interleaved over the rounds on one runner:
//   `omp share <file>` against a share server in this process (share.serverUrl): wall time, then the uploaded blob is
//   decrypted with the key of the printed link and its JSON text is checked (nesting kept whole) and hashed;
//   `omp --export <file> <out.html>`: wall time, then the page's session data is decoded, checked and hashed.
// Cases: deep30k, deep39k, deep45k (two tool results whose details nest that deep, and 2.2 MB of text so the share
// must trim, that is, write the session several times), and wide (300 tool results with ordinary, shallow details and
// the same text): the depth check on a normal session (the way the repair could cost something).
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { freshHome, median, ompEnv, sha256, Trees, type Variant } from "./lib";

const [tree, published, commit, src, roundsArg] = process.argv.slice(2);
if (!tree || !commit || !src) throw new Error("usage: h113.ts <tree> <published> <commit> <src> <rounds>");
const rounds = Number(roundsArg ?? 3);
const RUNS = process.env.RUNS ?? "/tmp/runs";
const dir = path.join(RUNS, "h113");
mkdirSync(dir, { recursive: true });
const trees = new Trees(tree, published ?? "", commit, src.split(/\s+/).filter(Boolean), dir);

// ─── session files ──────────────────────────────────────────────────────────
let seed = 12345;
const rand = () => {
	seed = (seed * 1103515245 + 12345) & 0x7fffffff;
	return seed;
};
const hex = (n: number) => {
	const parts: string[] = [];
	for (let i = 0; i < n; i += 8) parts.push(rand().toString(16).padStart(8, "0"));
	return parts.join("").slice(0, n);
};
const BIG_TEXT = hex(2_200_000);
const chain = (levels: number) => `${'{"a":'.repeat(levels)}{"leaf":"bottom"}${"}".repeat(levels)}`;
const tree3 = (depth: number): string => (depth === 0 ? `"x${rand() % 100}"` : `{"l":${tree3(depth - 1)},"m":${tree3(depth - 1)},"r":${tree3(depth - 1)}}`);

interface Case {
	name: string;
	/** Each tool result's details as JSON text. */
	details: string[];
	/** Occurrences of `{"a":` a complete payload holds. */
	expectA: number;
}
const CASES: Case[] = [
	{ name: "deep30k", details: [chain(30_000), chain(30_000)], expectA: 60_000 },
	{ name: "deep39k", details: [chain(39_000), chain(39_000)], expectA: 78_000 },
	{ name: "deep45k", details: [chain(45_000), chain(45_000)], expectA: 90_000 },
	{ name: "wide", details: Array.from({ length: 300 }, () => tree3(6)), expectA: 0 },
];
const only = (process.env.CASES ?? "").split(/[ ,]+/).filter(Boolean);

function sessionText(c: Case, ws: string): string {
	const ts = "2026-12-29T00:00:00.000Z";
	const ms = Date.parse(ts);
	const usage = '{"input":1,"output":1,"cacheRead":0,"cacheWrite":0,"totalTokens":2,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}}';
	const lines = [
		JSON.stringify({ type: "session", version: 3, id: "0194d000-0000-7000-8000-000000000113", timestamp: ts, cwd: ws }),
		`{"type":"message","id":"u0000001","parentId":null,"timestamp":"${ts}","message":{"role":"user","content":[{"type":"text","text":"inspect the value"}],"timestamp":${ms}}}`,
	];
	let parent = "u0000001";
	c.details.forEach((details, i) => {
		const a = `a${String(i).padStart(7, "0")}`;
		const r = `r${String(i).padStart(7, "0")}`;
		lines.push(
			`{"type":"message","id":"${a}","parentId":"${parent}","timestamp":"${ts}","message":{"role":"assistant","content":[{"type":"toolCall","id":"call-${i}","name":"inspect","arguments":{"n":${i}}}],"api":"anthropic-messages","provider":"stub","model":"a","usage":${usage},"stopReason":"toolUse","timestamp":${ms}}}`,
		);
		const text = i === 0 ? BIG_TEXT : `result ${i}`;
		lines.push(
			`{"type":"message","id":"${r}","parentId":"${a}","timestamp":"${ts}","message":{"role":"toolResult","toolCallId":"call-${i}","toolName":"inspect","content":[{"type":"text","text":"${text}"}],"details":${details},"isError":false,"timestamp":${ms}}}`,
		);
		parent = r;
	});
	lines.push(
		`{"type":"message","id":"z0000001","parentId":"${parent}","timestamp":"${ts}","message":{"role":"assistant","content":[{"type":"text","text":"done"}],"api":"anthropic-messages","provider":"stub","model":"a","usage":${usage},"stopReason":"stop","timestamp":${ms}}}`,
	);
	return `${lines.join("\n")}\n`;
}

// ─── share server ───────────────────────────────────────────────────────────
const blobs = new Map<string, Uint8Array>();
let ids = 0;
const shareServer = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	idleTimeout: 0,
	async fetch(req) {
		if (req.method !== "POST") return new Response("not found", { status: 404 });
		const id = `slt${String(++ids).padStart(9, "0")}`;
		blobs.set(id, new Uint8Array(await req.arrayBuffer()));
		return Response.json({ id });
	},
});
const SHARE_BASE = `http://127.0.0.1:${shareServer.port}/s`;

async function openBlob(sealed: Uint8Array, keyText: string): Promise<string> {
	const key = await crypto.subtle.importKey("raw", Buffer.from(keyText, "base64url"), "AES-GCM", false, ["decrypt"]);
	const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: sealed.subarray(0, 12) }, key, sealed.subarray(12)));
	return new TextDecoder().decode(Bun.gunzipSync(plain));
}

/** What a payload holds: its hash, size, the nesting and leaves it kept, and whether bun's JSON.parse reads it. */
interface PayloadJudgement {
	sha: string;
	bytes: number;
	nestA: number;
	leaves: number;
	truncatedMarks: number;
	parses: boolean;
	complete: boolean;
}
function judgePayload(text: string, c: Case): PayloadJudgement {
	const a = text.split('{"a":').length - 1;
	const leaves = text.split('"leaf":"bottom"').length - 1;
	let parses = false;
	try {
		JSON.parse(text);
		parses = true;
	} catch {}
	return {
		sha: sha256(text),
		bytes: text.length,
		nestA: a,
		leaves,
		truncatedMarks: text.split("[truncated for share]").length - 1,
		parses,
		complete: a === c.expectA && leaves === (c.expectA ? c.details.length : 0) && parses,
	};
}

interface RunResult {
	case: string;
	cmd: "share" | "export";
	variant: Variant;
	round: number;
	srcSha: string;
	exit: number | null;
	seconds: number;
	stdoutTail: string;
	stderrTail: string;
	payload?: PayloadJudgement;
	error?: string;
}

async function runOmp(argv: string[], env: Record<string, string>, cwd: string, timeoutMs: number) {
	const t0 = performance.now();
	const proc = Bun.spawn(argv, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	const exit = await proc.exited;
	clearTimeout(timer);
	return { exit, seconds: (performance.now() - t0) / 1000, stdout, stderr };
}

const results: RunResult[] = [];
const caseDir = path.join(dir, "cases");
mkdirSync(caseDir, { recursive: true });

async function one(c: Case, cmd: "share" | "export", variant: Variant, round: number, file: string): Promise<RunResult> {
	const { argv, srcSha } = trees.argv(variant);
	const h = freshHome(
		path.join(dir, "run"),
		"providers:\n  stub:\n    baseUrl: http://127.0.0.1:9/v1\n    auth: none\n    api: anthropic-messages\n    models:\n      - id: a\n        name: a\n",
		`share:\n  serverUrl: "${SHARE_BASE}"\n  store: blob\n  redactSecrets: false\n`,
	);
	// The session file is written again for every run, at the same path: a program may rewrite what it opens.
	const session = path.join(h.ws, "session.jsonl");
	writeFileSync(session, readFileSync(file));
	const out = path.join(h.ws, "out.html");
	const args = cmd === "share" ? ["share", session] : ["--export", session, out];
	const r = await runOmp([...argv, ...args], ompEnv(h), h.ws, 600_000);
	const res: RunResult = {
		case: c.name,
		cmd,
		variant,
		round,
		srcSha,
		exit: r.exit,
		seconds: Math.round(r.seconds * 100) / 100,
		stdoutTail: r.stdout.slice(-400),
		stderrTail: r.stderr.slice(-800),
	};
	try {
		if (cmd === "share") {
			const url = /Share URL: (\S+)/.exec(r.stdout)?.[1];
			if (!url) throw new Error("no share URL printed");
			const [where, keyText] = url.split("#");
			const id = where!.split("/").pop()!;
			const sealed = blobs.get(id);
			if (!sealed || !keyText) throw new Error(`no blob for ${id}`);
			res.payload = judgePayload(await openBlob(sealed, keyText), c);
			blobs.delete(id);
		} else {
			const html = readFileSync(out, "utf8");
			const m = /<script id="session-data" type="application\/json">([^<]*)<\/script>/.exec(html);
			if (!m) throw new Error("no session-data in the page");
			res.payload = judgePayload(Buffer.from(m[1]!, "base64").toString("utf8"), c);
		}
	} catch (e) {
		res.error = String(e).slice(0, 300);
	}
	console.log(
		`${c.name} ${cmd} ${variant} round ${round}: exit ${res.exit}, ${res.seconds} s${res.payload ? `, payload ${res.payload.sha.slice(0, 12)} ${res.payload.bytes} chars, nest ${res.payload.nestA}, leaves ${res.payload.leaves}, truncated ${res.payload.truncatedMarks}, parses ${res.payload.parses}, complete ${res.payload.complete}` : ""}${res.error ? `, ERROR ${res.error}` : ""}`,
	);
	if (res.error || res.exit !== 0) console.log(`    stderr: ${res.stderrTail.replace(/\s+/g, " ").slice(-500)}`);
	return res;
}

for (const c of CASES) {
	if (only.length && !only.includes(c.name)) continue;
	const file = path.join(caseDir, `${c.name}.jsonl`);
	writeFileSync(file, sessionText(c, path.join(dir, "run", "ws")));
	console.log(`CASE ${c.name}: ${readFileSync(file).byteLength} bytes, ${c.details.length} tool results`);
	// One unmeasured start per variant first: bun's transpiled-source cache, the page cache.
	for (const variant of trees.variants()) await one(c, "export", variant, 0, file);
	for (let round = 1; round <= rounds; round++) {
		for (const cmd of ["share", "export"] as const) {
			for (const variant of trees.variants()) results.push(await one(c, cmd, variant, round, file));
		}
	}
	rmSync(file, { force: true });
}
trees.set("green");
shareServer.stop(true);

// ─── summary and checks ─────────────────────────────────────────────────────
const summary: string[] = [];
let checks = 0;
let failed = 0;
const check = (ok: boolean, what: string) => {
	checks++;
	if (!ok) failed++;
	summary.push(`${ok ? "ok  " : "FAIL"} ${what}`);
};
for (const c of CASES) {
	if (only.length && !only.includes(c.name)) continue;
	for (const cmd of ["share", "export"] as const) {
		const rows = results.filter(r => r.case === c.name && r.cmd === cmd);
		if (rows.length === 0) {
			summary.push(`UNKNOWN ${c.name} ${cmd}: no run`);
			continue;
		}
		const by = (v: Variant) => rows.filter(r => r.variant === v);
		const line = trees
			.variants()
			.map(v => {
				const rs = by(v);
				const ok = rs.filter(r => r.exit === 0 && r.payload?.complete).length;
				return `${v}: ${rs.map(r => r.seconds).join(" / ")} s (median ${median(rs.map(r => r.seconds))?.toFixed(2)}), complete ${ok} of ${rs.length}, payloads ${[...new Set(rs.map(r => r.payload?.sha.slice(0, 12) ?? "none"))].join(",")}`;
			})
			.join("; ");
		summary.push(`${c.name} ${cmd}: ${line}`);
		const g = by("green");
		const rd = by("red");
		check(g.every(r => r.exit === 0 && r.payload?.complete), `${c.name} ${cmd}: green complete in ${g.filter(r => r.payload?.complete).length} of ${g.length}`);
		check(rd.every(r => r.exit === 0 && r.payload?.complete), `${c.name} ${cmd}: red complete in ${rd.filter(r => r.payload?.complete).length} of ${rd.length}`);
		const shas = new Set([...g, ...rd].map(r => r.payload?.sha));
		if (cmd === "export") check(shas.size === 1, `${c.name} ${cmd}: green and red payloads equal (${shas.size} distinct)`);
		else summary.push(`     ${c.name} share: green and red payloads ${shas.size === 1 ? "equal" : `differ (${shas.size} distinct)`}`);
	}
}
summary.push(`${checks - failed} of ${checks} checks pass`);
writeFileSync(path.join(dir, "results.json"), JSON.stringify({ trees: trees.shas, results }, null, 1));
writeFileSync(path.join(dir, "summary.txt"), `${summary.join("\n")}\n`);
console.log(summary.join("\n"));
process.exit(failed > 0 || checks === 0 ? 1 : 0);
