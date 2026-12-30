import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { QueuedDeliveryHold } from "@oh-my-pi/pi-agent-core";
import { RpcDirectPasses } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import type { RpcCommand } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

type AbortType = "abort" | "abort_and_prompt" | "abort_and_restore_queue";
const STOPPING_ABORTS: AbortType[] = ["abort", "abort_and_prompt", "abort_and_restore_queue"];
const abortFrame = (type: AbortType): RpcCommand =>
	(type === "abort_and_prompt" ? { type, message: "next" } : { type }) as RpcCommand;

/**
 * A {@link RpcDirectPasses} whose holds are counted: `held()` is the number up now, `taken()` every one ever taken,
 * and `calls()` every `release()` call with the id of the hold it landed on, whether or not that hold had already
 * ended — a second call must be visible, not swallowed by the hold's own idempotence. `onRelease` runs inside a
 * release, for the re-entrant case.
 */
function passes(options: { onRelease?: (id: number, directPasses: RpcDirectPasses) => void } = {}): {
	directPasses: RpcDirectPasses;
	held: () => number;
	taken: () => number;
	calls: () => number[];
} {
	let held = 0;
	let taken = 0;
	const calls: number[] = [];
	const directPasses = new RpcDirectPasses(() => {
		const id = ++taken;
		held++;
		let ended = false;
		const hold: QueuedDeliveryHold = {
			stage: () => {},
			completeStaging: () => {},
			stagedPending: 0,
			release: () => {
				calls.push(id);
				if (!ended) {
					ended = true;
					held--;
				}
				options.onRelease?.(id, directPasses);
			},
			get ended() {
				return ended;
			},
			whenEnded: Promise.resolve(),
		};
		return hold;
	});
	return { directPasses, held: () => held, taken: () => taken, calls: () => calls };
}

