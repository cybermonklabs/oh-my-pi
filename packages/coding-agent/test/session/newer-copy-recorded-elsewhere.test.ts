/**
 * A session store that machines share holds two copies of one conversation: the older one recorded in the directory
 * omp starts in, the newer one recorded in another. A lookup by session id opens the newer copy
 * (`session-id-newer-copy.test.ts`); here the real program does it in RPC and ACP mode, which refuse a conversation
 * recorded in another directory: the newer copy has to open where the older one would have. omp wrote each stored
 * conversation, so each begins with a title slot.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { readJsonl, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { useAgentDir } from "../helpers/settings-test-state";

const CLI = path.resolve(import.meta.dir, "../../src/cli.ts");
const QUIET = ["--no-title", "--no-lsp", "--no-extensions", "--no-skills", "--no-rules"];

/** One line of the program's output: a frame of RPC mode, or a message of the Agent Client Protocol. */
interface Frame {
	id?: string | number;
	type?: string;
	method?: string;
	data?: Record<string, unknown>;
	result?: Record<string, unknown>;
	error?: unknown;
}

interface Conversation {
	sessionId: string;
	/** The copy recorded in `here`. */
	older: string;
	/** The copy recorded in `elsewhere`, one turn ahead. */
	newer: string;
}

let cleanup = new AsyncDisposableStack();

afterEach(async () => {
	const done = cleanup;
	cleanup = new AsyncDisposableStack();
	await done.disposeAsync();
});

