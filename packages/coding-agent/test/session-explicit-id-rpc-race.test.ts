/**
 * RPC `new_session` with a caller-chosen id, raced by a CLI launch that claims the same new id first: the RPC host's
 * request is refused as the id check refuses it, rather than opening a session under a random id.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { readSessionHeaderId } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { TempDir } from "@oh-my-pi/pi-utils";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");
const racePreload = path.join(import.meta.dir, "fixtures", "session-id-rpc-race-preload.ts");

/** The environment overrides of an omp process with an isolated home. */
function homeEnv(home: string): Record<string, string> {
	return {
		HOME: home,
		PI_CODING_AGENT_DIR: path.join(home, "agent"),
		XDG_CONFIG_HOME: path.join(home, "config"),
		XDG_DATA_HOME: path.join(home, "data"),
		XDG_STATE_HOME: path.join(home, "state"),
		XDG_CACHE_HOME: path.join(home, "cache"),
		PI_NO_TITLE: "1",
	};
}

/**
 * Resolves once the preload wrote `<signals>/<role>-paused`; rejects when `settled` settles first, as the process went
 * on without pausing.
 */
async function pausedAt(signals: string, role: string, settled: Promise<unknown>): Promise<void> {
	const file = path.join(signals, `${role}-paused`);
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	// Watch before the first look, so a file written in between is still seen.
	const watcher = fs.watch(signals, () => {
		if (fs.existsSync(file)) resolve();
	});
	if (fs.existsSync(file)) resolve();
	const unpaused = (): void => reject(new Error(`the ${role} went on without pausing at its claim`));
	settled.then(unpaused, unpaused);
	try {
		await promise;
	} finally {
		watcher.close();
	}
}

/** The header ids of the session files in `sessionDir`, sorted. */
async function storedSessionIds(sessionDir: string): Promise<(string | undefined)[]> {
	const files = (await fs.promises.readdir(sessionDir)).filter(name => name.endsWith(".jsonl"));
	const ids = await Promise.all(files.map(file => readSessionHeaderId(path.join(sessionDir, file))));
	return ids.sort();
}

/** Local OpenAI-compatible model `fake/fake-model` for processes using `agentDir`. */
async function startModel(agentDir: string): Promise<{ requests: number; [Symbol.dispose](): void }> {
	const state = { requests: 0 };
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			if (url.pathname.endsWith("/models")) {
				return Response.json({ object: "list", data: [{ id: "fake-model", object: "model", owned_by: "fake" }] });
			}
			if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
			const body = (await request.json()) as { stream?: boolean };
			state.requests++;
			const base = { id: "chatcmpl-fake", created: 0, model: "fake-model" };
			const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
			if (body.stream !== true) {
				return Response.json({
					...base,
					object: "chat.completion",
					choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
					usage,
				});
			}
			const chunk = { ...base, object: "chat.completion.chunk" };
			const events = [
				{ ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: "pong" }, finish_reason: null }] },
				{ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
				{ ...chunk, choices: [], usage },
			].map(event => `data: ${JSON.stringify(event)}\n\n`);
			return new Response(`${events.join("")}data: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	await Bun.write(
		path.join(agentDir, "models.yml"),
		[
			"providers:",
			"  fake:",
			`    baseUrl: http://127.0.0.1:${server.port}/v1`,
			"    auth: none",
			"    api: openai-completions",
			"    models:",
			"      - id: fake-model",
			"        name: Fake Model",
			"        reasoning: false",
			"",
		].join("\n"),
	);
	return {
		get requests() {
			return state.requests;
		},
		[Symbol.dispose]: () => server.stop(true),
	};
}

interface RaceResult {
	/** The RPC host's side: the message `new_session` was refused with (undefined when it opened the session). */
	loser: { refusal: string | undefined; modelRequests: number };
	winner: { exitCode: number; stderr: string; modelRequests: number };
	storedSessionIds: (string | undefined)[];
}

