/**
 * Status line behaviours carried over from the old bar: the jobs badge glances at the freshest live
 * job widget, the cost repaints at a time-based tariff change while idle, and active time is metered
 * per viewed session (a session file swapped in place starts over). A change of the viewed session
 * shows that session's own state: idle once its run is over, else its run's start and a ticking clock.
 */
import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import type { StatusLineSettings } from "../src/modes/view-model/status-line/types";
import type { JobWidgetView } from "../src/tools/details/job-widget";
import { disposeStatusLines, statusFacts, statusLine, statusSession, statusText } from "./helpers/session-status-line";
import { useInMemorySettings } from "./helpers/ucodingagen13";

useInMemorySettings();

afterEach(() => {
	disposeStatusLines();
	vi.useRealTimers();
	setSystemTime();
});

const BARE: StatusLineSettings = {
	preset: "custom",
	leftSegments: [],
	rightSegments: [],
	separator: "none",
	transparent: true,
};

function widget(updatedAt: number, headline: string, values: number[]): JobWidgetView {
	return {
		title: "loadtest",
		state: "live",
		updatedAt,
		headline: { text: headline },
		blocks: [{ kind: "spark", label: "decode", values, min: 0, max: 10, last: String(values.at(-1)) }],
	};
}

describe("jobs badge glance", () => {
	it("appends the freshest live widget's headline and sparkline after the count", () => {
		const running = [{ id: "j1", type: "bash", status: "running", label: "j1", startTime: 0 }];
		const line = statusLine(
			statusSession({
				getAsyncJobSnapshot: () => ({ running }),
				getRunningJobWidgets: () => [
					{ id: "j1", type: "bash", view: widget(1, "old 1 tok/s", [1, 2]) },
					{ id: "j2", type: "bash", view: widget(5, "new 9 tok/s", [0, 5, 10]) },
				],
			}),
			BARE,
		);
		const facts = line.facts();
		expect(facts.jobGlance?.updatedAt).toBe(5);
		const text = statusText(line.settings(), facts);
		expect(text).toContain("1 new 9 tok/s");
		expect(text).toMatch(/[▁▂▃▄▅▆▇█]{3}/);
	});

	it("shows the bare count without a live widget", () => {
		const facts = statusFacts({ jobs: 2 });
		expect(facts.jobGlance).toBeUndefined();
		expect(statusText(BARE, facts)).not.toMatch(/[▁▂▃▄▅▆▇█]/);
	});
});

describe("tariff boundary", () => {
	it("repaints the cost at the next peak/off-peak change while idle", () => {
		vi.useFakeTimers();
		const start = Date.UTC(2026, 0, 5, 7, 59, 0); // a Monday, a minute before the peak window opens
		setSystemTime(start);
		const peakWindows = [{ weekdays: [1], startMinute: 8 * 60, endMinute: 17 * 60 }];
		const cost = {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			timeBased: { offPeakMultiplier: 0.5, peakWindows },
		};
		const model = { id: "m", provider: "p", input: ["text"], contextWindow: 1000, cost };
		const line = statusLine(statusSession({ state: { messages: [], model }, model }), {
			...BARE,
			leftSegments: ["cost"],
		});
		expect(line.facts().pricingPeriod).toBe("off-peak");
		setSystemTime(start + 60_000);
		vi.advanceTimersByTime(60_000);
		expect(line.facts().pricingPeriod).toBe("peak");
	});
});

