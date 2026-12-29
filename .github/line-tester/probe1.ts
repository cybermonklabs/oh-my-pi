/**
 * probe1.ts <tree> <result file> <build>: a close that a real worker of omp's command line gets while it starts.
 *
 * Starts the workers as omp's supervisors do (`new Worker(cli.ts, { argv: [selector] })`, or a subprocess for the
 * evaluator), posts a close at once or some time into the start, and records what comes back and when. It judges
 * nothing: the reader compares the rows of the builds.
 */
import { once } from "node:events";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { MessageChannel } from "node:worker_threads";

const [tree, out, build] = process.argv.slice(2) as [string, string, string];
const cli = path.join(tree, "packages/coding-agent/src/cli.ts");
const LIMIT_MS = 12_000;
const DELAYS_MS = [0, 0, 0, 50, 200, 500, 1_000, 2_000];

interface Message {
	type: string;
	[key: string]: unknown;
}
interface Host {
	post(message: Message): void;
	end(): void;
}
type Listen = { message(type: string): void; error(text: string): void };

/** A port that was free a moment ago: a connect to it is refused at once. */
async function closedPort(): Promise<number> {
	const server = net.createServer().listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as net.AddressInfo;
	server.close();
	await once(server, "close");
	return port;
}

function worker(selector: string, on: Listen): Worker {
	const w = new Worker(cli, { type: "module", argv: [selector] } as WorkerOptions);
	w.addEventListener("message", event => on.message((event as MessageEvent).data?.type ?? "?"));
	w.addEventListener("error", event => {
		event.preventDefault?.();
		on.error(String((event as ErrorEvent).message || (event as ErrorEvent).error));
	});
	return w;
}

