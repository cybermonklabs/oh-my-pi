import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { LiveSessionControllerOptions } from "@oh-my-pi/pi-coding-agent/live/controller";
import { RpcLiveBridge, type RpcLiveSession } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-live";
import type { RpcLiveFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { readLines, removeWithRetries } from "@oh-my-pi/pi-utils";

class FakeLiveSession implements RpcLiveSession {
	muted = false;
	stopCalls = 0;
	/** What the controller reports once started; `undefined` models a session that ended first. */
	sdpAnswer: string | undefined;
	readonly started = Promise.withResolvers<void>();
	#stopped: Promise<void> | undefined;
	constructor(readonly options: LiveSessionControllerOptions) {}

	start(): Promise<void> {
		this.options.callbacks.onPhase("connecting");
		return this.started.promise;
	}

	toggleMute(): void {
		this.muted = !this.muted;
	}

	stop(): Promise<void> {
		this.stopCalls += 1;
		this.#stopped ??= Promise.resolve().then(() => this.options.callbacks.onTerminal());
		return this.#stopped;
	}
}

function harness(
	levelsIntervalMs = 40,
	settings: Record<string, unknown> = { "live.voice": "sol" },
	startRefusal?: () => string | undefined,
) {
	const frames: RpcLiveFrame[] = [];
	const sessions: FakeLiveSession[] = [];
	const agentSession = { settings: Settings.isolated(settings) } as unknown as AgentSession;
	const bridge = new RpcLiveBridge(
		agentSession,
		frame => frames.push(frame),
		options => {
			const fake = new FakeLiveSession(options);
			sessions.push(fake);
			return fake;
		},
		levelsIntervalMs,
		startRefusal,
	);
	return { bridge, frames, sessions };
}

async function startedBridge(levelsIntervalMs?: number) {
	const h = harness(levelsIntervalMs);
	const starting = h.bridge.start();
	h.sessions[0]!.started.resolve();
	await starting;
	return { ...h, live: h.sessions[0]! };
}

describe("RpcLiveBridge", () => {
	test("start forwards options and callbacks as live frames; end is emitted once", async () => {
		const { bridge, frames, sessions } = harness();
		const starting = bridge.start({ voice: " cove ", instructions: "Hi {{firstName}}" });
		const live = sessions[0]!;
		expect(live.options.voice).toBe("cove");
		expect(live.options.instructions).toBe("Hi {{firstName}}");
		live.started.resolve();
		expect(await starting).toEqual({ voice: "cove" });

		live.options.callbacks.onTranscript(undefined);
		live.options.callbacks.onTranscript({ role: "assistant", turn: 2, text: "Sure", final: false });
		live.options.callbacks.onPhase("speaking");
		live.options.callbacks.onTerminal(new Error("socket closed"));
		live.options.callbacks.onTerminal();
		await bridge.stop();
		expect(frames).toEqual([
			{ type: "live_phase", phase: "connecting" },
			{ type: "live_transcript", role: "assistant", turn: 2, text: "Sure", final: false },
			{ type: "live_phase", phase: "speaking" },
			{ type: "live_end", error: "socket closed" },
		]);
		expect(bridge.active).toBe(false);
	});

	test("a second start fails while connecting, active, or closing; voice defaults to live.voice", async () => {
		const { bridge, sessions } = harness();
		const first = bridge.start();
		await expect(bridge.start()).rejects.toThrow("already active");
		sessions[0]!.started.resolve();
		expect(await first).toEqual({ voice: "sol" });
		expect(sessions[0]!.options.instructions).toBeUndefined();
		await expect(bridge.start()).rejects.toThrow("already active");
		const stopping = bridge.stop();
		await expect(bridge.start()).rejects.toThrow("already active");
		await stopping;
		const again = bridge.start();
		sessions[1]!.started.resolve();
		await again;
		expect(sessions).toHaveLength(2);
	});

	test.each([
		["a failed start", undefined, (live: FakeLiveSession) => live.started.reject(new Error("no auth")), "no auth"],
		[
			"an sdpOffer session that ends before its answer",
			"v=0 offer",
			(live: FakeLiveSession) => live.started.resolve(),
			"stopped before its SDP answer",
		],
	])("%s rejects and releases the slot", async (_name, sdpOffer, settle, error) => {
		const { bridge, frames, sessions } = harness();
		const starting = bridge.start(sdpOffer ? { sdpOffer } : undefined);
		settle(sessions[0]!);
		await expect(starting).rejects.toThrow(error);
		expect(bridge.active).toBe(false);
		expect(frames.at(-1)).toEqual({ type: "live_end" });
	});

	test("mute sets or toggles and fails without a session", async () => {
		const { bridge, live } = await startedBridge();
		expect(bridge.setMuted()).toEqual({ muted: true });
		expect(bridge.setMuted(true)).toEqual({ muted: true });
		expect(bridge.setMuted()).toEqual({ muted: false });
		expect(bridge.setMuted(false)).toEqual({ muted: false });
		expect(live.muted).toBe(false);
		await bridge.stop();
		expect(() => bridge.setMuted(true)).toThrow("No live session is active");
		const idle = harness();
		expect(() => idle.bridge.setMuted()).toThrow("No live session is active");
		await idle.bridge.stop();
		expect(idle.frames).toEqual([]);
	});

	test("a start the host refuses opens no session, and the next one can", async () => {
		let refusal: string | undefined = "End dictation before starting live voice";
		const { bridge, sessions } = harness(40, undefined, () => refusal);
		await expect(bridge.start()).rejects.toThrow("End dictation before starting live voice");
		await expect(bridge.open()).rejects.toThrow("End dictation before starting live voice");
		expect(sessions).toEqual([]);
		expect(bridge.status()).toEqual({ state: "off" });
		refusal = undefined;
		const starting = bridge.start();
		sessions[0]!.started.resolve();
		await starting;
		expect(sessions).toHaveLength(1);
	});

	test("status follows a call from its start to its end, with the service it runs on", async () => {
		const { bridge, sessions } = harness();
		expect(bridge.status()).toEqual({ state: "off" });
		const opening = bridge.open();
		expect(bridge.status()).toMatchObject({ state: "starting", voice: "sol", muted: false });
		sessions[0]!.options.callbacks.onVoiceModel?.("openai/gpt-live-1.1");
		sessions[0]!.started.resolve();
		expect(await opening).toEqual({
			state: "open",
			provider: "stencil",
			voice: "sol",
			since: expect.any(Date),
			muted: false,
		});
		bridge.setMuted(true);
		expect(bridge.status()).toMatchObject({ state: "open", muted: true });
		await bridge.stop();
		expect(bridge.status()).toEqual({ state: "off" });
	});

	test("a stop ends an opening call as off, any other failure as its error", async () => {
		const { bridge, sessions } = harness();
		const stopped = bridge.open();
		const stopping = bridge.stop();
		sessions[0]!.started.reject(new Error("The operation was aborted."));
		await stopping;
		expect(await stopped).toEqual({ state: "off" });
		const failed = bridge.open();
		sessions[1]!.started.reject(new Error("no auth"));
		await expect(failed).rejects.toThrow("no auth");
	});

	test("on OpenAI's API no voice is asked for or reported", async () => {
		const { bridge, sessions } = harness(undefined, { "live.voice": "sol", "live.provider": "openai" });
		const starting = bridge.start({ voice: "cove", sdpOffer: "v=0 offer" });
		const live = sessions[0]!;
		expect(live.options.voice).toBeUndefined();
		live.sdpAnswer = "v=0 answer";
		live.options.callbacks.onVoiceModel?.("gpt-live-1.1");
		live.started.resolve();
		expect(await starting).toEqual({ sdpAnswer: "v=0 answer" });
		expect(bridge.status()).toMatchObject({ state: "open", provider: "openai", voice: undefined });
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	test("levels are throttled: bursts coalesce and the latest value is delivered", async () => {
		vi.useFakeTimers();
		const { bridge, frames, live } = await startedBridge(40);
		const levels = () => frames.filter(frame => frame.type === "live_levels");
		live.options.callbacks.onLevels(0.1, 0);
		live.options.callbacks.onLevels(0.2, 0.1);
		live.options.callbacks.onLevels(0.3, 0.2);
		expect(levels()).toEqual([{ type: "live_levels", input: 0.1, output: 0 }]);
		vi.advanceTimersByTime(39);
		expect(levels()).toHaveLength(1);
		vi.advanceTimersByTime(1);
		expect(levels()).toEqual([
			{ type: "live_levels", input: 0.1, output: 0 },
			{ type: "live_levels", input: 0.3, output: 0.2 },
		]);
		live.options.callbacks.onLevels(0.5, 0.5);
		await bridge.stop();
		// A pending value is flushed before live_end and nothing follows it.
		expect(frames.slice(-2)).toEqual([{ type: "live_levels", input: 0.5, output: 0.5 }, { type: "live_end" }]);
		live.options.callbacks.onLevels(0.9, 0.9);
		vi.advanceTimersByTime(100);
		expect(frames.at(-1)).toEqual({ type: "live_end" });
	});
});

describe("live commands over RPC", () => {
	test("start/mute/stop wire shapes; frames bypass set_event_filter; stdin end stops the session", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-live-"));
		const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "fixtures", "live-rpc-agent.ts")], {
			cwd: dir,
			env: { ...process.env, PI_CODING_AGENT_DIR: dir, PI_NO_TITLE: "1" },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		const stderr = new Response(child.stderr).text();
		const lines = readLines(child.stdout, AbortSignal.timeout(30_000));
		const decoder = new TextDecoder();
		const seen: Record<string, unknown>[] = [];
		const receive = async (): Promise<Record<string, unknown> | undefined> => {
			const line = await lines.next();
			if (line.done) return undefined;
			const frame = JSON.parse(decoder.decode(line.value)) as Record<string, unknown>;
			seen.push(frame);
			return frame;
		};
		let id = 0;
		const command = async (fields: object): Promise<Record<string, unknown>> => {
			const requestId = String(++id);
			child.stdin.write(`${JSON.stringify({ ...fields, id: requestId })}\n`);
			await child.stdin.flush();
			for (;;) {
				const frame = await receive();
				if (!frame) throw new Error(await stderr);
				if (frame.type === "response" && frame.id === requestId) return frame;
			}
		};
		try {
			while ((await receive())?.type !== "ready") {}
			expect(await command({ type: "set_event_filter", events: ["agent_end"] })).toMatchObject({ success: true });
			expect(await command({ type: "live_mute" })).toMatchObject({
				success: false,
				error: "No live session is active",
			});
			expect(await command({ type: "live_stop" })).toEqual({
				id: "3",
				type: "response",
				command: "live_stop",
				success: true,
			});
			expect(await command({ type: "live_connect", sdpOffer: "v=0 offer" })).toEqual({
				id: "4",
				type: "response",
				command: "live_connect",
				success: true,
				// No `live.voice`: the account's selected voice, so no voice is named.
				data: { sdpAnswer: "answer to v=0 offer" },
			});
			expect(await command({ type: "live_stop" })).toMatchObject({ success: true });
			seen.length = 0;
			expect(await command({ type: "live_start", instructions: "Hey {{firstName}}" })).toEqual({
				id: "6",
				type: "response",
				command: "live_start",
				success: true,
				data: {},
			});
			expect(seen.filter(frame => String(frame.type).startsWith("live_"))).toEqual([
				{ type: "live_phase", phase: "connecting" },
				{ type: "live_transcript", role: "user", turn: 1, text: "hello", final: true },
				{ type: "live_phase", phase: "listening" },
			]);
			expect(await command({ type: "live_start" })).toMatchObject({ error: "A live session is already active" });
			// Without an offer, live_connect must fail at the boundary, not fall back to host audio.
			expect(await command({ type: "live_connect" })).toMatchObject({
				error: "live_connect requires a non-empty sdpOffer",
			});
			expect(await command({ type: "live_mute" })).toMatchObject({ success: true, data: { muted: true } });
			expect(await command({ type: "live_mute", muted: false })).toMatchObject({ data: { muted: false } });

			await child.stdin.end();
			while (await receive()) {}
			expect(await child.exited).toBe(0);
			expect(seen.at(-1)).toEqual({ type: "live_end" });
			expect(await Bun.file(path.join(dir, "live-stopped.json")).json()).toEqual({
				instructions: "Hey {{firstName}}",
			});
		} finally {
			child.kill();
			await child.exited;
			await stderr;
			await removeWithRetries(dir);
		}
	}, 60_000);
});

/** Runs `fixtures/live-rpc-agent.ts` with `env` for `drive`, which sends frames and reads what comes back. */
async function withLiveAgent(
	env: Record<string, string>,
	drive: (agent: {
		seen: Record<string, unknown>[];
		send(fields: object): Promise<string>;
		/** The first frame, already seen or still to come, that `matches`. */
		frame(matches: (frame: Record<string, unknown>) => boolean, from?: number): Promise<Record<string, unknown>>;
	}) => Promise<void>,
): Promise<void> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-live-typed-"));
	const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "fixtures", "live-rpc-agent.ts")], {
		cwd: dir,
		env: { ...process.env, PI_CODING_AGENT_DIR: dir, PI_NO_TITLE: "1", ...env },
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	const stderr = new Response(child.stderr).text();
	const lines = readLines(child.stdout, AbortSignal.timeout(50_000));
	const decoder = new TextDecoder();
	const seen: Record<string, unknown>[] = [];
	let id = 0;
	const frame = async (matches: (frame: Record<string, unknown>) => boolean, from = 0) => {
		for (let index = from; ; index++) {
			if (index >= seen.length) {
				const line = await lines.next();
				if (line.done) throw new Error(`RPC agent ended: ${await stderr}`);
				seen.push(JSON.parse(decoder.decode(line.value)));
			}
			if (matches(seen[index]!)) return seen[index]!;
		}
	};
	const send = async (fields: object): Promise<string> => {
		const requestId = String(++id);
		child.stdin.write(`${JSON.stringify({ ...fields, id: requestId })}\n`);
		await child.stdin.flush();
		return requestId;
	};
	try {
		await frame(({ type }) => type === "ready");
		await drive({ seen, send, frame });
	} finally {
		child.kill();
		await child.exited;
		await stderr;
		await removeWithRetries(dir);
	}
}

