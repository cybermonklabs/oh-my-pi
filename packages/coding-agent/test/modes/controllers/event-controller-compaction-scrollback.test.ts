/**
 * Contract: a compaction rebuilds the transcript — `rebuildChatFromMessages`
 * clears the container's emission ledger — so the repaint that follows MUST
 * clear native scrollback (forced), whether or not `display.collapseCompacted`
 * is on. Without that clear every block re-emits over the rows still sitting in
 * native scrollback and each compaction appends a duplicate copy of the whole
 * transcript (#12140). Covers both compaction paths: the automatic
 * `auto_compaction_end` handler and the manual `/compact`
 * (`CommandController.executeCompaction`) route. Also: the automatic end sends
 * the compaction queue only while no manual maintenance record holds the session.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import type { ManualPass } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { fakeManualPasses } from "../../helpers/fake-manual-pass";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";

function compactionResultEvent(): AgentSessionEvent {
	return {
		type: "auto_compaction_end",
		action: "snapcompact",
		result: { summary: "compacted summary", firstKeptEntryId: "entry-1", tokensBefore: 100_000 },
		aborted: false,
		willRetry: false,
	};
}

async function dispatchCompactionEnd(collapseCompacted: boolean, session?: { currentManualPass?: ManualPass }) {
	resetSettingsForTest();
	await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": collapseCompacted } });
	const context = createInteractiveModeContext(session ? { session } : {});
	const controller = new EventController(context);
	try {
		await controller.handleEvent(compactionResultEvent());
	} finally {
		controller.dispose();
	}
	return context;
}

describe("auto compaction-end scrollback pairing", () => {
	beforeEach(async () => {
		await initTheme();
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		resetSettingsForTest();
	});

	it("pairs the rebuild with a forced scrollback clear when collapseCompacted is off", async () => {
		const context = await dispatchCompactionEnd(false);

		expect(context.rebuildChatFromMessages).toHaveBeenCalledWith({ reuseSettledComponents: true });
		expect(context.ui.requestRender).toHaveBeenCalledWith(true, { clearScrollback: true });
	});

	it("keeps the same forced scrollback clear when collapseCompacted is on", async () => {
		const context = await dispatchCompactionEnd(true);

		expect(context.rebuildChatFromMessages).toHaveBeenCalledWith({ reuseSettledComponents: true });
		expect(context.ui.requestRender).toHaveBeenCalledWith(true, { clearScrollback: true });
	});
});

describe("auto compaction-end queue release", () => {
	beforeEach(async () => {
		await initTheme();
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		resetSettingsForTest();
	});

	it("sends the compaction queue at the automatic end when no manual record holds the session", async () => {
		const context = await dispatchCompactionEnd(false);

		expect(context.flushCompactionQueue).toHaveBeenCalledWith({ willRetry: false });
	});

	// R3.3: a manual record held or releasing owns the queued input; a (stale) automatic end must not send it.
	it("leaves the compaction queue to a manual record that holds the session", async () => {
		const held = fakeManualPasses().beginManualPass("compact", "terminal", { releaseOwner: "terminal" });
		const context = await dispatchCompactionEnd(false, { currentManualPass: held });

		expect(context.rebuildChatFromMessages).toHaveBeenCalledWith({ reuseSettledComponents: true });
		expect(context.flushCompactionQueue).not.toHaveBeenCalled();
	});
});

describe("manual /compact scrollback pairing", () => {
	beforeEach(async () => {
		await initTheme();
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		resetSettingsForTest();
	});

	async function runCompact(collapseCompacted: boolean) {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": collapseCompacted } });
		const container = { addChild: vi.fn(), disposeChildren: vi.fn() };
		const passes = fakeManualPasses();
		const ctx = {
			loadingAnimation: undefined,
			statusContainer: container,
			ui: { requestRender: vi.fn(), requestComponentRender: vi.fn() },
			keybindings: { getKeys: vi.fn(() => ["escape"]) },
			// `/compact` takes its record first; this session's `compact` never claims it, so the terminal settles it.
			session: { compact: vi.fn(async () => {}), beginManualPass: passes.beginManualPass },
			rebuildChatFromMessages: vi.fn(),
			statusLine: { invalidate: vi.fn() },
			releaseCompactionQueue: vi.fn(async () => undefined),
			showError: vi.fn(),
			// The pre-fix path reads display.collapseCompacted off ctx.settings;
			// point at the real singleton so the old code takes its production
			// branches instead of throwing on a bare mock.
			settings,
		} as unknown as InteractiveModeContext;
		const controller = new CommandController(ctx);
		expect(await controller.executeCompaction()).toBe("ok");
		// One terminal record, settled once the call returned.
		expect(passes.passes.map(pass => [pass.kind, pass.releaseOwner, pass.phase])).toEqual([
			["compact", "terminal", "settled"],
		]);
		return ctx;
	}

	it("pairs the /compact rebuild with a forced scrollback clear when collapseCompacted is off", async () => {
		const ctx = await runCompact(false);

		expect(ctx.rebuildChatFromMessages).toHaveBeenCalledWith({ reuseSettledComponents: true });
		expect(ctx.ui.requestRender).toHaveBeenCalledWith(true, { clearScrollback: true });
	});

	it("keeps the same forced scrollback clear for /compact when collapseCompacted is on", async () => {
		const ctx = await runCompact(true);

		expect(ctx.rebuildChatFromMessages).toHaveBeenCalledWith({ reuseSettledComponents: true });
		expect(ctx.ui.requestRender).toHaveBeenCalledWith(true, { clearScrollback: true });
	});
});
