/**
 * A subagent worker's session reads its MCP server instructions at every step of a turn. Main's event loop can be
 * busy then (a long synchronous task, a blocked loop), and a blocking call to main there holds the whole worker, with
 * every subagent on it, until main is free. The worker reads its own copy instead, which main's changes keep current.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { MCPManager } from "../../src/mcp/manager";
import type { MCPStdioServerConfig } from "../../src/mcp/types";
import { authService } from "../../src/thread/services/auth";
import { integrationsThreadService } from "../../src/thread/services/integrations";
import { settingsThreadService } from "../../src/thread/services/settings";
import type { IntegrationsProbe } from "../fixtures/integrations-worker";
import { SERVER_INSTRUCTIONS } from "../fixtures/instructions-mcp";
import { type ServiceWorker, startServiceWorker } from "../helpers/service-worker";

/** A stdio MCP server that reports {@link SERVER_INSTRUCTIONS}; `name` keeps two of them apart (one process each). */
function instructionsServer(name: string): MCPStdioServerConfig {
	return {
		type: "stdio",
		command: process.execPath,
		args: [path.join(import.meta.dir, "..", "fixtures", "instructions-mcp.ts")],
		env: { OMP_TEST_MCP_SERVER: name },
	};
}

/** How long main's event loop is held; a read that waited for main takes about this long. */
const BLOCK_MS = 2_000;

/**
 * Hold main's event loop for `ms`, as a long synchronous task on main does. A real hold, not fake time: what the rows
 * measure is whether the worker's read waits for main's loop.
 */
function blockMain(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

describe("MCP server instructions on a subagent worker", () => {
	let dir: string;
	let manager: MCPManager;
	let fixture: ServiceWorker<IntegrationsProbe>;
	let probe: IntegrationsProbe;

	beforeEach(async () => {
		dir = path.join(os.tmpdir(), `omp-mcp-instructions-worker-${Snowflake.next()}`);
		fs.mkdirSync(dir, { recursive: true });
		manager = new MCPManager(dir, async () => ({ configs: {}, sources: {}, exaApiKeys: [] }));
		await manager.connectServers({ first: instructionsServer("first") }, {});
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
		removeSyncWithRetries(dir);
	});

	/** One read made while main's event loop is held: the request reaches the worker before the hold begins. */
	async function readWhileMainBlocked(what: "instructions" | "servers") {
		const reading = probe.mcpTimedRead(what);
		blockMain(BLOCK_MS);
		const { value, ms } = await reading;
		return { value, waitedForMain: ms >= BLOCK_MS / 2 };
	}

	/**
	 * The worker's instructions at its second read after a change on main. The change starts a read of main's
	 * instructions on the worker, whose answer reaches the worker before the second read's request (one link delivers
	 * in order); the first read can still see the copy from before the change, as a step can.
	 */
	async function secondReadAfterChange(): Promise<string[]> {
		await probe.mcpTimedRead("instructions");
		return (await probe.mcpTimedRead("instructions")).value;
	}

	it("reads the instructions while main's event loop is held, without waiting for it", async () => {
		// The session's first read (made when it builds its system prompt), with main free.
		const first = await probe.mcpTimedRead("instructions");
		expect(first.value).toEqual([`first: ${SERVER_INSTRUCTIONS}`]);
		expect(await readWhileMainBlocked("instructions")).toEqual({ value: first.value, waitedForMain: false });
	});

	it("control: a blocking call to main from the same place waits for the hold", async () => {
		expect((await probe.mcpTimedRead("servers")).value).toEqual(["first"]);
		expect(await readWhileMainBlocked("servers")).toEqual({ value: ["first"], waitedForMain: true });
	});

	it("follows a server connected and one removed on main, one read late at most", async () => {
		expect((await probe.mcpTimedRead("instructions")).value).toEqual([`first: ${SERVER_INSTRUCTIONS}`]);
		await manager.mountServer("second", instructionsServer("second"));
		expect(await secondReadAfterChange()).toEqual([
			`first: ${SERVER_INSTRUCTIONS}`,
			`second: ${SERVER_INSTRUCTIONS}`,
		]);
		await manager.disconnectServer("first");
		expect(await secondReadAfterChange()).toEqual([`second: ${SERVER_INSTRUCTIONS}`]);
	});

	it("follows a server main's startup connects after the worker's first read, one read late at most", async () => {
		expect((await probe.mcpTimedRead("instructions")).value).toEqual([`first: ${SERVER_INSTRUCTIONS}`]);
		await manager.connectServers({ late: instructionsServer("late") }, {});
		expect((await manager.waitForStartup(0)).failed).toEqual([]);
		expect(await secondReadAfterChange()).toContain(`late: ${SERVER_INSTRUCTIONS}`);
	});
});