async function createWorld() {
	// The daemon a program started outlives it for seconds and still writes here, so what is left does not fail a test.
	const temp = cleanup.use(TempDir.createSync("@omp-newer-copy-elsewhere-"));
	const root = fs.realpathSync(temp.path());
	const home = path.join(root, "home");
	const agentDir = path.join(home, ".omp", "agent");
	const here = path.join(root, "here");
	const elsewhere = path.join(root, "elsewhere");
	for (const dir of [agentDir, here, elsewhere]) fs.mkdirSync(dir, { recursive: true });
	useAgentDir(cleanup, agentDir);

	/** The body of each request the model got; each fails, which ends the turn. */
	const requests: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			requests.push(await request.text());
			return Response.json({ error: { message: "Loopback provider" } }, { status: 400 });
		},
	});
	cleanup.defer(() => server.stop(true));
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const model = { id: "model", name: "model", reasoning: false, input: ["text"], cost, contextWindow: 131072 };
	const local = {
		baseUrl: `${server.url.origin}/v1`,
		api: "openai-completions",
		auth: "none",
		models: [{ ...model, maxTokens: 1024 }],
	};
	await Bun.write(path.join(agentDir, "models.yml"), JSON.stringify({ providers: { local } }));
	// `task.crossInstance: false`: the mesh is not under test, and an RPC run would join it and start the
	// per-user daemon, which outlives a quit by 3 to 18 s, past the file's end.
	await Bun.write(
		path.join(agentDir, "config.yml"),
		JSON.stringify({
			modelRoles: { default: "local/model" },
			retry: { enabled: false },
			task: { crossInstance: false },
		}),
	);

	const database = `sqlite:${path.join(root, "sessions.db")}`;
	const dsnFile = path.join(root, "dsn");
	await Bun.write(dsnFile, `${database}\n`);
	const client = new SQL(database);
	cleanup.defer(() => client.end());
	const storage = await SqlSessionStorage.create({ client });

	/** Stores a conversation made in `cwd` with one turn, "first life"; returns its id and file. */
	async function storeOne(cwd: string, sessionDir = SessionManager.getDefaultSessionDir(cwd, undefined, storage)) {
		const manager = SessionManager.create(cwd, sessionDir, storage);
		manager.appendMessage({ role: "user", content: "first life", timestamp: Date.now() });
		await manager.ensureOnDisk();
		await manager.flush();
		const file = manager.getSessionFile();
		if (!file) throw new Error("the conversation has no file");
		await manager.close();
		return { sessionId: manager.getSessionId(), file };
	}

	/** Stores a conversation twice: as {@link storeOne} makes it `here`, and `elsewhere` with one more turn, "later life". */
	async function storeTwice(sessionDir?: string): Promise<Conversation> {
		const { sessionId, file: older } = await storeOne(here, sessionDir);
		const text = await storage.readText(older);
		const last = JSON.parse(text.trimEnd().split("\n").at(-1)!);
		const time = Date.parse(last.timestamp) + 60_000;
		const turn = {
			type: "message",
			id: "later",
			parentId: last.id,
			timestamp: new Date(time).toISOString(),
			message: { role: "user", content: "later life", timestamp: time },
		};
		const newer = path.join(SessionManager.getDefaultSessionDir(elsewhere, undefined, storage), path.basename(older));
		const moved = text.replace(`"cwd":${JSON.stringify(here)}`, `"cwd":${JSON.stringify(elsewhere)}`);
		expect(moved).toStartWith('{"type":"title"');
		expect(moved).not.toBe(text);
		await storage.writeText(newer, `${moved}${JSON.stringify(turn)}\n`);
		// The older copy is the one written last: the time of a file does not decide.
		await storage.writeText(older, text);
		await storage.drain();
		return { sessionId, older, newer };
	}

	/** Starts `omp <args>` in `here`; `ask` writes one message and gives its answer. */
	function start(...args: string[]) {
		const proc = Bun.spawn([process.execPath, CLI, ...QUIET, ...args], {
			cwd: here,
			env: {
				PATH: Bun.env.PATH,
				HOME: home,
				USERPROFILE: home,
				TMPDIR: Bun.env.TMPDIR,
				NO_COLOR: "1",
				PI_TEST_RUNTIME: "1",
				PI_CODING_AGENT_DIR: agentDir,
				OMP_SESSION_STORAGE: "sql",
				OMP_SESSION_SQL_DSN_FILE: dsnFile,
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		cleanup.defer(async () => {
			proc.kill();
			await proc.exited;
		});
		const stderr = new Response(proc.stderr).text();
		const frames = readJsonl<Frame>(proc.stdout);
		const waitFor = async (matches: (frame: Frame) => boolean): Promise<Frame> => {
			for (;;) {
				const next = await frames.next();
				if (next.done) throw new Error(`omp ended with ${await proc.exited}: ${await stderr}`);
				if (matches(next.value)) return next.value;
			}
		};
		return {
			waitFor,
			ask: (message: object, matches: (frame: Frame) => boolean) => {
				proc.stdin.write(`${JSON.stringify(message)}\n`);
				return waitFor(matches);
			},
		};
	}

	/** `omp --mode rpc <args>`, ready for commands. */
	async function startRpc(...args: string[]) {
		const omp = start("--mode", "rpc", ...args);
		await omp.waitFor(frame => frame.type === "ready");
		let sent = 0;
		const call = async (type: string, params: object = {}) => {
			const id = `c${sent++}`;
			const answer = await omp.ask({ id, type, ...params }, frame => frame.type === "response" && frame.id === id);
			if (answer.error !== undefined) throw new Error(`${type}: ${answer.error}`);
			return answer.data ?? {};
		};
		const file = async () => (await call("get_state")).sessionFile;
		return {
			call,
			file,
			/** Sends a prompt that is a command, and waits for its end. */
			command: async (message: string) => {
				const id = `c${sent++}`;
				await omp.ask({ id, type: "prompt", message }, frame => frame.type === "prompt_result" && frame.id === id);
			},
			/** The conversation that is open: its file, the directory it runs in, and whether it has the newer copy's turn. */
			opened: async () => ({
				file: await file(),
				cwd: String((await call("bash", { command: "pwd" })).output).trim(),
				later: JSON.stringify(await call("get_messages")).includes("later life"),
			}),
		};
	}

	/** `omp acp`, initialized. */
	async function startAcp() {
		const omp = start("acp");
		let sent = 0;
		const call = (method: string, params: object) => {
			const id = sent++;
			const message = { jsonrpc: "2.0", id, method, params };
			return omp.ask(message, frame => frame.id === id && frame.method === undefined);
		};
		await call("initialize", { protocolVersion: 1, clientCapabilities: {} });
		return call;
	}

	return { root, here, elsewhere, requests, storage, storeOne, storeTwice, startRpc, startAcp };
}

describe("omp --mode rpc --resume, as a launcher without a terminal starts it", () => {
	for (const flags of [[], ["--resume-in-cwd"]]) {
		const launched = flags.length > 0;
		it.each([
			{ by: "the id", names: "sessionId", gone: false, opens: "newer", later: true, stays: launched },
			{ by: "the id, its directory gone", names: "sessionId", gone: true, opens: "newer", later: true, stays: true },
			{ by: "the older file", names: "older", gone: false, opens: "older", later: false, stays: true },
			{ by: "the newer file", names: "newer", gone: false, opens: "newer", later: true, stays: launched },
		] as const)(
			`by $by opens the $opens copy ${flags.join("")}`,
			async ({ names, gone, opens, later, stays }) => {
				const world = await createWorld();
				const stored = await world.storeTwice();
				if (gone) fs.rmSync(world.elsewhere, { recursive: true });
				const rpc = await world.startRpc(`--resume=${stored[names]}`, ...flags);
				expect(await rpc.opened()).toEqual({
					file: stored[opens],
					cwd: stays ? world.here : world.elsewhere,
					later,
				});
			},
			30_000,
		);
	}
});

describe("RPC open_session and switch_session", () => {
	it.each([
		{ command: "open_session", by: "sessionId", gone: false },
		{ command: "open_session", by: "sessionId", gone: true },
		{ command: "open_session", by: "sessionDir", gone: false },
		{ command: "switch_session", by: "sessionId", gone: false },
	])(
		"$command by $by opens the newer copy in the present directory (the other directory gone: $gone)",
		async ({ command, by, gone }) => {
			const world = await createWorld();
			const { sessionId, older, newer } = await world.storeTwice();
			if (gone) fs.rmSync(world.elsewhere, { recursive: true });
			const rpc = await world.startRpc();
			const answer = await rpc.call(
				command,
				by === "sessionId" ? { sessionId } : { sessionDir: path.dirname(older) },
			);
			expect(answer).toMatchObject({ cancelled: false });
			expect(await rpc.opened()).toEqual({ file: newer, cwd: world.here, later: true });
		},
		30_000,
	);

	it("keeps the program's own session directory while such conversations open", async () => {
		const world = await createWorld();
		const sessionDir = path.join(world.root, "own-sessions");
		const first = await world.storeTwice(sessionDir);
		const second = await world.storeTwice(sessionDir);
		const gone = path.join(world.root, "gone");
		fs.mkdirSync(gone);
		const others = [await world.storeOne(world.elsewhere), await world.storeOne(gone)];
		fs.rmSync(gone, { recursive: true });
		const rpc = await world.startRpc("--session-dir", sessionDir);
		// The lookup of the second starts in the program's directory again, not where the first is stored.
		for (const { sessionId, newer } of [first, second]) {
			expect(await rpc.call("open_session", { sessionId })).toMatchObject({ cancelled: false, sessionFile: newer });
		}
		// Then a new session, also one whose id the client chooses, goes to the program's directory.
		for (const chosenId of [undefined, Bun.randomUUIDv7()]) {
			await rpc.call("open_session", { sessionId: second.sessionId });
			// A conversation with no copy recorded in the present directory is still refused, and leaves the open one as it was.
			for (const { sessionId } of others) {
				expect(await rpc.call("switch_session", { sessionId })).toMatchObject({ cancelled: true });
			}
			expect(await rpc.file()).toBe(second.newer);
			await rpc.call("new_session", { sessionId: chosenId });
			expect(path.dirname(String(await rpc.file()))).toBe(sessionDir);
		}
	}, 30_000);
});

describe("a session that runs in another directory than its file records", () => {
	it("stays there when an extension reloads it, and opens the next conversation from there", async () => {
		const world = await createWorld();
		const first = await world.storeTwice();
		const second = await world.storeTwice();
		const extension = path.join(world.root, "extension.ts");
		const reloads = path.join(world.root, "reloads");
		await Bun.write(
			extension,
			`import { appendFileSync } from "node:fs";
			export default pi => pi.registerCommand("again", {
				description: "Reopens the session",
				handler: async (args, ctx) => {
					const reopen = args ? ctx.switchSession(ctx.sessionManager.getSessionFile()) : ctx.reload();
					const outcome = await reopen.then(result => (result?.cancelled ? "cancelled" : "done"), String);
					appendFileSync(${JSON.stringify(reloads)}, outcome + "\\n");
				},
			});`,
		);
		const rpc = await world.startRpc(`--resume=${first.sessionId}`, "--resume-in-cwd", "--extension", extension);
		await rpc.command("/again");
		expect(await rpc.opened()).toEqual({ file: first.newer, cwd: world.here, later: true });
		expect(await rpc.call("open_session", { sessionId: second.sessionId })).toMatchObject({ cancelled: false });
		await rpc.command("/again");
		await rpc.command("/again by its file");
		expect(await rpc.opened()).toEqual({ file: second.newer, cwd: world.here, later: true });
		expect(await Bun.file(reloads).text()).toBe("done\ndone\ndone\n");
		await rpc.call("new_session");
		expect(path.dirname(String(await rpc.file()))).toBe(path.dirname(first.older));
	}, 30_000);

	it("files a new conversation under the absolute path of a relative --session-dir", async () => {
		const world = await createWorld();
		const sessionDir = path.join(world.here, "own-sessions");
		const { sessionId, newer } = await world.storeTwice(sessionDir);
		const rpc = await world.startRpc("--session-dir=own-sessions", `--resume=${sessionId}`, "--resume-in-cwd");
		expect(await rpc.file()).toBe(newer);
		await rpc.call("new_session");
		expect(path.dirname(String(await rpc.file()))).toBe(sessionDir);
	}, 30_000);
});

describe("ACP session/load, session/resume and session/fork", () => {
	it.each(["session/load", "session/resume", "session/fork"])(
		"%s goes on from the newer copy in the directory of the request",
		async method => {
			const { here, requests, storage, storeTwice, startAcp } = await createWorld();
			const { sessionId, older, newer } = await storeTwice();
			const call = await startAcp();
			const answer = await call(method, { sessionId, cwd: here, mcpServers: [] });
			expect(answer.error).toBeUndefined();
			const opened = method === "session/fork" ? answer.result?.sessionId : sessionId;
			await call("session/prompt", { sessionId: opened, prompt: [{ type: "text", text: "next life" }] });
			expect(requests.at(-1)).toContain("later life");
			await storage.refresh();
			if (method !== "session/fork") {
				expect(await storage.readText(newer)).toContain("next life");
				expect(await storage.readText(older)).not.toContain("next life");
			} else {
				// The fork is a conversation of the directory of the request.
				const forks = storage.listAllSync().filter(file => file.endsWith(`_${opened}.jsonl`));
				expect(forks.map(file => path.dirname(file))).toEqual([path.dirname(older)]);
				expect(await storage.readText(forks[0])).toContain(`"cwd":${JSON.stringify(here)}`);
			}
		},
		30_000,
	);
});
