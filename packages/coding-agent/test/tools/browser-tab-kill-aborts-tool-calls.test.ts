/**
 * Session tools called by browser code run on the host. Killing or replacing the tab must abort those calls,
 * rather than leaving them running without a caller or sending their answers to a replacement worker.
 */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as os from "node:os";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { acquireBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import {
	acquireTab,
	getTabsMapForTest,
	recycleTimedOutWorkerTabForTest,
	releaseTab,
	runInTab,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();

/** A tool that stays in flight until aborted, recording the abort's reason. */
function pendingTool(): { tool: AgentTool; started: Promise<void>; abortReason: () => unknown } {
	const started = Promise.withResolvers<void>();
	let reason: unknown;
	return {
		started: started.promise,
		abortReason: () => reason,
		tool: {
			name: "pending_probe",
			label: "pending_probe",
			description: "Stays in flight until aborted",
			parameters: type({}),
			async execute(_id, _args, signal) {
				const result = Promise.withResolvers<AgentToolResult>();
				const onAbort = (): void => {
					reason = signal?.reason;
					result.reject(signal?.reason);
				};
				if (signal?.aborted) onAbort();
				else signal?.addEventListener("abort", onAbort, { once: true });
				started.resolve();
				try {
					return await result.promise;
				} finally {
					signal?.removeEventListener("abort", onAbort);
				}
			},
		},
	};
}

function makeSession(tool: AgentTool): ToolSession {
	return {
		cwd: os.tmpdir(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getToolByName: name => (name === tool.name ? tool : undefined),
		settings: Settings.isolated({
			"browser.enabled": true,
			"browser.headless": true,
			"browser.cmux": false,
			"browser.tern": false,
			"tools.maxTimeout": 0,
		}),
	};
}

/** Each tab worker falls back to an inline core in this realm. */
function refuseWorkers(): void {
	const workerGlobal = globalThis as unknown as { Worker: () => never };
	spyOn(workerGlobal, "Worker").mockImplementation(() => {
		throw new Error("this test refuses tab Workers, so tabs use the inline worker");
	});
}

/** Compile once before the timed run, so compiler startup cannot consume its timeout. */
async function openWarmTab(name: string, mode: "inline" | "worker", session: ToolSession): Promise<void> {
	const browser = await acquireBrowser({ kind: "headless", headless: true }, { cwd: os.tmpdir() });
	const { tab } = await acquireTab(name, browser, { timeoutMs: 30_000 });
	if (tab.backend !== "worker") throw new Error(`expected a Puppeteer tab, got ${tab.backend}`);
	expect(tab.worker.mode).toBe(mode);
	expect((await runInTab(name, { code: "return 1 + 1;", timeoutMs: 30_000, session })).returnValue).toBe(2);
}

afterEach(async () => {
	// oxlint-disable-next-line unicorn/no-useless-spread -- releasing tabs mutates the map
	for (const name of [...getTabsMapForTest().keys()]) await releaseTab(name, { kill: false }).catch(() => undefined);
	vi.restoreAllMocks();
});

describe.skipIf(!CHROMIUM_AVAILABLE)("a torn-down tab aborts the host tool calls its run started", () => {
	it("aborts them when a timed-out run gets its inline tab killed", async () => {
		refuseWorkers();
		const probe = pendingTool();
		const session = makeSession(probe.tool);
		const name = "kill-aborts-tool-call";
		await openWarmTab(name, "inline", session);
		const run = runInTab(name, { code: "await tool.pending_probe({});", timeoutMs: 500, session });
		await probe.started;
		await expect(run).rejects.toThrow(/Browser code execution (timed out after 500ms|hung past grace)/);
		expect(getTabsMapForTest().has(name)).toBe(false);
		expect(probe.abortReason()).toBeInstanceOf(ToolError);
		expect((probe.abortReason() as Error).message).toContain("tab killed");
	}, 120_000);

	it("aborts them when the supervisor recycles a tab's Worker", async () => {
		const probe = pendingTool();
		const session = makeSession(probe.tool);
		const name = "recycle-aborts-tool-call";
		await openWarmTab(name, "worker", session);
		const run = runInTab(name, { code: "await tool.pending_probe({});", timeoutMs: 60_000, session });
		run.catch(() => undefined);
		await probe.started;
		// A Worker's timeout may not fire under the test runner; exercise the same recycle directly.
		expect(await recycleTimedOutWorkerTabForTest(name, 30_000)).toBe(true);
		expect(getTabsMapForTest().has(name)).toBe(true);
		expect(probe.abortReason()).toBeInstanceOf(ToolError);
		expect((probe.abortReason() as Error).message).toContain("tab worker was replaced");
		expect(await releaseTab(name, { kill: false })).toBe(true);
		await expect(run).rejects.toThrow(`Tab "${name}" was closed`);
	}, 120_000);
});
