import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { AsyncJobManagerApi } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { shellJobController } from "@oh-my-pi/pi-coding-agent/exec/shell-job-controller";
import * as services from "@oh-my-pi/pi-coding-agent/launch/services";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-hub-types";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import * as natives from "@oh-my-pi/pi-natives";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** When a case's waits give up: set as the case starts, short of its timeout, so a wait names what failed. */
let rowDeadline = Number.POSITIVE_INFINITY;

/** Polls real OS process state (a kill or spawn has no event to await), bounded at ~3s and by the case's deadline. */
async function waitFor(check: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 300 && performance.now() < rowDeadline; i++) {
		if (check()) return;
		await Bun.sleep(10);
	}
	throw new Error(`Timed out waiting for ${what}`);
}

/** A loop of `inEngineLoop`: its body, the command that starts it with `&`, and the bytes of its marks so far. */
interface Loop {
	body: string;
	command: string;
	count: () => number;
}

/** What a case saw happen to a Shell (`watchShells`). */
interface ShellSeen {
	/** Calls of its `close`. */
	closes: number;
	/** The marks of the case's loops when a `close` of it resolved: its session was gone then. */
	marksAtClose?: Map<Loop, number>;
	/**
	 * The marks of the case's loops when its engine reported the end of each of its jobs, by token: a job that ended,
	 * not one lost as its driver was dropped.
	 */
	jobEnds: Map<number, Map<Loop, number>>;
	/** Its counts of live jobs (`liveBackgroundJobCount`, by which the host keeps a released shell) in flight. */
	counting: number;
	/** Its counts of live jobs that came back. */
	counts: number;
	/** The last count that came back, if it did not fail. */
	lastCount: number | undefined;
}

/** A command a Shell ran in a case, and what the case saw of that Shell. */
interface ShellRun {
	/** Weak: looking at the shell must not keep alive one the host dropped. */
	shell: WeakRef<natives.Shell>;
	command: string;
	seen: ShellSeen;
}