describe("RpcDirectPasses", () => {
	for (const maintenance of ["compact", "handoff"] as const) {
		test.each(STOPPING_ABORTS)(`%s read while a direct ${maintenance} runs stops it at once`, type => {
			const { directPasses } = passes();
			const pass = { type: maintenance } as RpcCommand;
			directPasses.accept(pass, true);
			const signal = directPasses.begin(pass);
			expect(signal.aborted).toBe(false);

			directPasses.accept(abortFrame(type), true);
			expect({ aborted: signal.aborted, reason: signal.reason }).toEqual({
				aborted: true,
				reason: USER_INTERRUPT_LABEL,
			});
		});

		test.each(STOPPING_ABORTS)(
			`%s read while a direct ${maintenance} still waits stops it before it starts`,
			type => {
				const { directPasses } = passes();
				const pass = { type: maintenance } as RpcCommand;
				directPasses.accept(pass, true);
				directPasses.accept({ type: "get_state" } as RpcCommand, true);
				directPasses.accept(abortFrame(type), true);
				expect(directPasses.begin(pass).aborted).toBe(true);
			},
		);

		test(`a direct ${maintenance} and an abort both read while startup runs: the pass is not stopped`, () => {
			const { directPasses } = passes();
			const pass = { type: maintenance } as RpcCommand;
			directPasses.accept(pass, false);
			directPasses.accept({ type: "abort" } as RpcCommand, false);
			expect(directPasses.begin(pass).aborted).toBe(false);
		});

		test(`abort_and_restore_queue stops a direct ${maintenance} and holds delivery until its own frame runs`, () => {
			const { directPasses, held, taken } = passes();
			const running = { type: maintenance } as RpcCommand;
			const waiting = { type: maintenance } as RpcCommand;
			const restore = { type: "abort_and_restore_queue" } as RpcCommand;
			directPasses.accept(running, true);
			directPasses.accept(waiting, true);
			const signal = directPasses.begin(running);
			let heldAtStop: number | undefined;
			signal.addEventListener("abort", () => {
				// The hold is up before the pass learns it is stopping: its cleanup cannot send the input first.
				heldAtStop = held();
			});
			directPasses.accept(restore, true);
			expect({ aborted: signal.aborted, heldAtStop, held: held() }).toEqual({
				aborted: true,
				heldAtStop: 1,
				held: 1,
			});
			directPasses.end(signal);
			// The pass behind it is stopped by the same frame, and takes no second hold.
			expect({ waiting: directPasses.begin(waiting).aborted, taken: taken() }).toEqual({
				waiting: true,
				taken: 1,
			});
			directPasses.releaseFor(restore);
			directPasses.releaseFor(restore);
			expect({ held: held(), taken: taken() }).toEqual({ held: 0, taken: 1 });
		});
	}

	test("one abort stops the running pass and the pass waiting behind it", () => {
		const { directPasses } = passes();
		const compact = { type: "compact" } as RpcCommand;
		const handoff = { type: "handoff" } as RpcCommand;
		directPasses.accept(compact, true);
		directPasses.accept(handoff, true);
		const compactSignal = directPasses.begin(compact);
		directPasses.accept({ type: "abort" } as RpcCommand, true);
		directPasses.end(compactSignal);
		expect({ compact: compactSignal.aborted, handoff: directPasses.begin(handoff).aborted }).toEqual({
			compact: true,
			handoff: true,
		});
	});

	test("a pass read after the abort is not stopped by it", () => {
		const { directPasses, taken } = passes();
		directPasses.accept({ type: "abort" } as RpcCommand, true);
		const pass = { type: "compact" } as RpcCommand;
		directPasses.accept(pass, true);
		expect({ aborted: directPasses.begin(pass).aborted, taken: taken() }).toEqual({ aborted: false, taken: 0 });
	});

	test("abort_and_restore_queue with no pass running holds nothing", () => {
		const { directPasses, held, taken } = passes();
		const restore = { type: "abort_and_restore_queue" } as RpcCommand;
		directPasses.accept(restore, true);
		directPasses.releaseFor(restore);
		expect({ held: held(), taken: taken() }).toEqual({ held: 0, taken: 0 });
	});

	test("a restore read while startup runs holds nothing and stops nothing", () => {
		const { directPasses, taken } = passes();
		const pass = { type: "compact" } as RpcCommand;
		directPasses.accept(pass, false);
		directPasses.accept({ type: "abort_and_restore_queue" } as RpcCommand, false);
		expect({ aborted: directPasses.begin(pass).aborted, taken: taken() }).toEqual({ aborted: false, taken: 0 });
	});

	test("an abort_and_restore_queue read after an abort already stopped the pass still holds delivery", () => {
		const { directPasses, held } = passes();
		const pass = { type: "compact" } as RpcCommand;
		const restore = { type: "abort_and_restore_queue" } as RpcCommand;
		directPasses.accept(pass, true);
		const signal = directPasses.begin(pass);
		directPasses.accept({ type: "abort" } as RpcCommand, true);
		expect({ aborted: signal.aborted, held: held() }).toEqual({ aborted: true, held: 0 });

		// The pass is stopping, but its cleanup has not run yet: the queue must be held before the restore frame.
		directPasses.accept(restore, true);
		expect(held()).toBe(1);
		directPasses.releaseFor(restore);
		expect(held()).toBe(0);
	});

	test("a release that re-enters releaseFor during the sweep still ends each hold once", () => {
		const pass = { type: "compact" } as RpcCommand;
		const restore = { type: "abort_and_restore_queue" } as RpcCommand;
		let reentered = false;
		// The frame's own release lands inside the sweep's release of the same hold, as a synchronous listener on
		// the queue change would make it: the sweep must have taken the hold out of its set before it ends it.
		const { directPasses, held, calls } = passes({
			onRelease: (_id, instance) => {
				if (reentered) return;
				reentered = true;
				instance.releaseFor(restore);
			},
		});
		directPasses.accept(pass, true);
		directPasses.begin(pass);
		directPasses.accept(restore, true);
		expect(held()).toBe(1);

		directPasses.releaseHolds();

		expect({ reentered, calls: calls(), held: held() }).toEqual({ reentered: true, calls: [1], held: 0 });
	});

	test("a pass that begins after the sweep takes no hold", () => {
		const { directPasses, held, taken } = passes();
		const pass = { type: "compact" } as RpcCommand;
		const restore = { type: "abort_and_restore_queue" } as RpcCommand;
		// The pass is queued behind a held frame, so nothing is running when the restore is read: no hold yet.
		directPasses.accept(pass, true);
		directPasses.accept(restore, true);
		expect(taken()).toBe(0);

		// The client is gone and the sweep has run; the pass only now reaches its turn.
		directPasses.releaseHolds();
		const signal = directPasses.begin(pass);

		// It is stopped, and it takes no hold: nothing would be left to end one.
		expect({ aborted: signal.aborted, taken: taken(), held: held() }).toEqual({
			aborted: true,
			taken: 0,
			held: 0,
		});
	});

	test("releaseHolds ends a hold whose frame will never run", () => {
		const { directPasses, held } = passes();
		const pass = { type: "compact" } as RpcCommand;
		const restore = { type: "abort_and_restore_queue" } as RpcCommand;
		directPasses.accept(pass, true);
		directPasses.begin(pass);
		directPasses.accept(restore, true);
		expect(held()).toBe(1);

		// The client is gone before the restore frame runs: the session must not keep its queue held.
		directPasses.releaseHolds();
		expect(held()).toBe(0);
	});
});

