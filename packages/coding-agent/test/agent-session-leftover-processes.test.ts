import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import type { TextContent } from "@oh-my-pi/pi-ai";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { UnitSnapshot } from "@oh-my-pi/pi-coding-agent/daemon/daemon-types";
import { executeBash, heldShellProcesses, releaseShellSessions } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import * as sessionProcessesModule from "@oh-my-pi/pi-coding-agent/exec/session-processes";
import { BASH_SESSION_ENV, bashSessionTag } from "@oh-my-pi/pi-coding-agent/exec/session-processes";
import { cfgBashReapBackground } from "@oh-my-pi/pi-coding-agent/exec/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import * as services from "@oh-my-pi/pi-coding-agent/launch/services";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { cfgLaunchEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import * as natives from "@oh-my-pi/pi-natives";
import type { TaggedProcess } from "@oh-my-pi/pi-natives";
import { assistantMessage, useSessionHarness } from "./helpers/agent-session-8";
import { restoreEnvValue } from "./helpers/settings-test-state";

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

describe.skipIf(process.platform === "win32")("AgentSession leftover background processes", () => {
	const harness = useSessionHarness();
	let sessionManager: SessionManager;
	/** Leftover pids a case started, killed after it whatever it asserted. */
	const spawned: number[] = [];
	beforeAll(async () => {
		// Says that this process runs, under which tag, and its pid: the name of a file (see `taggedPids`).
		const report = 'await Bun.write(import.meta.dir + "/" + process.env.OMP_BASH_SESSION + "." + process.pid, "");\n';
		const scripts = {
			"sleeper.ts": `${report}await Bun.sleep(300_000);\n`,
			"parent.ts":
				'Bun.spawn([process.execPath, import.meta.dir + "/sleeper.ts", "sub-child"], { stdio: ["ignore", "ignore", "ignore"] });\n' +
				`${report}await Bun.sleep(300_000);\n`,
			// As `ovnfs start` does: setsid the daemon and exit. The daemon keeps the inherited tag.
			"daemonize.ts":
				'Bun.spawn([process.execPath, import.meta.dir + "/sleeper.ts", "daemon"], { detached: true, stdio: ["ignore", "ignore", "ignore"] }).unref();\n',
			// service (tagged) -> untagged wrapper (its env stripped, as macOS hides Apple-signed
			// binaries) -> tagged leaf the env scan sees but the tagged chain misses.
			"service-tree.ts":
				report +
				"const env: Record<string, string | undefined> = { ...process.env };\n" +
				"const sid = env.OMP_BASH_SESSION;\n" +
				"delete env.OMP_BASH_SESSION;\n" +
				`Bun.spawn(["sh", "-c", \`OMP_BASH_SESSION='\${sid}' '${process.execPath}' \${import.meta.dir}/sleeper.ts svc-leaf >/dev/null 2>&1\`], { env, stdio: ["ignore", "ignore", "ignore"] });\n` +
				"await Bun.sleep(300_000);\n",
		};
		for (const [name, body] of Object.entries(scripts)) await Bun.write(path.join(harness.cwd, name), body);
	});

	/**
	 * A main session whose agent never continues; `withServices` gives it the tool session service lookups use,
	 * `extensionRunner` its extension hooks.
	 */
	function createSession(
		options: {
			agentKind?: "sub";
			withServices?: boolean;
			extensionRunner?: ExtensionRunner;
			asyncJobManager?: AsyncJobManager;
			/** As a resumed session: an id this process did not mint, so an earlier process may have run it. */
			resumed?: boolean;
		} = {},
	) {
		const toolSession = options.withServices
			? ({ cwd: harness.cwd, getSessionId: () => sessionManager.getSessionId() } as ToolSession)
			: undefined;
		const created = harness.create({
			settings: { "todo.enabled": false },
			sessionManager: options.resumed
				? SessionManager.inMemory(harness.cwd, undefined, { sessionId: Bun.randomUUIDv7() })
				: undefined,
			config: {
				agentKind: options.agentKind,
				evalToolSession: toolSession,
				extensionRunner: options.extensionRunner,
				asyncJobManager: options.asyncJobManager,
			},
		});
		sessionManager = created.sessionManager;
		vi.spyOn(created.agent, "continue").mockResolvedValue();
		return created.session;
	}

	/** Runs `script` as a bash tool call of the session would: on its shell, tagged with its id. */
	async function runTagged(script: string): Promise<void> {
		const sessionId = sessionManager.getSessionId();
		const result = await executeBash(script, {
			cwd: harness.cwd,
			sessionKey: sessionId,
			env: { [BASH_SESSION_ENV]: bashSessionTag(sessionId) },
			timeout: 10_000,
		});
		expect(result.exitCode).toBe(0);
	}

	/** Pids of the session's bun leftovers: each names a file by the tag it inherited and its pid once it runs. */
	function taggedPids(): number[] {
		const tag = bashSessionTag(sessionManager.getSessionId());
		return Array.from(new Bun.Glob(`${tag}.*`).scanSync(harness.cwd), name => Number(name.slice(tag.length + 1)));
	}

	/**
	 * Those of `pids` that are alive, each read by itself. `natives.processInfo` reads the machine's whole process
	 * table instead, which takes as long as the machine has processes.
	 */
	function readProcesses(pids: number[]): TaggedProcess[] {
		return pids.flatMap(pid => {
			const proc = natives.Process.fromPid(pid);
			if (!proc) return [];
			const command = proc.args().join(" ");
			return {
				pid,
				ppid: proc.ppid ?? 0,
				sid: -1,
				startedAt: proc.startTime() ?? 0,
				command,
				// Only the table tells how a process takes SIGHUP; this one was started under `nohup`.
				ignoresHangup: command.endsWith("sleeper.ts nohup"),
				stopped: false,
			};
		});
	}

	/** What the tracker sees: env-tagged processes plus the externals the session's shells hold. */
	function sessionProcesses() {
		const held = heldShellProcesses(sessionManager.getSessionId()).map(proc => proc.pid);
		return readProcesses([...taggedPids(), ...held]);
	}

	/**
	 * Waits for the session process whose command ends with `suffix`; it is killed after the test. Only the case's own
	 * limit bounds the wait: how long bun takes to start depends on the machine.
	 */
	async function pidOf(suffix: string): Promise<number> {
		for (;;) {
			const pid = sessionProcesses().find(proc => proc.command.endsWith(suffix))?.pid;
			if (pid) {
				spawned.push(pid);
				return pid;
			}
			await Bun.sleep(10);
		}
	}

	/**
	 * Gives the case a process table of its own, the session's processes, for every read and kill of the product. Each
	 * native call reads the machine's whole table; the cases that do not call this cover those.
	 */
	function useOwnTable(): void {
		const tag = bashSessionTag(sessionManager.getSessionId());
		vi.spyOn(natives, "listProcessesWithEnvPrefix").mockImplementation((name, prefix) =>
			name === BASH_SESSION_ENV && tag.startsWith(prefix)
				? readProcesses(taggedPids()).map(proc => ({ ...proc, envValue: tag }))
				: [],
		);
		vi.spyOn(natives, "processInfo").mockImplementation(readProcesses);
		vi.spyOn(natives, "killProcessFamily").mockImplementation(pids => {
			for (const pid of pids) process.kill(pid, "SIGKILL");
			return pids.length;
		});
	}

	/**
	 * Leftovers of every shape. macOS hides the env of Apple-signed binaries, so env-tag cases run bun
	 * children; `/bin/sleep &` on the session's own shell is found through the shell's held pids instead.
	 */
	async function spawnLeftovers() {
		const bun = `'${process.execPath}'`;
		// Orphaned by its `sh` at once: reparented to init/launchd.
		await runTagged(`sh -c "${bun} sleeper.ts plain >/dev/null 2>&1 &"`);
		// The `(cd X && server &)` subshell form, with a descendant of its own.
		await runTagged(`(cd '${harness.cwd}' && ${bun} parent.ts sub >/dev/null 2>&1 &)`);
		await runTagged(`sh -c "nohup ${bun} sleeper.ts nohup >/dev/null 2>&1 &"`);
		await runTagged("/bin/sleep 304 >/dev/null 2>&1 &");
		// The shell's own `nohup` (case B) leaves SIGHUP unmasked: the shell's held pids say it.
		await runTagged("nohup /bin/sleep 305 >/dev/null 2>&1 &");
		return {
			plain: await pidOf("sleeper.ts plain"),
			sub: await pidOf("parent.ts sub"),
			subChild: await pidOf("sub-child"),
			nohup: await pidOf("sleeper.ts nohup"),
			held: await pidOf("/bin/sleep 304"),
			heldNohup: await pidOf("/bin/sleep 305"),
		};
	}

	/** Ends a text-only turn, settles, and returns the leftover reminders persisted so far. */
	async function stopTurn(session: AgentSession): Promise<string[]> {
		const msg = assistantMessage("done");
		session.agent.emitExternalEvent({ type: "message_end", message: msg });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [msg] });
		await session.waitForIdle();
		return sessionManager.getBranch().flatMap(entry => {
			if (entry.type !== "message" || entry.message.role !== "developer") return [];
			const content = Array.isArray(entry.message.content) ? (entry.message.content as TextContent[]) : [];
			return content.flatMap(item =>
				item.type === "text" && item.text.includes("Your bash calls left") ? [item.text] : [],
			);
		});
	}

	afterEach(() => {
		// Also whatever still carries the tag: a disposed session's shells stop listing what they held.
		for (const pid of [...spawned.splice(0), ...sessionProcesses().map(proc => proc.pid)]) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
	});

	// The cases with a limit of 120 s, the one that CI's runner sets, read the machine's whole process table, which
	// takes as long as the machine has processes. For those that start real processes the native read and kill are part
	// of the check; those with a stubbed table read it once, as their session ends.
	it("reminds the main agent once per leftover root, then kills `&` leftovers at session end, sparing nohup", async () => {
		const session = createSession();
		const { plain, sub, subChild, nohup, held, heldNohup } = await spawnLeftovers();

		const [first, ...rest] = await stopTurn(session);
		expect(rest).toEqual([]);
		for (const pid of [plain, sub, held]) expect(first).toContain(`pid ${pid} (&,`);
		for (const pid of [nohup, heldNohup]) expect(first).toContain(`pid ${pid} (nohup,`);
		// A root's descendants belong to it.
		expect(first).not.toContain(`pid ${subChild} `);
		expect(first).toContain("o2ctl services add <name> <pid>");
		expect(first).toContain("killed when this session ends");
		expect(first).toMatch(/NEVER adopt or kill\b.*self-managed daemon/);
		expect(first).toMatch(/`nohup`.*survive session cleanup/);
		expect(await stopTurn(session)).toHaveLength(1);

		await session.dispose();
		await waitFor(() => !alive(plain) && !alive(sub) && !alive(subChild) && !alive(held), "the `&` leftovers to die");
		expect([alive(nohup), alive(heldNohup)]).toEqual([true, true]);
	}, 120_000);

	it("reaps and reminds nothing with bash.reapBackground forced off, as non-interactive runs do", async () => {
		const session = createSession();
		cfgBashReapBackground.override(session.settings, false);
		const { plain, sub, subChild } = await spawnLeftovers();

		expect(await stopTurn(session)).toEqual([]);
		await session.dispose();
		expect([alive(plain), alive(sub), alive(subChild)]).toEqual([true, true, true]);
	});

	it("does not suggest adopting leftovers as services when service launch is disabled", async () => {
		const session = createSession();
		cfgLaunchEnabled.override(session.settings, false);
		const { plain } = await spawnLeftovers();

		const [reminder] = await stopTurn(session);
		expect(reminder).toContain(`pid ${plain} (&,`);
		expect(reminder).not.toContain("o2ctl services add");
		expect(reminder).toContain("stop them if no longer needed");
		await session.dispose();
	}, 120_000);

	it("leaves service processes out of the reminder and the session-end kill", async () => {
		const session = createSession({ withServices: true });
		useOwnTable();
		const { plain, sub, subChild } = await spawnLeftovers();
		vi.spyOn(services, "listServices").mockResolvedValue([{ pids: [sub] } as UnitSnapshot]);

		const [reminder] = await stopTurn(session);
		expect(reminder).not.toContain(`pid ${sub} `);
		expect(reminder).toContain(`pid ${plain} `);

		await session.dispose();
		await waitFor(() => !alive(plain), "the unregistered leftover to die");
		expect([alive(sub), alive(subChild)]).toEqual([true, true]);
	});

	it("leaves a tagged leaf under an untagged intermediate of a service alone", async () => {
		const session = createSession({ withServices: true });
		await runTagged(`'${process.execPath}' service-tree.ts >/dev/null 2>&1 &`);
		const service = await pidOf("service-tree.ts");
		const leaf = await pidOf("sleeper.ts svc-leaf");
		const wrapper = natives.Process.fromPid(leaf)?.ppid ?? 0;
		// The cleanup kills what `spawned` holds, and pid 0 there is the whole process group of the test run.
		expect(wrapper, "pid of the leaf's untagged parent").toBeGreaterThan(0);
		spawned.push(wrapper);
		expect(wrapper).not.toBe(service);
		vi.spyOn(services, "listServices").mockResolvedValue([{ pids: [service] } as UnitSnapshot]);

		expect(await stopTurn(session)).toEqual([]);
		await session.dispose();
		expect(alive(leaf)).toBe(true);
	}, 120_000);

	it("leaves a daemon that detached itself out of the reminder and the session-end kill", async () => {
		const session = createSession();
		await runTagged(`'${process.execPath}' daemonize.ts`);
		const daemon = await pidOf("sleeper.ts daemon");

		expect(await stopTurn(session)).toEqual([]);
		await session.dispose();
		expect(alive(daemon)).toBe(true);
	}, 120_000);

	/** A process of this session's tag for a stubbed scan; pids above 2^31 - 1, which no process can have. */
	function sentinel(n: number, ppid: number, command: string, tagged = true): TaggedProcess {
		return {
			pid: 2 ** 31 + n,
			ppid,
			sid: -1,
			startedAt: Date.now(),
			command,
			ignoresHangup: false,
			stopped: false,
			...(tagged ? { envValue: bashSessionTag(sessionManager.getSessionId()) } : {}),
		};
	}

	/** Registers a running async job whose externals are `pids()`, as the bash tool does; returns what ends it. */
	function registerJob(jobs: AsyncJobManager, pids: () => readonly number[]): () => void {
		const done = Promise.withResolvers<void>();
		jobs.register(
			"bash",
			"watcher",
			async () => {
				await done.promise;
				return "stopped";
			},
			{ process: { command: "while :; do sleep 20; done", cwd: harness.cwd, pids } },
		);
		return () => done.resolve();
	}

	/**
	 * Runs `check` with the process table and pid lookups stubbed, then restores them and `alsoRestore`, ends the job
	 * and disposes the session.
	 */
	async function withStubbedTable(
		jobs: AsyncJobManager,
		endJob: () => void,
		session: AgentSession,
		scan: () => TaggedProcess[],
		lookup: (pids: number[]) => TaggedProcess[],
		check: () => Promise<void>,
		alsoRestore: Array<{ mockRestore(): void }> = [],
	): Promise<void> {
		const spies = [
			vi.spyOn(natives, "listProcessesWithEnvPrefix").mockImplementation(scan),
			vi.spyOn(natives, "processInfo").mockImplementation(lookup),
			...alsoRestore,
		];
		try {
			await check();
		} finally {
			for (const spy of spies) spy.mockRestore();
			endJob();
			await jobs.dispose();
			await session.dispose();
		}
	}

	it("leaves out the child a running async job starts while the services are listed", async () => {
		const jobs = new AsyncJobManager({});
		const session = createSession({ withServices: true, asyncJobManager: jobs });
		const shell = 2 ** 31 + 10;
		const old = sentinel(1, shell, "sleep 20");
		const replacement = sentinel(2, shell, "sleep 20");
		const leftover = sentinel(3, 2 ** 31 + 11, "sleep 306");
		let table = [old, leftover];
		let jobPids = [old.pid];
		const endJob = registerJob(jobs, () => jobPids);
		// The watcher's child turns over while the daemon answers: the old one is gone and its replacement runs on.
		const listing = vi.spyOn(services, "listServices").mockImplementation(async () => {
			table = [replacement, leftover];
			jobPids = [replacement.pid];
			return [];
		});
		await withStubbedTable(
			jobs,
			endJob,
			session,
			() => table,
			() => [],
			async () => {
				const [reminder, ...rest] = await stopTurn(session);
				expect(rest).toEqual([]);
				expect(listing).toHaveBeenCalledTimes(1);
				expect(reminder).toContain(`pid ${leftover.pid} (&,`);
				expect(reminder).not.toContain(`pid ${replacement.pid}`);
				expect(reminder).not.toContain(`pid ${old.pid}`);
			},
			[listing],
		);
	}, 120_000);

	it("leaves out a child a running async job starts during the process-table scan", async () => {
		const jobs = new AsyncJobManager({});
		const session = createSession({ asyncJobManager: jobs });
		const child = sentinel(1, 2 ** 31 + 10, "sleep 20");
		const leftover = sentinel(2, 2 ** 31 + 11, "sleep 306");
		let jobPids: number[] = [];
		const endJob = registerJob(jobs, () => jobPids);
		await withStubbedTable(
			jobs,
			endJob,
			session,
			() => {
				// The watcher starts its next child while the table is read: the scan sees it, the pids read before it do not.
				jobPids = [child.pid];
				return [child, leftover];
			},
			() => [],
			async () => {
				const [reminder, ...rest] = await stopTurn(session);
				expect(rest).toEqual([]);
				expect(reminder).toContain(`pid ${leftover.pid} (&,`);
				expect(reminder).not.toContain(`pid ${child.pid}`);
			},
		);
	}, 120_000);

	it("leaves out a tagged child under an untagged wrapper a running async job starts during the scan", async () => {
		const jobs = new AsyncJobManager({});
		const session = createSession({ asyncJobManager: jobs });
		// The job's external is a wrapper the scan cannot see (its env stripped, as macOS hides Apple-signed binaries).
		const wrapper = sentinel(1, 2 ** 31 + 10, "env -i wrapper", false);
		const child = sentinel(2, wrapper.pid, "sleep 20");
		const leftover = sentinel(3, 2 ** 31 + 11, "sleep 306");
		let jobPids: number[] = [];
		const endJob = registerJob(jobs, () => jobPids);
		await withStubbedTable(
			jobs,
			endJob,
			session,
			() => {
				// The job starts the wrapper, and the wrapper its tagged child, while the table is read.
				jobPids = [wrapper.pid];
				return [child, leftover];
			},
			pids => (pids.includes(wrapper.pid) ? [wrapper] : []),
			async () => {
				const [reminder, ...rest] = await stopTurn(session);
				expect(rest).toEqual([]);
				expect(reminder).toContain(`pid ${leftover.pid} (&,`);
				expect(reminder).not.toContain(`pid ${child.pid}`);
			},
		);
	}, 120_000);

	/**
	 * Waits for the runs of earlier cases to end (a disposed session hands its shells over to retention): a
	 * run in flight, whatever started it, keeps every yield listing, and one that ends after a session id is
	 * minted makes the first yield of that session list once.
	 */
	async function settleRuns() {
		await waitFor(() => sessionProcessesModule.runsInFlight() === 0, "earlier runs to settle");
	}

	/** A listing that saw nothing of the session, counted and not run: each real one reads the host's process table. */
	function countListings(sawSessionProcess = false) {
		return vi
			.spyOn(sessionProcessesModule, "listLeftoverProcesses")
			.mockReturnValue({ roots: [], sawSessionProcess });
	}

	// If this regresses, every yield of the main agent reads every process's environment on the host: a second or
	// more on a host with tens of thousands of processes, before each turn's end is published.
	it("lists the process table at a yield only after a session run since this process minted the session id or a listing saw nothing", async () => {
		await settleRuns();
		const session = createSession();
		const listing = countListings();

		// This process minted the session id and ran nothing since: nothing of the session can exist.
		expect(await stopTurn(session)).toEqual([]);
		expect(await stopTurn(session)).toEqual([]);
		expect(listing).toHaveBeenCalledTimes(0);

		await runTagged("true");
		expect(await stopTurn(session)).toEqual([]);
		expect(await stopTurn(session)).toEqual([]);
		expect(listing).toHaveBeenCalledTimes(1);
		await session.dispose();
	});

	it("lists the process table once at the first yield of a resumed session, then only after a session run", async () => {
		await settleRuns();
		const session = createSession({ resumed: true });
		const listing = countListings();

		expect(await stopTurn(session)).toEqual([]);
		expect(await stopTurn(session)).toEqual([]);
		expect(listing).toHaveBeenCalledTimes(1);
		await session.dispose();
	});

	it("skips later empty listings after native PTY start throws synchronously", async () => {
		await settleRuns();
		const session = createSession();
		const listing = countListings();
		// Select the user-shell PTY path without requiring zsh. The native binding rejects
		// the invalid dimensions before invoking the executable.
		const shell = path.join(harness.cwd, "zsh");
		await fs.symlink("/bin/sh", shell);
		const originalShell = Bun.env.SHELL;
		const originalNoPty = Bun.env.PI_NO_PTY;
		try {
			Bun.env.SHELL = shell;
			delete Bun.env.PI_NO_PTY;
			await expect(
				executeBash("true", {
					cwd: harness.cwd,
					useUserShell: true,
					pty: { cols: -1, rows: 24, onChunk: () => {} },
				}),
			).rejects.toThrow("PtyArgvStartOptions.cols");
		} finally {
			restoreEnvValue("SHELL", originalShell);
			restoreEnvValue("PI_NO_PTY", originalNoPty);
		}

		const inFlightAfterThrow = sessionProcessesModule.runsInFlight();
		expect(await stopTurn(session)).toEqual([]);
		const listingsAfterFirstYield = listing.mock.calls.length;
		expect(await stopTurn(session)).toEqual([]);
		expect({
			inFlightAfterThrow,
			listingsAfterFirstYield,
			listingsAfterSecondYield: listing.mock.calls.length,
		}).toEqual({
			inFlightAfterThrow: 0,
			listingsAfterFirstYield: 1,
			listingsAfterSecondYield: 1,
		});
	}, 15_000);

	it("lists the process table at every yield while a run is in flight, which can spawn at any moment", async () => {
		await settleRuns();
		const session = createSession();
		const listing = countListings();
		const gate = path.join(harness.cwd, `inflight-${process.pid}`);
		// A command of another shell: in flight, holding nothing of this session, free to spawn at any moment.
		const running = executeBash(`while [ ! -f '${gate}' ]; do sleep 0.05; done`, {
			cwd: harness.cwd,
			sessionKey: "other-session",
			timeout: 20_000,
		});
		try {
			// The run counts from its child's spawn, not from the call: wait for it before the yields.
			await waitFor(() => sessionProcessesModule.runsInFlight() > 0, "the run to spawn its child");
			expect(await stopTurn(session)).toEqual([]);
			expect(await stopTurn(session)).toEqual([]);
			expect(listing).toHaveBeenCalledTimes(2);
		} finally {
			await Bun.write(gate, "");
			await running;
		}
		await session.dispose();
	}, 30_000);

	it("lists the process table at every yield while a listing sees a process of the session", async () => {
		await settleRuns();
		const session = createSession({ resumed: true });
		const listing = countListings(true);

		expect(await stopTurn(session)).toEqual([]);
		expect(await stopTurn(session)).toEqual([]);
		expect(listing).toHaveBeenCalledTimes(2);
		await session.dispose();
	});

	it("lists the process table at every yield while an async job runs, also one that started after a quiet yield", async () => {
		const jobs = new AsyncJobManager({});
		await settleRuns();
		const session = createSession({ asyncJobManager: jobs });
		const listing = countListings();
		expect(await stopTurn(session)).toEqual([]);
		expect(listing).toHaveBeenCalledTimes(0);
		const endJob = registerJob(jobs, () => []);
		try {
			// The job's script can start a process without another bash call.
			expect(await stopTurn(session)).toEqual([]);
			expect(await stopTurn(session)).toEqual([]);
			expect(listing).toHaveBeenCalledTimes(2);
		} finally {
			endJob();
			await jobs.dispose();
			await session.dispose();
		}
	});

	// The cases below reach a leftover only through a later yield's listing: each fails if that yield skips it.
	// Their limits are for starting real processes; the process table is the case's own, except where the limit is 120 s.
	it("reminds about a leftover a bash run started after a yield that found none, and kills it at session end", async () => {
		const session = createSession();
		expect(await stopTurn(session)).toEqual([]);

		await runTagged(`sh -c "'${process.execPath}' sleeper.ts plain >/dev/null 2>&1 &"`);
		const plain = await pidOf("sleeper.ts plain");
		const [reminder, ...rest] = await stopTurn(session);
		expect(rest).toEqual([]);
		expect(reminder).toContain(`pid ${plain} (&,`);

		await session.dispose();
		await waitFor(() => !alive(plain), "the `&` leftover to die");
	}, 120_000);

	it("reminds about a process a user shell command left on the session's shell after a yield that found none", async () => {
		const session = createSession();
		useOwnTable();
		expect(await stopTurn(session)).toEqual([]);

		// The user's `!` command runs on the session's shell, which holds what it leaves; it issues no bash tool tag.
		const result = await session.executeBash("/bin/sleep 307 >/dev/null 2>&1 &");
		expect(result.exitCode).toBe(0);
		const held = await pidOf("/bin/sleep 307");
		const [reminder, ...rest] = await stopTurn(session);
		expect(rest).toEqual([]);
		expect(reminder).toContain(`pid ${held} `);
		await session.dispose();
	}, 30_000);

	it("reminds about a process whose tag was taken before a yield and that started after it", async () => {
		const session = createSession();
		useOwnTable();
		const sessionId = sessionManager.getSessionId();
		// As a bash tool call does: the session's tag is read when the call starts, and the call may wait on earlier
		// work before it spawns anything.
		const env = { [BASH_SESSION_ENV]: bashSessionTag(sessionId) };
		expect(await stopTurn(session)).toEqual([]);

		const result = await executeBash(`sh -c "'${process.execPath}' sleeper.ts late >/dev/null 2>&1 &"`, {
			cwd: harness.cwd,
			sessionKey: sessionId,
			env,
			timeout: 10_000,
		});
		expect(result.exitCode).toBe(0);
		const late = await pidOf("sleeper.ts late");
		const [reminder, ...rest] = await stopTurn(session);
		expect(rest).toEqual([]);
		expect(reminder).toContain(`pid ${late} (&,`);
		await session.dispose();
	}, 30_000);

	it("reminds about a process spawned after a quiet yield while its launching command is still running", async () => {
		await settleRuns();
		const settings = await Settings.init();
		const session = createSession({ resumed: true });
		const listing = vi.spyOn(sessionProcessesModule, "listLeftoverProcesses");
		const allowSpawn = Promise.withResolvers<void>();
		const endGate = path.join(harness.cwd, `end-${process.pid}`);
		const tag = bashSessionTag(sessionManager.getSessionId());
		vi.spyOn(Settings, "init").mockImplementationOnce(async () => {
			await allowSpawn.promise;
			return settings;
		});
		const running = executeBash(
			`sh -c "OMP_BASH_SESSION='${tag}' '${process.execPath}' sleeper.ts spawned >/dev/null 2>&1 &"; ` +
				`while [ ! -f '${endGate}' ]; do sleep 0.05; done`,
			{ cwd: harness.cwd, sessionKey: "other-session", timeout: 30_000 },
		);
		try {
			// The resumed session's first yield scans and finds nothing. A second yield while
			// still waiting for the executor's settings can reuse that empty listing.
			expect(await stopTurn(session)).toEqual([]);
			expect(listing).toHaveBeenCalledTimes(1);
			expect(await stopTurn(session)).toEqual([]);
			expect(listing).toHaveBeenCalledTimes(1);

			allowSpawn.resolve();
			const spawned = await pidOf("sleeper.ts spawned");
			expect(await stopTurn(session)).toEqual([expect.stringContaining(`pid ${spawned} (&,`)]);
		} finally {
			allowSpawn.resolve();
			await Bun.write(endGate, "");
			await running;
			await session.dispose();
		}
	}, 120_000);

	it("reminds about a released shell's background job once retention publishes the shell", async () => {
		const session = createSession();
		useOwnTable();
		const sessionId = sessionManager.getSessionId();
		// A user `!` command leaves an untagged process its shell holds: between `releaseShellSessions`
		// dropping the shell and retention publishing it, the process is in neither map and no scan sees it.
		const result = await session.executeBash("/bin/sleep 312 >/dev/null 2>&1 &");
		expect(result.exitCode).toBe(0);
		const held = await pidOf("/bin/sleep 312");

		const publish = Promise.withResolvers<void>();
		const countBackgroundJobs = natives.Shell.prototype.liveBackgroundJobCount;
		vi.spyOn(natives.Shell.prototype, "liveBackgroundJobCount").mockImplementationOnce(async function (
			this: natives.Shell,
		) {
			await publish.promise;
			return countBackgroundJobs.call(this);
		});
		try {
			releaseShellSessions(sessionId);
			expect(heldShellProcesses(sessionId)).toEqual([]);
			expect(await stopTurn(session)).toEqual([]);

			publish.resolve();
			await waitFor(
				() => heldShellProcesses(sessionId).some(proc => proc.pid === held),
				"retention to publish the shell",
			);
			expect(await stopTurn(session)).toEqual([expect.stringContaining(`pid ${held} `)]);
		} finally {
			publish.resolve();
			await session.dispose();
		}
	}, 30_000);

	it("reminds about a running job's child once the job has ended", async () => {
		const jobs = new AsyncJobManager({});
		const session = createSession({ asyncJobManager: jobs });
		const child = sentinel(1, 2 ** 31 + 10, "sleep 308 &");
		let jobPids = [child.pid];
		const endJob = registerJob(jobs, () => jobPids);
		await withStubbedTable(
			jobs,
			() => {},
			session,
			() => [child],
			() => [],
			async () => {
				// The job's own child is left out while the job runs.
				expect(await stopTurn(session)).toEqual([]);
				jobPids = [];
				endJob();
				await waitFor(() => jobs.getAllJobs().every(job => job.status !== "running"), "the job to end");
				const [reminder, ...rest] = await stopTurn(session);
				expect(rest).toEqual([]);
				expect(reminder).toContain(`pid ${child.pid} (&,`);
			},
		);
	}, 120_000);

	it("reminds about the child of an earlier omp of the session once that omp has exited", async () => {
		const jobs = new AsyncJobManager({});
		// A resumed session, and a process another omp started under its id while that omp still runs beside it.
		const session = createSession({ asyncJobManager: jobs, resumed: true });
		const owner = 2 ** 31 + 20;
		const child: TaggedProcess = {
			...sentinel(1, 2 ** 31 + 21, "sleep 309"),
			envValue: `${sessionManager.getSessionId()}@${owner}`,
		};
		let ownerAlive = true;
		const ownerProcess = { ...sentinel(2, 1, "omp"), pid: owner, startedAt: child.startedAt - 1_000 };
		await withStubbedTable(
			jobs,
			() => {},
			session,
			() => [child],
			pids => (ownerAlive && pids.includes(owner) ? [ownerProcess] : []),
			async () => {
				expect(await stopTurn(session)).toEqual([]);
				ownerAlive = false;
				const [reminder, ...rest] = await stopTurn(session);
				expect(rest).toEqual([]);
				expect(reminder).toContain(`pid ${child.pid} (&,`);
			},
		);
	}, 120_000);

	it("does not remind subagents", async () => {
		const session = createSession({ agentKind: "sub" });
		await spawnLeftovers();
		expect(await stopTurn(session)).toEqual([]);
		await session.dispose();
	}, 120_000);

	it("still runs session_stop hooks when listing the leftovers throws, and lists again at the next yield", async () => {
		// As a native addon built before `listProcessesWithEnvPrefix` existed does.
		await settleRuns();
		const listing = vi.spyOn(sessionProcessesModule, "listLeftoverProcesses").mockImplementation(() => {
			throw new TypeError("listProcessesWithEnvPrefix is not a function");
		});
		const extensionRunner = {
			emit: vi.fn().mockResolvedValue(undefined),
			emitBeforeAgentStart: vi.fn().mockResolvedValue(undefined),
			hasHandlers: vi.fn((eventType: string) => eventType === "session_stop"),
			hasHandlersThatMaySwitchModel: () => false,
			emitSessionStop: vi.fn().mockResolvedValue(undefined),
		} as unknown as ExtensionRunner;
		// A resumed session: its first yield lists.
		const session = createSession({ extensionRunner, resumed: true });

		expect(await stopTurn(session)).toEqual([]);
		expect(listing).toHaveBeenCalledTimes(1);
		expect(extensionRunner.emitSessionStop).toHaveBeenCalledTimes(1);
		// A listing that failed tells nothing: the next yield lists again.
		expect(await stopTurn(session)).toEqual([]);
		expect(listing).toHaveBeenCalledTimes(2);
		await session.dispose();
	});
});
