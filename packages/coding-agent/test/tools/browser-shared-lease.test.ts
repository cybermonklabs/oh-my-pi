// The real broker owns a real child; only Chromium discovery and the Puppeteer attach are test seams.
// Real IPC/child-exit timers are required. CLI-host/real-Chromium proof is a separate off-pod harness.
import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { IpcConnection, IpcServer, Process } from "@oh-my-pi/pi-natives";
import type { DaemonSnapshot, DaemonSpec } from "@oh-my-pi/pi-tui/tools/daemon";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import * as utils from "@oh-my-pi/pi-utils";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { Browser, default as Puppeteer } from "puppeteer-core";
import * as brokerClients from "../../src/launch/client";
import { type DaemonBrokerClient, DaemonBrokerRejectedError } from "../../src/launch/client";
import { daemonBrokerEndpoint, daemonRuntimeDir } from "../../src/launch/paths";
import type { DaemonOpenResult, DaemonOperation, DaemonRpcResult } from "../../src/launch/protocol";
import { parseDaemonWireRequest } from "../../src/launch/protocol";
import * as attach from "../../src/tools/browser/attach";
import * as launch from "../../src/tools/browser/launch";
import * as orphans from "../../src/tools/browser/orphan-registry";
import { acquireBrowser, getBrowsersMapForTest, holdBrowser, releaseBrowser } from "../../src/tools/browser/registry";
import { ensureSharedBrowser, sharedBrowserDaemonName } from "../../src/tools/browser/shared-daemon";
import { UnitLease } from "../../src/tools/browser/unit-lease";
import { ToolAbortError } from "../../src/tools/tool-errors";
import { expectOwnBroker, startBroker } from "../launch/helpers";

const NAME = sharedBrowserDaemonName(true);
const ENDPOINT = "ws://127.0.0.1:9222/devtools/browser/lease-fixture";
const KIND = { kind: "headless", headless: true } as const;

interface SharedFixture {
	project: string;
	root: string;
	client: DaemonBrokerClient;
	other: DaemonBrokerClient;
	connect(): Promise<Browser>;
	probe(): Promise<attach.CdpAnswer>;
}

function attachedBrowser(): Browser {
	let connected = true;
	return {
		get connected() {
			return connected;
		},
		disconnect() {
			connected = false;
		},
		wsEndpoint() {
			return ENDPOINT;
		},
	} as unknown as Browser;
}

async function withSharedBrowser(body: (fixture: SharedFixture) => Promise<void>): Promise<void> {
	using dir = TempDir.createSync("@omp-browser-shared-lease-");
	const project = path.join(dir.path(), "project");
	await fs.mkdir(project);
	const runtime = daemonRuntimeDir(project);
	const client = await brokerClients.createDaemonBrokerClient(project);
	const other = await brokerClients.createDaemonBrokerClient(project);
	const previousTitle = process.title;
	const broker = await startBroker(client, project, runtime);
	const fixture: SharedFixture = {
		project,
		root: dir.path(),
		client,
		other,
		async connect() {
			return attachedBrowser();
		},
		async probe() {
			return { kind: "response", response: { status: 200, body: "" } };
		},
	};
	const spies = [
		spyOn(brokerClients, "daemonClientForProject").mockResolvedValue(client),
		spyOn(utils, "isCompiledBinary").mockReturnValue(true),
		spyOn(launch, "resolveSharedBrowserLaunchSpec").mockResolvedValue({
			executablePath: process.execPath,
			args: ["-e", `console.error("DevTools listening on ${ENDPOINT}"); setInterval(() => {}, 1000)`],
		}),
		spyOn(launch, "loadPuppeteer").mockResolvedValue({} as typeof Puppeteer),
		spyOn(launch, "connectPuppeteer").mockImplementation(() => fixture.connect()),
		spyOn(attach, "answerCdp").mockImplementation(() => fixture.probe()),
		spyOn(orphans, "reapOrphanSharedTargets").mockResolvedValue(0),
	];
	try {
		await client.request({ op: "ping" });
		await expectOwnBroker(runtime);
		await body(fixture);
	} finally {
		for (const spy of spies) spy.mockRestore();
		other.close();
		await client.request({ op: "shutdown" }).catch(() => undefined);
		client.close();
		await broker.finished;
		process.title = previousTitle;
		await fs.rm(runtime, { recursive: true, force: true });
	}
}