describe.skipIf(process.platform === "win32")("createAgentSession bash.reapBackground", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let tempDir: string;
	let session: AgentSession | undefined;
	/** Children a case started, killed after it whatever it asserted. */
	const spawned: number[] = [];
	/** The case's clock loop ({@link startClock}), closed after the case. */
	let clock: { shell: natives.Shell; count: () => number } | undefined;
	/** Every command a Shell ran in the case ({@link watchShells}). */
	let runs: ShellRun[] = [];
	/** Set by {@link holdShells}: the runs since, each holding its Shell. */
	let holding: { shell: natives.Shell; command: string }[] | undefined;
	/** The case's loops ({@link inEngineLoop}). */
	let loops: Loop[] = [];
	/** Of a case's 30 s timeout, what its waits may take in all ({@link rowDeadline}). */
	const ROW_MS = 25_000;
	/** Undoes {@link watchShells}. */
	let unwatchShells: (() => void) | undefined;

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(() => {
		authStorage.close();
	});

	afterEach(async () => {
		for (const pid of spawned.splice(0)) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
		// No loop of the case makes another step once `go` is gone, also while a disposal hangs.
		fs.rmSync(path.join(tempDir, "go"), { force: true });
		try {
			await session?.dispose();
		} finally {
			session = undefined;
			unwatchShells?.();
			unwatchShells = undefined;
			vi.restoreAllMocks();
			runs = [];
			holding = undefined;
			loops = [];
			await clock?.shell.close();
			clock = undefined;
			removeSyncWithRetries(tempDir);
		}
	});

	/** An interactive root session with `bash.reapBackground` at `reapBackground` (unset when undefined). */
	async function createSession(reapBackground: boolean | undefined): Promise<AgentSession> {
		rowDeadline = performance.now() + ROW_MS;
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-reap-background-${Snowflake.next()}-`));
		vi.spyOn(services, "listRegisteredServicePids").mockResolvedValue([]);
		// Before the case watches shells (`watchShells`), so the clock's shell is not among theirs.
		await startClock();
		watchShells();
		({ session } = await createAgentSession({
			...bareSessionOptions(),
			cwd: tempDir,
			agentDir: path.join(tempDir, "agent"),
			modelRegistry,
			model: getBundledModel("anthropic", "claude-sonnet-4-5"),
			sessionManager: SessionManager.inMemory(tempDir),
			settings: Settings.isolated(reapBackground === undefined ? {} : { "bash.reapBackground": reapBackground }),
			backgroundLifecycle: "interactive",
		}));
		// PLANT: after each switch and session end, the judged loops stall for 3 s.
		const plantStall = path.join(tempDir, "stall");
		const plantSession = session as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
		for (const method of ["newSession", "dispose"]) {
			const original = plantSession[method].bind(session);
			plantSession[method] = async (...args: unknown[]) => {
				const result = await original(...args);
				fs.writeFileSync(plantStall, "");
				setTimeout(() => fs.rmSync(plantStall, { force: true }), 1_000);
				return result;
			};
		}
		return session;
	}

	/** Starts `command &` with the real bash tool as agent `ownerId` on `jobs`; returns the job's id and token. */
	async function startJob(
		jobs: AsyncJobManagerApi,
		ownerId: string,
		command: string,
	): Promise<{ id: string; token: number }> {
		const tool = new BashTool({
			cwd: tempDir,
			settings: session!.settings,
			hasUI: false,
			backgroundLifecycle: "interactive",
			asyncJobManager: jobs,
			getAgentId: () => ownerId,
			getSessionId: () => session!.sessionManager.getSessionId(),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
		});
		const result = await tool.execute(`bg-${ownerId}`, { command: `${command} >/dev/null 2>&1 &` });
		const [job] = result.details?.backgroundJobs ?? [];
		if (!job) throw new Error(`${command} was not published as a job`);
		expect(jobs.getJob(job.id)?.origin).toBe("shellChild");
		return { id: job.id, token: job.token };
	}

	/** Starts the external `command &` as agent `ownerId`; returns the child's pid. */
	async function startChild(jobs: AsyncJobManagerApi, ownerId: string, command: string): Promise<number> {
		const { id } = await startJob(jobs, ownerId, command);
		let pid = 0;
		await waitFor(() => {
			const pids = [...(jobs.getJob(id)?.process?.pids() ?? [])];
			pid = natives.processInfo(pids).find(proc => proc.command.includes(command))?.pid ?? 0;
			return pid > 0;
		}, `${command}'s pid`);
		spawned.push(pid);
		return pid;
	}

	/** Survival is real OS process state with no event to await: sample it for 1 s. */
	async function expectAlive(pid: number): Promise<void> {
		for (let i = 0; i < 10; i++) {
			expect(alive(pid)).toBe(true);
			await Bun.sleep(100);
		}
	}

	it.each([
		[false, "keeps"],
		[undefined, "kills"],
		[true, "kills"],
	] as const)(
		"with bash.reapBackground %p, the session's job manager %s a subagent's `&` children",
		async (reapBackground, fate) => {
			const root = await createSession(reapBackground);
			const jobs = root.asyncJobManager!;
			// A subagent's jobs end when it finishes (the task executor's reap) or with the manager.
			const reaped = await startChild(jobs, "Sub", "/bin/sleep 311");
			const leftToDispose = await startChild(jobs, "Other", "/bin/sleep 312");

			await jobs.cancelAndReapOwnerJobs("Sub", Date.now() + 2_000);
			if (fate === "kills") await waitFor(() => !alive(reaped), "the reaped subagent's child to die");
			else await expectAlive(reaped);

			await root.dispose();
			if (fate === "kills") await waitFor(() => !alive(leftToDispose), "the child left to dispose to die");
			else await expectAlive(leftToDispose);
		},
		30_000,
	);

	it.each([
		[false, "keeps"],
		[true, "ends"],
	] as const)(
		"with bash.reapBackground %p, session end %s `&` work inside omp's shell",
		async (reapBackground, fate) => {
			const root = await createSession(reapBackground);
			const jobs = root.asyncJobManager!;
			// A bare `sh -c` runs inside omp's embedded shell; each step of its loop starts a program.
			const loop = inEngineLoop("marks", "/bin/sleep 0.05");
			const { token } = await startJob(jobs, MAIN_AGENT_ID, `sh -c "${loop.body}"`);
			await until(() => loop.count() > 0, "the loop's first mark");

			await root.dispose();
			// Collection drops a Shell that nothing retains, and the drop ends the work inside it.
			Bun.gc(true);
			await clockTicks(SETTLE_TICKS, "for a collection");
			Bun.gc(true);
			if (fate === "keeps") await expectKept(loop, "after session end");
			else await expectWorkEnded(loop, token, "after session end");
		},
		30_000,
	);

	/**
	 * Watches every Shell of the case from now on: the commands it runs, its closes, the ends of its jobs that its
	 * engine reports, and its counts of live jobs. Nothing here holds a shell.
	 */
	function watchShells(): void {
		runs = [];
		holding = undefined;
		const seen = new WeakMap<natives.Shell, ShellSeen>();
		const seenOf = (shell: natives.Shell): ShellSeen => {
			let state = seen.get(shell);
			if (!state) {
				state = { closes: 0, jobEnds: new Map(), counting: 0, counts: 0, lastCount: undefined };
				seen.set(shell, state);
			}
			return state;
		};
		// Plain wrappers, not spies: a spy keeps the `this` of each call, which would hold every shell.
		const proto = natives.Shell.prototype;
		const { run, close, onJobEvent, liveBackgroundJobCount } = proto;
		unwatchShells = () => Object.assign(proto, { run, close, onJobEvent, liveBackgroundJobCount });
		proto.run = function (this: natives.Shell, options, onChunk) {
			runs.push({ shell: new WeakRef(this), command: options.command, seen: seenOf(this) });
			holding?.push({ shell: this, command: options.command });
			return run.call(this, options, onChunk);
		};
		proto.close = function (this: natives.Shell) {
			const state = seenOf(this);
			state.closes++;
			const closing = close.call(this);
			void closing.then(
				() => {
					state.marksAtClose ??= new Map(loops.map(loop => [loop, loop.count()]));
				},
				() => {},
			);
			return closing;
		};
		proto.onJobEvent = function (this: natives.Shell, callback) {
			const state = seenOf(this);
			if (!callback) return onJobEvent.call(this, callback);
			return onJobEvent.call(this, (error: Error | null, event: natives.ShellJobEvent) => {
				if (!error && event.kind === "settled" && event.exit && event.exit.kind !== "lost") {
					state.jobEnds.set(event.token, new Map(loops.map(loop => [loop, loop.count()])));
				}
				callback(error, event);
			});
		};
		proto.liveBackgroundJobCount = function (this: natives.Shell) {
			const state = seenOf(this);
			state.counting++;
			const counted = liveBackgroundJobCount.call(this);
			void counted.then(
				count => {
					state.counting--;
					state.counts++;
					state.lastCount = count;
				},
				() => {
					state.counting--;
					state.counts++;
					state.lastCount = undefined;
				},
			);
			return counted;
		};
	}

	/**
	 * Holds every Shell that runs a command from now on, with the command, for the whole case: no collection can
	 * then end the work in a shell the host dropped, so only a close ends it.
	 */
	function holdShells(): { shell: natives.Shell; command: string }[] {
		holding = [];
		return holding;
	}

	/**
	 * A loop that marks `name` every 50 ms while the case runs, with `step` between marks: by default a builtin
	 * `sleep`, so it runs in the engine alone and holds no program. Its paths are relative to the case's directory,
	 * where each command of the case runs, so no quoting stands between it and an `sh -c "…"` around it.
	 */
	function inEngineLoop(name: string, step = "sleep 0.05"): Loop {
		fs.writeFileSync(path.join(tempDir, "go"), "");
		const marks = path.join(tempDir, name);
		const plantStep = name === "clock" ? step : `if [ -e stall ]; then sleep 3; fi; ${step}`;
		const body = `while [ -e go ]; do echo x >> ${name}; ${plantStep}; done`;
		const loop = {
			body,
			command: `${body} &`,
			count: () => (fs.existsSync(marks) ? fs.statSync(marks).size : 0),
		};
		loops.push(loop);
		return loop;
	}

	/** Bytes one mark of an {@link inEngineLoop} adds. */
	const MARK_BYTES = "x\n".length;
	/** Clock marks through which a loop that ended must stay quiet: ten of its steps, about 0.5 s unloaded. */
	const QUIET_TICKS = 10;
	/**
	 * Clock marks through which a kept shell must get no close once the host decided to keep it: about 1 s
	 * unloaded, longer as the engine slows, so a close the host starts up to about 1 s late still lands in it.
	 */
	const KEEP_TICKS = 20;
	/** Clock marks for a collection to land before a loop is judged: about 0.3 s unloaded. */
	const SETTLE_TICKS = 6;

	/**
	 * Polls `check` until it holds (a loop's marks are file writes of the engine, with no event to await); past the
	 * case's deadline, fails naming `phase`.
	 */
	async function until(check: () => boolean, phase: string): Promise<void> {
		while (!check()) {
			if (performance.now() >= rowDeadline) throw new Error(`Timed out waiting for ${phase}`);
			await Bun.sleep(10);
		}
	}

	/**
	 * Starts the case's clock: a loop like an {@link inEngineLoop} on a shell of the case's own, which no switch or
	 * session end touches. It steps in the same engine as the loops a case judges, so a wait counted in its marks
	 * stretches when load slows the engine down, where a window of real time does not.
	 */
	async function startClock(): Promise<void> {
		const loop = inEngineLoop("clock");
		clock = { shell: new natives.Shell({ sessionEnv: { PATH: "/usr/bin:/bin", LC_ALL: "C" } }), count: loop.count };
		await clock.shell.run({ command: loop.command, cwd: tempDir });
		await until(() => loop.count() > 0, "the clock's first mark");
	}

	/** Waits until the clock made `ticks` marks. */
	async function clockTicks(ticks: number, phase: string): Promise<void> {
		const start = clock!.count();
		await until(() => clock!.count() - start >= ticks * MARK_BYTES, `${ticks} clock marks ${phase}`);
	}

	/** The run that started `loop`, with the shell it runs on. */
	function shellOf(loop: Loop): ShellRun {
		const started = runs.find(run => run.command.includes(loop.body));
		if (!started) throw new Error(`No shell ran ${loop.body}`);
		return started;
	}

	/** Fails if `loop` has more than `limit` bytes of marks while the clock makes {@link QUIET_TICKS}. */
	async function expectStopped(loop: Loop, limit: number, phase: string): Promise<void> {
		const start = clock!.count();
		await until(() => {
			if (loop.count() > limit) throw new Error(`${phase}: the loop marked again after it ended`);
			return clock!.count() - start >= QUIET_TICKS * MARK_BYTES;
		}, `${QUIET_TICKS} clock marks ${phase}`);
	}

	/** The bytes of `loop`'s marks in a snapshot a wrapper of {@link watchShells} took as an event came. */
	function marksIn(snapshot: Map<Loop, number> | undefined, loop: Loop): number {
		const marks = snapshot?.get(loop);
		if (marks === undefined) throw new Error(`No marks of ${loop.body} were taken`);
		return marks;
	}

	/**
	 * Fails unless the host closed the shell that runs `loop` and the loop stopped: the close resolved, and the loop
	 * has since made at most one mark, counted from when the close resolved, while the clock made
	 * {@link QUIET_TICKS}. A close ends the engine's session and wakes its driver without waiting for it, so a step
	 * on its way can still mark once; nothing signals the driver's end.
	 */
	async function expectClosed(loop: Loop, phase: string): Promise<void> {
		const { seen } = shellOf(loop);
		await until(() => seen.marksAtClose !== undefined, `the close of the loop's shell ${phase}`);
		await expectStopped(loop, marksIn(seen.marksAtClose, loop) + MARK_BYTES, phase);
	}

	/**
	 * Fails unless the work of `loop` ended and the loop stopped. Either the engine reported that its job, `token`,
	 * ended, and the loop has since made no mark; or the close of the loop's shell resolved (a job's end goes
	 * unreported once its row retired), and the loop has since made at most one mark. Marks count from the event,
	 * and the clock must make {@link QUIET_TICKS} marks.
	 */
	async function expectWorkEnded(loop: Loop, token: number, phase: string): Promise<void> {
		const { seen } = shellOf(loop);
		await until(
			() => seen.jobEnds.has(token) || seen.marksAtClose !== undefined,
			`the end of the loop's job or the close of its shell ${phase}`,
		);
		const ended = seen.jobEnds.get(token);
		const limit = ended ? marksIn(ended, loop) : marksIn(seen.marksAtClose, loop) + MARK_BYTES;
		await expectStopped(loop, limit, phase);
	}

	/**
	 * Fails unless the host keeps the shell that runs `loop` and the loop goes on. The host decides on a released
	 * shell when its count of the shell's live jobs comes back, so the check first waits for no count to be in
	 * flight. Then, while the clock makes {@link KEEP_TICKS} marks and the loop two, the shell must get no close and
	 * not be collected. A shell the host retained for a count above 0 is counted again every 5 s, and that count
	 * decides too: the check also waits for one such count to come back.
	 */
	async function expectKept(loop: Loop, phase: string): Promise<void> {
		const { shell, seen } = shellOf(loop);
		const kept = () => {
			if (seen.closes > 0) throw new Error(`${phase}: the loop's shell got a close`);
			if (!shell.deref()) throw new Error(`${phase}: the loop's shell was collected`);
		};
		await until(() => {
			kept();
			return seen.counting === 0;
		}, `the host's count of live jobs on the loop's shell ${phase}`);
		const counts = seen.counts;
		const retained = (seen.lastCount ?? 0) > 0;
		const marks = loop.count();
		const start = clock!.count();
		await until(
			() => {
				kept();
				return (
					clock!.count() - start >= KEEP_TICKS * MARK_BYTES &&
					loop.count() >= marks + 2 * MARK_BYTES &&
					(!retained || (seen.counts > counts && seen.counting === 0))
				);
			},
			`${KEEP_TICKS} clock marks and two of the loop${retained ? ", and the host's next count," : ""} ${phase}`,
		);
	}

	/** Runs `:` through the bash tool with the session's job manager, which installs its job transport. */
	async function useBashTool(jobs: AsyncJobManagerApi): Promise<void> {
		const tool = new BashTool({
			cwd: tempDir,
			settings: session!.settings,
			hasUI: false,
			backgroundLifecycle: "interactive",
			asyncJobManager: jobs,
			getAgentId: () => MAIN_AGENT_ID,
			getSessionId: () => session!.sessionManager.getSessionId(),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
		});
		await tool.execute("colon", { command: ":" });
	}

	// A `!` loop runs in the engine alone: it holds no program, so a released shell holding it is
	// not retained. The host dropped that shell, and the loop ran until a garbage collection
	// nobody schedules. These cases hold every shell, so only a close can end the loop.
	it.each([false, true])(
		"with bash.reapBackground %p, a switch and session end end a `!` loop in the engine at once",
		async reapBackground => {
			const root = await createSession(reapBackground);
			const held = holdShells();
			for (const end of ["switch", "dispose"] as const) {
				const loop = inEngineLoop(`marks-${end}`);
				await root.executeBash(loop.command);
				await until(() => loop.count() > 0, `the loop's first mark before the ${end}`);
				expect(held.some(run => run.command.includes(loop.command))).toBe(true);
				if (end === "switch") await root.newSession();
				else await root.dispose();
				await expectClosed(loop, `after the ${end}`);
			}
		},
		30_000,
	);

	// The bash tool's `:` leaves its job transport on the shell and publishes no row. A transport
	// alone pins nothing: only a published job row keeps a released shell open.
	it.each([false, true])(
		"with bash.reapBackground %p, a switch and session end end a `!` loop on a shell the bash tool used",
		async reapBackground => {
			const root = await createSession(reapBackground);
			const held = holdShells();
			for (const end of ["switch", "dispose"] as const) {
				await useBashTool(root.asyncJobManager!);
				const toolShell = held.at(-1)?.shell;
				const loop = inEngineLoop(`marks-${end}`);
				await root.executeBash(loop.command);
				await until(() => loop.count() > 0, `the loop's first mark before the ${end}`);
				// Both commands ran in the session's one shell.
				expect(held.find(run => run.command.includes(loop.command))?.shell).toBe(toolShell);
				if (end === "switch") await root.newSession();
				else await root.dispose();
				await expectClosed(loop, `after the ${end}`);
			}
		},
		30_000,
	);

	// A `!` nested shell (`sh -c`, no program) counts as a live job, so a released shell holding one is
	// retained. A job transport the bash tool left, with no row on it, changes nothing.
	it.each([false, true])(
		"with bash.reapBackground %p, a switch keeps a `!` nested shell on a shell the bash tool used",
		async reapBackground => {
			const root = await createSession(reapBackground);
			await useBashTool(root.asyncJobManager!);
			const loop = inEngineLoop("marks");
			await root.executeBash(`sh -c "${loop.body}" &`);
			await until(() => loop.count() > 0, "the nested shell's first mark");
			await root.newSession();
			Bun.gc(true);
			await clockTicks(SETTLE_TICKS, "for a collection");
			Bun.gc(true);
			await expectKept(loop, "after the switch");
		},
		30_000,
	);

	// A bash tool job's row stays after its job ended, until session end retires the session's rows.
	// The shell that ran the job is closed at session end like any other: by the time the host
	// decides, the row no longer pins it.
	it.each([false, true])(
		"with bash.reapBackground %p, session end ends a `!` loop on a shell with an ended bash tool job's row",
		async reapBackground => {
			const root = await createSession(reapBackground);
			const held = holdShells();
			const jobs = root.asyncJobManager!;
			const { id } = await startJob(jobs, MAIN_AGENT_ID, "/bin/sleep 0.1");
			const jobShell = held.at(-1)?.shell;
			await waitFor(() => jobs.getJob(id)?.status !== "running", "the job's end");
			const loop = inEngineLoop("marks");
			await root.executeBash(loop.command);
			await until(() => loop.count() > 0, "the loop's first mark");
			expect(held.find(run => run.command.includes(loop.command))?.shell).toBe(jobShell);
			expect(jobs.getJob(id)).toBeDefined();
			await root.dispose();
			await expectClosed(loop, "after session end");
		},
		30_000,
	);

	/** Starts `/bin/sleep 600` with `!`; returns its pid. */
	async function startProgram(root: AgentSession): Promise<number> {
		const pidFile = path.join(tempDir, "program.pid");
		await root.executeBash(`/bin/sleep 600 </dev/null >/dev/null 2>&1 & echo $! > '${pidFile}'`);
		let pid = 0;
		await waitFor(() => {
			pid = fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, "utf8")) || 0 : 0;
			return pid > 0;
		}, "the program's pid");
		spawned.push(pid);
		return pid;
	}

	/** A kept shell must outlive a collection, which ends the work of one the host dropped. */
	async function expectAliveAfterCollection(pid: number): Promise<void> {
		Bun.gc(true);
		await Bun.sleep(300);
		Bun.gc(true);
		await expectAlive(pid);
	}

	it("with bash.reapBackground false, a switch and session end keep a `!` program", async () => {
		const root = await createSession(false);
		const pid = await startProgram(root);
		await root.newSession();
		await expectAliveAfterCollection(pid);
		await root.dispose();
		await expectAliveAfterCollection(pid);
	}, 30_000);

	// `o2ctl services add kept <pid>` adopts the program: the session-end reap leaves it, and
	// so must the shell that started it.
	it("with bash.reapBackground true, a `!` program adopted as a service outlives a switch and session end", async () => {
		const root = await createSession(true);
		const pid = await startProgram(root);
		vi.spyOn(services, "listRegisteredServicePids").mockResolvedValue([pid]);
		await root.newSession();
		await expectAliveAfterCollection(pid);
		await root.dispose();
		await expectAliveAfterCollection(pid);
	}, 30_000);

	// A subagent's job goes on when the root session switches; the switch ends only the root's own
	// jobs. The job's loop runs in the engine alone, so the count does not keep its shell; its live
	// row does.
	it.each([false, true])(
		"with bash.reapBackground %p, a subagent's bash tool job row goes on after a switch",
		async reapBackground => {
			const root = await createSession(reapBackground);
			const jobs = root.asyncJobManager!;
			const loop = inEngineLoop("marks");
			const { id } = await startJob(jobs, "Sub", loop.body);
			await until(() => loop.count() > 0, "the job's first mark");
			await root.newSession();
			Bun.gc(true);
			await expectKept(loop, "after the switch");
			expect(jobs.getJob(id)?.status).toBe("running");
		},
		30_000,
	);

	// The subagent's live row keeps the released shell open, a `!` loop on it too. Once the subagent
	// is reaped and its row is gone, the shell is closed, and the `!` loop ends with it.
	it.each([false, true])(
		"with bash.reapBackground %p, a released shell closes once a subagent's row on it is gone",
		async reapBackground => {
			const root = await createSession(reapBackground);
			const held = holdShells();
			const jobs = root.asyncJobManager!;
			const job = inEngineLoop("job-marks");
			const { id } = await startJob(jobs, "Sub", job.body);
			const jobShell = held.at(-1)?.shell;
			const loop = inEngineLoop("marks");
			await root.executeBash(loop.command);
			await until(() => job.count() > 0 && loop.count() > 0, "both loops' first marks");
			expect(held.find(run => run.command.includes(loop.command))?.shell).toBe(jobShell);
			await root.newSession();
			await expectKept(loop, "while the subagent's row is live");
			await jobs.cancelAndReapOwnerJobs("Sub", Date.now() + 2_000);
			// With the setting on, the reaped row stays until it is evicted. Evict it, as the
			// manager does once its result is read.
			const row = jobs.getJob(id);
			if (row) expect(jobs.retireShellJob(id, row.generation)).toBe(true);
			expect(jobs.getJob(id)).toBeUndefined();
			await expectClosed(loop, "once the subagent's row is gone");
		},
		30_000,
	);

	// After a switch the user adopts a subagent's job program as a service (`o2ctl services add`),
	// which retires the job's row. With the setting on, the released shell then has nothing left
	// and is closed, so its `!` loop ends; the program, which an observed run started, stays with
	// its host and is not killed. With the setting off the shell is retained for the program.
	it.each([
		[true, "closed"],
		[false, "retained"],
	] as const)(
		"with bash.reapBackground %p, a subagent's program adopted after a switch lives on when its shell is %s",
		async (reapBackground, shellFate) => {
			const root = await createSession(reapBackground);
			const held = holdShells();
			const jobs = root.asyncJobManager!;
			const pid = await startChild(jobs, "Sub", "/bin/sleep 313");
			const jobShell = held.at(-1)?.shell;
			const loop = inEngineLoop("marks");
			await root.executeBash(loop.command);
			await until(() => loop.count() > 0, "the loop's first mark");
			expect(held.find(run => run.command.includes(loop.command))?.shell).toBe(jobShell);
			await root.newSession();
			await expectKept(loop, "after the switch");
			// `adoptService`'s own steps around the daemon's acknowledgement of the pid.
			const adoption = await shellJobController(jobs).prepareAdoption(pid, { ownerId: "Sub" });
			adoption?.confirm();
			vi.spyOn(services, "listRegisteredServicePids").mockResolvedValue([pid]);
			const id = adoption?.retire();
			expect(id).toBeDefined();
			expect(jobs.getJob(id!)).toBeUndefined();
			await expectAlive(pid);
			if (shellFate === "retained") await expectKept(loop, "after the adoption");
			else await expectClosed(loop, "after the adoption");
			await root.dispose();
			await expectAliveAfterCollection(pid);
		},
		30_000,
	);
});
