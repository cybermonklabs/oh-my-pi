/**
 * A subagent worker's session works with main's MCP manager inside its turns: it reads the server instructions at every
 * step, and each MCP tool call re-reads the tools and attributes the call. Main's event loop can be busy then (a long
 * synchronous task, a blocked loop), and a blocking call to main holds the whole worker, with every subagent on it, until
 * main is free. So the worker reads the instructions from its own copy, which each step boundary refreshes without
 * waiting, and neither an MCP tool call nor a read of the servers' resource catalogs makes a blocking call.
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
import type { IntegrationsProbe, McpCatalogRead } from "../fixtures/integrations-worker";
import {
	INSTRUCTIONS_FILE_ENV,
	RESOURCE_URI,
	RESOURCES_ENV,
	SERVER_INSTRUCTIONS,
	TOOL_NAME,
	TOOL_RESULT,
} from "../fixtures/instructions-mcp";
import { type ServiceWorker, startServiceWorker } from "../helpers/service-worker";

/**
 * A stdio MCP server that reports {@link SERVER_INSTRUCTIONS}, or the text of `instructionsFile` read at each start,
 * and advertises {@link RESOURCE_URI}; `name` keeps two of them apart (one process each).
 */
function instructionsServer(name: string, instructionsFile?: string): MCPStdioServerConfig {
	return {
		type: "stdio",
		command: process.execPath,
		args: [path.join(import.meta.dir, "..", "fixtures", "instructions-mcp.ts")],
		env: {
			OMP_TEST_MCP_SERVER: name,
			[RESOURCES_ENV]: "1",
			...(instructionsFile ? { [INSTRUCTIONS_FILE_ENV]: instructionsFile } : {}),
		},
	};
}

/** How long main's event loop is held; a read that waited for main takes about this long. */
const BLOCK_MS = 2_000;

/**
 * Hold main's event loop for `ms`, as a long synchronous task on main does. A real hold, not fake time: what the rows
 * measure is whether the worker waits for main's loop.
 */
