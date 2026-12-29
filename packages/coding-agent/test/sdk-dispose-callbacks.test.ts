import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as logger from "@oh-my-pi/pi-utils/logger";

const FAILURE_MESSAGE = "Session dispose: cleanup callback failed";

/** The tool session a tool runs against: the sdk-built host context, not the AgentSession's own lazy field. */
const toolSessionOf = (session: AgentSession): ToolSession =>
	Reflect.get(session.getToolByName("read") ?? {}, "session");

/** The records of {@link FAILURE_MESSAGE} the file transport wrote to `dir`. */
function failureRecords(dir: string): unknown[] {
	logger.flush();
	return fs
		.readdirSync(dir)
		.flatMap(name => fs.readFileSync(path.join(dir, name), "utf8").split("\n"))
		.filter(line => line !== "")
		.map(line => JSON.parse(line) as { message?: unknown })
		.filter(record => record.message === FAILURE_MESSAGE);
}

/** An object that refers to itself, which JSON cannot write. */
function selfReferring(): object {
	const value: { self?: object } = {};
	value.self = value;
	return value;
}

// A tool hands the tool session cleanup that must run when the session ends: open edit sessions to close, a
// controller to close, listeners to drop. One cleanup that throws must not cost the others theirs.
describe("an SDK session's dispose callbacks", () => {
	const cleanups: Array<() => void | Promise<void>> = [];
	// Every cleanup runs, even after one fails (a dispose that rejects), so no mock or transport outlives its case.
	afterEach(async () => {
		const errors: unknown[] = [];
		for (const cleanup of cleanups.splice(0).reverse()) {
			try {
				await cleanup();
			} catch (error) {
				errors.push(error);
			}
		}
		if (errors.length === 1) throw errors[0];
		if (errors.length > 1) throw new AggregateError(errors, "test cleanups failed");
	});

	async function start(): Promise<{ session: AgentSession; logsDir: string }> {
		const tempDir = TempDir.createSync("@omp-sdk-dispose-callbacks-");
		const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network disabled in this test"));
		cleanups.push(
			() => tempDir.removeSync(),
			() => authStorage.close(),
			() => fetchSpy.mockRestore(),
		);
		const logsDir = tempDir.join("logs");
		logger.setTransports({ file: logsDir });
		cleanups.push(() => logger.setTransports({ file: true }));
		const { session } = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage),
			model: getBundledModel("openai", "gpt-4o-mini"),
			toolNames: ["read"],
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		cleanups.push(() => session.dispose());
		return { session, logsDir };
	}

	it.each([
		["an error", new Error("cleanup failed")],
		["a value with no prototype, which `String()` cannot convert", Object.create(null)],
		["an error whose cause is a BigInt, which JSON cannot write", new Error("cleanup failed", { cause: 1n })],
		["an object that refers to itself", selfReferring()],
		[
			"an object whose custom inspection throws",
			{
				[Symbol.for("nodejs.util.inspect.custom")]() {
					throw new Error("no inspection");
				},
			},
		],
	])("run the rest when one of them throws %s, and log the failure", async (_name, thrown) => {
		const { session, logsDir } = await start();
		const toolSession = toolSessionOf(session);
		const calls: string[] = [];
		toolSession.registerDisposeCallback?.(() => calls.push("before the failure"));
		toolSession.registerDisposeCallback?.(() => {
			throw thrown;
		});
		toolSession.registerDisposeCallback?.(() => calls.push("after the failure"));
		await expect(session.dispose()).resolves.toBeUndefined();
		expect(calls).toEqual(["before the failure", "after the failure"]);
		expect(failureRecords(logsDir)).toHaveLength(1);
	});

	it("run every cleanup when showing a failure runs code that unregisters one still to run", async () => {
		// Showing a thrown value runs its custom inspection, which may unregister a cleanup: the failure is shown only
		// once every cleanup has run, so it cannot change which run.
		const { session, logsDir } = await start();
		const toolSession = toolSessionOf(session);
		const calls: string[] = [];
		const pending: { unregister?: (() => void) | void } = {};
		toolSession.registerDisposeCallback?.(() => {
			throw {
				[Symbol.for("nodejs.util.inspect.custom")]() {
					pending.unregister?.();
					return "a failure whose inspection unregisters a cleanup";
				},
			};
		});
		pending.unregister = toolSession.registerDisposeCallback?.(() => calls.push("pending"));
		await expect(session.dispose()).resolves.toBeUndefined();
		expect(calls).toEqual(["pending"]);
		expect(failureRecords(logsDir)).toHaveLength(1);
	});
});
