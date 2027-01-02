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

/** Polls real OS process state (a kill or spawn has no event to await), bounded at ~3s. */
async function waitFor(check: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 300; i++) {
		if (check()) return;
		await Bun.sleep(10);
	}
	throw new Error(`Timed out waiting for ${what}`);
}

describe.skipIf(process.platform === "win32")("createAgentSession bash.reapBackground", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let tempDir: string;
	let session: AgentSession | undefined;
	/** Children a case started, killed after it whatever it asserted. */
	const spawned: number[] = [];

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
		await session?.dispose();
		session = undefined;
		vi.restoreAllMocks();
		removeSyncWithRetries(tempDir);
	});

	/** An interactive root session with `bash.reapBackground` at `reapBackground` (unset when undefined). */
	async function createSession(reapBackground: boolean | undefined): Promise<AgentSession> {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-reap-background-${Snowflake.next()}-`));
		vi.spyOn(services, "listRegisteredServicePids").mockResolvedValue([]);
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
		return session;
	}

	/** Starts `command &` with the real bash tool as agent `ownerId` on `jobs`; returns the job id. */
	async function startJob(jobs: AsyncJobManagerApi, ownerId: string, command: string): Promise<string> {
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
		return job.id;
	}

	/** Starts the external `command &` as agent `ownerId`; returns the child's pid. */
	async function startChild(jobs: AsyncJobManagerApi, ownerId: string, command: string): Promise<number> {
		const id = await startJob(jobs, ownerId, command);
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

			{ const __t = performance.now(); await root.dispose(); console.log(`TIMINGPROBE dispose ms=${(performance.now() - __t).toFixed(0)}`); }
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
			const marks = path.join(tempDir, "marks");
			const count = () => (fs.existsSync(marks) ? fs.readFileSync(marks, "utf8").length : 0);
			// A bare `sh -c` runs inside omp's embedded shell. The loop ends by itself after about 10 s.
			const steps = Array.from({ length: 50 }, (_, i) => i).join(" ");
			await startJob(jobs, MAIN_AGENT_ID, `sh -c 'for i in ${steps}; do echo x >> marks; /bin/sleep 0.2; done'`);
			await waitFor(() => count() > 0, "the loop's first mark");

			{ const __t = performance.now(); await root.dispose(); console.log(`TIMINGPROBE dispose ms=${(performance.now() - __t).toFixed(0)}`); }
			// Collection drops a Shell that nothing retains, and the drop ends the work inside it.
			// The loop marks every 0.2 s of real time, so its progress is sampled over real time.
			Bun.gc(true);
			await Bun.sleep(1_500);
			Bun.gc(true);
			const settled = count();
			await Bun.sleep(1_000);
			if (fate === "keeps") expect(count()).toBeGreaterThan(settled);
			else expect(count()).toBe(settled);
		},
		30_000,
	);

	/**
	 * Every Shell that runs a command, with the command, held for the whole case: no collection
	 * can then end the work in a shell the host dropped, so only a close ends it.
	 */
	function holdShells(): { shell: natives.Shell; command: string }[] {
		const held: { shell: natives.Shell; command: string }[] = [];
		const run = natives.Shell.prototype.run;
		vi.spyOn(natives.Shell.prototype, "run").mockImplementation(function (this: natives.Shell, options, onChunk) {
			held.push({ shell: this, command: options.command });
			return run.call(this, options, onChunk);
		});
		return held;
	}

	/** An in-engine loop (a builtin `sleep`, no program) that marks `name` every 50 ms while the case runs. */
	function inEngineLoop(name: string): { body: string; command: string; count: () => number } {
		const go = path.join(tempDir, "go");
		fs.writeFileSync(go, "");
		const marks = path.join(tempDir, name);
		const body = `while [ -e '${go}' ]; do echo x >> '${marks}'; sleep 0.05; done`;
		return {
			body,
			command: `${body} &`,
			count: () => (fs.existsSync(marks) ? fs.statSync(marks).size : 0),
		};
	}

	/** Whether a loop still marks once a close had time to land. Its marks are real time, so is the sample. */
	async function stillMarks(count: () => number): Promise<boolean> {
		const t0 = performance.now();
		const atStart = count();
		await Bun.sleep(300);
		const settled = count();
		const t1 = performance.now();
		await Bun.sleep(500);
		const final = count();
		const t2 = performance.now();
		console.log(`TIMINGPROBE stillMarks start=${atStart} settled=${settled} final=${final} s1=${(t1 - t0).toFixed(0)} s2=${(t2 - t1).toFixed(0)}`);
		return final > settled;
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
				await waitFor(() => loop.count() > 0, `the loop's first mark before the ${end}`);
				expect(held.some(run => run.command.includes(loop.command))).toBe(true);
				if (end === "switch") { const __t = performance.now(); await root.newSession(); console.log(`TIMINGPROBE newSession ms=${(performance.now() - __t).toFixed(0)}`); }
				else { const __t = performance.now(); await root.dispose(); console.log(`TIMINGPROBE dispose ms=${(performance.now() - __t).toFixed(0)}`); }
				expect({ end, stillMarks: await stillMarks(loop.count) }).toEqual({ end, stillMarks: false });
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
				await waitFor(() => loop.count() > 0, `the loop's first mark before the ${end}`);
				// Both commands ran in the session's one shell.
				expect(held.find(run => run.command.includes(loop.command))?.shell).toBe(toolShell);
				if (end === "switch") { const __t = performance.now(); await root.newSession(); console.log(`TIMINGPROBE newSession ms=${(performance.now() - __t).toFixed(0)}`); }
				else { const __t = performance.now(); await root.dispose(); console.log(`TIMINGPROBE dispose ms=${(performance.now() - __t).toFixed(0)}`); }
				expect({ end, stillMarks: await stillMarks(loop.count) }).toEqual({ end, stillMarks: false });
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
			await waitFor(() => loop.count() > 0, "the nested shell's first mark");
			{ const __t = performance.now(); await root.newSession(); console.log(`TIMINGPROBE newSession ms=${(performance.now() - __t).toFixed(0)}`); }
			Bun.gc(true);
			await Bun.sleep(300);
			Bun.gc(true);
			expect(await stillMarks(loop.count)).toBe(true);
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
			const id = await startJob(jobs, MAIN_AGENT_ID, "/bin/sleep 0.1");
			const jobShell = held.at(-1)?.shell;
			await waitFor(() => jobs.getJob(id)?.status !== "running", "the job's end");
			const loop = inEngineLoop("marks");
			await root.executeBash(loop.command);
			await waitFor(() => loop.count() > 0, "the loop's first mark");
			expect(held.find(run => run.command.includes(loop.command))?.shell).toBe(jobShell);
			expect(jobs.getJob(id)).toBeDefined();
			{ const __t = performance.now(); await root.dispose(); console.log(`TIMINGPROBE dispose ms=${(performance.now() - __t).toFixed(0)}`); }
			expect(await stillMarks(loop.count)).toBe(false);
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
		{ const __t = performance.now(); await root.newSession(); console.log(`TIMINGPROBE newSession ms=${(performance.now() - __t).toFixed(0)}`); }
		await expectAliveAfterCollection(pid);
		{ const __t = performance.now(); await root.dispose(); console.log(`TIMINGPROBE dispose ms=${(performance.now() - __t).toFixed(0)}`); }
		await expectAliveAfterCollection(pid);
	}, 30_000);

	// `o2ctl services add kept <pid>` adopts the program: the session-end reap leaves it, and
	// so must the shell that started it.
	it("with bash.reapBackground true, a `!` program adopted as a service outlives a switch and session end", async () => {
		const root = await createSession(true);
		const pid = await startProgram(root);
		vi.spyOn(services, "listRegisteredServicePids").mockResolvedValue([pid]);
		{ const __t = performance.now(); await root.newSession(); console.log(`TIMINGPROBE newSession ms=${(performance.now() - __t).toFixed(0)}`); }
		await expectAliveAfterCollection(pid);
		{ const __t = performance.now(); await root.dispose(); console.log(`TIMINGPROBE dispose ms=${(performance.now() - __t).toFixed(0)}`); }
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
			const id = await startJob(jobs, "Sub", loop.body);
			await waitFor(() => loop.count() > 0, "the job's first mark");
			{ const __t = performance.now(); await root.newSession(); console.log(`TIMINGPROBE newSession ms=${(performance.now() - __t).toFixed(0)}`); }
			Bun.gc(true);
			expect(await stillMarks(loop.count)).toBe(true);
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
			const id = await startJob(jobs, "Sub", job.body);
			const jobShell = held.at(-1)?.shell;
			const loop = inEngineLoop("marks");
			await root.executeBash(loop.command);
			await waitFor(() => job.count() > 0 && loop.count() > 0, "both loops' first marks");
			expect(held.find(run => run.command.includes(loop.command))?.shell).toBe(jobShell);
			{ const __t = performance.now(); await root.newSession(); console.log(`TIMINGPROBE newSession ms=${(performance.now() - __t).toFixed(0)}`); }
			expect(await stillMarks(loop.count)).toBe(true);
			await jobs.cancelAndReapOwnerJobs("Sub", Date.now() + 2_000);
			// With the setting on, the reaped row stays until it is evicted. Evict it, as the
			// manager does once its result is read.
			const row = jobs.getJob(id);
			if (row) expect(jobs.retireShellJob(id, row.generation)).toBe(true);
			expect(jobs.getJob(id)).toBeUndefined();
			expect(await stillMarks(loop.count)).toBe(false);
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
			await waitFor(() => loop.count() > 0, "the loop's first mark");
			expect(held.find(run => run.command.includes(loop.command))?.shell).toBe(jobShell);
			{ const __t = performance.now(); await root.newSession(); console.log(`TIMINGPROBE newSession ms=${(performance.now() - __t).toFixed(0)}`); }
			expect(await stillMarks(loop.count)).toBe(true);
			// `adoptService`'s own steps around the daemon's acknowledgement of the pid.
			const adoption = await shellJobController(jobs).prepareAdoption(pid, { ownerId: "Sub" });
			adoption?.confirm();
			vi.spyOn(services, "listRegisteredServicePids").mockResolvedValue([pid]);
			const id = adoption?.retire();
			expect(id).toBeDefined();
			expect(jobs.getJob(id!)).toBeUndefined();
			await expectAlive(pid);
			expect(await stillMarks(loop.count)).toBe(shellFate === "retained");
			{ const __t = performance.now(); await root.dispose(); console.log(`TIMINGPROBE dispose ms=${(performance.now() - __t).toFixed(0)}`); }
			await expectAliveAfterCollection(pid);
		},
		30_000,
	);
});