// A real RPC process around a real session (see the fixture): direct passes wait on a history read that never ends.
const FIXTURE = path.join(import.meta.dir, "fixtures", "maintenance-abort-rpc-agent.ts");

type FixtureEvent = {
	command?: string;
	started?: boolean;
	signal?: boolean;
	stopped?: string;
	read?: boolean;
	model?: string;
	sessionCall?: string;
	apply?: boolean;
	appended?: boolean;
	startupHeld?: boolean;
	inputHeld?: boolean;
	inputEnded?: boolean;
	setModelHeld?: boolean;
	call?: number;
	turnAfterSetModel?: string;
	hold?: string;
	id?: number;
	alreadyEnded?: boolean;
	runRpcModeFailed?: string;
	agentHeld?: boolean;
	agentHeldAfterFrames?: boolean;
	agentHeldAfterDispose?: boolean;
};
type Frame = { type?: string; id?: string; command?: string; success?: boolean; error?: string; data?: unknown };

async function readEvents(directory: string): Promise<FixtureEvent[]> {
	const file = Bun.file(path.join(directory, "events.jsonl"));
	if (!(await file.exists())) return [];
	return (await file.text())
		.trim()
		.split("\n")
		.filter(Boolean)
		.map(line => JSON.parse(line) as FixtureEvent);
}

async function waitForEvents(directory: string, done: (events: FixtureEvent[]) => boolean): Promise<FixtureEvent[]> {
	// Bounded in wall-clock time, generously: the child's startup alone can take seconds on a loaded machine.
	for (let attempt = 0; attempt < 2400; attempt++) {
		const events = await readEvents(directory);
		if (done(events)) return events;
		await Bun.sleep(25);
	}
	return readEvents(directory);
}

/**
 * Every queued-delivery hold the fixture saw, in the order they were taken, with how many times each was released
 * and which release calls landed on a hold that had already ended.
 */
function holdLedger(events: FixtureEvent[]): { taken: number[]; releases: number[]; onEndedHold: number[] } {
	const taken = events.filter(event => event.hold === "taken").map(event => event.id ?? -1);
	const released = events.filter(event => event.hold === "released");
	return {
		taken,
		releases: taken.map(id => released.filter(event => event.id === id).length),
		onEndedHold: released.filter(event => event.alreadyEnded).map(event => event.id ?? -1),
	};
}