async function exitOf(client: DaemonBrokerClient): Promise<void> {
	const result = await client.request({ op: "wait", name: NAME, for: "exit", timeoutMs: 8_000 });
	if (result.op !== "wait") throw new Error(`Unexpected ${result.op}`);
	expect(result.timedOut).toBe(false);
	expect(["exited", "failed"]).toContain(result.daemon.state);
}

describe("shared browser acquisition ownership", () => {
	it("normal disposal releases exactly its acquisition without closing the shared project client", async () => {
		await withSharedBrowser(async ({ client, project }) => {
			const handle = await acquireBrowser(KIND, { cwd: project });
			holdBrowser(handle);
			try {
				const described = await client.request({ op: "describe", name: NAME });
				if (described.op !== "describe" || described.daemon.pid === undefined)
					throw new Error("Browser was not launched");
				const child = Process.fromPid(described.daemon.pid);
				await releaseBrowser(handle, { kill: true });
				await releaseBrowser(handle, { kill: true });
				await exitOf(client);
				expect(child?.status()).not.toBe("running");
				expect((await client.request({ op: "ping" })).op).toBe("ping");
			} finally {
				await releaseBrowser(handle, { kill: false });
			}
		});
	}, 20_000);

	it("attach failure relinquishes the acquired lease even though no handle reaches the caller", async () => {
		await withSharedBrowser(async fixture => {
			fixture.connect = async () => {
				throw new Error("CDP attach failed");
			};
			await expect(acquireBrowser(KIND, { cwd: fixture.project })).rejects.toThrow("CDP attach failed");
			await exitOf(fixture.client);
			expect(getBrowsersMapForTest().has("headless:1::")).toBe(false);
			expect((await fixture.client.request({ op: "ping" })).op).toBe("ping");
		});
	}, 20_000);

	it("a handle that finishes attaching after abort is never published and relinquishes its lease", async () => {
		await withSharedBrowser(async fixture => {
			const entered = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			fixture.connect = async () => {
				entered.resolve();
				await finish.promise;
				return attachedBrowser();
			};
			const controller = new AbortController();
			const opening = acquireBrowser(KIND, { cwd: fixture.project, signal: controller.signal }).then(
				() => undefined,
				(error: unknown) => error,
			);
			try {
				await entered.promise;
				controller.abort();
				finish.resolve();
				expect(await opening).toBeInstanceOf(ToolAbortError);
				await exitOf(fixture.client);
				expect(getBrowsersMapForTest().has("headless:1::")).toBe(false);
				expect((await fixture.client.request({ op: "ping" })).op).toBe("ping");
			} finally {
				finish.resolve();
				await opening;
			}
		});
	}, 20_000);

	it("disposal leaves a browser held by another socket alive until that owner releases", async () => {
		await withSharedBrowser(async ({ client, other, project }) => {
			const owner = await ensureSharedBrowser({ projectDir: project, headless: true });
			if (!owner) throw new Error("Owner failed to acquire shared browser");
			const described = await client.request({ op: "describe", name: NAME });
			if (described.op !== "describe") throw new Error("Browser was not described");
			const borrowed = await other.request({ op: "open", spec: described.spec });
			if (borrowed.op !== "open" || !borrowed.lease) throw new Error("Second owner failed to acquire browser");
			await owner.lease.release();
			const handle = await acquireBrowser(KIND, { cwd: project });
			holdBrowser(handle);
			try {
				await releaseBrowser(handle, { kill: true });
				const held = await client.request({ op: "wait", name: NAME, for: "exit", timeoutMs: 3_200 });
				expect(held.op === "wait" && held.timedOut).toBe(true);
				await other.request({ op: "release", lease: borrowed.lease });
				await exitOf(client);
			} finally {
				await releaseBrowser(handle, { kill: false });
				await other.request({ op: "release", lease: borrowed.lease });
			}
		});
	}, 25_000);

	it("releases unusable-endpoint acquisitions before replacing their exact generations", async () => {
		await withSharedBrowser(async fixture => {
			fixture.probe = async () => ({ kind: "absent" });
			const released: string[] = [];
			const original = fixture.client.request.bind(fixture.client);
			const observe = spyOn(fixture.client, "request").mockImplementation(async (operation, signal) => {
				if (operation.op === "release") released.push(operation.lease);
				return original(operation, signal);
			});
			try {
				expect(await ensureSharedBrowser({ projectDir: fixture.project, headless: true })).toBeNull();
				expect(released.length).toBe(3);
				expect(new Set(released).size).toBe(3);
				await exitOf(fixture.client);
			} finally {
				observe.mockRestore();
			}
		});
	}, 25_000);

	it("retries a real broker generation rejection when Chrome is replaced between describe and open", async () => {
		await withSharedBrowser(async ({ client, other, project }) => {
			const owner = await ensureSharedBrowser({ projectDir: project, headless: true });
			if (!owner) throw new Error("The existing owner did not acquire a browser");
			const described = await client.request({ op: "describe", name: NAME });
			if (described.op !== "describe") throw new Error("No owner browser");
			const original = client.request.bind(client);
			let replacement: DaemonOpenResult | undefined;
			let adopted: UnitLease | undefined;
			const refusals: string[] = [];
			const replace = spyOn(client, "request").mockImplementation(async (operation, signal) => {
				if (operation.op === "open" && !replacement) {
					const opened = await other.request({
						op: "open",
						spec: described.spec,
						policy: { hold: "leases", idleMs: 0, onIdle: "stop" },
						replace: true,
					});
					if (opened.op !== "open" || !opened.lease) throw new Error("Replacement acquired no lease");
					replacement = opened;
				}
				try {
					return await original(operation, signal);
				} catch (error) {
					if (operation.op === "open" && error instanceof DaemonBrokerRejectedError) {
						refusals.push(error.message);
					}
					throw error;
				}
			});
			try {
				const endpoint = await ensureSharedBrowser({ projectDir: project, headless: true });
				adopted = endpoint?.lease;
				if (!adopted || !replacement) throw new Error("The replacement browser was not adopted");
				expect(refusals).toHaveLength(1);
				expect(refusals[0]).toContain("no longer has the requested browser generation");
				expect(adopted.daemon.id).toBe(replacement.daemon.id);
				expect(adopted.daemon.id).not.toBe(owner.lease.daemon.id);
				expect(adopted.daemon.pid).toBe(replacement.daemon.pid);
				await owner.lease.release();
				await other.request({ op: "release", lease: replacement.lease! });
				await adopted.release();
				await exitOf(client);
				expect((await client.request({ op: "ping" })).op).toBe("ping");
			} finally {
				replace.mockRestore();
				await owner.lease.release();
				await adopted?.release();
				if (replacement?.lease) await other.request({ op: "release", lease: replacement.lease });
			}
		});
	}, 20_000);

	it("surfaces an old live broker's open refusal without using a lease-less browser or stopping its owner", async () => {
		await withSharedBrowser(async ({ client, other, project, root }) => {
			const owner = await ensureSharedBrowser({ projectDir: project, headless: true });
			if (!owner) throw new Error("The existing owner did not acquire a browser");
			const described = await client.request({ op: "describe", name: NAME });
			if (described.op !== "describe") throw new Error("No owner browser");
			// The owner is a distinct live socket, not a fake describe result or an unacquired unit.
			const owned = await other.request({ op: "open", spec: described.spec });
			if (owned.op !== "open" || !owned.lease) throw new Error("Owner acquired no lease");
			await owner.lease.release();
			const proxyDir = path.join(root, "old-broker");
			const newer = await brokerClients.createDaemonBrokerClient(project, { runtimeDir: proxyDir });
			const token = (await fs.readFile(path.join(proxyDir, "broker.token"), "utf8")).trim();
			const sockets = new Set<IpcConnection>();
			const server = await IpcServer.listen(daemonBrokerEndpoint(proxyDir), { framing: "lines" }, socket => {
				sockets.add(socket);
				socket.start(
					line => {
						const request = parseDaemonWireRequest(JSON.parse(line));
						if (request.token !== token) throw new Error("Wrong old-broker token");
						if (request.operation.op === "open") {
							socket.send(
								JSON.stringify({ id: request.id, ok: false, error: "Unknown daemon operation: open" }),
							);
							return;
						}
						void client.request(request.operation).then(
							result => {
								socket.send(JSON.stringify({ id: request.id, ok: true, result }));
							},
							error => {
								socket.send(JSON.stringify({ id: request.id, ok: false, error: String(error) }));
							},
						);
					},
					() => {
						sockets.delete(socket);
					},
				);
			});
			const route = spyOn(brokerClients, "daemonClientForProject").mockResolvedValue(newer);
			const local = spyOn(launch, "launchHeadlessBrowser");
			try {
				const refusal = await acquireBrowser(KIND, { cwd: project }).then(
					() => undefined,
					(error: unknown) => error,
				);
				expect(refusal).toBeInstanceOf(ToolError);
				expect((refusal as Error).message).toContain("Unknown daemon operation: open");
				expect(local).not.toHaveBeenCalled();
				const current = await other.request({ op: "describe", name: NAME });
				expect(current.op === "describe" && current.daemon.pid).toBe(described.daemon.pid);
				await other.request({ op: "release", lease: owned.lease });
				await exitOf(client);
			} finally {
				route.mockRestore();
				local.mockRestore();
				newer.close();
				for (const socket of sockets) socket.destroy();
				await server.close();
			}
		});
	}, 20_000);
});

