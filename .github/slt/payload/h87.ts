// h87.ts <tree> <published omp or ""> <commit> <src> <variant green|red|published> <rounds>
// H87 (b18d4a06d081): equal pictures attached to one answer of the `ask` tool share one vision request. Real
// interactive omp in tmux (160x50), its own HOME, a scripted model on 127.0.0.1 (vision-model.ts): the main model `a`
// takes text only, the vision model `v` (modelRoles.vision) takes pictures.
//   ask-same:  the prompt makes `a` call `ask` with one radio question; on the form, `n` opens a note on the
//              highlighted answer, the path of one picture is pasted twice (two bracketed pastes), Enter saves the
//              note, Enter submits. Counted: vision requests, the picture texts `a` gets in the tool result, and the
//              saved pictures and description files under HOME.
//   ask-diff:  the same with two different pictures (control: two requests, two texts).
//   ask-fail:  ask-same with the first vision request refused (HTTP 400).
//   composer-same / composer-diff / composer-fail: the pictures are pasted into the main composer instead, then a
//              prompt is sent; `a` gets the descriptions in the user message. The published release takes pictures
//              there, but not in a form note, so the composer cases are its comparison.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { deflateSync } from "node:zlib";
import { freshHome, ompEnv, Trees, type Variant } from "./lib";

const [tree, published, commit, src, variantArg, roundsArg] = process.argv.slice(2);
if (!tree || !commit || !src || !variantArg) throw new Error("usage: h87.ts <tree> <published> <commit> <src> <variant> <rounds>");
const variant = variantArg as Variant;
const rounds = Number(roundsArg ?? 3);
const RUNS = process.env.RUNS ?? "/tmp/runs";
const dir = path.join(RUNS, `h87-${variant}`);
mkdirSync(dir, { recursive: true });
const trees = new Trees(tree, published ?? "", commit, src.split(/\s+/).filter(Boolean), dir);