/** The fixture as a child process: frames in, response frames out in wire order. */
function startFixture(directory: string, env: Record<string, string> = {}) {
	const child = Bun.spawn([process.execPath, FIXTURE], {
		cwd: directory,
		env: { ...Bun.env, PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1", ...env },
		stdin: "pipe",
		stdout: "pipe",
		stderr: "ignore",
	});
	const responses: Frame[] = [];
	const reading = (async () => {
		const decoder = new TextDecoder();
		let buffered = "";
		for await (const chunk of child.stdout) {
			buffered += decoder.decode(chunk, { stream: true });
			let newline = buffered.indexOf("\n");
			while (newline !== -1) {
				const line = buffered.slice(0, newline);
				buffered = buffered.slice(newline + 1);
				newline = buffered.indexOf("\n");
				try {
					const frame = JSON.parse(line) as Frame;
					if (frame.type === "response") responses.push(frame);
				} catch {}
			}
		}
	})();
	return {
		child,
		responses,
		send: (frame: Record<string, unknown>) => {
			child.stdin.write(`${JSON.stringify(frame)}\n`);
			child.stdin.flush();
		},
		/** Waits, bounded in wall-clock time, for a response to each id. */
		answered: async (ids: readonly string[]) => {
			for (let attempt = 0; attempt < 2400; attempt++) {
				if (ids.every(id => responses.some(response => response.id === id))) break;
				await Bun.sleep(25);
			}
			return responses.filter(response => ids.includes(response.id ?? ""));
		},
		stop: async () => {
			child.kill();
			await child.exited;
			await reading.catch(() => {});
		},
	};
}

describe("RPC abort and a direct compact or handoff, on the wire", () => {
	let directory: string;

	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-maintenance-abort-"));
	});

	afterEach(async () => {
		await removeWithRetries(directory);
	});

	test.each(["compact", "handoff"] as const)(
		"an abort behind a running %s and a get_state stops the pass; every answer keeps its order",
		async maintenance => {
			const rpc = startFixture(directory);
			try {
				rpc.send({ id: "pass", type: maintenance });
				// The pass reached its read, so startup is over and the abort below is read after it.
				expect((await waitForEvents(directory, events => events.some(event => event.read))).some(e => e.read)).toBe(
					true,
				);
				rpc.send({ id: "state", type: "get_state" });
				rpc.send({ id: "abort", type: "abort" });
				const answers = await rpc.answered(["pass", "state", "abort"]);

				expect(answers.map(answer => [answer.id, answer.success, answer.error])).toEqual([
					["pass", false, maintenance === "compact" ? "Compaction cancelled" : "Handoff cancelled"],
					["state", true, undefined],
					["abort", true, undefined],
				]);
			} finally {
				await rpc.stop();
			}
		},
		150_000,
	);

	test("an abort behind a running compact and a waiting compact stops both; the waiting one never touches the session", async () => {
		const rpc = startFixture(directory);
		try {
			rpc.send({ id: "running", type: "compact" });
			expect((await waitForEvents(directory, events => events.some(event => event.read))).some(e => e.read)).toBe(
				true,
			);
			rpc.send({ id: "waiting", type: "compact" });
			rpc.send({ id: "abort", type: "abort" });
			const answers = await rpc.answered(["running", "waiting", "abort"]);

			expect(answers.map(answer => [answer.id, answer.success, answer.error])).toEqual([
				["running", false, "Compaction cancelled"],
				["waiting", false, "Compaction cancelled"],
				["abort", true, undefined],
			]);
			// Only the running pass called the session.
			expect((await readEvents(directory)).filter(event => event.sessionCall)).toEqual([{ sessionCall: "compact" }]);
		} finally {
			await rpc.stop();
		}
	}, 150_000);

	// Each case puts a turn between the restore frame and the pass it stops: a held `set_model` ahead of the restore
	// runs an ordinary turn when it is let go, so the queued input has a taker before the restore takes it back. Only
	// the hold keeps that turn from sending it, with stdin open and after the client closed it.
	test.each([
		["compact", "open"],
		["compact", "closed"],
		["handoff", "open"],
		["handoff", "closed"],
	] as const)(
		"abort_and_restore_queue behind a running %s keeps the queued input from the turn ahead of it (stdin %s)",
		async (maintenance, stdin) => {
			const rpc = startFixture(directory, { FIXTURE_HOLD_SET_MODEL: "1", FIXTURE_TURN_AFTER_SET_MODEL: "1" });
			try {
				rpc.send({ id: "pass", type: maintenance });
				// The fixture queues "queued while the pass runs" as it enters the read the pass waits on.
				expect((await waitForEvents(directory, events => events.some(event => event.read))).some(e => e.read)).toBe(
					true,
				);
				// Queued behind the running pass, so it starts only once the restore stops that pass, and it is then
				// held: its turn runs between the pass and the restore frame behind it.
				rpc.send({ id: "model", type: "set_model", provider: "anthropic", modelId: "claude-sonnet-4-5" });
				rpc.send({ id: "restore", type: "abort_and_restore_queue" });
				if (stdin === "closed") {
					rpc.child.stdin.end();
					expect(
						(await waitForEvents(directory, events => events.some(event => event.inputEnded))).some(
							event => event.inputEnded,
						),
					).toBe(true);
				}
				expect(
					(await waitForEvents(directory, events => events.some(event => event.setModelHeld))).some(
						event => event.setModelHeld,
					),
				).toBe(true);
				await Bun.write(path.join(directory, "release"), "");
				const answers = await rpc.answered(["pass", "model", "restore"]);
				const restore = answers.find(answer => answer.id === "restore");
				const events = await readEvents(directory);
				const requests = events.flatMap(event => (typeof event.model === "string" ? [event.model] : []));

				expect(answers.map(answer => [answer.id, answer.success, answer.error])).toEqual([
					["pass", false, CANCELLED[maintenance]],
					["model", true, undefined],
					["restore", true, undefined],
				]);
				// The turn between them ran and sent its own message, and only its own.
				expect({
					turn: events.filter(event => event.turnAfterSetModel === "end").length,
					sentQueued: requests.filter(request => request.includes("queued while the pass runs")).length,
					sentOwn: requests.filter(request => request.includes("after the hold")).length,
				}).toEqual({ turn: 1, sentQueued: 0, sentOwn: 1 });
				// The restore answers with exactly the input it took back.
				expect(restore?.data).toMatchObject({ steering: [{ text: "queued while the pass runs" }], followUp: [] });
			} finally {
				await rpc.stop();
			}
		},
		150_000,
	);

	test("a transport error on the input stream ends the holds its accepted restore frames took", async () => {
		// The read fails instead of ending: the frames already read still run, and the read rejects out of the mode.
		const rpc = startFixture(directory, {
			FIXTURE_HOLD_SET_MODEL: "1",
			FIXTURE_TURN_AFTER_SET_MODEL: "1",
			FIXTURE_INPUT_ERROR: "1",
		});
		try {
			rpc.send({ id: "pass", type: "compact" });
			expect((await waitForEvents(directory, events => events.some(event => event.read))).some(e => e.read)).toBe(
				true,
			);
			// Behind the running pass: both restores are accepted, and both wait for the held frame ahead of them.
			rpc.send({ id: "model", type: "set_model", provider: "anthropic", modelId: "claude-sonnet-4-5" });
			rpc.send({ id: "restore", type: "abort_and_restore_queue" });
			rpc.send({ id: "restore2", type: "abort_and_restore_queue" });
			rpc.child.stdin.end();
			expect(
				(await waitForEvents(directory, events => events.some(event => event.runRpcModeFailed))).some(
					event => event.runRpcModeFailed,
				),
			).toBe(true);
			const exited = await Promise.race([
				rpc.child.exited.then(code => `exit ${code}`),
				Bun.sleep(30_000).then(() => "still running"),
			]);
			const events = await readEvents(directory);
			const holds = holdLedger(events);

			// Three holds: the pass's own maintenance record, then one per restore frame. Each ends exactly once,
			// and no release call lands on a hold that had already ended.
			expect({ exited, ...holds }).toEqual({
				exited: "exit 7",
				taken: [1, 2, 3],
				releases: [1, 1, 1],
				onEndedHold: [],
			});
		} finally {
			await rpc.stop();
		}
	}, 150_000);

	test("a direct pass that reaches its turn after the disconnect sweep takes no hold", async () => {
		// The reader's schedule: a held `set_model` ahead of the pass, so the pass runs only after the transport
		// error has swept the holds. Its `begin()` would otherwise take one that nothing is left to end.
		const rpc = startFixture(directory, {
			FIXTURE_HOLD_SET_MODEL: "1",
			FIXTURE_INPUT_ERROR: "1",
			FIXTURE_SETTLE_AFTER_FAILURE: "1",
		});
		try {
			// Startup first: `RpcDirectPasses.accept` ignores a restore frame read while startup still runs, and
			// `set_model` can run before it. `live_stop` waits for startup and answers with no live session, so its
			// answer is the barrier that puts the whole schedule after startup.
			rpc.send({ id: "startup-complete", type: "live_stop" });
			expect((await rpc.answered(["startup-complete"]))[0]?.success).toBe(true);
			rpc.send({ id: "modelA", type: "set_model", provider: "anthropic", modelId: "claude-sonnet-4-5" });
			expect(
				(await waitForEvents(directory, events => events.some(event => event.setModelHeld))).some(
					event => event.setModelHeld,
				),
			).toBe(true);
			// All three wait behind the held frame; the restore is read, so it is the one a later `begin()` sees.
			rpc.send({ id: "pass", type: "compact" });
			rpc.send({ id: "modelB", type: "set_model", provider: "anthropic", modelId: "claude-sonnet-4-5" });
			rpc.send({ id: "restore", type: "abort_and_restore_queue" });
			rpc.child.stdin.end();
			const failed = await waitForEvents(directory, events => events.some(event => event.runRpcModeFailed));
			// Nothing holds the queue at the moment the mode gives up: the sweep has run.
			expect(failed.find(event => event.runRpcModeFailed)?.agentHeld).toBe(false);

			// Only now let the first held frame go, after the sweep. The second stays held, so the restore frame
			// behind it is still queued when the process gives up: a hold the pass took here is left to nothing.
			await Bun.write(path.join(directory, "release"), "");
			expect(
				(await waitForEvents(directory, events => events.filter(event => event.setModelHeld).length >= 2)).filter(
					event => event.setModelHeld,
				).length,
			).toBeGreaterThanOrEqual(2);
			const exited = await Promise.race([
				rpc.child.exited.then(code => `exit ${code}`),
				Bun.sleep(60_000).then(() => "still running"),
			]);
			const events = await readEvents(directory);
			const holds = holdLedger(events);

			expect({
				exited,
				afterFrames: events.findLast(event => event.agentHeldAfterFrames !== undefined)?.agentHeldAfterFrames,
				afterDispose: events.findLast(event => event.agentHeldAfterDispose !== undefined)?.agentHeldAfterDispose,
				stranded: holds.taken.filter((id, index) => holds.releases[index] === 0),
			}).toEqual({ exited: "exit 7", afterFrames: false, afterDispose: false, stranded: [] });
			expect(holds.onEndedHold).toEqual([]);
		} finally {
			await rpc.stop();
		}
	}, 150_000);

	/** Closes stdin and waits, bounded in wall-clock time, for the process to exit. */
	async function closeAndExit(rpc: ReturnType<typeof startFixture>): Promise<string> {
		rpc.child.stdin.end();
		return Promise.race([rpc.child.exited.then(() => "exited"), Bun.sleep(30_000).then(() => "still running")]);
	}

	const CANCELLED = { compact: "Compaction cancelled", handoff: "Handoff cancelled" } as const;

	test.each([
		["compact", "history read"],
		["compact", "stored-prompt apply"],
		["handoff", "history read"],
		["handoff", "stored-prompt apply"],
	] as const)(
		"closing stdin cancels a running direct %s held on its %s before it commits",
		async (verb, step) => {
			const rpc = startFixture(directory, step === "stored-prompt apply" ? { FIXTURE_HOLD_APPLY: "1" } : {});
			try {
				rpc.send({ id: "pass", type: verb });
				const held = await waitForEvents(directory, events =>
					events.some(event => (step === "history read" ? event.read : event.apply)),
				);
				expect(held.some(event => (step === "history read" ? event.read : event.apply))).toBe(true);
				// An ordinary command sent before the close still runs, in its place.
				rpc.send({ id: "state", type: "get_state" });
				const exited = await closeAndExit(rpc);
				const answers = await rpc.answered(["pass", "state"]);

				expect({
					exited,
					answers: answers.map(answer => [answer.id, answer.success, answer.error]),
					appended: (await readEvents(directory)).some(event => event.appended),
				}).toEqual({
					exited: "exited",
					answers: [
						["pass", false, CANCELLED[verb]],
						["state", true, undefined],
					],
					appended: false,
				});
			} finally {
				await rpc.stop();
			}
		},
		150_000,
	);

	test.each(["compact", "handoff"] as const)(
		"closing stdin cancels a direct and a slash %s still waiting behind a running pass; neither touches the session",
		async verb => {
			const rpc = startFixture(directory);
			try {
				rpc.send({ id: "running", type: "compact" });
				expect((await waitForEvents(directory, events => events.some(event => event.read))).some(e => e.read)).toBe(
					true,
				);
				rpc.send({ id: "waiting", type: verb });
				rpc.send({ id: "slash", type: "prompt", message: `/${verb}` });
				rpc.send({ id: "state", type: "get_state" });
				const exited = await closeAndExit(rpc);
				const answers = await rpc.answered(["running", "waiting", "slash", "state"]);
				const events = await readEvents(directory);

				expect({
					exited,
					// The serial frames answer in their order; a prompt's answer may come after later commands'.
					order: answers.filter(answer => answer.id !== "slash").map(answer => answer.id),
					slash: answers.find(answer => answer.id === "slash")?.success,
					running: answers.find(answer => answer.id === "running")?.error,
					waiting: answers.find(answer => answer.id === "waiting")?.error,
					sessionCalls: events.filter(event => event.sessionCall).length,
					appended: events.some(event => event.appended),
				}).toEqual({
					exited: "exited",
					order: ["running", "waiting", "state"],
					slash: true,
					running: CANCELLED.compact,
					waiting: CANCELLED[verb],
					sessionCalls: 1,
					appended: false,
				});
			} finally {
				await rpc.stop();
			}
		},
		150_000,
	);

	test.each(["compact", "handoff"] as const)(
		"closing stdin cancels a direct %s waiting behind a held set_model; it never touches the session",
		async verb => {
			const rpc = startFixture(directory, { FIXTURE_HOLD_SET_MODEL: "1" });
			try {
				rpc.send({ id: "model", type: "set_model", provider: "anthropic", modelId: "claude-sonnet-4-5" });
				expect(
					(await waitForEvents(directory, events => events.some(event => event.setModelHeld))).some(
						event => event.setModelHeld,
					),
				).toBe(true);
				rpc.send({ id: "pass", type: verb });
				rpc.send({ id: "state", type: "get_state" });
				rpc.child.stdin.end();
				// The `set_model` returns only after the process saw stdin end.
				expect(
					(await waitForEvents(directory, events => events.some(event => event.inputEnded))).some(
						event => event.inputEnded,
					),
				).toBe(true);
				await Bun.write(path.join(directory, "release"), "");
				const exited = await Promise.race([
					rpc.child.exited.then(() => "exited"),
					Bun.sleep(30_000).then(() => "still running"),
				]);
				const answers = await rpc.answered(["model", "pass", "state"]);
				const events = await readEvents(directory);

				expect({
					exited,
					answers: answers.map(answer => [answer.id, answer.success, answer.error]),
					sessionCalls: events.filter(event => event.sessionCall).length,
					appended: events.some(event => event.appended),
				}).toEqual({
					exited: "exited",
					answers: [
						["model", true, undefined],
						["pass", false, CANCELLED[verb]],
						["state", true, undefined],
					],
					sessionCalls: 0,
					appended: false,
				});
			} finally {
				await rpc.stop();
			}
		},
		150_000,
	);

	// A slash pass already running when stdin closes ends with the disconnect reason; the record it took carries it.
	test.each(["compact", "handoff"] as const)(
		"closing stdin stops a running /%s with the disconnect reason",
		async verb => {
			const rpc = startFixture(directory, { FIXTURE_SLASH: "1" });
			try {
				rpc.send({ type: "prompt", id: verb, message: `/${verb}` });
				const started = await waitForEvents(directory, events =>
					events.some(event => event.command === verb && event.started),
				);
				expect(started.filter(event => event.started).map(event => [event.command, event.signal])).toEqual([
					[verb, true],
				]);

				rpc.child.stdin.end();
				const exited = await Promise.race([
					rpc.child.exited.then(() => "exited"),
					Bun.sleep(15_000).then(() => "running"),
				]);
				const events = await readEvents(directory);
				expect({
					exited,
					stopped: events.filter(event => event.stopped).map(event => [event.command, event.stopped]),
				}).toEqual({
					exited: "exited",
					stopped: [[verb, "RPC client disconnected"]],
				});
			} finally {
				await rpc.stop();
			}
		},
		150_000,
	);

	test.each(["compact", "handoff"] as const)(
		"closing stdin while startup runs cancels a direct and a slash %s waiting for startup; neither touches the session",
		async verb => {
			const rpc = startFixture(directory, { FIXTURE_HOLD_STARTUP: "1" });
			try {
				expect(
					(await waitForEvents(directory, events => events.some(event => event.startupHeld))).some(
						event => event.startupHeld,
					),
				).toBe(true);
				// Every frame is read while startup runs: the passes wait for startup, and the state waits behind them.
				rpc.send({ id: "pass", type: verb });
				rpc.send({ id: "slash", type: "prompt", message: `/${verb}` });
				rpc.send({ id: "state", type: "get_state" });
				rpc.child.stdin.end();
				// Startup ends only after the process saw stdin end.
				expect(
					(await waitForEvents(directory, events => events.some(event => event.inputEnded))).some(
						event => event.inputEnded,
					),
				).toBe(true);
				await Bun.write(path.join(directory, "release"), "");
				const exited = await Promise.race([
					rpc.child.exited.then(() => "exited"),
					Bun.sleep(30_000).then(() => "still running"),
				]);
				const answers = await rpc.answered(["pass", "slash", "state"]);
				const events = await readEvents(directory);

				expect({
					exited,
					// The serial frames answer in their order; a prompt's answer may come after later commands'.
					answers: answers
						.filter(answer => answer.id !== "slash")
						.map(answer => [answer.id, answer.success, answer.error]),
					slash: answers.find(answer => answer.id === "slash")?.success,
					sessionCalls: events.filter(event => event.sessionCall).length,
					appended: events.some(event => event.appended),
				}).toEqual({
					exited: "exited",
					answers: [
						["pass", false, CANCELLED[verb]],
						["state", true, undefined],
					],
					slash: true,
					sessionCalls: 0,
					appended: false,
				});
			} finally {
				await rpc.stop();
			}
		},
		150_000,
	);

	test.each(["compact", "handoff"] as const)(
		"closing stdin while an input hook holds a /%s refuses it before it touches the session",
		async verb => {
			const rpc = startFixture(directory, { FIXTURE_HOLD_INPUT: "1" });
			try {
				rpc.send({ id: "slash", type: "prompt", message: `/${verb}` });
				expect(
					(await waitForEvents(directory, events => events.some(event => event.inputHeld))).some(
						event => event.inputHeld,
					),
				).toBe(true);
				rpc.child.stdin.end();
				// The hook returns only after the process saw stdin end.
				expect(
					(await waitForEvents(directory, events => events.some(event => event.inputEnded))).some(
						event => event.inputEnded,
					),
				).toBe(true);
				await Bun.write(path.join(directory, "release"), "");
				const exited = await Promise.race([
					rpc.child.exited.then(() => "exited"),
					Bun.sleep(30_000).then(() => "still running"),
				]);
				const answers = await rpc.answered(["slash"]);
				const events = await readEvents(directory);

				expect({
					exited,
					answers: answers.map(answer => [answer.id, answer.success]),
					sessionCalls: events.filter(event => event.sessionCall).length,
					appended: events.some(event => event.appended),
				}).toEqual({
					exited: "exited",
					answers: [["slash", true]],
					sessionCalls: 0,
					appended: false,
				});
			} finally {
				await rpc.stop();
			}
		},
		150_000,
	);
});
