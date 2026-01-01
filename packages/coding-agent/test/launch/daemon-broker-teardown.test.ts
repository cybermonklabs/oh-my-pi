// Integration test: real timers are required (ts-no-test-timers exception). The brokers are separate processes
// that their clients start, and each row asks what a teardown does to them: it waits on a broker's own exit
// (`Process.waitForExit`, bounded), never on a guessed sleep.
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { IpcConnection, Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import { isEnoent, TempDir } from "@oh-my-pi/pi-utils";
import {
	closeDaemonClients,
	createDaemonBrokerClient,
	type DaemonBrokerClient,
	daemonClientForProject,
} from "../../src/launch/client";
import { daemonBrokerEndpoint, daemonRuntimeDir, probeBrokerEndpoint } from "../../src/launch/paths";
import { daemonProcessDomain, readLiveDaemonBrokerPid, registerDaemonProjectPresence } from "../../src/launch/presence";
import { BROKER_EXIT_BOUND_MS, closeProjectDaemonBrokers } from "../helpers/daemon-brokers";

const brokers: Process[] = [];
const independentClients: DaemonBrokerClient[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const client of independentClients.splice(0)) client.close();
	await closeDaemonClients().catch(() => undefined);
	for (const broker of brokers.splice(0)) {
		if (await broker.waitForExit({ timeoutMs: BROKER_EXIT_BOUND_MS })) continue;
		await broker.terminate({ group: true, gracefulMs: 0, timeoutMs: 2_000 });
	}
});

async function project(tempDir: TempDir, name: string): Promise<string> {
	await fs.mkdir(tempDir.join(name));
	return fs.realpath(tempDir.join(name));
}

/** The project broker `client` reaches, pinned while it answers; the cleanup ends it if a row leaves it up. */
async function brokerOf(client: DaemonBrokerClient): Promise<Process> {
	expect((await client.request({ op: "ping" })).op).toBe("ping");
	const pid = await readLiveDaemonBrokerPid(daemonRuntimeDir(client.projectDir));
	const broker = pid === undefined ? null : Process.fromPid(pid);
	if (!broker || broker.status() !== ProcessStatus.Running)
		throw new Error(`UNKNOWN: no live broker for ${client.projectDir}`);
	brokers.push(broker);
	return broker;
}

/**
 * Makes the scope's endpoint refuse new connections (mode 0: these tests run as an unprivileged user) and returns
 * what restores it. A connection already open keeps working. Checked with a probe, which must read `unknown`.
 */
async function closeEndpointToNewConnections(dir: string): Promise<() => Promise<void>> {
	const endpoint = daemonBrokerEndpoint(daemonRuntimeDir(dir));
	const mode = (await fs.stat(endpoint)).mode & 0o777;
	await fs.chmod(endpoint, 0);
	const reopen = () =>
		fs.chmod(endpoint, mode).catch((error: unknown) => {
			if (!isEnoent(error)) throw error;
		});
	const state = await probeBrokerEndpoint(endpoint);
	if (state !== "unknown") {
		await reopen();
		throw new Error(`UNKNOWN: the endpoint reads ${state} at mode 0, not unknown`);
	}
	return reopen;
}

