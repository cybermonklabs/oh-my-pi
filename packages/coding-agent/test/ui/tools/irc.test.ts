import { afterEach, describe, expect, test, vi } from "bun:test";
import { createRoot, isUiNode } from "@oh-my-pi/pi-tui";
import type { FramePlan, TerminalDriver } from "@oh-my-pi/pi-tui/driver/contract";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import { createSurface, type Surface, settle } from "@oh-my-pi/pi-tui/surface";
import { TermBackend } from "@oh-my-pi/pi-tui/term/backend";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import * as utils from "@oh-my-pi/pi-utils";
import "../../../src/ui/styles/tools/irc";
import { IrcMessageCard } from "../../../src/ui/tools/irc";
import { KITTY } from "../transcript/messages/harness";

const originalTheme = currentTheme();
afterEach(() => setCurrentTheme(originalTheme));

test("IRC message cards use the active preset's directional glyphs in native and terminal headings", () => {
	const theme = loadThemeSync("dark", { symbolPreset: "nerd" });
	setCurrentTheme(theme);
	const env = staticEnvironment(theme);
	createRoot(dispose => {
		try {
			const node = IrcMessageCard({ message: { kind: "relay", from: "Anna", to: "Ben" } });
			if (!isUiNode(node)) throw new Error("Expected an IRC message card");
			expect(describeTree(node, env)).toMatchObject({
				k: "card",
				p: { role: "omp.irc.relay", head: [{ s: "toolTitle strong", t: "IRC Anna  Ben" }] },
			});
			const ascii = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
			expect(paintNode(ascii, node, 100).rows.map(row => Bun.stripANSI(row))).toEqual(["# IRC Anna -> Ben"]);
		} finally {
			dispose();
		}
	});
});

/** Records frames and acknowledges every history batch. */
class FrameDriver implements TerminalDriver {
	readonly columns = 80;
	readonly rows = 10;
	readonly capabilities = KITTY;
	readonly frames: FramePlan[] = [];
	async start(): Promise<void> {}
	async stop(): Promise<void> {}
	present(frame: FramePlan): number | undefined {
		this.frames.push(frame);
		return frame.history?.id;
	}
	writeRaw(): void {}
	onInput(): () => void {
		return () => {};
	}
	onResize(): () => void {
		return () => {};
	}
	onCapabilities(): () => void {
		return () => {};
	}
	onReplay(): () => void {
		return () => {};
	}
	resetDisplay(): void {}
	setTitle(): void {}
}

describe("IRC card age label", () => {
	const mounted: { backend: TermBackend; surface: Surface }[] = [];
	afterEach(() => {
		for (const { backend, surface } of mounted.splice(0)) {
			backend.stop();
			surface.dispose();
		}
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	/**
	 * A settled card of a message sent now on a started backend (with a spinner in the dock when asked);
	 * `paints` counts the card's paints (one age label each).
	 */
	function mountCard(spinner = false) {
		const ages = vi.spyOn(utils, "formatAge");
		const driver = new FrameDriver();
		const theme = loadThemeSync("dark");
		const surface = createSurface(() => ({
			main: IrcMessageCard({ message: { kind: "incoming", from: "Anna", body: "hello", timestamp: Date.now() } }),
			dock: spinner ? jsx("spinner", {}) : [],
		}));
		for (const node of surface.main()) settle(node);
		const backend = new TermBackend({ surface, driver, theme: () => theme });
		backend.start();
		mounted.push({ backend, surface });
		return {
			driver,
			backend,
			paints: () => ages.mock.calls.length,
			shown: () => (driver.frames.at(-1)?.viewport ?? []).map(row => Bun.stripANSI(row)).join("\n"),
		};
	}

	test("a settled card at rest schedules no animation tick", () => {
		vi.useFakeTimers({ now: 1_000_000 });
		const { paints, shown } = mountCard();
		expect(shown()).toContain("Anna just now");
		const painted = paints();
		expect(painted).toBeGreaterThan(0);
		vi.advanceTimersByTime(59_999);
		expect(paints()).toBe(painted);
		// What waits is the minute alone.
		expect(vi.getTimerCount()).toBe(1);
	});

	test("its age label turns from just now to 1m ago when the minute turns", () => {
		vi.useFakeTimers({ now: 1_000_000 });
		const { driver, shown } = mountCard();
		const frames = driver.frames.length;
		vi.advanceTimersByTime(59_000);
		expect(driver.frames.length).toBe(frames);
		// The minute turns at 60 s; its frame follows at the next frame slot.
		vi.advanceTimersByTime(1_100);
		expect(driver.frames.length).toBe(frames + 1);
		expect(shown()).toContain("Anna 1m ago");
	});

	test("a spinner beside it does not repaint the card", () => {
		vi.useFakeTimers({ now: 1_000_000 });
		const { driver, paints, shown } = mountCard(true);
		const frames = driver.frames.length;
		const painted = paints();
		vi.advanceTimersByTime(1_000);
		// The spinner drew its frames; the card was not painted for them.
		expect(driver.frames.length).toBeGreaterThanOrEqual(frames + 10);
		expect(paints()).toBe(painted);
		expect(shown()).toContain("Anna just now");
	});

	test("leaves no timer after stop, and its label catches up when started again", () => {
		vi.useFakeTimers({ now: 1_000_000 });
		const { backend, shown } = mountCard(true);
		vi.advanceTimersByTime(1_000);
		backend.stop();
		expect(vi.getTimerCount()).toBe(0);
		vi.advanceTimersByTime(5 * 60_000);
		backend.start();
		expect(shown()).toContain("Anna 5m ago");
	});
});
