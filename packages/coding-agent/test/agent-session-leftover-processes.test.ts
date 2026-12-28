import * as fs from "node:fs/promises";
import * as path from "node:path";
import { $ } from "bun";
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
			// Names its service and itself in `<name>.pids` once it is ready, and answers each SIGUSR2 with `<name>.answer`.
			"answering.ts":
				'import * as fs from "node:fs";\n' +
				"const [name, service] = process.argv.slice(2);\n" +
				'const file = import.meta.dir + "/" + name;\n' +
				'process.on("SIGUSR2", () => fs.writeFileSync(file + ".answer", ""));\n' +
				'fs.writeFileSync(file + ".tmp", service + " " + process.pid);\n' +
				'fs.renameSync(file + ".tmp", file + ".pids");\n' +
				"await Bun.sleep(300_000);\n",
			// service (tagged) -> the command `between`, untagged -> answering.ts, tagged. `env` hands it the tag, because
			// sudo clears the environment. `<name>.ended` says why a chain that ended did so.
			"service-between.ts":
				"const { OMP_BASH_SESSION: tag, ...env } = process.env;\n" +
				"const [name, ...between] = process.argv.slice(2);\n" +
				'const last = ["env", "OMP_BASH_SESSION=" + tag, process.execPath, import.meta.dir + "/answering.ts", name, String(process.pid)];\n' +
				'const child = Bun.spawn([...between, ...last], { env, stdio: ["ignore", "ignore", "pipe"] });\n' +
				"const said = await new Response(child.stderr).text();\n" +
				'await Bun.write(import.meta.dir + "/" + name + ".ended", "exit " + (await child.exited) + ": " + said);\n' +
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
	});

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
	});

	it("leaves service processes out of the reminder and the session-end kill", async () => {
		const session = createSession({ withServices: true });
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
		const wrapper = natives.processInfo([leaf])[0]?.ppid ?? 0;
		spawned.push(wrapper);
		expect(wrapper).not.toBe(service);
		vi.spyOn(services, "listServices").mockResolvedValue([{ pids: [service] } as UnitSnapshot]);

		expect(await stopTurn(session)).toEqual([]);
		await session.dispose();
		expect(alive(leaf)).toBe(true);
	});

	it("leaves a daemon that detached itself out of the reminder and the session-end kill", async () => {
		const session = createSession();
		await runTagged(`'${process.execPath}' daemonize.ts`);
		const daemon = await pidOf("sleeper.ts daemon");

		expect(await stopTurn(session)).toEqual([]);
		await session.dispose();
		expect(alive(daemon)).toBe(true);
	});

	/** Looks until another process has done something, which sends no event here; only the case's limit ends the wait. */
	async function until<T>(look: () => Promise<T | undefined>): Promise<T> {
		for (;;) {
			const fact = await look();
			if (fact !== undefined) return fact;
			await Bun.sleep(10);
		}
	}

	interface PsRow {
		pid: number;
		ppid: number;
		uid: number;
		command: string;
	}

	/** `pid` as `ps` reports it, whoever owns it; undefined once it has exited. */
	async function ps(pid: number): Promise<PsRow | undefined> {
		const row = (await $`ps -o ppid= -o uid= -o state= -o comm= -p ${pid}`.nothrow().quiet()).text().trim();
		const [ppid, uid, state, ...command] = row.split(/\s+/);
		if (!state || state.startsWith("Z")) return undefined;
		return { pid, ppid: Number(ppid), uid: Number(uid), command: command.join(" ") };
	}

	/** The pids `answering.ts` left under `name`: its service's and its own. */
	async function reportedPids(name: string): Promise<number[]> {
		const file = path.join(harness.cwd, name);
		return until(async () => {
			const ended = Bun.file(`${file}.ended`);
			if (await ended.exists()) throw new Error(`the chain through ${name} ended early: ${await ended.text()}`);
			const pids = Bun.file(`${file}.pids`);
			return (await pids.exists()) ? (await pids.text()).split(" ").map(Number) : undefined;
		});
	}

	/** The processes from the service `name` down to its last one, once that one runs. */
	async function chainThrough(name: string): Promise<PsRow[]> {
		const [service, last] = await reportedPids(name);
		spawned.push(last, service);
		const chain: PsRow[] = [];
		for (let pid = last; pid > 1; pid = chain[0].ppid) {
			const row = await ps(pid);
			if (!row) throw new Error(`ps finds no process ${pid} above ${last}`);
			chain.unshift(row);
			if (pid === service) return chain;
		}
		throw new Error(`${last} is not below its service ${service}: ${JSON.stringify(chain)}`);
	}

	/** Whether `pid` still runs: it answers a signal or it is gone, so no time has to pass to tell. */
	async function answers(name: string, pid: number): Promise<boolean> {
		try {
			process.kill(pid, "SIGUSR2");
		} catch {
			return false;
		}
		const answer = Bun.file(path.join(harness.cwd, `${name}.answer`));
		return until(async () => ((await answer.exists()) ? true : (await ps(pid)) ? undefined : false));
	}

	it("shows what becomes of a service's process below one of root's, beside the same chain without root", async () => {
		const allowed = await $`sudo -n true`.nothrow().quiet();
		if (allowed.exitCode !== 0) {
			throw new Error(`sudo needs a password here, so there is no chain to test: ${allowed.stderr.toString()}`);
		}
		const uid = process.getuid?.();
		const bun = `'${process.execPath}'`;
		const session = createSession({ withServices: true });
		await runTagged(`sh -c "${bun} answering.ts plain 0 >/dev/null 2>&1 &"`);
		await runTagged(`${bun} service-between.ts sudo sudo -n -u '#${uid}' >/dev/null 2>&1 &`);
		await runTagged(`${bun} service-between.ts control sh -c '"$@" & wait' sh >/dev/null 2>&1 &`);
		const [, plain] = await reportedPids("plain");
		spawned.push(plain);
		const chains = { sudo: await chainThrough("sudo"), control: await chainThrough("control") };
		const rootOwned = chains.sudo.slice(1, -1);
		try {
			const launchd = await ps(1);
			for (const [name, chain] of Object.entries(chains)) {
				const read = [...chain, ...(launchd ? [launchd] : [])].map(row => {
					const [found] = natives.processInfo([row.pid]);
					const answer = found ? `pid ${found.pid} ppid ${found.ppid}` : "nothing";
					return `${row.command} (ps: pid ${row.pid} ppid ${row.ppid} uid ${row.uid}) -> ${answer}`;
				});
				console.log(`EVIDENCE Q1 ${name}: processInfo answers ${read.join("; ")}`);
			}
			// Unchanged after the reads: a process that they missed was there.
			for (const chain of Object.values(chains)) {
				expect(await Promise.all(chain.map(row => ps(row.pid)))).toEqual(chain);
			}
			expect(rootOwned.length).toBeGreaterThan(0);
			expect(chains.sudo.map(row => row.uid)).toEqual([uid, ...rootOwned.map(() => 0), uid]);
			expect(chains.control.map(row => row.uid)).toEqual([uid, uid, uid]);
			const lasts = { sudo: chains.sudo.at(-1)!.pid, control: chains.control.at(-1)!.pid, plain };
			const tag = bashSessionTag(sessionManager.getSessionId());
			const tagged = natives.listProcessesWithEnvPrefix(BASH_SESSION_ENV, tag).map(proc => proc.pid);
			expect(tagged).toEqual(expect.arrayContaining(Object.values(lasts)));

			vi.spyOn(services, "listServices").mockResolvedValue(
				Object.values(chains).map(([service]) => ({ pids: [service.pid] })) as UnitSnapshot[],
			);
			const reminder = (await stopTurn(session)).join("\n");
			await session.dispose();
			const outcome: Record<string, { named: boolean; lives: boolean }> = {};
			for (const [name, pid] of Object.entries(lasts)) {
				outcome[name] = { named: reminder.includes(`pid ${pid} (`), lives: await answers(name, pid) };
				const { named, lives } = outcome[name];
				console.log(
					`EVIDENCE Q2 ${name}: last process ${pid} named as a leftover: ${named ? "yes" : "no"}; ` +
						`lives after the session's end: ${lives ? "yes" : "no"}`,
				);
			}
			// What `sudo` shows means something only if omp did list and kill here, and spares the chain without root.
			expect(outcome.plain).toEqual({ named: true, lives: false });
			expect(outcome.control).toEqual({ named: false, lives: true });
		} finally {
			for (const { pid, ppid } of rootOwned) {
				const now = await ps(pid);
				if (now?.uid === 0 && now.ppid === ppid) await $`sudo -n kill -KILL ${pid}`.nothrow().quiet();
			}
		}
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
	// Each listing and each `pidOf` poll reads the host's process table, seconds on a busy host: hence the timeouts.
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
	}, 30_000);

	it("reminds about a process a user shell command left on the session's shell after a yield that found none", async () => {
		const session = createSession();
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
	}, 40_000);

	it("reminds about a released shell's background job once retention publishes the shell", async () => {
		const session = createSession();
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
	});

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
	});

	it("does not remind subagents", async () => {
		const session = createSession({ agentKind: "sub" });
		await spawnLeftovers();
		expect(await stopTurn(session)).toEqual([]);
	});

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