describe("active time per session", () => {
	it("keeps each viewed session's meter apart and starts over when the session file changes in place", () => {
		vi.useFakeTimers();
		setSystemTime(2_000_000);
		const main = statusSession({ sessionFile: "/s/main.jsonl" });
		const sub = statusSession({ sessionFile: "/s/sub.jsonl" });
		const line = statusLine(main, BARE);
		line.markActivityStart();
		setSystemTime(2_003_000);
		line.markActivityEnd();
		line.setSession(sub, "sub");
		expect(line.activeMs()).toBe(0);
		line.markActivityStart();
		setSystemTime(2_004_000);
		line.markActivityEnd();
		line.setSession(main);
		expect(line.activeMs()).toBe(3_000);
		(main as unknown as { sessionFile: string }).sessionFile = "/s/resumed.jsonl";
		expect(line.activeMs()).toBe(0);
	});

	it("carries an open window over the file change only while the session's run goes on", () => {
		vi.useFakeTimers();
		setSystemTime(2_000_000);
		// `/fork` or `/wt` while the run waits on background work: same session, new file, run still open.
		const forked = statusSession({ sessionFile: "/s/main.jsonl", runStartedAt: 2_000_000 });
		const forkedLine = statusLine(forked, BARE);
		forkedLine.markActivityStart();
		setSystemTime(2_005_000);
		Object.assign(forked, { sessionFile: "/s/forked.jsonl" });
		forkedLine.refresh();
		expect(forkedLine.facts().turnStartedAt).toBe(2_005_000);
		setSystemTime(2_007_000);
		expect(forkedLine.activeMs()).toBe(2_000);

		// `/resume` after a run that closed without `agent_end`: its window was left open, the run is over.
		const resumed = statusSession({ sessionFile: "/s/main.jsonl" });
		const resumedLine = statusLine(resumed, BARE);
		resumedLine.markActivityStart();
		Object.assign(resumed, { sessionFile: "/s/resumed.jsonl" });
		resumedLine.refresh();
		expect(resumedLine.facts().turnStartedAt).toBeUndefined();
	});

	it("ticks a run that starts on the new file before the status line reads it", () => {
		vi.useFakeTimers({ now: 3_000_000 });
		const session = statusSession({ sessionFile: "/s/main.jsonl" });
		const line = statusLine(session, { ...BARE, leftSegments: ["time_spent"] });
		expect(line.facts().activeMs).toBe(0);
		// An idle `/fork` whose `session_switch` hook starts a turn: the file changes, then the run starts.
		Object.assign(session, { sessionFile: "/s/forked.jsonl", runStartedAt: 3_000_000 });
		line.markActivityStart();
		vi.advanceTimersByTime(3_000);
		expect(line.facts().activeMs).toBe(3_000);
	});
});

