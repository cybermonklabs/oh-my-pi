import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RpcDirectPasses } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import type { RpcCommand } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

type AbortType = "abort" | "abort_and_prompt";
const STOPPING_ABORTS: AbortType[] = ["abort", "abort_and_prompt"];
const abortFrame = (type: AbortType): RpcCommand =>
	(type === "abort_and_prompt" ? { type, message: "next" } : { type }) as RpcCommand;

describe("RpcDirectPasses", () => {
	for (const maintenance of ["compact", "handoff"] as const) {
		test.each(STOPPING_ABORTS)(`%s read while a direct ${maintenance} runs stops it at once`, type => {
			const directPasses = new RpcDirectPasses();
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
				const directPasses = new RpcDirectPasses();
				const pass = { type: maintenance } as RpcCommand;
				directPasses.accept(pass, true);
				directPasses.accept({ type: "get_state" } as RpcCommand, true);
				directPasses.accept(abortFrame(type), true);
				expect(directPasses.begin(pass).aborted).toBe(true);
			},
		);

		test(`a direct ${maintenance} and an abort both read while startup runs: the pass is not stopped`, () => {
			const directPasses = new RpcDirectPasses();
			const pass = { type: maintenance } as RpcCommand;
			directPasses.accept(pass, false);
			directPasses.accept({ type: "abort" } as RpcCommand, false);
			expect(directPasses.begin(pass).aborted).toBe(false);
		});

		test(`abort_and_restore_queue does not stop a direct ${maintenance}, running or waiting`, () => {
			const directPasses = new RpcDirectPasses();
			const running = { type: maintenance } as RpcCommand;
			const waiting = { type: maintenance } as RpcCommand;
			directPasses.accept(running, true);
			directPasses.accept(waiting, true);
			const signal = directPasses.begin(running);
			directPasses.accept({ type: "abort_and_restore_queue" } as RpcCommand, true);
			expect(signal.aborted).toBe(false);
			directPasses.end(signal);
			expect(directPasses.begin(waiting).aborted).toBe(false);
		});
	}

	test("one abort stops the running pass and the pass waiting behind it", () => {
		const directPasses = new RpcDirectPasses();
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
		const directPasses = new RpcDirectPasses();
		directPasses.accept({ type: "abort" } as RpcCommand, true);
		const pass = { type: "compact" } as RpcCommand;
		directPasses.accept(pass, true);
		expect(directPasses.begin(pass).aborted).toBe(false);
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
