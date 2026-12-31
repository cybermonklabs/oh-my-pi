import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import { LSP_STARTUP_EVENT_CHANNEL, type LspStartupEvent } from "@oh-my-pi/pi-coding-agent/lsp/startup-events";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { cfgStartupQuiet } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { SessionPersistenceIndeterminateError } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionWriteOutcomeUnknownError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { LspStartupServerInfo } from "@oh-my-pi/pi-coding-agent/tools";
import { useModeHarness } from "./helpers/tcodingagen19";

// A session path as long as a real one: the session directory names the working directory. The notice cuts the
// store's message at 110 columns, and a path this long fills that line.
const TYPICAL_SESSION_PATH =
	"/home/user/.omp/agent/sessions/--home-user-src-project--/2026-12-28T12-00-00-000Z_0194d6a2-7c1e-7d3a-9f00-1234567890ab.jsonl";

describe("InteractiveMode LSP startup events", () => {
	const h = useModeHarness({ eventBus: true });

	it("stays silent on successful startup and suppresses startup warnings when quiet", async () => {
		const server: LspStartupServerInfo = { name: "rust-analyzer", status: "connecting", fileTypes: [".rs"] };
		const lspServers = [{ ...server }];
		const mode = new InteractiveMode(h.session, "test", () => {}, lspServers, undefined, h.eventBus, h.term.frame);
		try {
			await mode.init();
			const showStatus = vi.spyOn(mode, "showStatus");
			lspServers[0] = { ...server, status: "ready" };
			h.eventBus.emit(LSP_STARTUP_EVENT_CHANNEL, {
				type: "completed",
				servers: [{ ...server, status: "ready" }],
			} satisfies LspStartupEvent);
			expect(showStatus).not.toHaveBeenCalled();

			cfgStartupQuiet.set(h.session.settings, true);
			const showWarning = vi.spyOn(mode, "showWarning").mockImplementation(() => {});
			h.eventBus.emit(LSP_STARTUP_EVENT_CHANNEL, {
				type: "failed",
				error: "rust-analyzer timed out",
			} satisfies LspStartupEvent);
			expect(showWarning).not.toHaveBeenCalled();
		} finally {
			mode.stop();
		}
	});

	it("surfaces a sanitized warning when session persistence fails", async () => {
		const { mode, session } = h;
		await mode.init();
		await session.sessionManager.ensureOnDisk();
		const showWarning = vi.spyOn(mode, "showWarning").mockImplementation(() => {});
		const writeFailure = vi.spyOn(fs, "writeSync").mockImplementation(() => {
			throw Object.assign(new Error("ENOSPC:\tdisk full\n\u001b[31mretry later\u001b[0m"), { code: "ENOSPC" });
		});
		session.sessionManager.appendCustomEntry("persistence-failure-probe", {});

		expect(showWarning).toHaveBeenCalledTimes(1);
		const warning = showWarning.mock.calls[0]?.[0] ?? "";
		expect(warning).toContain("Session persistence failed: ENOSPC:");
		expect(warning).toContain("Unsaved entries remain in memory");
		expect(warning).not.toMatch(/[\t\n\u001b]/);
		writeFailure.mockRestore();
		session.sessionManager.appendCustomEntry("persistence-recovery-probe", {});
	});

	// If this regresses, the user reads that a batch whose write outcome is unknown stays in memory and is retried,
	// while the manager rolled it back out of memory and its next write removes it from the store if it landed.
	it("says a batch whose write outcome is unknown was not kept, may be stored, and goes at the next write", async () => {
		const { mode, session } = h;
		await mode.init();
		const manager = session.sessionManager;
		await manager.ensureOnDisk();
		await manager.flush();
		const showWarning = vi.spyOn(mode, "showWarning").mockImplementation(() => {});
		const lost = new SessionWriteOutcomeUnknownError(TYPICAL_SESSION_PATH, new Error("Connection closed"));
		const lostCommit = vi.spyOn(manager.getStorage(), "writeLinesAtomic").mockRejectedValue(lost);
		const failure = await manager
			.appendEntriesAtomically(() => manager.appendCustomEntry("unknown-outcome-batch", {}))
			.catch((error: unknown) => error);
		lostCommit.mockRestore();

		expect(failure).toBeInstanceOf(SessionPersistenceIndeterminateError);
		// What the notice says happened: the batch is rolled back out of memory.
		expect(JSON.stringify(manager.getEntries())).not.toContain("unknown-outcome-batch");
		const warnings = showWarning.mock.calls.map(([warning]) => warning);
		expect(warnings).toHaveLength(1);
		const warning = warnings[0] ?? "";
		expect(warning).toStartWith("Session persistence failed: a batch of session entries was not kept.");
		expect(warning).toContain(
			"The outcome of its write is unknown: it may or may not have reached the session store",
		);
		expect(warning).toContain("the next write removes it");
		expect(warning).toContain("The outcome of a write to the session store is unknown");
		expect(warning).not.toContain("remain in memory");
		expect(warning).not.toContain("retry");
		expect(warning).not.toContain("repair");
		// The failure flush() and close() report claims no repair: none ran.
		const message = failure instanceof Error ? failure.message : String(failure);
		expect(message).toStartWith("Session persistence is indeterminate: no repair was attempted");
		expect(message).not.toContain("repair failed");
		await manager.recoverPersistenceFromCurrentState();
		expect(manager.getPersistenceFailure()).toBeUndefined();
	});

	// If this regresses, the user reads that a batch the store refused stays in memory and is retried, while the
	// manager rolled it back out of memory and no write retries it.
	it("says a batch the store refused was not kept and is not retried", async () => {
		const { mode, session } = h;
		await mode.init();
		const manager = session.sessionManager;
		await manager.ensureOnDisk();
		await manager.flush();
		const showWarning = vi.spyOn(mode, "showWarning").mockImplementation(() => {});
		const refusal = new Error(`EACCES: permission denied, open '${TYPICAL_SESSION_PATH}'`);
		const refuse = vi.spyOn(manager.getStorage(), "writeLinesAtomic").mockRejectedValueOnce(refusal);
		const failure = await manager
			.appendEntriesAtomically(() => manager.appendCustomEntry("refused-batch", {}))
			.catch((error: unknown) => error);
		refuse.mockRestore();

		expect(failure).toBe(refusal);
		// What the notice says happened: the batch is rolled back out of memory, and the repair after it worked.
		expect(JSON.stringify(manager.getEntries())).not.toContain("refused-batch");
		expect(manager.getPersistenceFailure()).toBeUndefined();
		const warnings = showWarning.mock.calls.map(([warning]) => warning);
		expect(warnings).toHaveLength(1);
		const warning = warnings[0] ?? "";
		expect(warning).toStartWith(
			"Session persistence failed: a batch of session entries was not kept. It was removed from memory, and no write retries it. EACCES: permission denied, open '/home/user/.omp/",
		);
		// The store's message is cut to one line after the words that say what happened.
		expect(warning).toEndWith("…");
		expect(warning).not.toContain("remain in memory");
		expect(warning).not.toContain("retry on the next entry");
	});

	// If this regresses, a write outside a batch whose outcome is unknown loses its retry notice, or the notice's cut of
	// the store's message drops the words that say the outcome is unknown. (The control of the rows above is
	// "surfaces a sanitized warning when session persistence fails": a refused write with no batch.)
	it("keeps the retry notice for a write outside a batch whose outcome is unknown", async () => {
		const { mode, session } = h;
		await mode.init();
		const manager = session.sessionManager;
		await manager.ensureOnDisk();
		await manager.flush();
		const showWarning = vi.spyOn(mode, "showWarning").mockImplementation(() => {});
		const lost = new SessionWriteOutcomeUnknownError(TYPICAL_SESSION_PATH, new Error("Connection closed"));
		const lostCommit = vi.spyOn(manager.getStorage(), "writeLinesAtomic").mockRejectedValue(lost);
		const failure = await manager.rewriteEntries().catch((error: unknown) => error);
		lostCommit.mockRestore();

		expect(failure).toBeInstanceOf(SessionWriteOutcomeUnknownError);
		const warnings = showWarning.mock.calls.map(([warning]) => warning);
		expect(warnings).toHaveLength(1);
		const warning = warnings[0] ?? "";
		expect(warning).toStartWith(
			"Session persistence failed: The outcome of a write to the session store is unknown:",
		);
		expect(warning).toEndWith("Unsaved entries remain in memory; persistence will retry on the next entry.");
		expect(warning).not.toContain("not kept");
		await manager.recoverPersistenceFromCurrentState();
		expect(manager.getPersistenceFailure()).toBeUndefined();
	});
});