/** Controllable connection-loss boundary for retake races, not used for compatibility claims. */
class ReconnectingClient implements DaemonBrokerClient {
	readonly projectDir = "/browser-lease-test";
	readonly spec: DaemonSpec = {
		name: NAME,
		application: "/fixture/chromium",
		args: [],
		env: {},
		cwd: this.projectDir,
		pty: false,
		restart: "no",
		persist: false,
		detached: false,
	};
	current: DaemonSnapshot = {
		name: NAME,
		id: "original",
		startedAt: 1,
		createdAt: 1,
		state: "ready",
		readyAt: 1,
		restartCount: 0,
		outputBytes: 0,
		persist: false,
		detached: false,
	};
	readonly leases = new Set<string>();
	readonly #sinks = new Set<() => void>();
	beforeOpen?: () => Promise<void>;
	onCompletion(): () => void {
		return () => {};
	}
	onReconnect(sink: () => void): () => void {
		this.#sinks.add(sink);
		return () => {
			this.#sinks.delete(sink);
		};
	}
	close(): void {
		this.#sinks.clear();
	}
	reconnect(): void {
		this.leases.clear();
		for (const sink of this.#sinks) sink();
	}
	async request(operation: DaemonOperation): Promise<DaemonRpcResult> {
		switch (operation.op) {
			case "describe":
				return { op: "describe", daemon: { ...this.current }, spec: this.spec };
			case "open": {
				await this.beforeOpen?.();
				if (operation.id !== undefined && operation.id !== this.current.id) {
					throw new DaemonBrokerRejectedError("Different browser generation");
				}
				const lease = crypto.randomUUID();
				this.leases.add(lease);
				return {
					op: "open",
					daemon: { ...this.current },
					generation: 1,
					lease,
					created: false,
					readyTimedOut: false,
				};
			}
			case "release":
				this.leases.delete(operation.lease);
				return { op: "release" };
			default:
				throw new Error(`Not served: ${operation.op}`);
		}
	}
}

async function takeLease(client: ReconnectingClient): Promise<UnitLease> {
	const opened: DaemonRpcResult = await client.request({ op: "open", spec: client.spec });
	if (opened.op !== "open") throw new Error("No lease acquired");
	return new UnitLease(client, { spec: client.spec }, opened);
}

describe("browser lease reconnect races", () => {
	it("returns a retake granted after release and never retakes the disposed consumer again", async () => {
		const client = new ReconnectingClient();
		const lease = await takeLease(client);
		const entered = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const dropped = Promise.withResolvers<void>();
		client.beforeOpen = async () => {
			entered.resolve();
			await finish.promise;
		};
		const request = client.request.bind(client);
		const observe = spyOn(client, "request").mockImplementation(async operation => {
			const result = await request(operation);
			if (operation.op === "release") dropped.resolve();
			return result;
		});
		try {
			client.reconnect();
			await entered.promise;
			await lease.release();
			await lease.release();
			finish.resolve();
			await dropped.promise;
			expect(client.leases.size).toBe(0);
			client.reconnect();
			const drained = Promise.withResolvers<void>();
			setImmediate(drained.resolve);
			await drained.promise;
			expect(client.leases.size).toBe(0);
		} finally {
			finish.resolve();
			await lease.release();
			observe.mockRestore();
		}
	});

	it("does not acquire a replacement that races the retake's describe answer", async () => {
		const client = new ReconnectingClient();
		const lease = await takeLease(client);
		const refused = Promise.withResolvers<void>();
		client.beforeOpen = async () => {
			client.current = { ...client.current, id: "replacement", startedAt: 2 };
		};
		const request = client.request.bind(client);
		const observe = spyOn(client, "request").mockImplementation(async operation => {
			try {
				return await request(operation);
			} catch (error) {
				refused.resolve();
				throw error;
			}
		});
		try {
			client.reconnect();
			await refused.promise;
			expect(client.leases.size).toBe(0);
			expect(client.current.id).toBe("replacement");
			await lease.release();
		} finally {
			observe.mockRestore();
		}
	});
});
