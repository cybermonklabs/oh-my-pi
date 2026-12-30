/**
 * `omp ps` and a scope whose `broker.pid` says nothing: a file it may not read, one whose pid is no process id, one
 * written in another PID namespace. None of those is a broker that is gone, so no process of the scope may read as
 * exited on them alone. The listing asks the broker first, then the process itself, and says UNKNOWN with its
 * reason where neither answers.
 */
import { describe, expect, it, mock, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { collectScope, targetScope } from "../../src/cli/ps-data";
import { createDaemonBrokerClient } from "../../src/launch/client";
import { daemonRuntimeDir } from "../../src/launch/paths";
import { daemonProcessDomain } from "../../src/launch/presence";
import type { DaemonSnapshot } from "@oh-my-pi/pi-tui/tools/daemon";
import { scopeHeader } from "@oh-my-pi/pi-tui/apps/ps-data";

/** A `broker.pid` of this domain naming `pid`, with the start mark that pid has now. */
async function writeLease(runtimeDir: string, pid: number): Promise<void> {
	await fs.mkdir(runtimeDir, { recursive: true, mode: 0o700 });
	const record = {
		pid,
		start: Process.fromPid(pid)?.startMark ?? undefined,
		domain: await daemonProcessDomain(),
	};
	await Bun.write(path.join(runtimeDir, "broker.pid"), JSON.stringify(record));
}

/** A persisted daemon record as the broker writes one: a non-detached child the broker last saw running. */
async function writeChildRecord(
	runtimeDir: string,
	name: string,
	child: { pid: number; processStart?: string; detached?: boolean },
): Promise<void> {
	const daemon: DaemonSnapshot = {
		name,
		id: `${name}-id`,
		state: "running",
		pid: child.pid,
		processStart: child.processStart,
		createdAt: Date.now() - 1_000,
		startedAt: Date.now() - 1_000,
		restartCount: 0,
		outputBytes: 0,
		persist: false,
		detached: child.detached ?? false,
	};
	const spec = {
		name,
		application: process.execPath,
		args: ["-e", name],
		env: {},
		cwd: runtimeDir,
		pty: false,
		restart: "no",
		persist: false,
		detached: child.detached ?? false,
	};
	const dir = path.join(runtimeDir, "daemons", name);
	await Bun.write(path.join(dir, "spec.json"), JSON.stringify(spec));
	await Bun.write(path.join(dir, "meta.json"), JSON.stringify({ daemon }));
}

/** A live process of this test, with the mark that names it alone. */
function spawnStranger(): { pid: number; start: string | undefined; kill: () => Promise<void> } {
	const child = Bun.spawn(["sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
	return {
		pid: child.pid,
		start: Process.fromPid(child.pid)?.startMark ?? undefined,
		kill: async () => {
			child.kill("SIGKILL");
			await child.exited;
		},
	};
}

/** A pid no process holds: a child this test started and reaped. */
async function reapedPid(): Promise<number> {
	const child = Bun.spawn(["true"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
	await child.exited;
	return child.pid;
}

// The reader's probe: a real broker serving a real child, with broker.pid at mode 0. Reading the lease says nothing
// about the broker, so `ps` asks the broker, which answers.
describe("omp ps and a broker whose lease this process may not read", () => {
	for (const unreadable of [false, true]) {
		it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
			unreadable
				? "reports a supervised live child as running where broker.pid cannot be read"
				: "reports a supervised live child as running where broker.pid can be read (control)",
			async () => {
				using tempDir = TempDir.createSync("@omp-ps-unreadable-");
				const projectDir = await fs.realpath(tempDir.path());
				const lease = path.join(daemonRuntimeDir(projectDir), "broker.pid");
				const client = await createDaemonBrokerClient(projectDir);
				let broker: Process | null = null;
				try {
					const identity = await client.request({ op: "ping" });
					if (identity.op !== "ping" || identity.pid === undefined) throw new Error("UNKNOWN: no broker pid");
					broker = Process.fromPid(identity.pid);
					expect(broker?.status()).toBe(ProcessStatus.Running);
					const started = await client.request({
						op: "start",
						spec: {
							name: "reader-child",
							application: process.execPath,
							args: ["-e", "setInterval(() => {}, 1000)"],
							env: {},
							cwd: projectDir,
							pty: false,
							restart: "no",
							persist: false,
							detached: false,
						},
					});
					expect(started.op).toBe("start");
					/** The instrument: the broker itself names the child, and its process holds its pid. */
					const childRuns = async (): Promise<{ state: string; process: ProcessStatus | undefined }> => {
						const listed = await client.request({ op: "list" }, undefined, { startBroker: false });
						if (listed.op !== "list" || !listed.daemons[0]?.pid) throw new Error("UNKNOWN: no child pid");
						return {
							state: listed.daemons[0].state,
							process: Process.fromPid(listed.daemons[0].pid)?.status(),
						};
					};
					expect(await childRuns()).toEqual({ state: "running", process: ProcessStatus.Running });
					if (unreadable) {
						await fs.chmod(lease, 0);
						await expect(fs.readFile(lease)).rejects.toMatchObject({ code: "EACCES" });
					}

					const report = await collectScope(await targetScope({ dir: projectDir }));

					expect({
						rows: report.daemons.map(row => ({
							name: row.snapshot.name,
							state: row.snapshot.state,
							supervised: row.supervised,
							stateUnknown: row.stateUnknown,
						})),
						afterwards: await childRuns(),
					}).toEqual({
						rows: [{ name: "reader-child", state: "running", supervised: true, stateUnknown: undefined }],
						afterwards: { state: "running", process: ProcessStatus.Running },
					});
				} finally {
					if (unreadable) await fs.chmod(lease, 0o600).catch(() => undefined);
					await client.request({ op: "shutdown" }, undefined, { startBroker: false }).catch(() => undefined);
					client.close();
					if (broker && !(await broker.waitForExit({ timeoutMs: 10_000 }))) {
						await broker.terminate({ group: true, gracefulMs: 0, timeoutMs: 2_000 });
					}
				}
			},
			30_000,
		);
	}
});

// No broker answers (no socket was ever bound here), so the scope's persisted records stand in. What the lease says
// decides whether a record that is not terminal may read as exited.
describe("omp ps where no broker answers", () => {
	// Mode bits do not bind root, and Windows has no POSIX modes.
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"keeps a live child's state with the reason it is unknown where broker.pid cannot be read",
		async () => {
			using tempDir = TempDir.createSync("@omp-ps-offline-unreadable-");
			const projectDir = await fs.realpath(tempDir.path());
			const runtimeDir = daemonRuntimeDir(projectDir);
			const stranger = spawnStranger();
			try {
				await writeLease(runtimeDir, stranger.pid);
				await writeChildRecord(runtimeDir, "child", { pid: stranger.pid, processStart: stranger.start });
				const leasePath = path.join(runtimeDir, "broker.pid");
				await fs.chmod(leasePath, 0);
				await expect(fs.readFile(leasePath)).rejects.toMatchObject({ code: "EACCES" });

				const scope = await targetScope({ dir: projectDir });
				const report = await collectScope(scope);

				expect({
					row: report.daemons.map(row => ({
						state: row.snapshot.state,
						exitReason: row.snapshot.exitReason,
						supervised: row.supervised,
						stateUnknown: row.stateUnknown,
					})),
					broker: { pid: report.scope.brokerPid, unknown: report.scope.brokerUnknown },
					strangerRuns: Process.fromPid(stranger.pid)?.status(),
				}).toEqual({
					row: [{ state: "running", exitReason: undefined, supervised: false, stateUnknown: undefined }],
					broker: { pid: undefined, unknown: "broker.pid unreadable: EACCES" },
					strangerRuns: ProcessStatus.Running,
				});
				expect(scopeHeader(report.scope)).toContain("broker unknown: broker.pid unreadable: EACCES");
			} finally {
				await fs.chmod(path.join(runtimeDir, "broker.pid"), 0o600).catch(() => undefined);
				await stranger.kill();
			}
		},
		30_000,
	);

	// A broker that is gone does not prove its children gone: one whose stop it could not confirm (a process of
	// another user, whose signals the kernel refused) runs on. So each child is read through its own process.
	for (const [kind, child, expected] of [
		[
			"(control) reads a child as exited where broker.pid names a process that has ended, and so has the child",
			"ended",
			{ state: "exited", exitReason: "broker exited", supervised: false, stateUnknown: undefined },
		],
		[
			"keeps a live child's state, unsupervised, where broker.pid names a process that has ended",
			"runs",
			{ state: "running", exitReason: undefined, supervised: false, stateUnknown: undefined },
		],
		[
			"keeps a child's state with the reason it is unknown where broker.pid names a process that has ended and the child cannot be signalled",
			"refuses signals",
			{
				state: "running",
				exitReason: undefined,
				supervised: false,
				stateUnknown: "its broker is not running; pid <pid> cannot be signalled (EPERM)",
			},
		],
	] as const) {
		it(
			kind,
			async () => {
				using tempDir = TempDir.createSync("@omp-ps-offline-dead-");
				const projectDir = await fs.realpath(tempDir.path());
				const runtimeDir = daemonRuntimeDir(projectDir);
				const stranger = spawnStranger();
				try {
					const pid = child === "ended" ? await reapedPid() : stranger.pid;
					await writeLease(runtimeDir, await reapedPid());
					await writeChildRecord(runtimeDir, "child", {
						pid,
						processStart: child === "ended" ? "1234567890" : stranger.start,
					});
					const kill = process.kill.bind(process);
					if (child === "refuses signals") {
						spyOn(process, "kill").mockImplementation((target: number, signal?: string | number) => {
							if (target === pid && signal === 0)
								throw Object.assign(new Error("kill: EPERM"), { code: "EPERM" });
							return kill(target, signal);
						});
					}

					const report = await collectScope(await targetScope({ dir: projectDir }));

					expect({
						row: report.daemons.map(row => ({
							state: row.snapshot.state,
							exitReason: row.snapshot.exitReason,
							supervised: row.supervised,
							stateUnknown: row.stateUnknown,
						})),
						broker: { pid: report.scope.brokerPid, unknown: report.scope.brokerUnknown },
						header: scopeHeader(report.scope).includes("broker not running"),
					}).toEqual({
						row: [{ ...expected, stateUnknown: expected.stateUnknown?.replace("<pid>", String(pid)) }],
						broker: { pid: undefined, unknown: undefined },
						header: true,
					});
				} finally {
					mock.restore();
					await stranger.kill();
				}
			},
			30_000,
		);
	}

	// UNKNOWN is not sticky: a process shown gone is reported gone, whatever the lease says.
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"reads a child whose own process has ended as exited although broker.pid cannot be read",
		async () => {
			using tempDir = TempDir.createSync("@omp-ps-offline-child-dead-");
			const projectDir = await fs.realpath(tempDir.path());
			const runtimeDir = daemonRuntimeDir(projectDir);
			const ended = await reapedPid();
			await writeLease(runtimeDir, process.pid);
			await writeChildRecord(runtimeDir, "child", { pid: ended, processStart: "1234567890" });
			const leasePath = path.join(runtimeDir, "broker.pid");
			await fs.chmod(leasePath, 0);
			try {
				const report = await collectScope(await targetScope({ dir: projectDir }));

				expect(
					report.daemons.map(row => ({
						state: row.snapshot.state,
						exitReason: row.snapshot.exitReason,
						stateUnknown: row.stateUnknown,
					})),
				).toEqual([{ state: "exited", exitReason: "process exited", stateUnknown: undefined }]);
			} finally {
				await fs.chmod(leasePath, 0o600).catch(() => undefined);
			}
		},
		30_000,
	);

	// A live pid whose start mark is another process's: the recorded child is gone, and its pid names a stranger.
	it("reads a child whose pid another process reused as exited, and keeps one with its own mark (control)", async () => {
		using tempDir = TempDir.createSync("@omp-ps-offline-reused-");
		const projectDir = await fs.realpath(tempDir.path());
		const runtimeDir = daemonRuntimeDir(projectDir);
		const stranger = spawnStranger();
		try {
			await writeLease(runtimeDir, await reapedPid());
			await writeChildRecord(runtimeDir, "reused", {
				pid: stranger.pid,
				processStart: `${stranger.start ?? "0"}-other`,
				detached: true,
			});
			await writeChildRecord(runtimeDir, "survivor", {
				pid: stranger.pid,
				processStart: stranger.start,
				detached: true,
			});

			const report = await collectScope(await targetScope({ dir: projectDir }));

			expect(
				report.daemons
					.map(row => ({ name: row.snapshot.name, state: row.snapshot.state, supervised: row.supervised }))
					.sort((a, b) => a.name.localeCompare(b.name)),
			).toEqual([
				{ name: "reused", state: "exited", supervised: false },
				{ name: "survivor", state: "running", supervised: false },
			]);
		} finally {
			await stranger.kill();
		}
	}, 30_000);

	// A lease of another PID namespace or boot: its pids name processes there, so a pid that is live here says
	// nothing about the child the record names.
	it("reports UNKNOWN, never exited, for a child of a lease written in another PID namespace", async () => {
		using tempDir = TempDir.createSync("@omp-ps-offline-foreign-");
		const projectDir = await fs.realpath(tempDir.path());
		const runtimeDir = daemonRuntimeDir(projectDir);
		const ended = await reapedPid();
		await fs.mkdir(runtimeDir, { recursive: true, mode: 0o700 });
		await Bun.write(
			path.join(runtimeDir, "broker.pid"),
			JSON.stringify({ pid: process.pid, domain: "00000000-0000-0000-0000-000000000000/pid:[1]" }),
		);
		await writeChildRecord(runtimeDir, "child", { pid: ended });

		const report = await collectScope(await targetScope({ dir: projectDir }));

		expect({
			rows: report.daemons.map(row => ({ state: row.snapshot.state, stateUnknown: row.stateUnknown })),
			unknown: report.scope.brokerUnknown,
		}).toEqual({
			rows: [
				{
					state: "running",
					stateUnknown:
						`broker.pid names process ${process.pid} of another PID namespace or boot; ` +
						"its pid names a process of that namespace, not one here",
				},
			],
			unknown: `broker.pid names process ${process.pid} of another PID namespace or boot`,
		});
	}, 30_000);
});
