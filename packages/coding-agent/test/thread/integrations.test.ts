import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import type { CustomTool } from "../../src/extensibility/custom-tools/types";
import { bindPreparedExtensions, importExtensionModule } from "../../src/extensibility/extensions/loader";
import type { ExtensionScope } from "../../src/extensibility/extensions/types";
import { type LocalProtocolOptions, resolveLocalRoot } from "../../src/internal-urls/local-protocol";
import { MCPManager } from "../../src/mcp/manager";
import type { MCPStdioServerConfig } from "../../src/mcp/types";
import type { SubagentRunOptions } from "../../src/task/executor";
import { carryRulesDigest } from "../../src/session/cold-entry-policy";
import type { CompactionEntry } from "../../src/session/session-entries";
import { SessionManager } from "../../src/session/session-manager";
import { sessionReducersDigest } from "../../src/session/session-reducers";
import { threadCountReducer } from "../fixtures/integrations-extension";
import { isMainThread } from "../../src/thread/identity";
import { authService } from "../../src/thread/services/auth";
import {
	bridgeIntegrationOptions,
	integrationsThreadService,
	toWorkerCustomTool,
} from "../../src/thread/services/integrations";
import { settingsThreadService } from "../../src/thread/services/settings";
import type { IntegrationsProbe } from "../fixtures/integrations-worker";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { type ServiceWorker, startServiceWorker } from "../helpers/service-worker";
import { generateSession, MiB, recordsWithOffsets } from "../session/resume-tail-fixture";

const FIXTURES = path.join(import.meta.dir, "..", "fixtures");

interface SeenContext {
	cwd: string;
	idle: boolean;
	queued: boolean;
	sameRegistry: boolean;
	localSession: string | null | undefined;
	onMain: boolean;
}

/**
 * Wait for the stdio MCP fixture (a separate process) to have logged `frame`. Its frame log is the
 * only observable; there is no in-process event to await, so this polls the file.
 */
async function untilLogged(logPath: string, frame: string, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(fs.existsSync(logPath) && fs.readFileSync(logPath, "utf8").includes(frame))) {
		if (Date.now() > deadline) throw new Error(`MCP fixture never logged ${frame}`);
		await Bun.sleep(20);
	}
}

