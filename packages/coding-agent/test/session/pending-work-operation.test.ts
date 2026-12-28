import { expect, it } from "bun:test";
import { clearImmediate, setImmediate } from "node:timers";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionContext, PendingWork } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { startFlakyHttpMcpServer } from "../fixtures/flaky-http-mcp";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

const idle = { turnRunning: false, backgroundJobs: 0, earliestWakeup: null };

function sampleWork(ctx: ExtensionContext) {
	const samples: { phase: string; work: PendingWork }[] = [];
	function sample(phase: string): void {
		samples.push({ phase, work: ctx.pendingWork() });
	}
	function turn(): void {
		sample("event-loop turn");
		next = setImmediate(turn);
	}
	let next = setImmediate(turn);
	return { sample, stop: () => clearImmediate(next), samples };
}

it("counts a deferred extension factory across disposal of its session", async () => {
	await using kit = new LeanSessionKit("@pi-extension-disposal-", { keys: ["openai"] });
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const registered = Promise.withResolvers<void>();
	const key = crypto.randomUUID();
	const fixtures = globalThis as Record<symbol, unknown>;
	fixtures[Symbol.for(key)] = { entered, release, registered };
	try {
		const owner = await kit.start({ extensions: [pi => pi.on("session_start", () => {})] });
		const ctx = owner.extensionRunner?.createContext();
		const jobs = AsyncJobManager.instance();
		if (!ctx || !jobs) throw new Error("Missing the owner extension context or job manager");
		const fixture = kit.dir.join("deferred-disposal.ts");
		await Bun.write(
			fixture,
			`export default async function (pi) {
			const { entered, release, registered } = globalThis[Symbol.for(${JSON.stringify(key)})];
			entered.resolve();
			await release.promise;
			pi.registerCommand("disposal-probe", { description: "Probe", handler: async () => {} });
			registered.resolve();
		}`,
		);
		const child = await kit.start({
			hasUI: true,
			parentTaskPrefix: "disposal-probe",
			asyncJobManager: jobs,
			settings: Settings.isolated({ "launch.enabled": false }),
			disableExtensionDiscovery: undefined,
			deferredExtensionPaths: [{ path: fixture, scope: "explicit" }],
			preloadedCustomToolPaths: [],
		});
		const recording = sampleWork(ctx);
		const loading = child.loadDeferredExtensions();
		try {
			recording.sample("load requested");
			await Promise.race([
				entered.promise,
				loading.then(() => {
					throw new Error("Extension load settled without entering the factory");
				}),
			]);
			recording.sample("factory entered");
			await child.dispose();
			recording.sample("child disposed, factory still held");
			release.resolve();
			await loading;
			await registered.promise;
		} finally {
			recording.stop();
		}
		expect(recording.samples.filter(({ work }) => Bun.deepEquals(work, idle))).toEqual([]);
		expect(ctx.pendingWork()).toEqual(idle);
	} finally {
		release.resolve();
		delete fixtures[Symbol.for(key)];
	}
}, 60_000);

it("counts a post-startup MCP tools refresh until its owner receives the catalog", async () => {
	await using kit = new LeanSessionKit("@pi-mcp-refresh-", { keys: ["openai"] });
	const server = startFlakyHttpMcpServer();
	const entered = Promise.withResolvers<string[]>();
	const release = Promise.withResolvers<void>();
	try {
		const { session, mcpManager } = await kit.create({
			hasUI: true,
			enableMCP: true,
			deferInteractiveStartupWork: true,
			settings: Settings.isolated({ "launch.enabled": false }),
			extensions: [pi => pi.on("session_start", () => {})],
		});
		const ctx = session.extensionRunner?.createContext();
		if (!ctx || !mcpManager) throw new Error("Missing the SDK session's context or MCP manager");
		await session.startPendingMCPDiscovery();
		await mcpManager.mountServer("audit", { type: "http", url: server.url, timeout: 30_000 });
		expect(session.getToolCommandEntries().some(entry => entry.name === "mcp__audit_ping")).toBe(true);
		// Waiting solely on the owner callback also tests a refresh that uses a cached upstream catalog.
		mcpManager.setOnToolsChanged(async tools => {
			entered.resolve(tools.map(tool => tool.name));
			await release.promise;
		});
		const recording = sampleWork(ctx);
		const refresh = mcpManager.refreshServerTools("audit");
		try {
			recording.sample("refresh requested");
			const names = await Promise.race([
				entered.promise,
				refresh.then(() => {
					throw new Error("Refresh settled before the owner callback ran");
				}),
			]);
			expect(names).toContain("mcp__audit_ping");
			recording.sample("owner callback awaiting release");
			release.resolve();
			await refresh;
		} finally {
			recording.stop();
		}
		expect(recording.samples.filter(({ work }) => Bun.deepEquals(work, idle))).toEqual([]);
		expect(ctx.pendingWork()).toEqual(idle);
	} finally {
		release.resolve();
		await kit.disposeSessions();
		server.stop();
		await disposeLocalMcpHost();
	}
}, 60_000);
