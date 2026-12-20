/**
 * A session-storage provider's `warnUser`: storage resolves before any mode starts, so a warning the
 * provider raises then waits until the running mode starts, which shows it as its own warning
 * (interactive `showWarning`, print mode's stderr). Later warnings go straight to the running mode.
 */

import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { resolveSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { useModeHarness } from "../helpers/ucodingagen28";

const tempDirs: TempDir[] = [];

afterEach(() => {
	mock.restore();
	Reflect.deleteProperty(globalThis, "__ompProviderHost");
	for (const dir of tempDirs.splice(0)) dir.removeSync();
});

/** Resolve storage through a provider that warns the user while it loads, before any mode exists. */
async function loadWarningProvider(message: string): Promise<{ warnUser: (message: string) => void; logger: unknown }> {
	const dir = TempDir.createSync("@pi-storage-warning-");
	tempDirs.push(dir);
	const modulePath = path.join(dir.path(), "provider.mjs");
	await Bun.write(
		modulePath,
		`export default host => {
			globalThis.__ompProviderHost = { warnUser: host.warnUser, logger: host.logger };
			host.warnUser(${JSON.stringify(message)});
			return new host.MemorySessionStorage();
		};\n`,
	);
	await resolveSessionStorage({
		settings: Settings.isolated(),
		env: { OMP_SESSION_STORAGE: "module", OMP_SESSION_STORAGE_MODULE: modulePath },
	});
	const host = Reflect.get(globalThis, "__ompProviderHost") as
		| { warnUser: (message: string) => void; logger: unknown }
		| undefined;
	if (!host) throw new Error("the provider was not called");
	return host;
}

/** The text written through a `process.stderr.write` spy, without color. */
function written(spy: { mock: { calls: unknown[][] } }): string {
	return Bun.stripANSI(spy.mock.calls.map(call => String(call[0])).join(""));
}

/** The smallest session print mode runs with no input. */
function printSession(): AgentSession {
	return {
		extensionRunner: undefined,
		subscribe: () => {},
		settings: Settings.isolated(),
		sessionManager: {
			buildSessionContext: () => ({ messages: [] }),
			getHeader: () => undefined,
			getCwd: () => import.meta.dir,
			getEntries: () => [],
			onPersistenceError: () => () => {},
			onPersistenceNotice: () => () => {},
		},
		modelRegistry: { getApiKey: async () => "test-key" },
		refreshMCPTools: async () => {},
		prompt: async () => {},
		getLastAssistantMessage: () => undefined,
		disableStopTimeTodoReminders: () => {},
		waitForRunEnd: async () => {},
		prepareForHeadlessAdvisorDrain: () => {},
		waitForIdle: async () => {},
		setTextOutputCommitted: () => {},
		waitForAdvisorCatchup: async () => true,
		dispose: async () => {},
	} as unknown as AgentSession;
}

describe("a storage provider's warnUser in print mode", () => {
	it("gives a provider pi-utils' logger", async () => {
		const host = await loadWarningProvider("logger check");
		expect(host.logger).toBe(logger);
		// Drain the queued warning so it does not reach a later test's mode.
		const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
		await runPrintMode(printSession(), { mode: "text", messages: [] });
		expect(written(stderr)).toContain("logger check");
	});

	it("shows a warning raised before print mode starts on stderr once it starts", async () => {
		const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
		await loadWarningProvider("the blob tier is unreachable");
		expect(written(stderr)).not.toContain("the blob tier is unreachable");
		await runPrintMode(printSession(), { mode: "text", messages: [] });
		expect(written(stderr)).toContain("Warning: the blob tier is unreachable\n");
	});
});

describe("a storage provider's warnUser in interactive mode", () => {
	const h = useModeHarness("@pi-storage-warning-mode-", 32);

	it("shows a warning raised before interactive mode starts once it starts, and later ones as they come", async () => {
		const host = await loadWarningProvider("the blob tier is unreachable");
		const shown = spyOn(h.mode, "showWarning");
		expect(shown).not.toHaveBeenCalled();
		await h.mode.init({ suppressWelcomeIntro: true });
		expect(shown).toHaveBeenCalledWith("the blob tier is unreachable");
		host.warnUser("a blob was\nnot stored");
		expect(shown).toHaveBeenLastCalledWith("a blob was not stored");
	});
});