const SINCE = String.raw`since \d{4}-\d\d-\d\dT\S+Z`;

describe("/live typed into an RPC session", () => {
	/** Each line typed into a running turn, and its one-line answer. */
	const dialogue: [string, RegExp][] = [
		["/live status", /^No live call is open\.$/],
		["/live on", /^Live call open: codex\.$/],
		["/live on", new RegExp(`^A live call is already open \\(${SINCE}\\)\\.$`)],
		["/live", new RegExp(`^Live call open ${SINCE}: codex, microphone on\\.$`)],
		["/live off", /^Live call ended\.$/],
		["/live off", /^No live call is open\.$/],
		["/live louder", /^Usage: \/live \[on\|off\|status\]$/],
	];
	const refusedDuringDictation = "Live call did not start: End dictation before starting live voice";

	test("as a prompt, runs at once during a turn and answers in one line", async () => {
		await withLiveAgent({ OMP_LIVE_TURN_MS: "45000" }, async ({ seen, send, frame }) => {
			await send({ type: "prompt", message: "work for a while" });
			await frame(({ type }) => type === "agent_start");
			const typed = async (message: string): Promise<string> => {
				const from = seen.length;
				const id = await send({ type: "prompt", message, streamingBehavior: "steer" });
				expect(await frame(reply => reply.type === "response" && reply.id === id, from)).toMatchObject({
					success: true,
					data: { agentInvoked: false },
				});
				return String((await frame(({ type }) => type === "command_output", from)).text);
			};
			for (const [line, answer] of dialogue) expect(await typed(line)).toMatch(answer);
			expect(seen).toContainEqual({ type: "live_phase", phase: "listening" });
			expect(seen).toContainEqual({ type: "live_end" });
			await send({ type: "dictation_start", captureId: "c1" });
			expect(await typed("/live on")).toBe(refusedDuringDictation);
			expect(seen.some(({ type }) => type === "agent_end")).toBe(false);
		});
	}, 60_000);

	test("relayed by an extension's sendUserInput, answers the extension the same", async () => {
		await withLiveAgent({ OMP_LIVE_TURN_MS: "45000" }, async ({ seen, send, frame }) => {
			await send({ type: "prompt", message: "work for a while" });
			await frame(({ type }) => type === "agent_start");
			const relayed = async (line: string): Promise<{ handled: string; output: string }> => {
				const from = seen.length;
				await send({ type: "prompt", message: `/bridge ${line}`, streamingBehavior: "steer" });
				const { message } = await frame(({ method }) => method === "notify", from);
				return JSON.parse(String(message));
			};
			for (const [line, answer] of dialogue) {
				expect(await relayed(line)).toEqual({ handled: "command", output: expect.stringMatching(answer) });
			}
			await send({ type: "dictation_start", captureId: "c1" });
			expect(await relayed("/live on")).toEqual({ handled: "command", output: refusedDuringDictation });
			expect(seen.some(({ type }) => type === "agent_end")).toBe(false);
		});
	}, 60_000);

	test("a call that still connects leaves the input queue free; /live off and abort end it", async () => {
		await withLiveAgent({ OMP_LIVE_CONNECT_UNTIL_STOP: "1" }, async ({ seen, send, frame }) => {
			const stopped = "Live call did not start: The live call was stopped while it connected";
			const says = (text: string | RegExp, from: number) =>
				frame(({ type, text: said }) => {
					if (type !== "command_output") return false;
					return typeof text === "string" ? said === text : text.test(String(said));
				}, from);
			await send({ type: "prompt", message: "/live on" });
			await send({ type: "prompt", message: "/live status" });
			await says(new RegExp(`^Live call starting ${SINCE}: codex, microphone on\\.$`), 0);
			await send({ type: "prompt", message: "/live off" });
			await says("Live call ended.", 0);
			await says(stopped, 0);

			const from = seen.length;
			await send({ type: "prompt", message: "/live on" });
			await frame(({ type }) => type === "live_phase", from);
			await send({ type: "abort" });
			await says(stopped, from);
			await send({ type: "prompt", message: "/live status" });
			await says("No live call is open.", from);
		});
	}, 60_000);
});
