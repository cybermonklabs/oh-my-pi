import { expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import type { Component, TUI } from "../src/tui";
import { showGitOverlay } from "../src/apps/git/git-tui";
import type { GitTuiHost } from "../src/apps/git/git-tui";
import { initTheme } from "../src/theme/theme";

await initTheme();

async function quitDuringRefresh(initial: boolean) {
	let focused: Component | undefined;
	let hidden = false;
	let abortObserved = false;
	let calls = 0;
	const inFlight = Promise.withResolvers<AbortSignal>();
	const releaseRefresh = Promise.withResolvers<boolean>();
	void releaseRefresh.promise.catch(() => {});
	const ui = {
		imageBudget: {},
		showOverlay: () => ({
			hide: () => {
				hidden = true;
			},
		}),
		setFocus: (target: Component) => {
			focused = target;
		},
		requestRender: () => {},
	} as unknown as TUI;
	const host = {
		model: {
			async refresh(signal: AbortSignal) {
				calls += 1;
				if (!initial && calls === 1) throw Error("control: initial refresh completes before the next refresh");
				signal.addEventListener(
					"abort",
					() => {
						abortObserved = true;
						releaseRefresh.reject(Error("fixture: the refresh read was canceled"));
					},
					{ once: true },
				);
				inFlight.resolve(signal);
				return releaseRefresh.promise;
			},
		},
		createAvatarSource: () => ({ dispose: () => {} }),
	} as unknown as GitTuiHost;
	const overlay = showGitOverlay(ui, host);
	try {
		if (!focused?.handleInput) throw Error("UNKNOWN: Git overlay never took keyboard focus");
		if (!initial) {
			// Let the first refresh settle and run() begin waiting for the close event before pressing refresh.
			await setImmediate();
			focused.handleInput("r");
		}
		const signal = await inFlight.promise;
		expect({ aborted: signal.aborted, calls }).toEqual({ aborted: false, calls: initial ? 1 : 2 });
		focused.handleInput("q");
		// The event loop turn lets the close promise settle; the Git read remains gated unless canceled.
		await setImmediate();
		return { hidden, abortObserved };
	} finally {
		releaseRefresh.reject(Error("fixture: release the gated read for cleanup"));
		await overlay;
	}
}

test("control: quitting a mounted /git overlay cancels a later refresh", async () => {
	expect(await quitDuringRefresh(false)).toEqual({ hidden: true, abortObserved: true });
});

test("quitting /git during its first refresh closes the overlay and cancels the read", async () => {
	expect(await quitDuringRefresh(true)).toEqual({ hidden: true, abortObserved: true });
});