describe("closeProjectDaemonBrokers", () => {
	it("ends the named project's broker and leaves another project's shared connection open", async () => {
		using tempDir = TempDir.createSync("@omp-broker-teardown-");
		const a = await project(tempDir, "a");
		const b = await project(tempDir, "b");
		const brokerA = await brokerOf(await daemonClientForProject(a));
		const clientB = await daemonClientForProject(b);
		const brokerB = await brokerOf(clientB);
		expect(await closeProjectDaemonBrokers([a])).toEqual([]);
		expect(await brokerA.waitForExit({ timeoutMs: 1_000 })).toBe(true);
		expect((await clientB.request({ op: "ping" })).op).toBe("ping");
		expect(brokerB.status()).toBe(ProcessStatus.Running);
	}, 30_000);

	it("leaves a broker that still serves another client running, and says so", async () => {
		using tempDir = TempDir.createSync("@omp-broker-teardown-");
		const dir = await project(tempDir, "repo");
		const broker = await brokerOf(await daemonClientForProject(dir));
		const peer = await createDaemonBrokerClient(dir);
		independentClients.push(peer);
		expect((await peer.request({ op: "ping" })).op).toBe("ping");
		const problems = await closeProjectDaemonBrokers([dir]);
		expect(broker.status()).toBe(ProcessStatus.Running);
		expect((await peer.request({ op: "ping" })).op).toBe("ping");
		expect(problems).toEqual([expect.stringContaining("still serves 1 other client")]);
	}, 30_000);

	it("never signals the process a stale broker.pid names, and says so", async () => {
		using tempDir = TempDir.createSync("@omp-broker-teardown-");
		const dir = await project(tempDir, "repo");
		const broker = await brokerOf(await daemonClientForProject(dir));
		const record = path.join(daemonRuntimeDir(dir), "broker.pid");
		const unrelated = Bun.spawn(["sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
		try {
			const victim = Process.fromPid(unrelated.pid);
			if (!victim) throw new Error(`UNKNOWN: process ${unrelated.pid} cannot be pinned`);
			await Bun.write(record, JSON.stringify({ ...(await Bun.file(record).json()), pid: unrelated.pid }));
			const problems = await closeProjectDaemonBrokers([dir]);
			expect(victim.status()).toBe(ProcessStatus.Running);
			expect(problems).toEqual([expect.stringContaining(`broker.pid names ${unrelated.pid}`)]);
			expect(await broker.waitForExit({ timeoutMs: 1_000 })).toBe(true);
		} finally {
			unrelated.kill("SIGKILL");
			await unrelated.exited;
		}
	}, 30_000);

	// The second row: a new connection to the endpoint fails, while the helper's open connection still answers.
	for (const accepts of [true, false]) {
		it.skipIf(!accepts && process.platform !== "linux")(
			`waits for a broker whose broker.pid is gone, and says so${accepts ? "" : ", while its endpoint refuses new connections"}`,
			async () => {
				using tempDir = TempDir.createSync("@omp-broker-teardown-");
				const dir = await project(tempDir, "repo");
				const owner = await daemonClientForProject(dir);
				const broker = await brokerOf(owner);
				await fs.rm(path.join(daemonRuntimeDir(dir), "broker.pid"));
				const reopen = accepts ? undefined : await closeEndpointToNewConnections(dir);
				try {
					expect((await owner.request({ op: "ping" })).op).toBe("ping");
					const problems = await closeProjectDaemonBrokers([dir]);
					const runningAtReturn = broker.status() === ProcessStatus.Running;
					expect({ problems, runningAtReturn }).toEqual({
						problems: [expect.stringContaining("broker.pid names no process")],
						runningAtReturn: false,
					});
				} finally {
					await reopen?.();
				}
			},
			30_000,
		);
	}

	for (const failed of [false, true]) {
		it(`ends the named project's broker ${failed ? "after another project's shared connection failed to set up" : "(control: no failed setup)"}`, async () => {
			using tempDir = TempDir.createSync("@omp-broker-teardown-");
			const connected = await project(tempDir, "connected");
			const sibling = await project(tempDir, "sibling");
			const broker = await brokerOf(await daemonClientForProject(connected));
			const siblingRuntimeDir = daemonRuntimeDir(sibling);
			try {
				if (failed) {
					// A file where the sibling's runtime dir goes: making the dir fails.
					await Bun.write(siblingRuntimeDir, "blocks the runtime dir\n");
					await expect(daemonClientForProject(sibling)).rejects.toThrow("EEXIST");
				}
				expect(await closeProjectDaemonBrokers([connected])).toEqual([]);
				expect(await broker.waitForExit({ timeoutMs: 1_000 })).toBe(true);
			} finally {
				await fs.rm(siblingRuntimeDir, { force: true });
			}
		}, 30_000);
	}
});

describe("process-shared broker connections", () => {
	it("are not kept when their setup failed: the next request for the project sets one up", async () => {
		using tempDir = TempDir.createSync("@omp-broker-teardown-");
		const dir = await project(tempDir, "repo");
		const runtimeDir = daemonRuntimeDir(dir);
		try {
			await Bun.write(runtimeDir, "blocks the runtime dir\n");
			await expect(daemonClientForProject(dir)).rejects.toThrow("EEXIST");
			await fs.rm(runtimeDir);
			expect((await daemonClientForProject(dir)).projectDir).toBe(dir);
		} finally {
			await fs.rm(runtimeDir, { recursive: true, force: true });
		}
	}, 30_000);

	it("all close, the healthy ones too, while another one's setup fails", async () => {
		using tempDir = TempDir.createSync("@omp-broker-teardown-");
		const connected = await project(tempDir, "connected");
		const sibling = await project(tempDir, "sibling");
		const live = await daemonClientForProject(connected);
		const broker = await brokerOf(live);
		const siblingRuntimeDir = daemonRuntimeDir(sibling);
		// The sibling's setup fails only after the close has taken it, still pending, from the shared set.
		const realMkdir = fs.mkdir;
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(fs, "mkdir").mockImplementation((async (...args: Parameters<typeof fs.mkdir>) => {
			if (String(args[0]) !== siblingRuntimeDir) return realMkdir(...args);
			entered.resolve();
			await release.promise;
			throw Object.assign(new Error(`EEXIST: file already exists, mkdir '${siblingRuntimeDir}'`), {
				code: "EEXIST",
			});
		}) as typeof fs.mkdir);
		const failing = daemonClientForProject(sibling).then(
			() => undefined,
			(error: unknown) => error,
		);
		await entered.promise;
		const closing = closeDaemonClients().then(
			() => undefined,
			(error: unknown) => error,
		);
		release.resolve();
		expect(await closing).toBeUndefined();
		expect(await failing).toBeInstanceOf(Error);
		await expect(live.request({ op: "ping" })).rejects.toThrow("closed");
		expect(await broker.waitForExit({ timeoutMs: BROKER_EXIT_BOUND_MS })).toBe(true);
	}, 30_000);
});

describe("closeProjectDaemonBrokers and a client that connects after its first ping", () => {
	// The helper reads broker.pid once its ping has answered and its connection has closed: the row holds it there,
	// so the second client connects either before that ping (the control) or after it.
	for (const arrives of ["before", "after"] as const) {
		it(`leaves the broker running for a client that connected ${arrives} the helper's ping${arrives === "before" ? " (control)" : ""}, and says so`, async () => {
			using tempDir = TempDir.createSync("@omp-broker-teardown-");
			const dir = await project(tempDir, "repo");
			const broker = await brokerOf(await daemonClientForProject(dir));
			const peer = await createDaemonBrokerClient(dir);
			independentClients.push(peer);
			const record = path.join(daemonRuntimeDir(dir), "broker.pid");
			const reading = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const realReadFile = fs.readFile;
			vi.spyOn(fs, "readFile").mockImplementation((async (...args: Parameters<typeof fs.readFile>) => {
				if (args[0] === record) {
					reading.resolve();
					await release.promise;
				}
				return realReadFile(...args);
			}) as typeof fs.readFile);
			if (arrives === "before") expect((await peer.request({ op: "ping" })).op).toBe("ping");
			const closing = closeProjectDaemonBrokers([dir]);
			try {
				await Promise.race([
					reading.promise,
					closing.then(problems => {
						throw new Error(`UNKNOWN: the helper returned before it read broker.pid: ${problems.join("; ")}`);
					}),
				]);
				if (arrives === "after") expect((await peer.request({ op: "ping" })).op).toBe("ping");
			} finally {
				release.resolve();
			}
			const problems = await closing;
			expect({ running: broker.status() === ProcessStatus.Running, problems }).toEqual({
				running: true,
				problems: [expect.stringContaining("still serves 1 other client")],
			});
			expect((await peer.request({ op: "ping" })).op).toBe("ping");
		}, 30_000);
	}
});

describe("closeProjectDaemonBrokers where no broker named a process it could pin", () => {
	it("control: ends the broker this process holds the shared connection to, and reports nothing", async () => {
		using tempDir = TempDir.createSync("@omp-broker-teardown-");
		const dir = await project(tempDir, "repo");
		const broker = await brokerOf(await daemonClientForProject(dir));
		const problems = await closeProjectDaemonBrokers([dir]);
		expect({ problems, runningAtReturn: broker.status() === ProcessStatus.Running }).toEqual({
			problems: [],
			runningAtReturn: false,
		});
	}, 30_000);

	it("reports a broker this process keeps running through a connection of its own", async () => {
		using tempDir = TempDir.createSync("@omp-broker-teardown-");
		const dir = await project(tempDir, "repo");
		// src/cli/ps-data.ts and the launch tests reach a broker this way: this process's, not the shared one.
		const own = await createDaemonBrokerClient(dir);
		independentClients.push(own);
		const broker = await brokerOf(own);
		const problems = await closeProjectDaemonBrokers([dir]);
		expect({ running: broker.status() === ProcessStatus.Running, problems }).toEqual({
			running: true,
			problems: [expect.stringContaining(`${dir}: a broker (broker.pid names live process ${broker.pid})`)],
		});
	}, 30_000);

	it("waits for a broker this process reached through a connection of its own, now closed, to leave", async () => {
		using tempDir = TempDir.createSync("@omp-broker-teardown-");
		const dir = await project(tempDir, "repo");
		const own = await createDaemonBrokerClient(dir);
		const broker = await brokerOf(own);
		own.close();
		const problems = await closeProjectDaemonBrokers([dir]);
		expect({ problems, runningAtReturn: broker.status() === ProcessStatus.Running }).toEqual({
			problems: [],
			runningAtReturn: false,
		});
	}, 30_000);

	it.skipIf(process.platform !== "linux")(
		"waits for its broker to leave while the endpoint refuses new connections",
		async () => {
			using tempDir = TempDir.createSync("@omp-broker-teardown-");
			const dir = await project(tempDir, "repo");
			const broker = await brokerOf(await daemonClientForProject(dir));
			const reopen = await closeEndpointToNewConnections(dir);
			try {
				const problems = await closeProjectDaemonBrokers([dir]);
				expect({ problems, runningAtReturn: broker.status() === ProcessStatus.Running }).toEqual({
					problems: [],
					runningAtReturn: false,
				});
			} finally {
				await reopen();
			}
		},
		30_000,
	);

	// Only a presence entry keeps the broker here, as a live omp session's does: this process holds no connection to
	// it, which would show it is there.
	it.skipIf(process.platform !== "linux")(
		"reports UNKNOWN when neither the endpoint, nor broker.pid, nor a connection of this process can say whether a broker is there",
		async () => {
			using tempDir = TempDir.createSync("@omp-broker-teardown-");
			const dir = await project(tempDir, "repo");
			const own = await createDaemonBrokerClient(dir);
			const broker = await brokerOf(own);
			const presence = await registerDaemonProjectPresence(dir);
			own.close();
			await fs.rm(path.join(daemonRuntimeDir(dir), "broker.pid"));
			const reopen = await closeEndpointToNewConnections(dir);
			try {
				const problems = await closeProjectDaemonBrokers([dir]);
				expect({ running: broker.status() === ProcessStatus.Running, problems }).toEqual({
					running: true,
					problems: [expect.stringContaining(`${dir}: UNKNOWN: after ${BROKER_EXIT_BOUND_MS} ms`)],
				});
			} finally {
				await reopen();
				await presence.close();
			}
		},
		30_000,
	);

	it("waits for a broker whose process it cannot pin to leave", async () => {
		using tempDir = TempDir.createSync("@omp-broker-teardown-");
		const dir = await project(tempDir, "repo");
		const owner = await daemonClientForProject(dir);
		const broker = await brokerOf(owner);
		const realRequest = owner.request.bind(owner);
		vi.spyOn(owner, "request").mockImplementation(async (...args: Parameters<DaemonBrokerClient["request"]>) => {
			const answer = await realRequest(...args);
			// A start mark no process has: the process the broker names cannot be pinned with it.
			return answer.op === "ping" ? { ...answer, processStart: "no process has this start mark" } : answer;
		});
		const problems = await closeProjectDaemonBrokers([dir]);
		expect({ problems, runningAtReturn: broker.status() === ProcessStatus.Running }).toEqual({
			problems: [],
			runningAtReturn: false,
		});
	}, 30_000);

	it("throws a failed teardown request's own error once the broker has left", async () => {
		using tempDir = TempDir.createSync("@omp-broker-teardown-");
		const dir = await project(tempDir, "repo");
		const owner = await daemonClientForProject(dir);
		const broker = await brokerOf(owner);
		const injected = new Error("injected: the connection dropped during the teardown request");
		vi.spyOn(owner, "request").mockRejectedValueOnce(injected);
		const outcome = await closeProjectDaemonBrokers([dir]).then(
			problems => ({ problems }),
			(error: unknown) => ({ error }),
		);
		expect({ outcome, runningAtReturn: broker.status() === ProcessStatus.Running }).toEqual({
			outcome: { error: injected },
			runningAtReturn: false,
		});
	}, 30_000);
});

/**
 * A connection to the broker of `dir` that the broker has accepted and answered without authenticating it, and what
 * sends its first authenticated request: a ping, `true` when the broker served it.
 */
async function acceptedUnauthenticated(dir: string): Promise<{ authenticate(): Promise<boolean>; close(): void }> {
	const runtimeDir = daemonRuntimeDir(dir);
	const socket = await IpcConnection.connect(daemonBrokerEndpoint(runtimeDir), { framing: "lines", timeoutMs: 1_000 });
	const answers = new Map<string, (answer: { ok?: unknown; error?: unknown } | undefined) => void>();
	const closed = Promise.withResolvers<undefined>();
	socket.start(
		line => {
			const answer = JSON.parse(line) as { id?: unknown; ok?: unknown; error?: unknown };
			if (typeof answer.id === "string") answers.get(answer.id)?.(answer);
		},
		() => closed.resolve(undefined),
	);
	const ping = (id: string, token: string) => {
		const answer = Promise.withResolvers<{ ok?: unknown; error?: unknown } | undefined>();
		answers.set(id, answer.resolve);
		socket.send(JSON.stringify({ id, token, operation: { op: "ping" } }));
		return Promise.race([answer.promise, closed.promise]);
	};
	// The broker answers a wrong token, so it has accepted the connection, and the connection stays unauthenticated.
	const refused = await ping("unauthenticated", "not the broker's token");
	if (refused?.ok !== false || !String(refused.error).includes("authentication failed")) {
		socket.destroy();
		throw new Error(`UNKNOWN: the broker did not refuse a wrong token: ${JSON.stringify(refused)}`);
	}
	const token = (await fs.readFile(path.join(runtimeDir, "broker.token"), "utf8")).trim();
	return {
		authenticate: async () => (await ping("authenticated", token))?.ok === true,
		close: () => socket.destroy(),
	};
}

describe("closeProjectDaemonBrokers and a client that authenticates around its last request", () => {
	// This process's presence entry holds the broker once its last client is gone, as a live omp session's does, so
	// the broker outlives the bound and the helper makes its last request, the one its decision rests on: a request of
	// its own that never starts a broker. A second client authenticates just before that request, or just after its
	// answer and before the helper acts on it: over a new connection, or over one the broker accepted earlier.
	for (const arrives of ["before", "after", "after, connected before"] as const) {
		const control = arrives === "before";
		it(`${control ? "leaves the broker running for" : "never cuts off"} a client that authenticates ${arrives} the helper's last request${control ? " (control)" : ""}`, async () => {
			using tempDir = TempDir.createSync("@omp-broker-teardown-");
			const dir = await project(tempDir, "repo");
			const owner = await daemonClientForProject(dir);
			const broker = await brokerOf(owner);
			const presence = await registerDaemonProjectPresence(dir);
			const peer = await createDaemonBrokerClient(dir);
			independentClients.push(peer);
			const early = arrives === "after, connected before" ? await acceptedUnauthenticated(dir) : undefined;
			const prototype: DaemonBrokerClient = Object.getPrototypeOf(owner);
			const request = prototype.request;
			let served: boolean | undefined;
			const authenticatePeer = async () => {
				served = early
					? await early.authenticate()
					: await request.call(peer, { op: "ping" }, undefined, { startBroker: false }).then(
							answer => answer.op === "ping" && answer.pid === broker.pid,
							() => false,
						);
			};
			let lastRequests = 0;
			vi.spyOn(prototype, "request").mockImplementation(async function (
				this: DaemonBrokerClient,
				...args: Parameters<DaemonBrokerClient["request"]>
			) {
				if (this === owner || this === peer || args[2]?.startBroker !== false) return request.apply(this, args);
				lastRequests++;
				if (control) await authenticatePeer();
				const answer = await request.apply(this, args);
				if (!control) await authenticatePeer();
				return answer;
			});
			try {
				const problems = await closeProjectDaemonBrokers([dir]);
				expect({ lastRequests, served, running: broker.status() === ProcessStatus.Running, problems }).toEqual({
					lastRequests: 1,
					served: control,
					running: control,
					problems: [
						expect.stringContaining(
							control
								? "still serves 1 other client"
								: `still ran ${BROKER_EXIT_BOUND_MS} ms after its last client closed; it shut down when asked`,
						),
					],
				});
			} finally {
				vi.restoreAllMocks();
				early?.close();
				await presence.close();
			}
		}, 40_000);
	}
});

describe("closeProjectDaemonBrokers where broker.pid cannot be read", () => {
	// broker.pid at mode 0 (these tests run as an unprivileged user), so each row rests on another reading: the
	// endpoint, a connection this process holds open, or neither. Where the endpoint refuses, every new connection to
	// it is refused as a full accept queue refuses it (injected), while a connection already open keeps working.
	// Where this process holds none, a presence entry keeps the broker, as a live omp session's does.
	for (const { endpointState, connected } of [
		{ endpointState: "live", connected: false },
		{ endpointState: "refused", connected: true },
		{ endpointState: "refused", connected: false },
	] as const) {
		const evidence = endpointState === "live" ? "its endpoint accepts connections" : connected ? "" : "none";
		it.skipIf(process.platform !== "linux")(
			`${evidence === "none" ? "reports UNKNOWN for" : "reports"} a live broker whose endpoint ${endpointState === "live" ? "accepts new connections (control)" : "refuses new connections"}, ${connected ? "while this process holds a connection to it" : "with no connection of this process"}`,
			async () => {
				using tempDir = TempDir.createSync("@omp-broker-teardown-");
				const dir = await project(tempDir, "repo");
				const own = await createDaemonBrokerClient(dir);
				independentClients.push(own);
				const broker = await brokerOf(own);
				const presence = connected ? undefined : await registerDaemonProjectPresence(dir);
				if (!connected) own.close();
				const runtimeDir = daemonRuntimeDir(dir);
				const lease = path.join(runtimeDir, "broker.pid");
				const endpoint = daemonBrokerEndpoint(runtimeDir);
				const connect = IpcConnection.connect.bind(IpcConnection);
				if (endpointState === "refused") {
					vi.spyOn(IpcConnection, "connect").mockImplementation(async (...args) => {
						if (args[0] !== endpoint) return connect(...args);
						throw Object.assign(new Error("injected: full accept queue"), { code: "ECONNREFUSED" });
					});
				}
				try {
					await fs.chmod(lease, 0);
					await expect(fs.readFile(lease)).rejects.toMatchObject({ code: "EACCES" });
					expect(await probeBrokerEndpoint(endpoint)).toBe(endpointState);
					const problems = await closeProjectDaemonBrokers([dir]);
					expect({ running: broker.status() === ProcessStatus.Running, problems }).toEqual({
						running: true,
						problems: [
							expect.stringContaining(
								evidence === "none"
									? `${dir}: UNKNOWN: after ${BROKER_EXIT_BOUND_MS} ms, its endpoint refuses connections and broker.pid cannot be read`
									: `${dir}: a broker (${evidence || "this process holds 1 open connection(s) to it"}) still served the scope`,
							),
						],
					});
					if (connected) expect(await own.request({ op: "ping" })).toMatchObject({ op: "ping", pid: broker.pid });
				} finally {
					vi.restoreAllMocks();
					await fs.chmod(lease, 0o600);
					await presence?.close();
				}
			},
			30_000,
		);
	}
});

// One read of broker.pid gives the namespace, pid and start mark the helper acts on. Here the file turns unreadable
// (mode 0) at the helper's first read of it through `Bun.file`, after the test's own read found it whole, while
// every new connection to the endpoint is refused as a full accept queue refuses it (injected). A presence entry
// keeps the broker, and this process holds no connection to it.
describe("closeProjectDaemonBrokers and a broker.pid that turns unreadable between reads", () => {
	for (const changes of [false, true]) {
		it.skipIf(process.platform !== "linux")(
			changes
				? "a refused endpoint cannot clear a lease that became unreadable between reads"
				: "a refused endpoint and a stable live lease report the broker (control)",
			async () => {
				using tempDir = TempDir.createSync("@omp-broker-lease-transition-");
				const dir = await project(tempDir, "repo");
				const own = await createDaemonBrokerClient(dir);
				independentClients.push(own);
				const broker = await brokerOf(own);
				const runtimeDir = daemonRuntimeDir(dir);
				const lease = path.join(runtimeDir, "broker.pid");
				const endpoint = daemonBrokerEndpoint(runtimeDir);
				const presence = await registerDaemonProjectPresence(dir);
				own.close();
				const connect = IpcConnection.connect.bind(IpcConnection);
				vi.spyOn(IpcConnection, "connect").mockImplementation(async (...args) => {
					if (args[0] !== endpoint) return connect(...args);
					throw Object.assign(new Error("injected: full accept queue"), { code: "ECONNREFUSED" });
				});
				const file = Bun.file.bind(Bun);
				let unreadableReads = 0;
				try {
					expect(await probeBrokerEndpoint(endpoint)).toBe("refused");
					const firstRead = JSON.parse(await fs.readFile(lease, "utf8"));
					expect(firstRead.pid).toBe(broker.pid);
					if (changes) {
						vi.spyOn(Bun, "file").mockImplementation((...args) => {
							const blob: Bun.BunFile = Reflect.apply(file, Bun, args);
							if (args[0] !== lease) return blob;
							return new Proxy(blob, {
								get(target, key) {
									if (key !== "json") return Reflect.get(target, key, target);
									return async () => {
										await fs.chmod(lease, 0);
										try {
											return await target.json();
										} catch (error) {
											if ((error as NodeJS.ErrnoException).code === "EACCES") unreadableReads++;
											throw error;
										}
									};
								},
							});
						});
					}
					const problems = await closeProjectDaemonBrokers([dir]);
					if (changes) expect(unreadableReads).toBeGreaterThan(0);
					expect(broker.status()).toBe(ProcessStatus.Running);
					expect(problems).toEqual([
						expect.stringContaining(changes ? "UNKNOWN" : `broker.pid names live process ${broker.pid}`),
					]);
				} finally {
					vi.restoreAllMocks();
					await fs.chmod(lease, 0o600);
					await presence.close();
				}
			},
			30_000,
		);
	}
});

// No broker runs and none starts: the scope holds only broker.pid and no socket, so only broker.pid can show the
// scope gone. A record this process cannot read (mode 0: these tests run as an unprivileged user), one whose pid is
// no process id, and one of another PID namespace say nothing of a broker either way. The control names a process
// that has exited.
describe("closeProjectDaemonBrokers where no socket is there and broker.pid shows nothing of the broker", () => {
	for (const lease of ["cannot be read", "names no process id", "names a process of another PID namespace"] as const) {
		it.skipIf(lease === "cannot be read" && (process.platform === "win32" || process.getuid?.() === 0))(
			`reports UNKNOWN, never gone, where broker.pid ${lease}`,
			async () => {
				using tempDir = TempDir.createSync("@omp-broker-teardown-");
				const dir = await project(tempDir, "repo");
				const runtimeDir = daemonRuntimeDir(dir);
				const record = path.join(runtimeDir, "broker.pid");
				const domain = await daemonProcessDomain();
				// Read whole, each record names this live process with its own start mark.
				const own = { pid: process.pid, start: Process.fromPid(process.pid)?.startMark ?? undefined, domain };
				await fs.mkdir(runtimeDir, { recursive: true, mode: 0o700 });
				if (lease === "names no process id") await Bun.write(record, JSON.stringify({ ...own, pid: 1.5 }));
				else if (lease === "names a process of another PID namespace") {
					await Bun.write(record, JSON.stringify({ ...own, domain: `${domain}/another` }));
				} else await Bun.write(record, JSON.stringify(own));
				if (lease === "cannot be read") await fs.chmod(record, 0);
				try {
					if (lease === "cannot be read") {
						await expect(fs.readFile(record)).rejects.toMatchObject({ code: "EACCES" });
					}
					expect(await probeBrokerEndpoint(daemonBrokerEndpoint(runtimeDir))).toBe("absent");
					const problems = await closeProjectDaemonBrokers([dir]);
					const why =
						lease === "cannot be read"
							? "broker.pid cannot be read (EACCES)"
							: lease === "names no process id"
								? "broker.pid cannot be read (its pid 1.5 is no process id)"
								: "broker.pid names a process of another PID namespace";
					const expected = `${dir}: UNKNOWN: after ${BROKER_EXIT_BOUND_MS} ms, its endpoint is gone and ${why}`;
					expect(problems).toEqual([expect.stringContaining(expected)]);
				} finally {
					await fs.chmod(record, 0o600);
				}
			},
			30_000,
		);
	}

	it("reads the scope as gone where broker.pid names a process that has exited (control)", async () => {
		using tempDir = TempDir.createSync("@omp-broker-teardown-");
		const dir = await project(tempDir, "repo");
		const runtimeDir = daemonRuntimeDir(dir);
		const exited = Bun.spawn(["true"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
		await exited.exited;
		await fs.mkdir(runtimeDir, { recursive: true, mode: 0o700 });
		await Bun.write(
			path.join(runtimeDir, "broker.pid"),
			JSON.stringify({ pid: exited.pid, domain: await daemonProcessDomain() }),
		);
		expect(await probeBrokerEndpoint(daemonBrokerEndpoint(runtimeDir))).toBe("absent");
		expect(await closeProjectDaemonBrokers([dir])).toEqual([]);
	}, 30_000);
});

// kill(pid, 0) refuses with EPERM for a process of another user: it holds the pid, so it has not ended. The test Job
// runs every process as one user, so the refusal is injected for one process this test starts. No socket is there.
describe("closeProjectDaemonBrokers and a broker.pid that names a process this one may not signal", () => {
	it.skipIf(process.platform === "win32")(
		"reports a live broker, never a gone one",
		async () => {
			using tempDir = TempDir.createSync("@omp-broker-teardown-");
			const dir = await project(tempDir, "repo");
			const runtimeDir = daemonRuntimeDir(dir);
			const other = Bun.spawn(["sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
			try {
				const start = Process.fromPid(other.pid)?.startMark;
				if (typeof start !== "string") throw new Error(`UNKNOWN: no start mark for process ${other.pid}`);
				await fs.mkdir(runtimeDir, { recursive: true, mode: 0o700 });
				await Bun.write(
					path.join(runtimeDir, "broker.pid"),
					JSON.stringify({ pid: other.pid, start, domain: await daemonProcessDomain() }),
				);
				const kill = process.kill.bind(process);
				vi.spyOn(process, "kill").mockImplementation((pid: number, signal?: string | number) => {
					if (pid === other.pid && signal === 0) {
						throw Object.assign(new Error(`kill(${pid}, 0): EPERM`), { code: "EPERM" });
					}
					return kill(pid, signal);
				});
				expect(() => process.kill(other.pid, 0)).toThrow("EPERM");
				expect(await probeBrokerEndpoint(daemonBrokerEndpoint(runtimeDir))).toBe("absent");
				const problems = await closeProjectDaemonBrokers([dir]);
				const expected = `${dir}: a broker (broker.pid names live process ${other.pid}) still served the scope`;
				expect({ running: other.exitCode === null, problems }).toEqual({
					running: true,
					problems: [expect.stringContaining(expected)],
				});
			} finally {
				vi.restoreAllMocks();
				other.kill("SIGKILL");
				await other.exited;
			}
		},
		30_000,
	);
});

describe("closeProjectDaemonBrokers and the broker's identity", () => {
	it("says so where broker.pid names the broker's pid with a start mark other than the one it gave", async () => {
		using tempDir = TempDir.createSync("@omp-broker-teardown-");
		const dir = await project(tempDir, "repo");
		const broker = await brokerOf(await daemonClientForProject(dir));
		const record = path.join(daemonRuntimeDir(dir), "broker.pid");
		const recorded = await Bun.file(record).json();
		await Bun.write(record, JSON.stringify({ ...recorded, start: "no process has this mark" }));
		const problems = await closeProjectDaemonBrokers([dir]);
		expect({ problems, runningAtReturn: broker.status() === ProcessStatus.Running }).toEqual({
			problems: [
				expect.stringContaining(
					`broker.pid names process ${broker.pid} with a start mark other than the one the scope's broker gave`,
				),
			],
			runningAtReturn: false,
		});
	}, 30_000);

	// broker.pid at mode 0 (these tests run as an unprivileged user) while the broker answers over the shared
	// connection: whether broker.pid names it is not known, which is not the same as a missing broker.pid.
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"reports UNKNOWN, not a missing broker.pid, where broker.pid cannot be read",
		async () => {
			using tempDir = TempDir.createSync("@omp-broker-teardown-");
			const dir = await project(tempDir, "repo");
			const broker = await brokerOf(await daemonClientForProject(dir));
			const record = path.join(daemonRuntimeDir(dir), "broker.pid");
			await fs.chmod(record, 0);
			try {
				await expect(fs.readFile(record)).rejects.toMatchObject({ code: "EACCES" });
				const problems = await closeProjectDaemonBrokers([dir]);
				const expected = `${dir}: UNKNOWN: broker.pid cannot be read, so whether it names the scope's broker`;
				expect({ problems, runningAtReturn: broker.status() === ProcessStatus.Running }).toEqual({
					problems: [expect.stringContaining(`${expected} (process ${broker.pid}) is not known`)],
					runningAtReturn: false,
				});
			} finally {
				await fs.chmod(record, 0o600).catch((error: unknown) => {
					if (!isEnoent(error)) throw error;
				});
			}
		},
		30_000,
	);
});
