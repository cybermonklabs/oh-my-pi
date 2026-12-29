import { afterEach, describe, expect, it, vi } from "bun:test";
import { signal } from "../src/reactive";
import { jsx } from "../src/jsx-runtime";
import { createSurface, type Surface } from "../src/surface";
import { TermBackend } from "../src/term/backend";
import { PLAIN_THEME } from "../src/theme/plain";
import { FakeDriver } from "./helpers/ttui1";

class AudienceDriver extends FakeDriver {
	hasAudience: boolean | undefined;
}

const mounted: Array<{ backend: TermBackend; surface: Surface }> = [];
afterEach(() => {
	for (const { backend, surface } of mounted.splice(0)) {
		backend.stop();
		surface.dispose();
	}
	vi.useRealTimers();
});

function mount(audience: boolean | undefined) {
	const driver = new AudienceDriver();
	driver.hasAudience = audience;
	const label = signal("before");
	const surface = createSurface(() => ({ dock: jsx("text", { text: label }) }));
	const backend = new TermBackend({ surface, driver, theme: () => PLAIN_THEME, frameInterval: 16 });
	backend.start();
	mounted.push({ backend, surface });
	driver.frames.length = 0;
	return { driver, backend, label };
}

function framesOverWindow(audience: boolean | undefined): number {
	const h = mount(audience);
	for (let tick = 0; tick < 200; tick++) {
		h.label.set(`tick ${tick}`);
		h.backend.requestRender();
		vi.advanceTimersByTime(20);
	}
	h.backend.stop();
	return h.driver.frames.length;
}

describe("TermBackend no-audience render floor", () => {
	it("drops an unwatched terminal to about a frame a second and leaves a watched one at full rate", () => {
		vi.useFakeTimers({ now: 0 });
		const unwatched = framesOverWindow(false);
		const watched = framesOverWindow(true);
		expect(unwatched).toBeLessThanOrEqual(6);
		expect(watched).toBeGreaterThanOrEqual(60);
		expect(watched / Math.max(1, unwatched)).toBeGreaterThan(10);
	});

	it("keeps the full rate when the terminal cannot establish who is watching", () => {
		vi.useFakeTimers({ now: 0 });
		expect(framesOverWindow(undefined)).toBeGreaterThanOrEqual(60);
	});

	it("paints a forced render immediately even with no audience", () => {
		vi.useFakeTimers({ now: 0 });
		const h = mount(false);
		h.label.set("after-force");
		h.backend.renderNow();
		expect(h.driver.viewport).toEqual(["after-force"]);
		expect(Date.now()).toBe(0);
	});

	it("paints the keystroke that re-opens the audience question instead of waiting out the armed floor", () => {
		vi.useFakeTimers({ now: 0 });
		const h = mount(false);
		h.label.set("animating");
		h.backend.requestRender();
		h.driver.hasAudience = undefined;
		h.label.set("typed");
		h.backend.requestRender();
		vi.advanceTimersByTime(34);
		expect(h.driver.viewport).toEqual(["typed"]);
	});
});
