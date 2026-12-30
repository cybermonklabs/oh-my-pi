import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { NOTHING_TO_HAND_OFF } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { getThemeByName, setThemeInstance } from "@oh-my-pi/pi-tui/theme";

function createContainer() {
	return {
		children: [] as unknown[],
		addChild(child: unknown) {
			this.children.push(child);
		},
		disposeChildren() {
			this.children = [];
		},
	};
}

/** A session opened from its newest compaction: its older entries are not read yet. */
function coldContext(handoff: () => Promise<unknown>) {
	const order: string[] = [];
	const loadHistory = vi.fn(async () => {
		order.push("command read");
	});
	const ctx = {
		sessionManager: {
			isHistoryLoaded: () => false,
			loadHistory,
			getEntries: () => [],
		},
		session: {
			isStreaming: false,
			isCompacting: false,
			handoff: vi.fn(async () => {
				order.push("handoff");
				return handoff();
			}),
		},
		loadingAnimation: undefined,
		statusContainer: createContainer(),
		keybindings: { getKeys: () => ["escape"] },
		ui: { requestRender: vi.fn(), requestComponentRender: vi.fn() },
		flushCompactionQueue: vi.fn(async () => undefined),
		showWarning: vi.fn(),
		showError: vi.fn(),
	} as unknown as InteractiveModeContext;
	return { ctx, order, loadHistory };
}

describe("/handoff on a session whose older entries are not read yet", () => {
	beforeAll(async () => {
		const theme = await getThemeByName("dark");
		if (!theme) throw new Error("Expected dark theme");
		setThemeInstance(theme);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("leaves the history read to the handoff, under its claim, where Esc reaches it", async () => {
		// Esc during the handoff's read rejects it with "Handoff cancelled" (the session's handoff claim pass).
		const { ctx, order, loadHistory } = coldContext(async () => {
			throw new Error("Handoff cancelled");
		});
		await new CommandController(ctx).handleHandoffCommand();

		expect(loadHistory).not.toHaveBeenCalled();
		expect(order).toEqual(["handoff"]);
		expect(ctx.showError).toHaveBeenCalledWith("Handoff cancelled");
	});

	it("shows the handoff's refusal of fewer than two messages as a warning, as the command's own count did", async () => {
		const { ctx } = coldContext(async () => {
			throw new Error(NOTHING_TO_HAND_OFF);
		});
		await new CommandController(ctx).handleHandoffCommand();

		expect(ctx.showWarning).toHaveBeenCalledWith(NOTHING_TO_HAND_OFF);
		expect(ctx.showError).not.toHaveBeenCalled();
	});
});