// ─── pictures ───────────────────────────────────────────────────────────────
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
	let c = n;
	for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	return c >>> 0;
});
function crc32(buf: Uint8Array): number {
	let c = 0xffffffff;
	for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type: string, data: Buffer): Buffer {
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length);
	const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(body));
	return Buffer.concat([len, body, crc]);
}
/** A 96x96 RGB picture: a gradient over `base`. */
function png(base: [number, number, number]): Buffer {
	const size = 96;
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(size, 0);
	ihdr.writeUInt32BE(size, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 2; // RGB
	const rows: Buffer[] = [];
	for (let y = 0; y < size; y++) {
		const row = Buffer.alloc(1 + size * 3);
		for (let x = 0; x < size; x++) {
			row[1 + 3 * x] = (base[0] + x) & 0xff;
			row[2 + 3 * x] = (base[1] + y) & 0xff;
			row[3 + 3 * x] = base[2];
		}
		rows.push(row);
	}
	return Buffer.concat([
		Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", deflateSync(Buffer.concat(rows))),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}
const PIC_A = png([200, 10, 10]);
const PIC_B = png([10, 10, 200]);

// ─── terminal ───────────────────────────────────────────────────────────────
class Term {
	readonly sock: string;
	constructor(
		readonly scratch: string,
		readonly env: Record<string, string>,
	) {
		this.sock = path.join(scratch, "tmux.sock");
	}
	tmux(...args: string[]): { status: number | null; stdout: string; stderr: string } {
		const r = spawnSync("tmux", ["-S", this.sock, ...args], { encoding: "utf8", env: this.env });
		return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
	}
	start(cwd: string, argv: string[]): void {
		const conf = path.join(this.scratch, "tmux.conf");
		writeFileSync(conf, "set -g history-limit 50000\nset -g default-terminal xterm-256color\nset -g status off\nset -sg escape-time 0\n");
		const r = this.tmux("-f", conf, "new-session", "-d", "-x", "160", "-y", "50", "-c", cwd, ...argv);
		if (r.status !== 0) throw new Error(`tmux: ${r.stderr}`);
	}
	screen(): string {
		return this.tmux("capture-pane", "-p").stdout;
	}
	type(text: string): void {
		this.tmux("send-keys", "-l", text);
	}
	key(name: string): void {
		this.tmux("send-keys", name);
	}
	/** A bracketed paste (tmux adds the markers when the program asked for bracketed paste). */
	paste(text: string): void {
		this.tmux("set-buffer", "-b", "slt", "--", text);
		this.tmux("paste-buffer", "-p", "-d", "-b", "slt");
	}
	async wait(fn: (screen: string) => boolean, ms: number): Promise<boolean> {
		const end = Date.now() + ms;
		while (Date.now() < end) {
			if (fn(this.screen())) return true;
			await Bun.sleep(150);
		}
		return fn(this.screen());
	}
	kill(): void {
		this.tmux("kill-server");
	}
}

// ─── one run ────────────────────────────────────────────────────────────────
interface Case {
	name: string;
	where: "ask" | "composer";
	pictures: "same" | "diff";
	failFirst: boolean;
}
interface LogRow {
	t: number;
	kind: string;
	model?: string;
	pid?: string;
	imageTexts?: string[];
	allText?: string;
	toolNames?: string[];
}
interface PictureText {
	path: string;
	text: string;
}
interface RunResult {
	caseName: string;
	variant: Variant;
	round: number;
	srcSha: string;
	steps: Record<string, boolean>;
	visionRequests: number;
	visionRefused: number;
	finalSeen: boolean;
	pictureTexts: PictureText[];
	described: number;
	distinctTexts: number;
	savedPictures: string[];
	descriptionFiles: Record<string, string>;
	aWithPictures: number;
	askOffered?: boolean;
	error?: string;
	finalText?: string;
}

function walk(d: string, out: string[] = []): string[] {
	if (!existsSync(d)) return out;
	for (const name of readdirSync(d)) {
		const full = path.join(d, name);
		let st;
		try {
			st = statSync(full);
		} catch {
			continue;
		}
		if (st.isDirectory()) {
			if (name !== "node_modules" && !name.startsWith(".image-")) walk(full, out);
		} else out.push(full);
	}
	return out;
}
function readLines(file: string): LogRow[] {
	if (!existsSync(file)) return [];
	const rows: LogRow[] = [];
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line) continue;
		try {
			rows.push(JSON.parse(line) as LogRow);
		} catch {}
	}
	return rows;
}
function killTree(pidFile: string, home: string): void {
	const pid = Number(existsSync(pidFile) ? readFileSync(pidFile, "utf8").trim() : NaN);
	if (Number.isFinite(pid) && pid > 0) {
		try {
			process.kill(pid, "SIGTERM");
		} catch {}
	}
	Bun.sleepSync(3000);
	// Anything still running with this HOME (omp and its children) is stopped.
	for (const name of readdirSync("/proc")) {
		if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
		try {
			if (readFileSync(`/proc/${name}/environ`, "latin1").includes(`HOME=${home}\0`)) process.kill(Number(name), "SIGKILL");
		} catch {}
	}
}

async function one(c: Case, round: number): Promise<RunResult> {
	const { argv, srcSha } = trees.argv(variant);
	const tag = `${c.name}-r${round}`;
	const pid = `${variant.slice(0, 1)}${c.name.replace(/-/g, "")}r${round}`;
	const modelLog = path.join(dir, `model-${tag}.jsonl`);
	writeFileSync(modelLog, "");
	const stub = Bun.spawn([process.execPath, path.join(import.meta.dir, "vision-model.ts")], {
		env: { PATH: "/usr/bin:/bin", MODEL_LOG: modelLog, FAIL_FIRST: c.failFirst ? "1" : "0" },
		stdout: "pipe",
		stderr: "inherit",
	});
	const reader = (stub.stdout as ReadableStream<Uint8Array>).getReader();
	const port = Number(new TextDecoder().decode((await reader.read()).value).trim());
	reader.releaseLock();
	const models = {
		providers: {
			stub: {
				baseUrl: `http://127.0.0.1:${port}`,
				apiKey: "slt-stub-not-a-key",
				api: "anthropic-messages",
				models: [
					{ id: "a", name: "a", input: ["text"], contextWindow: 1000000, maxTokens: 1000, reasoning: false },
					{ id: "v", name: "v", input: ["text", "image"], contextWindow: 1000000, maxTokens: 1000, reasoning: false },
				],
			},
		},
	};
	const config = {
		modelRoles: { default: "stub/a", vision: "stub/v" },
		retry: { enabled: false },
		compaction: { enabled: false },
		startup: { quiet: true, setupWizard: false, showSplash: false, changelogMode: "hidden", checkUpdate: false },
		setupVersion: 99,
		ask: { notify: "off" },
	};
	const h = freshHome(path.join(dir, "run"), JSON.stringify(models), JSON.stringify(config));
	const picA = path.join(h.ws, "pic-a.png");
	const picB = path.join(h.ws, "pic-b.png");
	writeFileSync(picA, PIC_A);
	writeFileSync(picB, PIC_B);
	const second = c.pictures === "same" ? picA : picB;
	const scratch = mkdtempSync("/tmp/slt-h87-");
	const pidFile = path.join(scratch, "omp.pid");
	const env = ompEnv(h, { TERM: "xterm-256color", LANG: "C.UTF-8" });
	const term = new Term(scratch, { PATH: "/usr/bin:/bin", HOME: h.home, TERM: "xterm-256color", LANG: "C.UTF-8" });
	const res: RunResult = {
		caseName: c.name,
		variant,
		round,
		srcSha,
		steps: {},
		visionRequests: 0,
		visionRefused: 0,
		finalSeen: false,
		pictureTexts: [],
		described: 0,
		distinctTexts: 0,
		savedPictures: [],
		descriptionFiles: {},
		aWithPictures: 0,
	};
	const shots: string[] = [];
	const shot = (label: string) => shots.push(`===== ${label} =====\n${term.screen()}`);
	const finalKind = c.where === "ask" ? "after-tool" : "pic-prompt";
	const finalRow = () => readLines(modelLog).find(r => r.kind === finalKind && r.pid === pid);
	try {
		term.start(h.ws, [
			"/usr/bin/env",
			"-i",
			...Object.entries(env).map(([k, v]) => `${k}=${v}`),
			"/bin/sh",
			"-c",
			'echo $$ > "$0"; exec "$@"',
			pidFile,
			...argv,
			"--model",
			"stub/a",
			"--no-lsp",
			"--no-extensions",
			"--no-title",
			"--no-skills",
			"--no-rules",
		]);
		// The composer is drawn: its status line ("π > ...") and its bottom border ("╰─").
		res.steps.drawn = await term.wait(s => s.includes("╰─") && s.split("\n").filter(l => l.trim()).length >= 2, 120_000);
		// Let the first frames settle.
		let last = term.screen();
		for (let i = 0; i < 20; i++) {
			await Bun.sleep(1000);
			const now = term.screen();
			if (now === last) break;
			last = now;
		}
		await Bun.sleep(1500);
		shot("ready");
		// An attached picture shows as a chip "📷 #n" in the composer, or as the marker "[Image #n, WxH]" in a text.
		const marker = (n: number) => (s: string) => s.includes(`[Image #${n}`) || s.includes(`📷 #${n}`);
		if (c.where === "ask") {
			term.type(`PID:${pid} ASKCALL please ask me`);
			res.steps.typed = await term.wait(s => s.includes("ASKCALL"), 15_000);
			term.key("Enter");
			res.steps.form = await term.wait(s => s.includes("Which picture is right"), 60_000);
			shot("form");
			// Without the form the keys below would land in the composer: stop here (UNKNOWN for this run).
			if (!res.steps.form) throw new Error("the ask form did not show");
			await Bun.sleep(800);
			term.type("n");
			await Bun.sleep(1200);
			shot("note opened");
			term.paste(picA);
			res.steps.marker1 = await term.wait(marker(1), 20_000);
			shot("first paste");
			term.paste(second);
			res.steps.marker2 = await term.wait(marker(2), 20_000);
			shot("second paste");
			await Bun.sleep(500);
			term.key("Enter");
			await Bun.sleep(1200);
			shot("note saved");
			term.key("Enter");
		} else {
			term.paste(picA);
			res.steps.marker1 = await term.wait(marker(1), 20_000);
			shot("first paste");
			term.paste(second);
			res.steps.marker2 = await term.wait(marker(2), 20_000);
			shot("second paste");
			term.type(` PID:${pid} PICPROMPT what do these show`);
			res.steps.typed = await term.wait(s => s.includes("PICPROMPT"), 15_000);
			term.key("Enter");
		}
		const deadline = Date.now() + 90_000;
		while (!finalRow() && Date.now() < deadline) await Bun.sleep(300);
		if (!finalRow() && c.where === "ask" && term.screen().includes("Which picture is right")) {
			// The form is still open: one more Enter submits it.
			shot("form still open");
			term.key("Enter");
			res.steps.extraEnter = true;
			const more = Date.now() + 45_000;
			while (!finalRow() && Date.now() < more) await Bun.sleep(300);
		}
		res.steps.final = finalRow() !== undefined;
		await Bun.sleep(3000);
		shot("end");
	} catch (e) {
		res.error = String(e).slice(0, 400);
		shot("error");
	} finally {
		killTree(pidFile, h.home);
		term.kill();
		stub.kill();
		await stub.exited;
	}
	const rows = readLines(modelLog);
	res.visionRequests = rows.filter(r => (r.kind === "vision" || r.kind === "vision-refused") && r.model === "v").length;
	res.visionRefused = rows.filter(r => r.kind === "vision-refused").length;
	res.aWithPictures = rows.filter(r => r.kind === "a-with-pictures").length;
	const ask = rows.find(r => r.kind === "ask-call" || r.kind === "no-ask");
	if (c.where === "ask") res.askOffered = ask?.kind === "ask-call";
	const fin = rows.find(r => r.kind === finalKind && r.pid === pid);
	res.finalSeen = fin !== undefined;
	res.finalText = fin?.allText;
	const joined = (fin?.imageTexts ?? []).join("\n");
	for (const m of joined.matchAll(/<image path="([^"]+)">([\s\S]*?)<\/image>/g)) res.pictureTexts.push({ path: m[1]!, text: m[2]!.trim() });
	res.described = res.pictureTexts.filter(p => /description number \d+/.test(p.text)).length;
	res.distinctTexts = new Set(res.pictureTexts.map(p => p.text)).size;
	for (const file of walk(h.home)) {
		const name = path.basename(file);
		if (/^image-[0-9a-f]+\.(png|jpe?g|webp|gif)$/.test(name)) res.savedPictures.push(path.relative(h.home, file));
		if (/^image-[0-9a-f]+\.[a-z]+\.description\.md$/.test(name)) res.descriptionFiles[path.relative(h.home, file)] = readFileSync(file, "utf8").trim().slice(0, 200);
	}
	writeFileSync(path.join(dir, `screens-${tag}.txt`), shots.join("\n"));
	console.log(
		`${variant} ${c.name} round ${round}: steps ${JSON.stringify(res.steps)}; vision requests ${res.visionRequests} (refused ${res.visionRefused}); ` +
			`texts to the main model ${res.pictureTexts.length} (described ${res.described}, distinct ${res.distinctTexts}): ${JSON.stringify(res.pictureTexts.map(p => p.text.slice(0, 80)))}; ` +
			`saved pictures ${res.savedPictures.length}, description files ${Object.keys(res.descriptionFiles).length} ${JSON.stringify(Object.values(res.descriptionFiles))}` +
			`${res.askOffered === false ? "; ask NOT offered" : ""}${res.aWithPictures ? `; main model got pictures ${res.aWithPictures}` : ""}${res.error ? `; ERROR ${res.error}` : ""}`,
	);
	return res;
}

const CASES: Case[] = [
	{ name: "ask-same", where: "ask", pictures: "same", failFirst: false },
	{ name: "ask-diff", where: "ask", pictures: "diff", failFirst: false },
	{ name: "ask-fail", where: "ask", pictures: "same", failFirst: true },
	{ name: "composer-same", where: "composer", pictures: "same", failFirst: false },
	{ name: "composer-diff", where: "composer", pictures: "diff", failFirst: false },
	{ name: "composer-fail", where: "composer", pictures: "same", failFirst: true },
];
const results: RunResult[] = [];
for (const c of CASES) {
	// The published release takes no pictures in a form note: one ask case shows that, the composer cases compare.
	if (variant === "published" && (c.name === "ask-diff" || c.name === "ask-fail")) continue;
	// The repair's own case gets <rounds> rounds on the trees; every other case one.
	const n = c.name === "ask-same" && variant !== "published" ? rounds : 1;
	for (let round = 1; round <= n; round++) results.push(await one(c, round));
}
if (variant !== "published") trees.set("green");

const summary: string[] = [];
let checks = 0;
let failed = 0;
const check = (ok: boolean, what: string) => {
	checks++;
	if (!ok) failed++;
	summary.push(`${ok ? "ok  " : "FAIL"} ${what}`);
};
const of = (name: string) => results.filter(r => r.caseName === name);
const fmt = (r: RunResult) =>
	`requests ${r.visionRequests}${r.visionRefused ? ` (${r.visionRefused} refused)` : ""}, texts ${r.pictureTexts.length} (described ${r.described}, distinct ${r.distinctTexts}), description files ${Object.keys(r.descriptionFiles).length}${r.finalSeen ? "" : ", UNKNOWN: the main model never got the answer"}`;
summary.push(`${variant} (${variant === "published" ? "published binary" : `source sha256 ${trees.shas[variant]}`})`);
for (const c of CASES) for (const r of of(c.name)) summary.push(`${c.name} round ${r.round}: ${fmt(r)}`);
// Controls: two different pictures give two requests and two different texts (the counter sees requests).
const composerDiff = of("composer-diff");
check(
	composerDiff.length > 0 && composerDiff.every(r => r.finalSeen && r.visionRequests === 2 && r.described === 2 && r.distinctTexts === 2),
	`control composer-diff: two different pictures give 2 requests and 2 different texts (${composerDiff.map(fmt).join("; ")})`,
);
if (variant !== "published") {
	const askDiff = of("ask-diff");
	check(
		askDiff.length > 0 && askDiff.every(r => r.finalSeen && r.visionRequests === 2 && r.described === 2 && r.distinctTexts === 2),
		`control ask-diff: two different pictures give 2 requests and 2 different texts (${askDiff.map(fmt).join("; ")})`,
	);
	const same = of("ask-same");
	const greenLike = (r: RunResult) => r.visionRequests === 1 && r.described === 2 && r.distinctTexts === 1;
	check(same.length === rounds && same.every(r => r.finalSeen), `ask-same: the main model got the answer in every round (${same.filter(r => r.finalSeen).length} of ${same.length})`);
	if (variant === "green") {
		check(same.every(greenLike), `ask-same green: 1 request and 2 equal described texts in every round (${same.filter(greenLike).length} of ${same.length})`);
	} else {
		check(same.every(r => r.finalSeen && !greenLike(r)), `ask-same red: the loss shows in every round (${same.filter(r => r.finalSeen && !greenLike(r)).length} of ${same.length})`);
	}
}
writeFileSync(path.join(dir, "results.json"), JSON.stringify({ variant, shas: trees.shas, results }, null, 1));
summary.push(`${checks - failed} of ${checks} checks pass`);
writeFileSync(path.join(dir, "summary.txt"), `${summary.join("\n")}\n`);
console.log(summary.join("\n"));
process.exit(failed > 0 || checks === 0 ? 1 : 0);