function blockMain(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

describe("MCP on a subagent worker, inside a turn", () => {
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
	async function readWhileMainBlocked(what: "instructions" | "servers" | "dormant" | "detail", server?: string) {
		const reading = probe.mcpTimedRead(what, server);
		blockMain(BLOCK_MS);
		const { value, ms } = await reading;
		return { value, waitedForMain: ms >= BLOCK_MS / 2 };
	}

	/** One step boundary, with main free, and the refresh it started: the copy as the session's next step reads it. */
	async function stepAndSettle() {
		await probe.mcpInstructionsStep();
		return probe.mcpInstructionsSettled();
	}

	it("reads the instructions while main's event loop is held, without waiting for it", async () => {
		// The session's first refresh, made when it is created, with main free.
		const first = await stepAndSettle();
		expect(first).toEqual({ changed: true, value: [`first: ${SERVER_INSTRUCTIONS}`] });
		expect(await readWhileMainBlocked("instructions")).toEqual({ value: first.value, waitedForMain: false });
	});

	it("control: a blocking call to main from the same place waits for the hold", async () => {
		expect((await probe.mcpTimedRead("servers")).value).toEqual(["first"]);
		expect(await readWhileMainBlocked("servers")).toEqual({ value: ["first"], waitedForMain: true });
	});

	it("reads which servers are dormant from its copy while main's loop is held, without waiting for it", async () => {
		// The session's first refresh, made when it is created, with main free.
		expect(await stepAndSettle()).toEqual({ changed: true, value: [`first: ${SERVER_INSTRUCTIONS}`] });
		// A lazy server waits for its first use: main reports it dormant, with no instructions, so only which servers
		// are dormant changes, and the next refresh brings that.
		await manager.connectServers({ lazy: { ...instructionsServer("lazy"), lazy: true } }, {});
		expect(manager.isServerDormant("lazy")).toBe(true);
		expect(await stepAndSettle()).toEqual({ changed: true, value: [`first: ${SERVER_INSTRUCTIONS}`] });
		expect(await readWhileMainBlocked("dormant", "lazy")).toEqual({ value: ["lazy"], waitedForMain: false });
		expect(await readWhileMainBlocked("dormant", "first")).toEqual({ value: [], waitedForMain: false });
	});

	it("control: a blocking read of the dormant server's detail from the same place waits for the hold", async () => {
		await manager.connectServers({ lazy: { ...instructionsServer("lazy"), lazy: true } }, {});
		expect((await probe.mcpTimedRead("detail", "lazy")).value).toEqual(["lazy"]);
		expect(await readWhileMainBlocked("detail", "lazy")).toEqual({ value: ["lazy"], waitedForMain: true });
	});

	it("takes a server's instructions and its dormancy from one moment on main", async () => {
		await stepAndSettle();
		const servers = manager.listServers.bind(manager);
		const instructions = manager.getServerInstructions.bind(manager);
		// "first" wakes just after main serves one read of its instructions: from then on it has instructions and is
		// not dormant. A pair read at two moments would hold no instructions for an awake server.
		let awake = false;
		manager.getServerInstructions = () => {
			if (awake) return new Map([["first", "awake"]]);
			queueMicrotask(() => {
				awake = true;
			});
			return new Map();
		};
		manager.listServers = () =>
			servers().map(server => {
				const summary = { ...server };
				if (awake) delete summary.dormant;
				else summary.dormant = true;
				return summary;
			});
		try {
			const copy = await stepAndSettle();
			const dormant = (await probe.mcpTimedRead("dormant", "first")).value;
			expect({ instructions: copy.value, dormant }).toEqual({ instructions: [], dormant: ["first"] });
		} finally {
			manager.getServerInstructions = instructions;
			manager.listServers = servers;
		}
	});

	it("starts a step's refresh while main's loop is held without waiting, and the refresh lands once main answers", async () => {
		await stepAndSettle();
		await manager.mountServer("second", instructionsServer("second"));
		const stepping = probe.mcpInstructionsStep();
		blockMain(BLOCK_MS);
		const step = await stepping;
		// The step reads the copy as it was: a change reaches the session at the first refresh main answers.
		expect({ value: step.value, waitedForMain: step.ms >= BLOCK_MS / 2 }).toEqual({
			value: [`first: ${SERVER_INSTRUCTIONS}`],
			waitedForMain: false,
		});
		expect(await probe.mcpInstructionsSettled()).toEqual({
			changed: true,
			value: [`first: ${SERVER_INSTRUCTIONS}`, `second: ${SERVER_INSTRUCTIONS}`],
		});
		await manager.disconnectServer("first");
		expect(await stepAndSettle()).toEqual({ changed: true, value: [`second: ${SERVER_INSTRUCTIONS}`] });
	});

	it("follows new instructions a restart of a connected server brings, with no server added or removed", async () => {
		const file = path.join(dir, "restarted-instructions.txt");
		fs.writeFileSync(file, "before the restart");
		await manager.mountServer("restarted", instructionsServer("restarted", file));
		expect((await stepAndSettle()).value).toContain("restarted: before the restart");
		fs.writeFileSync(file, "after the restart");
		await manager.restartServer("restarted");
		expect(manager.getServerInstructions().get("restarted")).toBe("after the restart");
		const after = await stepAndSettle();
		expect({ changed: after.changed, restarted: after.value.filter(line => line.startsWith("restarted:")) }).toEqual({
			changed: true,
			restarted: ["restarted: after the restart"],
		});
		// The control: a refresh with nothing changed on main reports no change.
		expect((await stepAndSettle()).changed).toBe(false);
	});

	it("keeps its copy when main does not answer a refresh, without a blocking read, and the next refresh reads again", async () => {
		await stepAndSettle();
		const answer = manager.getServerInstructions;
		manager.getServerInstructions = () => {
			throw new Error("not answered");
		};
		try {
			expect(await stepAndSettle()).toEqual({ changed: false, value: [`first: ${SERVER_INSTRUCTIONS}`] });
			expect(await readWhileMainBlocked("instructions")).toEqual({
				value: [`first: ${SERVER_INSTRUCTIONS}`],
				waitedForMain: false,
			});
		} finally {
			manager.getServerInstructions = answer;
		}
		await manager.mountServer("second", instructionsServer("second"));
		expect((await stepAndSettle()).value).toEqual([
			`first: ${SERVER_INSTRUCTIONS}`,
			`second: ${SERVER_INSTRUCTIONS}`,
		]);
	});

	it("asks main once while a refresh is out, however many steps start one", async () => {
		await stepAndSettle();
		const answer = manager.getServerInstructions;
		let asked = 0;
		manager.getServerInstructions = () => {
			asked++;
			return answer.call(manager);
		};
		try {
			const steps = [probe.mcpInstructionsStep(), probe.mcpInstructionsStep(), probe.mcpInstructionsStep()];
			blockMain(BLOCK_MS / 4);
			await Promise.all(steps);
			await probe.mcpInstructionsSettled();
			expect(asked).toBe(1);
		} finally {
			manager.getServerInstructions = answer;
		}
	});

	it("makes an MCP tool call while main's loop is held without a blocking call to main", async () => {
		await probe.mcpPrepareCall("held-call", TOOL_NAME);
		const calling = probe.mcpPreparedCall(false);
		blockMain(BLOCK_MS);
		const { outcome, maxGapMs, blockingWaits } = await calling;
		expect({ text: outcome.text, error: outcome.error, blockingWaits, heldThread: maxGapMs >= BLOCK_MS / 2 }).toEqual(
			{
				text: TOOL_RESULT,
				error: undefined,
				blockingWaits: 0,
				heldThread: false,
			},
		);
	});

	it("control: a blocking call to main in the same window is counted and holds the worker's thread", async () => {
		await probe.mcpPrepareCall("held-call", TOOL_NAME);
		const calling = probe.mcpPreparedCall(true);
		blockMain(BLOCK_MS);
		const { outcome, maxGapMs, blockingWaits } = await calling;
		expect({ text: outcome.text, waited: blockingWaits > 0, heldThread: maxGapMs >= BLOCK_MS / 2 }).toEqual({
			text: TOOL_RESULT,
			waited: true,
			heldThread: true,
		});
	});

	/** Each read of main's resource catalogs a turn makes, by the code that makes it (see {@link McpCatalogRead}). */
	const catalogReads: Array<{ read: McpCatalogRead; what: string }> = [
		{ read: "resource", what: "reads an advertised MCP resource" },
		{ read: "listing", what: "lists the MCP resources (a bare mcp://)" },
		{ read: "missing", what: "refuses an MCP resource no server advertises, listing those that do," },
		{ read: "cursor", what: "lists the MCP resources for a Cursor resource frame" },
		{ read: "eval-docs", what: "reads an MCP eval namespace's docs with its resources" },
	];
	for (const { read, what } of catalogReads) {
		it(`${what} while main's loop is held, without a blocking call to main`, async () => {
			await manager.ensureServerResources("first");
			expect(manager.getServerResources("first")?.resources.map(resource => resource.uri)).toEqual([RESOURCE_URI]);
			await probe.mcpPrepareCall(`held-${read}`, TOOL_NAME);
			const reading = probe.mcpPreparedCall(read);
			blockMain(BLOCK_MS);
			const { outcome, maxGapMs, blockingWaits } = await reading;
			expect({ text: outcome.text, blockingWaits, heldThread: maxGapMs >= BLOCK_MS / 2 }).toEqual({
				text: TOOL_RESULT,
				blockingWaits: 0,
				heldThread: false,
			});
		});
	}
});