const hosts: Record<string, (on: Listen) => Host> = {
	"browser tab worker": on => {
		const w = worker("__omp_worker_tab", on);
		return { post: m => w.postMessage(m), end: () => w.terminate() };
	},
	"eval worker": on => {
		const w = worker("__omp_worker_js_eval", on);
		const channel = new MessageChannel();
		channel.port1.on("message", m => on.message(m.type));
		w.postMessage({ type: "outbox", port: channel.port2 }, [channel.port2 as unknown as Transferable]);
		return {
			post: m => w.postMessage(m),
			end: () => {
				w.terminate();
				channel.port1.close();
			},
		};
	},
	"eval subprocess": on => {
		const child = Bun.spawn([process.execPath, cli, "__omp_worker_js_eval_process"], {
			stdin: "ignore",
			stdout: "ignore",
			stderr: "pipe",
			serialization: "advanced",
			ipc: (m: Message) => on.message(m.type),
		});
		void new Response(child.stderr).text().then(text => text.trim() && on.error(text.trim()));
		return { post: m => child.send(m), end: () => child.kill("SIGKILL") };
	},
	"computer worker": on => {
		const w = worker("__omp_worker_computer", on);
		return { post: m => w.postMessage(m), end: () => w.terminate() };
	},
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lt1-"));
const snapshot = { cwd: dir, sessionId: "probe", localRoots: {} };
const desktop = {
	cwd: dir, sessionId: "probe", captureMaxWidth: 800, captureMaxHeight: 600, display: "", readOnly: true, takeover: "refuse",
};

async function firstMessage(host: string): Promise<Message> {
	if (host === "browser tab worker") {
		const browserWSEndpoint = `ws://127.0.0.1:${await closedPort()}/devtools/browser/none`;
		return { type: "init", payload: { mode: "headless", browserWSEndpoint, safeDir: dir, uploadDir: path.join(dir, "uploads") } };
	}
	if (host === "computer worker") return { type: "ping", id: "ping-1" };
	return { type: "init", snapshot };
}

function laterMessage(host: string): Message {
	const run = { type: "run", id: "late", runId: "late", name: "late", code: "1", timeoutMs: 1_000, session: { cwd: dir } };
	if (host === "computer worker") return { ...run, session: desktop, escape: { key: "probe", acknowledged: 0 } };
	return host === "browser tab worker" ? run : { type: "init", snapshot };
}

const rows: Record<string, unknown>[] = [];
function add(row: Record<string, unknown>): void {
	rows.push({ build, ...row });
	console.log("ROW", JSON.stringify(rows.at(-1)));
}

async function one(host: string, shape: string, delay: number): Promise<void> {
	const first = await firstMessage(host);
	const types: string[] = [];
	const errors: string[] = [];
	let closedAt: number | undefined;
	let errorAt: number | undefined;
	const start = performance.now();
	let sent = 0;
	const h = hosts[host]!({
		message: type => {
			types.push(type);
			if (type === "closed") closedAt ??= performance.now();
		},
		error: text => {
			errors.push(text.slice(0, 300));
			errorAt ??= performance.now();
		},
	});
	try {
		if (shape !== "close") h.post(first);
		if (delay) await Bun.sleep(delay);
		sent = performance.now();
		h.post({ type: "close" });
		if (shape === "first message, close, one more") h.post(laterMessage(host));
	} catch (error) {
		errors.push(`post: ${error}`);
	}
	// What comes after the answer matters too, so look on for a while.
	while (performance.now() - start < LIMIT_MS) {
		const now = performance.now();
		if (closedAt !== undefined && now - closedAt > 400) break;
		if (errorAt !== undefined && now - errorAt > 2_000) break;
		await Bun.sleep(20);
	}
	h.end();
	add({
		host, sent: shape, "close sent after ms": delay,
		"answered after ms": closedAt === undefined ? null : Math.round(closedAt - sent),
		closed: types.filter(type => type === "closed").length,
		messages: types,
		"after closed": closedAt === undefined ? null : types.slice(types.indexOf("closed") + 1),
		errors,
	});
}

/** The computer tool's own supervisor, closed while its worker starts, as the end of a session closes it. */
async function supervisor(delay: number): Promise<void> {
	const { ComputerSupervisor } = await import(path.join(tree, "packages/coding-agent/src/tools/computer/supervisor.ts"));
	const errors: string[] = [];
	const types: string[] = [];
	const create = () => {
		const w = worker("__omp_worker_computer", { message: type => types.push(type), error: text => errors.push(text) });
		return {
			send: (m: Message) => w.postMessage(m),
			onMessage(handler: (m: unknown) => void) {
				const listener = (event: Event): void => handler((event as MessageEvent).data);
				w.addEventListener("message", listener);
				return () => w.removeEventListener("message", listener);
			},
			onError(handler: (error: Error) => void) {
				const listener = (event: Event): void => handler(new Error((event as ErrorEvent).message));
				w.addEventListener("error", listener);
				return () => w.removeEventListener("error", listener);
			},
			terminate: async () => void w.terminate(),
		};
	};
	// A closing time of 10 s instead of 1.5 s, so that an answer after a slow start is told from none.
	const s = new ComputerSupervisor({ settings: {} }, create, { startMs: 10_000, closeMs: 10_000 }, undefined, { read: () => 0, forget() {} });
	const call = s.run("1", 5_000, desktop).then(
		(result: unknown) => `result ${JSON.stringify(result).slice(0, 200)}`,
		(error: unknown) => `error ${error}`,
	);
	if (delay) await Bun.sleep(delay);
	const start = performance.now();
	await s.close();
	const ms = Math.round(performance.now() - start);
	add({ host: "computer supervisor", sent: "run, then close() of the supervisor", "close sent after ms": delay, "answered after ms": ms,
		closed: types.filter(type => type === "closed").length, messages: types, "the call ended with": await call, errors });
}

for (const host of Object.keys(hosts))
	for (const shape of ["close", "first message, close", "first message, close, one more"]) for (const delay of DELAYS_MS) await one(host, shape, delay);
for (const delay of DELAYS_MS) {
	try {
		await supervisor(delay);
	} catch (error) {
		add({ host: "computer supervisor", "close sent after ms": delay, errors: [`UNKNOWN set-up: ${error}`] });
	}
}

fs.writeFileSync(out, JSON.stringify(rows, null, 1));
console.log(`\n== ${build}`);
for (const host of new Set(rows.map(row => row.host as string))) {
	const mine = rows.filter(row => row.host === host);
	const times = mine.map(row => row["answered after ms"]).filter(ms => typeof ms === "number") as number[];
	const extra = mine.filter(row => ((row["after closed"] as string[] | null) ?? []).length > 0).length;
	const noisy = mine.filter(row => (row.errors as string[]).length > 0).length;
	console.log(
		`${host}: ${mine.length} closes, ${mine.filter(row => (row.closed as number) === 1).length} answered once,`,
		`${mine.filter(row => (row.closed as number) > 1).length} more than once, slowest ${times.length ? Math.max(...times) : "-"} ms,`,
		`${extra} sent more after it, ${noisy} with an error`,
	);
}
fs.rmSync(dir, { recursive: true, force: true });
process.exit(0);