/**
 * An RPC `new_session` with the new id `sessionId`, raced by a CLI launch `-p hello --session-id <sessionId>`. The RPC
 * process passes the id check first and pauses before its claim; the launch then starts, finds the id unused, claims
 * it, and pauses before writing; then the RPC process goes on to its claim, and prompts once `new_session` opened its
 * session, as a host does. Each process has its own home and model. Returns how each ended and the ids of the session
 * files left in `sessionDir` once both processes are gone.
 */
async function raceRpcNewSession(sessionDir: string, sessionId: string): Promise<RaceResult> {
	using loserHome = TempDir.createSync("@omp-rpc-session-id-race-loser-");
	using winnerHome = TempDir.createSync("@omp-rpc-session-id-race-winner-");
	using signals = TempDir.createSync("@omp-rpc-session-id-race-signals-");
	using loserModel = await startModel(loserHome.join("agent"));
	using winnerModel = await startModel(winnerHome.join("agent"));
	const raceEnv = (role: "loser" | "winner"): Record<string, string> => ({
		OMP_RACE_ROLE: role,
		OMP_RACE_SESSION_ID: sessionId,
		OMP_RACE_SIGNALS: signals.path(),
	});
	const loser = new RpcClient({
		command: [process.execPath, "--preload", racePreload, cliEntry],
		cwd: sessionDir,
		env: { ...homeEnv(loserHome.path()), ...raceEnv("loser") },
		model: "fake/fake-model",
		sessionDir,
		args: ["--no-extensions"],
	});
	let winnerProc: Pick<Bun.Subprocess, "exitCode" | "kill"> | undefined;
	try {
		await loser.start();
		const opened = loser.newSession({ sessionId }).then(
			() => undefined,
			(err: unknown) => (err instanceof Error ? err.message : String(err)),
		);
		await pausedAt(signals.path(), "loser", opened);
		const winner = Bun.spawn(
			[
				process.execPath,
				"--preload",
				racePreload,
				cliEntry,
				"--no-extensions",
				"--session-dir",
				sessionDir,
				"--model",
				"fake/fake-model",
				"-p",
				"hello",
				"--session-id",
				sessionId,
			],
			{
				cwd: sessionDir,
				env: { ...process.env, ...homeEnv(winnerHome.path()), ...raceEnv("winner") },
				stdin: "ignore",
				stdout: "ignore",
				stderr: "pipe",
			},
		);
		winnerProc = winner;
		const winnerStderr = new Response(winner.stderr).text();
		await pausedAt(signals.path(), "winner", winner.exited);
		await Bun.write(signals.join("loser-go"), "");
		const refusal = await opened;
		if (refusal === undefined) await loser.promptAndWait("hello");
		await Bun.write(signals.join("winner-go"), "");
		const exitCode = await winner.exited;
		await loser.stop();
		return {
			loser: { refusal, modelRequests: loserModel.requests },
			winner: { exitCode, stderr: await winnerStderr, modelRequests: winnerModel.requests },
			storedSessionIds: await storedSessionIds(sessionDir),
		};
	} finally {
		await loser.stop();
		if (winnerProc && winnerProc.exitCode === null) winnerProc.kill();
	}
}

describe("RPC new_session raced by another launch", () => {
	it("refuses an RPC new_session whose new id a CLI launch claimed first, as the id check refuses it", async () => {
		using dir = TempDir.createSync("@omp-rpc-session-id-race-");
		const id = crypto.randomUUID();
		const { loser, winner, storedSessionIds: stored } = await raceRpcNewSession(dir.path(), id);
		expect(winner.exitCode, winner.stderr).toBe(0);
		expect(winner.modelRequests).toBeGreaterThan(0);
		expect({ refusal: loser.refusal, modelRequests: loser.modelRequests, storedSessionIds: stored }).toEqual({
			refusal: expect.stringContaining(`Session id ${id} is already in use.`),
			modelRequests: 0,
			storedSessionIds: [id],
		});
	}, 120_000);
});