describe("integrations thread service", () => {
	let dir: string;
	let authStorage: AuthStorage;
	let registry: ModelRegistry;
	let manager: MCPManager;
	let frameLog: string;
	let fixture: ServiceWorker<IntegrationsProbe>;
	let probe: IntegrationsProbe;

	beforeEach(async () => {
		dir = path.join(os.tmpdir(), `omp-integrations-thread-${Snowflake.next()}`);
		fs.mkdirSync(dir, { recursive: true });
		frameLog = path.join(dir, "frames.log");
		authStorage = createInMemoryAuthStorage();
		registry = new ModelRegistry(authStorage, path.join(dir, "models.yml"));
		manager = new MCPManager(dir, null, async () => ({ configs: {}, sources: {}, exaApiKeys: [] }));
		const configs: Record<string, MCPStdioServerConfig> = {
			progress: { type: "stdio", command: process.execPath, args: [path.join(FIXTURES, "progress-mcp.ts")] },
			cancel: {
				type: "stdio",
				command: process.execPath,
				args: [path.join(FIXTURES, "cancellable-mcp.ts"), frameLog],
			},
		};
		await manager.connectServers(configs, {});
		expect((await manager.waitForStartup(0)).failed).toEqual([]);
		MCPManager.setInstance(manager);
		fixture = await startServiceWorker<IntegrationsProbe>(
			new URL("../fixtures/integrations-worker.ts", import.meta.url),
			[settingsThreadService, authService, integrationsThreadService],
		);
		probe = fixture.probe;
	});

	afterEach(async () => {
		await fixture.stop();
		MCPManager.resetForTests();
		await manager.disconnectAll();
		authStorage.close();
		removeSyncWithRetries(dir);
	});

	function toolNamed(suffix: string): string {
		const name = manager.getTools().find(tool => tool.name.endsWith(suffix))?.name;
		if (!name) throw new Error(`no MCP tool ending in ${suffix}`);
		return name;
	}

	it("routes the worker's MCPManager globals and tool calls to main's manager", async () => {
		const global = await probe.mcpGlobal();
		expect(global.available).toBe(true);
		expect(global.remote).toBe(true);
		expect(global.servers.sort()).toEqual(["cancel", "progress"]);
		expect(global.tools.sort()).toEqual(
			manager
				.getTools()
				.map(tool => tool.name)
				.sort(),
		);

		const outcome = await probe.mcpCall(registry, toolNamed("progress_tool"), { steps: 3 });
		expect(outcome.error).toBeUndefined();
		expect(outcome.text).toStartWith("progress complete");
		// The MCP tool throttles progress to one update per interval; at least the first must stream through.
		expect(outcome.updates.length).toBeGreaterThanOrEqual(1);

		const echoed = await probe.mcpCall(registry, toolNamed("echo"), { text: "from worker" });
		expect(echoed.text).toBe("from worker");
	}, 20_000);

	it("aborts a worker's MCP call on main's connection", async () => {
		const controller = new AbortController();
		const call = probe.mcpCall(registry, toolNamed("hang"), { text: "x" }, controller.signal);
		await untilLogged(frameLog, '"tools/call"');
		controller.abort();
		const outcome = await call;
		expect(outcome.errorName).toBe("ToolAbortError");
		await untilLogged(frameLog, "notifications/cancelled");
	}, 20_000);

	it("delivers main's tool-change notifications to worker subscribers", async () => {
		const { changed } = await probe.watchTools();
		await manager.disconnectServer("cancel");
		await changed;
	}, 20_000);

	it("runs a main-defined custom tool with a worker context, streaming updates and abort", async () => {
		const seen: SeenContext[] = [];
		const tool: CustomTool = {
			name: "kernel_tool",
			label: "kernel_tool",
			description: "Kernel-defined tool living on main.",
			parameters: { type: "object", properties: {} },
			async execute(_toolCallId, params, onUpdate, ctx, signal) {
				seen.push({
					cwd: ctx.sessionManager.getCwd(),
					idle: ctx.isIdle(),
					queued: ctx.hasQueuedMessages(),
					sameRegistry: ctx.modelRegistry === registry,
					localSession: ctx.localProtocolOptions?.getSessionId?.(),
					onMain: isMainThread(),
				});
				onUpdate?.({ content: [{ type: "text", text: "step 1" }], details: undefined });
				onUpdate?.({ content: [{ type: "text", text: "step 2" }], details: undefined });
				if (Reflect.get(Object(params), "hang") === true && signal) {
					const { promise, reject } = Promise.withResolvers<never>();
					const fail = (): void => {
						ctx.abort();
						reject(signal.reason);
					};
					if (signal.aborted) fail();
					else signal.addEventListener("abort", fail, { once: true });
					await promise;
				}
				return { content: [{ type: "text", text: "done" }], details: undefined };
			},
		};
		const view = toWorkerCustomTool(tool);
		expect(toWorkerCustomTool(tool)).toBe(view);

		const outcome = await probe.customCall(view, registry, {});
		expect(outcome).toMatchObject({ text: "done", updates: ["step 1", "step 2"], abortsSeen: 0 });
		expect(seen).toEqual([
			{
				cwd: "/tmp/worker-cwd",
				idle: false,
				queued: true,
				sameRegistry: true,
				localSession: "worker-session",
				onMain: true,
			},
		]);

		const aborted = await probe.customCall(view, registry, { hang: true }, true);
		expect(aborted.errorName).toBe("AbortError");
		expect(aborted.abortsSeen).toBe(1);
	}, 20_000);

	it("makes bridged executor options and local-protocol getters synchronous in the worker", async () => {
		let artifacts = path.join(dir, "artifacts-a");
		const local: LocalProtocolOptions = { getArtifactsDir: () => artifacts, getSessionId: () => "parent" };
		const roots = { explicit: ["/ext"], mode: "merge" as const, configured: [], configuredLevel: "user" as const };
		const options: SubagentRunOptions = {
			cwd: dir,
			agent: { name: "probe", description: "probe", systemPrompt: "", source: "bundled" },
			task: "t",
			index: 0,
			id: "probe-0",
			extensionRoots: () => roots,
			preparedSession: { fork: { sourceFile: "source.jsonl" }, promptSuffix: model => `suffix:${model}` },
			localProtocolOptions: local,
			customTools: [
				{
					name: "approval_tool",
					label: "approval_tool",
					description: "",
					parameters: { type: "object" },
					approvalCacheTargets: args => [String(Reflect.get(Object(args), "path"))],
					execute: async () => ({ content: [], details: undefined }),
				},
			],
		};
		const read = await probe.readOptions(bridgeIntegrationOptions(options));
		expect(read).toEqual({
			roots,
			suffix: "suffix:model-x",
			localRoot: resolveLocalRoot(local),
			approvalTargets: ["a.txt"],
		});

		expect(await probe.localRoot(local)).toBe(resolveLocalRoot(local));
		artifacts = path.join(dir, "artifacts-b");
		expect(await probe.localRoot(local)).toBe(resolveLocalRoot(local));
	}, 20_000);

	it("re-binds a parent-prepared extension against the worker's own ExtensionAPI", async () => {
		const prepared = await importExtensionModule(
			{ path: path.join(FIXTURES, "integrations-extension.ts"), scope: "explicit" },
			dir,
		);
		expect(prepared.error).toBeNull();
		const local = await bindPreparedExtensions([prepared], dir);
		expect(local.extensions.flatMap(extension => [...extension.commands.keys()])).toEqual(["thread-main"]);

		expect(await probe.bindExtensions([prepared], dir)).toEqual({ commands: ["thread-worker"], errors: [] });
	}, 20_000);

	it("reuses a main-thread record after its prepared extension crosses the worker codec", async () => {
		const prepared = await importExtensionModule(
			{ path: path.join(FIXTURES, "integrations-extension.ts"), scope: "explicit" },
			dir,
		);
		expect((await bindPreparedExtensions([prepared], dir)).errors).toEqual([]);
		const session = SessionManager.inMemory();
		session.appendCustomEntry("thread-probe-delivery", { privateBody: "one" });
		session.appendCustomEntry("thread-probe-delivery", { privateBody: "two" });
		const keep = session.appendMessage({ role: "user", content: "tail", timestamp: Date.now() });
		const compaction = session.getEntry(session.appendCompaction("summary", undefined, keep, 100)) as CompactionEntry;
		session.appendCustomEntry("thread-probe-delivery", { privateBody: "three" });
		const cut = session.getEntries().findIndex(entry => entry.id === keep);
		const result = await probe.reuseRecord([prepared], dir, session.getEntries().slice(cut), session.getSessionId());
		expect(result).toEqual({
			accepted: true,
			count: 3,
			reducerDigest: sessionReducersDigest(),
			rulesDigest: carryRulesDigest(),
			moduleHash: new Bun.CryptoHasher("sha256").update(await Bun.file(prepared.resolvedPath).bytes()).digest("hex"),
		});
		expect(result.count).toBe(session.readReducer(threadCountReducer));
		expect(
			compaction.resume!.carried.some(
				item => item.entry.type === "custom" && item.entry.customType === "thread-probe-delivery",
			),
		).toBe(false);
	}, 20_000);

	it("loads a partial worker's older history through a main-thread custom tool before the worker consumes it", async () => {
		const prepared = await importExtensionModule(
			{ path: path.join(FIXTURES, "integrations-extension.ts"), scope: "explicit" },
			dir,
		);
		expect((await bindPreparedExtensions([prepared], dir)).errors).toEqual([]);
		const generated = await generateSession(dir, 1.5 * MiB, { lastBefore: 300 * 1024 });
		const older = (await recordsWithOffsets(generated.file)).find(
			({ entry }) => entry.type === "message" && entry.message.role === "user",
		)?.entry;
		if (!older) throw new Error("The generated session must have an earlier user entry");
		const observations: boolean[] = [];
		const tool: CustomTool = {
			name: "history_reader",
			label: "History reader",
			description: "Loads the sending session's older history",
			parameters: { type: "object", properties: {} },
			async execute(_id, _args, _update, ctx) {
				observations.push(ctx.sessionManager.isHistoryLoaded());
				await ctx.sessionManager.loadHistory("main-thread custom tool");
				observations.push(ctx.sessionManager.isHistoryLoaded());
				return { content: [{ type: "text", text: "history loaded" }], details: undefined };
			},
		};
		const result = await probe.loadOlderFromTool(toWorkerCustomTool(tool), registry, generated.file, dir, older.id, [
			prepared,
		]);
		expect(observations).toEqual([false, true]);
		expect(result).toMatchObject({ before: false, fenced: true, after: true, text: "history loaded" });
		expect(result.older).toBe(JSON.stringify(older));
	}, 20_000);

	it("keeps each prepared extension's scope when it crosses to the worker and back to main", async () => {
		const prepared = await importExtensionModule(
			{ path: path.join(FIXTURES, "integrations-extension.ts"), scope: "explicit" },
			dir,
		);
		const scopes: ExtensionScope[] = ["explicit", "user", "inline", "project"];
		let received: unknown;
		const tool: CustomTool = {
			name: "extensions_tool",
			label: "extensions_tool",
			description: "Main-defined tool the worker calls with the prepared extensions it was sent.",
			parameters: { type: "object", properties: {} },
			async execute(_toolCallId, params) {
				received = params;
				return { content: [{ type: "text", text: "done" }], details: undefined };
			},
		};
		// The worker decodes the arguments main sent, then encodes them again for its call of main's tool.
		const extensions = scopes.map(scope => ({ ...prepared, scope }));
		const outcome = await probe.customCall(toWorkerCustomTool(tool), registry, { extensions });
		expect(outcome.error).toBeUndefined();
		expect(received).toMatchObject({ extensions: scopes.map(scope => ({ path: prepared.path, scope })) });
	}, 20_000);

	// A worker recorded a reducer state the extension's old code built, under the hash main prepared, and the file
	// changed before another worker imported the module. That worker runs the new code, so it must not read the old
	// code's state as its own: it reads every entry instead. Workers build and read the record, so the reducers main
	// registered, which no worker binds, take no part in its digest.
	it("folds every entry with a worker's new extension code instead of reading a record of the old code", async () => {
		const file = path.join(dir, "counting-extension.ts");
		const id = `fixture.thread-edited.${dir}`;
		const delivery = `thread-edited-delivery.${path.basename(dir)}`;
		const source = (increment: number) => `export default function (pi) {
	pi.registerSessionReducer({
		id: ${JSON.stringify(id)},
		version: 1,
		scope: "file",
		retains: "the deliveries counted",
		init: () => ({ count: 0 }),
		step(state, entry) {
			if (entry.type === "custom" && entry.customType === ${JSON.stringify(delivery)}) state.count += ${increment};
		},
		read: state => state.count,
		validate: state => typeof state === "object" && state !== null && Number.isSafeInteger(state.count),
	});
}
`;
		const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
		await Bun.write(file, source(1));
		const prepared = await importExtensionModule({ path: file, scope: "explicit" }, dir);
		expect(prepared.error).toBeNull();
		const { entries, sessionId } = await probe.recordDeliveries([prepared], dir, delivery);
		const readInNewWorker = async () => {
			await fixture.stop();
			fixture = await startServiceWorker<IntegrationsProbe>(
				new URL("../fixtures/integrations-worker.ts", import.meta.url),
				[settingsThreadService, authService, integrationsThreadService],
			);
			probe = fixture.probe;
			return probe.readReducer([prepared], dir, entries, sessionId, id);
		};
		// Control: a worker that imports the unchanged file reads the record.
		expect(await readInNewWorker()).toEqual({ accepted: true, count: 3, moduleHash: sha256(source(1)) });

		await Bun.write(file, source(10));

		expect(await readInNewWorker()).toEqual({ accepted: false, count: 30, moduleHash: sha256(source(10)) });
	}, 30_000);
});
