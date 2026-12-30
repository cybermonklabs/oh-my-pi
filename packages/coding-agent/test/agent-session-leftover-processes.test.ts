import * as path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import type { TextContent } from "@oh-my-pi/pi-ai";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { executeBash, heldShellProcesses } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import * as sessionProcessesModule from "@oh-my-pi/pi-coding-agent/exec/session-processes";
import { BASH_SESSION_ENV, bashSessionTag } from "@oh-my-pi/pi-coding-agent/exec/session-processes";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import * as services from "@oh-my-pi/pi-coding-agent/launch/services";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-hub-types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { cfgLaunchEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import * as natives from "@oh-my-pi/pi-natives";
import type { TaggedProcess } from "@oh-my-pi/pi-natives";
import { assistantMessage, useSessionHarness } from "./helpers/agent-session-8";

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

/** How long each stubbed process-table read takes in the rows below. */
const SLOW_SCAN_MS = 1_500;

/**
 * Longest turn of the event loop the session may hold while a process-table read runs. One synchronous read of a
 * real table of about 28,000 processes held the thread for 0.5 to 0.9 s, so a single read left on the thread fails.
 */
const LOOP_GAP_LIMIT_MS = 250;

/** Blocks this thread for `ms`, as a synchronous native call that waits on the kernel does. */
function blockThread(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Longest wait between event-loop turns from the call until the returned stop is called. Real time on purpose: a
 * blocked thread stops fake timers too, so only the wall clock shows how long the loop waited.
 */
function recordLoopGaps(): () => number {
	let last = performance.now();
	let longest = 0;
	const tick = setInterval(() => {
		const now = performance.now();
		longest = Math.max(longest, now - last);
		last = now;
	}, 5);
	return () => {
		clearInterval(tick);
		return Math.max(longest, performance.now() - last);
	};
}

/**
 * Makes every process-table read of the addon take {@link SLOW_SCAN_MS} of real time and return `table` (a lookup:
 * the asked pids in it): a synchronous export on the calling thread, a promise export off it, as the native pool
 * runs it. An addon without the promise exports gets only the synchronous fakes.
 */
function slowTable(table: TaggedProcess[]): Array<{ mockRestore(): void }> {
	const lookup = (pids: number[]) => table.filter(proc => pids.includes(proc.pid));
	const reads = {
		listProcessesWithEnvPrefix: () => (blockThread(SLOW_SCAN_MS), table),
		processInfo: (pids: number[]) => (blockThread(SLOW_SCAN_MS), lookup(pids)),
		listProcessesWithEnvPrefixAsync: async () => (await Bun.sleep(SLOW_SCAN_MS), table),
		processInfoAsync: async (pids: number[]) => (await Bun.sleep(SLOW_SCAN_MS), lookup(pids)),
	};
	return Object.entries(reads)
		.filter(([name]) => name in natives)
		.map(([name, read]) => vi.spyOn(natives as Record<string, unknown>, name).mockImplementation(read as never));
}

describe.skipIf(process.platform === "win32")("AgentSession leftover background processes", () => {
	const harness = useSessionHarness();
	let sessionManager: SessionManager;
	/** Leftover pids a case started, killed after it whatever it asserted. */
	const spawned: number[] = [];
	/**
	 * Rows with real processes read the host's real process table, which takes seconds on a host with tens of
	 * thousands of processes, and the slow-read row waits for several stubbed reads in a row; the session's own reads
	 * run off the JS thread, so the test timer runs through them.
	 */
	const SLOW_ROW_TIMEOUT_MS = 60_000;
	beforeAll(async () => {
		const scripts = {
			"sleeper.ts": "await Bun.sleep(300_000);\n",
			"parent.ts":
				'Bun.spawn([process.execPath, import.meta.dir + "/sleeper.ts", "sub-child"], { stdio: ["ignore", "ignore", "ignore"] });\nawait Bun.sleep(300_000);\n',
			// As `ovnfs start` does: setsid the daemon and exit. The daemon keeps the inherited tag.
			"daemonize.ts":
				'Bun.spawn([process.execPath, import.meta.dir + "/sleeper.ts", "daemon"], { detached: true, stdio: ["ignore", "ignore", "ignore"] }).unref();\n',
			// service (tagged) -> untagged wrapper (its env stripped, as macOS hides Apple-signed
			// binaries) -> tagged leaf the env scan sees but the tagged chain misses.
			"service-tree.ts":
				"const env: Record<string, string | undefined> = { ...process.env };\n" +
				"const sid = env.OMP_BASH_SESSION;\n" +
				"delete env.OMP_BASH_SESSION;\n" +
				`Bun.spawn(["sh", "-c", \`OMP_BASH_SESSION='\${sid}' '${process.execPath}' \${import.meta.dir}/sleeper.ts svc-leaf >/dev/null 2>&1\`], { env, stdio: ["ignore", "ignore", "ignore"] });\n` +
				"await Bun.sleep(300_000);\n",
		};
		for (const [name, body] of Object.entries(scripts)) await Bun.write(path.join(harness.cwd, name), body);
	});

	/** A session whose agent never continues, with an initially empty service registry. */
	function createSession(
		options: {
			agentKind?: "sub";
			backgroundLifecycle?: ToolSession["backgroundLifecycle"];
			extensionRunner?: ExtensionRunner;
			asyncJobManager?: AsyncJobManager;
			settings?: Readonly<Record<string, unknown>>;
		} = {},
	) {
		const manager = SessionManager.inMemory(harness.cwd);
		const settings = Settings.isolated({ "todo.enabled": false, ...options.settings });
		const toolSession: ToolSession = {
			cwd: harness.cwd,
			settings,
			hasUI: false,
			backgroundLifecycle: options.backgroundLifecycle ?? "interactive",
			getSessionId: () => manager.getSessionId(),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
		};
		vi.spyOn(services, "listRegisteredServicePids").mockResolvedValue([]);
		const created = harness.create({
			sessionManager: manager,
			config: {
				settings,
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

	/** What the tracker sees: env-tagged processes plus the externals the session's shells hold. */
	function sessionProcesses() {
		const sessionId = sessionManager.getSessionId();
		const held = heldShellProcesses(sessionId).map(proc => proc.pid);
		const tag = bashSessionTag(sessionId);
		const tagged = natives.listProcessesWithEnvPrefix(BASH_SESSION_ENV, tag).filter(proc => proc.envValue === tag);
		return [...tagged, ...natives.processInfo(held)];
	}

	/** Waits for the session process whose command ends with `suffix`; it is killed after the test. */
	async function pidOf(suffix: string): Promise<number> {
		let pid = 0;
		await waitFor(() => {
			pid = sessionProcesses().find(proc => proc.command.endsWith(suffix))?.pid ?? 0;
			return pid > 0;
		}, suffix);
		spawned.push(pid);
		return pid;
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
				item.type === "text" && item.text.includes("unregistered background process") ? [item.text] : [],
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

	it(
		"reminds once per leftover root and reaps owned families at session end, including nohup",
		async () => {
			const session = createSession();
			const { plain, sub, subChild, nohup, held, heldNohup } = await spawnLeftovers();

			const [first, ...rest] = await stopTurn(session);
			expect(rest).toEqual([]);
			for (const pid of [plain, sub, held]) expect(first).toContain(`pid ${pid} (&,`);
			for (const pid of [nohup, heldNohup]) expect(first).toContain(`pid ${pid} (nohup,`);
			// A root's descendants belong to it.
			expect(first).not.toContain(`pid ${subChild} `);
			expect(first).toContain("o2ctl services add <name> <pid>");
			expect(first).toContain("survive turns, not session end, including `nohup`");
			expect(first).toMatch(/NEVER adopt or kill\b.*self-managed daemon/);
			expect(await stopTurn(session)).toHaveLength(1);

			await session.dispose();
			const pids = [plain, sub, subChild, held, nohup, heldNohup];
			await waitFor(() => pids.every(pid => !alive(pid)), "all unregistered leftovers to die");
		},
		SLOW_ROW_TIMEOUT_MS,
	);

	it.each([undefined, "sub"] as const)(
		"never scans, reminds or reaps under an external host (%s)",
		async agentKind => {
			const session = createSession({ backgroundLifecycle: "externalHost", agentKind });
			const leftovers = await spawnLeftovers();
			const scan = vi.spyOn(sessionProcessesModule, "listLeftoverProcesses");

			expect(await stopTurn(session)).toEqual([]);
			await session.dispose();
			expect(scan).not.toHaveBeenCalled();
			expect(Object.values(leftovers).every(alive)).toBe(true);
		},
		SLOW_ROW_TIMEOUT_MS,
	);

	it.each([undefined, "sub"] as const)(
		"never scans, reminds or reaps on an interactive host with bash.reapBackground off (%s)",
		async agentKind => {
			const session = createSession({ agentKind, settings: { "bash.reapBackground": false } });
			const leftovers = await spawnLeftovers();
			const scan = vi.spyOn(natives, "listProcessesWithEnvPrefixAsync");

			expect(await stopTurn(session)).toEqual([]);
			await session.dispose();
			expect(scan).not.toHaveBeenCalled();
			expect(Object.values(leftovers).every(alive)).toBe(true);
		},
		SLOW_ROW_TIMEOUT_MS,
	);

	it.each([undefined, true])(
		"scans, reminds and reaps with bash.reapBackground %p",
		async reapBackground => {
			const session = createSession(
				reapBackground === undefined ? {} : { settings: { "bash.reapBackground": reapBackground } },
			);
			await runTagged("/bin/sleep 307 >/dev/null 2>&1 &");
			const leftover = await pidOf("/bin/sleep 307");
			const scan = vi.spyOn(natives, "listProcessesWithEnvPrefixAsync");

			const [reminder, ...rest] = await stopTurn(session);
			expect(rest).toEqual([]);
			expect(reminder).toContain(`pid ${leftover} (&,`);
			await session.dispose();
			expect(scan).toHaveBeenCalled();
			await waitFor(() => !alive(leftover), "the unregistered leftover to die");
		},
		SLOW_ROW_TIMEOUT_MS,
	);

	/**
	 * A main session that owns `jobs`, as the SDK sets one up, with the real bash tool on its
	 * tool session: a `cmd &` the tool starts is a shell-child job owned by the main agent.
	 */
	function createBashSession(settings: Readonly<Record<string, unknown>>) {
		const manager = SessionManager.inMemory(harness.cwd);
		const jobs = new AsyncJobManager({ backgroundLifecycle: "interactive" });
		const sessionSettings = Settings.isolated({
			"todo.enabled": false,
			"bashInterceptor.enabled": false,
			...settings,
		});
		const toolSession: ToolSession = {
			cwd: harness.cwd,
			settings: sessionSettings,
			hasUI: false,
			backgroundLifecycle: "interactive",
			asyncJobManager: jobs,
			getAgentId: () => MAIN_AGENT_ID,
			getSessionId: () => manager.getSessionId(),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
		};
		vi.spyOn(services, "listRegisteredServicePids").mockResolvedValue([]);
		const created = harness.create({
			sessionManager: manager,
			config: {
				settings: sessionSettings,
				evalToolSession: toolSession,
				ownedAsyncJobManager: jobs,
				agentId: MAIN_AGENT_ID,
			},
		});
		sessionManager = created.sessionManager;
		return { session: created.session, jobs, tool: new BashTool(toolSession) };
	}

	it.each([
		[false, "keeps"],
		[undefined, "kills"],
		[true, "kills"],
	] as const)(
		"with bash.reapBackground %p, session end %s a bash tool `&` child",
		async (reapBackground, fate) => {
			const { session, jobs, tool } = createBashSession(
				reapBackground === undefined ? {} : { "bash.reapBackground": reapBackground },
			);
			const result = await tool.execute("bg", { command: "/bin/sleep 308 >/dev/null 2>&1 &" });
			const [job] = result.details?.backgroundJobs ?? [];
			if (!job) throw new Error("the `&` child was not published as a job");
			expect(jobs.getJob(job.id)?.origin).toBe("shellChild");
			let child = 0;
			await waitFor(() => {
				const pids = [...(jobs.getJob(job.id)?.process?.pids() ?? [])];
				child = natives.processInfo(pids).find(proc => proc.command.includes("sleep 308"))?.pid ?? 0;
				return child > 0;
			}, "the `&` child's pid");
			spawned.push(child);

			await session.dispose();
			if (fate === "kills") {
				await waitFor(() => !alive(child), "the `&` child to die");
			} else {
				// Survival is real OS process state with no event to await: sample it for 1 s. On a head
				// that kills it, the child is gone at the first sample.
				for (let i = 0; i < 10; i++) {
					expect(alive(child)).toBe(true);
					await Bun.sleep(100);
				}
			}
			// The notice tells the agent which of the two happens.
			const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
			if (fate === "kills") {
				expect(text).toContain("Killed at session end unless registered.");
			} else {
				expect(text).toContain("Keeps running after the session ends, unless only shell builtins are running.");
				expect(text).not.toContain("Killed at session end");
			}
		},
		SLOW_ROW_TIMEOUT_MS,
	);

	it.each([
		[false, "keeps"],
		[undefined, "kills"],
		[true, "kills"],
	] as const)(
		"with bash.reapBackground %p, session end %s a bash tool `nohup` child",
		async (reapBackground, fate) => {
			const { session, tool } = createBashSession(
				reapBackground === undefined ? {} : { "bash.reapBackground": reapBackground },
			);
			await tool.execute("nohup", { command: "nohup /bin/sleep 309 >/dev/null 2>&1 &" });
			const child = await pidOf("/bin/sleep 309");

			await session.dispose();
			if (fate === "kills") {
				await waitFor(() => !alive(child), "the `nohup` child to die");
			} else {
				// Survival is real OS process state with no event to await: sample it for 1 s.
				for (let i = 0; i < 10; i++) {
					expect(alive(child)).toBe(true);
					await Bun.sleep(100);
				}
			}
		},
		SLOW_ROW_TIMEOUT_MS,
	);

	it(
		"does not suggest adopting leftovers as services when service launch is disabled",
		async () => {
			const session = createSession();
			cfgLaunchEnabled.override(session.settings, false);
			const { plain } = await spawnLeftovers();

			const [reminder] = await stopTurn(session);
			expect(reminder).toContain(`pid ${plain} (&,`);
			expect(reminder).not.toContain("o2ctl services add");
			expect(reminder).toContain("stop it if no longer needed");
			await session.dispose();
		},
		SLOW_ROW_TIMEOUT_MS,
	);

	it(
		"leaves service processes out of the reminder and the session-end kill",
		async () => {
			const session = createSession();
			const { plain, sub, subChild } = await spawnLeftovers();
			vi.spyOn(services, "listRegisteredServicePids").mockResolvedValue([sub]);

			const [reminder] = await stopTurn(session);
			expect(reminder).not.toContain(`pid ${sub} `);
			expect(reminder).toContain(`pid ${plain} `);

			await session.dispose();
			await waitFor(() => !alive(plain), "the unregistered leftover to die");
			expect([alive(sub), alive(subChild)]).toEqual([true, true]);
		},
		SLOW_ROW_TIMEOUT_MS,
	);

	it(
		"rechecks registrations on /new before reaping the outgoing session's leftovers",
		async () => {
			const session = createSession();
			await runTagged("nohup /bin/sleep 311 >/dev/null 2>&1 & /bin/sleep 312 >/dev/null 2>&1 &");
			const unregistered = await pidOf("/bin/sleep 311");
			const adopted = await pidOf("/bin/sleep 312");
			const [reminder] = await stopTurn(session);
			expect(reminder).toContain(`pid ${adopted} `);
			vi.spyOn(services, "listRegisteredServicePids").mockResolvedValue([adopted]);

			expect(await session.newSession()).toBe(true);
			await waitFor(() => !alive(unregistered), "the previous session's nohup leftover to die");
			expect(alive(adopted)).toBe(true);
		},
		SLOW_ROW_TIMEOUT_MS,
	);

	it(
		"leaves a tagged leaf under an untagged intermediate of a service alone",
		async () => {
			const session = createSession();
			await runTagged(`'${process.execPath}' service-tree.ts >/dev/null 2>&1 &`);
			const service = await pidOf("service-tree.ts");
			const leaf = await pidOf("sleeper.ts svc-leaf");
			const wrapper = natives.processInfo([leaf])[0]?.ppid ?? 0;
			spawned.push(wrapper);
			expect(wrapper).not.toBe(service);
			vi.spyOn(services, "listRegisteredServicePids").mockResolvedValue([service]);

			expect(await stopTurn(session)).toEqual([]);
			await session.dispose();
			expect(alive(leaf)).toBe(true);
		},
		SLOW_ROW_TIMEOUT_MS,
	);

	it(
		"leaves a daemon that detached itself out of the reminder and the session-end kill",
		async () => {
			const session = createSession();
			await runTagged(`'${process.execPath}' daemonize.ts`);
			const daemon = await pidOf("sleeper.ts daemon");

			expect(await stopTurn(session)).toEqual([]);
			await session.dispose();
			expect(alive(daemon)).toBe(true);
		},
		SLOW_ROW_TIMEOUT_MS,
	);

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
			vi.spyOn(natives, "listProcessesWithEnvPrefixAsync").mockImplementation(async () => scan()),
			vi.spyOn(natives, "processInfoAsync").mockImplementation(async pids => lookup(pids)),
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

	it("holds back a daemon that escaped a running job's tree until the job ends", async () => {
		const jobs = new AsyncJobManager({});
		const session = createSession({ asyncJobManager: jobs });
		const earlier = sentinel(1, 1, "sleep 306");
		const endJob = registerJob(jobs, () => []);
		// Double-forked out of the job (Chrome's crashpad handler): reparented to init.
		const daemon = { ...sentinel(2, 1, "chrome_crashpad_handler"), startedAt: Date.now() + 1 };
		await withStubbedTable(
			jobs,
			endJob,
			session,
			() => [earlier, daemon],
			() => [],
			async () => {
				const [during] = await stopTurn(session);
				expect(during).toContain(`pid ${earlier.pid} (&,`);
				expect(during).not.toContain(`pid ${daemon.pid}`);

				endJob();
				await jobs.waitForAll();
				const [, after, ...rest] = await stopTurn(session);
				expect(rest).toEqual([]);
				expect(after).toContain(`pid ${daemon.pid} (&,`);
				expect(after).not.toContain(`pid ${earlier.pid}`);
			},
		);
	});

	it("leaves out the child a running async job starts while the services are listed", async () => {
		const jobs = new AsyncJobManager({});
		const session = createSession({ asyncJobManager: jobs });
		const shell = 2 ** 31 + 10;
		const old = sentinel(1, shell, "sleep 20");
		const replacement = sentinel(2, shell, "sleep 20");
		const leftover = sentinel(3, 2 ** 31 + 11, "sleep 306");
		let table = [old, leftover];
		let jobPids = [old.pid];
		const endJob = registerJob(jobs, () => jobPids);
		// The watcher's child turns over while the daemon answers: the old one is gone and its replacement runs on.
		const listing = vi.spyOn(services, "listRegisteredServicePids").mockImplementation(async () => {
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
	});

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
	});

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
	});

	it(
		"does not remind subagents",
		async () => {
			const session = createSession({ agentKind: "sub" });
			await spawnLeftovers();
			expect(await stopTurn(session)).toEqual([]);
		},
		SLOW_ROW_TIMEOUT_MS,
	);

	it(
		"keeps the event loop turning while a slow process-table read runs",
		async () => {
			const session = createSession();
			const leftover = sentinel(1, 1, "sleep 306");
			const spies = slowTable([leftover]);
			try {
				const started = performance.now();
				const stop = recordLoopGaps();
				const [reminder, ...rest] = await stopTurn(session);
				const longestGap = stop();
				expect(rest).toEqual([]);
				expect(reminder).toContain(`pid ${leftover.pid} (&,`);
				// The slow read ran inside the measured window, and no turn of the loop waited for it.
				expect(performance.now() - started).toBeGreaterThanOrEqual(SLOW_SCAN_MS);
				expect(longestGap).toBeLessThan(LOOP_GAP_LIMIT_MS);
			} finally {
				for (const spy of spies) spy.mockRestore();
				await session.dispose();
			}
		},
		SLOW_ROW_TIMEOUT_MS,
	);

	/** Stubs every process-table read to wait for the returned release, then list `leftover`; family kills kill nothing. */
	function heldTable(leftover: TaggedProcess) {
		const read = Promise.withResolvers<void>();
		const scan = vi
			.spyOn(natives, "listProcessesWithEnvPrefixAsync")
			.mockImplementation(async () => (await read.promise, [leftover]));
		const kill = vi.spyOn(natives, "killProcessFamilyAsync").mockResolvedValue(0);
		return { release: () => read.resolve(), scan, spies: [scan, kill] };
	}

	/** The leftover reminders among the messages `appendMessage` was called with. */
	function remindersIn(calls: unknown[][]): unknown[] {
		return calls.filter(([message]) => JSON.stringify(message).includes("unregistered background process"));
	}

	it("drops the reminder of a process-table read that outlives its session", async () => {
		const session = createSession();
		const table = heldTable(sentinel(1, 1, "sleep 306"));
		const appended = vi.spyOn(sessionManager, "appendMessage");
		try {
			const turn = stopTurn(session);
			await waitFor(() => table.scan.mock.calls.length > 0, "the reminder's process-table read");
			const disposed = session.dispose();
			await waitFor(() => session.isDisposed, "the session to begin its dispose");
			table.release();
			await disposed;
			await turn;
			expect(remindersIn(appended.mock.calls)).toEqual([]);
		} finally {
			for (const spy of [...table.spies, appended]) spy.mockRestore();
		}
	});

	it("drops the reminder of a process-table read that an abort overtakes", async () => {
		const session = createSession();
		const table = heldTable(sentinel(1, 1, "sleep 306"));
		const appended = vi.spyOn(sessionManager, "appendMessage");
		try {
			const turn = stopTurn(session);
			await waitFor(() => table.scan.mock.calls.length > 0, "the reminder's process-table read");
			const aborted = session.abort();
			table.release();
			await aborted;
			await turn;
			expect(remindersIn(appended.mock.calls)).toEqual([]);
		} finally {
			for (const spy of [...table.spies, appended]) spy.mockRestore();
			await session.dispose();
		}
	});

	it("lets a project move freeze a session whose leftover listing outlasts the move's deadline", async () => {
		const session = createSession();
		const read = Promise.withResolvers<void>();
		const scan = vi.spyOn(natives, "listProcessesWithEnvPrefixAsync").mockImplementation(async () => {
			await read.promise;
			return [];
		});
		const deadline = new AbortController();
		session.holdProjectMoveInput();
		try {
			const safePoint = session.awaitProjectMoveSafePoint(deadline.signal);
			await waitFor(() => scan.mock.calls.length > 0, "the safe point's process-table read");
			deadline.abort(new DOMException("The operation timed out.", "TimeoutError"));
			read.resolve();
			await safePoint;
		} finally {
			scan.mockRestore();
			session.releaseProjectMoveInput();
			await session.dispose();
		}
	});

	it("still runs session_stop hooks when listing the leftovers throws", async () => {
		// As a native addon built before `listProcessesWithEnvPrefixAsync` existed does.
		vi.spyOn(sessionProcessesModule, "listLeftoverProcesses").mockRejectedValue(
			new TypeError("listProcessesWithEnvPrefixAsync is not a function"),
		);
		const extensionRunner = {
			emit: vi.fn().mockResolvedValue(undefined),
			emitBeforeAgentStart: vi.fn().mockResolvedValue(undefined),
			hasHandlers: vi.fn((eventType: string) => eventType === "session_stop"),
			emitSessionStop: vi.fn().mockResolvedValue(undefined),
		} as unknown as ExtensionRunner;
		const session = createSession({ extensionRunner });

		expect(await stopTurn(session)).toEqual([]);
		expect(extensionRunner.emitSessionStop).toHaveBeenCalledTimes(1);
		await session.dispose();
	});
});

it("the loop-gap recorder sees a process-table read that blocks the thread", () => {
	const stop = recordLoopGaps();
	blockThread(SLOW_SCAN_MS);
	expect(stop()).toBeGreaterThanOrEqual(SLOW_SCAN_MS);
});