describe("active time across a change of the viewed session", () => {
	const TIMED: StatusLineSettings = { ...BARE, leftSegments: ["pi", "time_spent"] };

	/** An idle session whose runs open and close as a real one's do: its state changes, then its listeners hear it. */
	function runnable(sessionFile: string) {
		const listeners = new Set<(state: "running" | "idle") => void>();
		const session = statusSession({
			sessionFile,
			subscribeRunState(listener: (state: "running" | "idle") => void) {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
		});
		const enter = (state: "running" | "idle") => {
			const running = state === "running";
			Object.assign(session, { isStreaming: running, runStartedAt: running ? Date.now() : undefined });
			for (const listener of listeners) listener(state);
		};
		return { session, listeners, start: () => enter("running"), end: () => enter("idle") };
	}

	/** Main in view and a worker, both idle, at 5,000,000 ms. */
	function twoSessions() {
		vi.useFakeTimers({ now: 5_000_000 });
		const main = runnable("/s/main.jsonl");
		const worker = runnable("/s/worker.jsonl");
		return { line: statusLine(main.session, TIMED), main, worker };
	}

	/** {@link twoSessions} with main's run open. */
	function runningMain() {
		const sessions = twoSessions();
		sessions.main.start();
		sessions.line.markActivityStart();
		return sessions;
	}

	it("is idle on the return to a session whose run ended out of view, and counts that run up to its end", () => {
		const { line, main, worker } = runningMain();
		vi.advanceTimersByTime(3_000);
		line.setSession(worker.session, "worker");
		expect(line.facts().turnStartedAt).toBeUndefined();
		vi.advanceTimersByTime(2_000);
		main.end();
		vi.advanceTimersByTime(60_000);

		line.setSession(main.session);
		expect(line.facts().turnStartedAt).toBeUndefined();
		expect(line.facts().activeMs).toBe(5_000);
		vi.advanceTimersByTime(60_000);
		expect(line.facts().activeMs).toBe(5_000);
	});

	it("keeps a run's start over a look at another session and ticks on from the present time", () => {
		const { line, main, worker } = runningMain();
		line.setSession(worker.session, "worker");
		vi.advanceTimersByTime(10_500);

		line.setSession(main.session);
		expect(line.facts().turnStartedAt).toBe(5_000_000);
		expect(line.facts().activeMs).toBe(10_500);
		vi.advanceTimersByTime(2_000);
		expect(line.facts().activeMs).toBe(12_500);
	});

	it("counts a run first seen under way from the run's own start, up to its end out of view", () => {
		const { line, main, worker } = twoSessions();
		worker.start();
		vi.advanceTimersByTime(4_000);

		line.setSession(worker.session, "worker");
		// The focus controller replays the open run's agent_start into the new view.
		line.markActivityStart();
		expect(line.facts().turnStartedAt).toBe(5_000_000);
		expect(line.facts().activeMs).toBe(4_000);
		vi.advanceTimersByTime(2_000);
		expect(line.facts().activeMs).toBe(6_000);

		line.setSession(main.session);
		vi.advanceTimersByTime(1_000);
		worker.end();
		vi.advanceTimersByTime(60_000);
		line.setSession(worker.session, "worker");
		expect(line.facts().turnStartedAt).toBeUndefined();
		expect(line.facts().activeMs).toBe(7_000);
	});

	it("shows the later run's start when one run ended and the next began out of view", () => {
		const { line, main, worker } = runningMain();
		line.setSession(worker.session, "worker");
		vi.advanceTimersByTime(3_000);
		main.end();
		vi.advanceTimersByTime(60_000);
		main.start();
		vi.advanceTimersByTime(1_000);

		line.setSession(main.session);
		line.markActivityStart();
		expect(line.facts().turnStartedAt).toBe(5_063_000);
		expect(line.facts().activeMs).toBe(4_000);
	});

	it("keeps a run's window open when the end of the run before it is handled late", () => {
		const { line, main } = runningMain();
		vi.advanceTimersByTime(3_000);
		main.end();
		vi.advanceTimersByTime(1_000);
		main.start();
		line.markActivityStart();
		// The first run's agent_end comes out of the queue only now.
		line.markActivityEnd();
		expect(line.facts().turnStartedAt).toBe(5_004_000);
		vi.advanceTimersByTime(2_000);
		main.end();
		line.markActivityEnd();
		expect(line.facts().turnStartedAt).toBeUndefined();
		expect(line.facts().activeMs).toBe(5_000);
	});

	// From oh-my-pi#22188. This session's run ends without telling a run-state listener.
	it("closes an idle subagent's open active-time meter when re-focusing after it finished while unfocused", () => {
		vi.useFakeTimers({ now: 1_000_000 });
		const main = statusSession({ sessionFile: "/s/main.jsonl" });
		const sub = statusSession({ sessionFile: "/s/sub.jsonl", isStreaming: true, runStartedAt: 1_000_000 });
		const line = statusLine(main, TIMED);
		line.setSession(sub, "sub-1");
		line.markActivityStart();
		vi.advanceTimersByTime(3_000);
		expect(line.activeMs()).toBe(3_000);

		line.setSession(main);
		Object.assign(sub, { isStreaming: false, runStartedAt: undefined });
		vi.advanceTimersByTime(7_000);

		line.setSession(sub, "sub-1");
		expect(line.facts().turnStartedAt).toBeUndefined();
		const frozenMs = line.activeMs();
		vi.advanceTimersByTime(10_000);
		expect(line.activeMs()).toBe(frozenMs);
	});

	it("leaves no listener on a session: not after its run ended, nor after dispose with runs still open", () => {
		const { line, main, worker } = runningMain();
		worker.start();
		line.setSession(worker.session, "worker");
		expect(main.listeners.size).toBe(1);
		main.end();
		expect(main.listeners.size).toBe(0);

		main.start();
		line.setSession(main.session);
		line.dispose();
		expect([main.listeners.size, worker.listeners.size]).toEqual([0, 0]);
	});
});
