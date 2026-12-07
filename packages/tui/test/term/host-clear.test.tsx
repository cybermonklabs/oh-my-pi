/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * `HostOptions.clear`: a program started below another one's screen (a restart, a fresh
 * launch) erases the display in the same write as its first frame, never drawing it below.
 */
import { expect, it } from "bun:test";
import { settle, signal } from "@oh-my-pi/pi-tui";
import { memoryHost } from "../helpers/ttui1";

it("startHost clear erases the display in the write that draws the first frame", async () => {
	await using s = await memoryHost(() => ({ main: <rows lines={["welcome"]} /> }), {
		terminal: { cursor: () => ({ x: 0, y: 3 }) },
		host: { clear: true },
	});
	const first = s.term.output.find(chunk => chunk.includes("welcome")) ?? "";
	expect(first.indexOf("\x1b[2J")).toBeGreaterThanOrEqual(0);
	expect(first.indexOf("\x1b[2J")).toBeLessThan(first.indexOf("welcome"));
});

it.each([undefined, 10])("reads the exiting host's current %s-row flush policy", async maxRows => {
	const policy = signal<number | undefined>(undefined);
	await using s = await memoryHost(
		() => ({
			main: Array.from({ length: 30 }, (_, i) => <rows lines={[`row-${i}`]} />),
			layer: (
				<overlay size="full">
					<rows lines={["overlay"]} />
				</overlay>
			),
		}),
		{ host: { exitFlush: () => ({ maxRows: policy.peek() }) } },
	);
	const written: string[] = [];
	s.host.onFrame(frame => {
		for (const row of frame.history) {
			if (row.startsWith("row-")) written.push(row.trimEnd());
		}
	});
	policy.set(maxRows);
	await s.host.stop();
	const kept = maxRows === undefined ? 30 : 5;
	expect(written).toEqual(Array.from({ length: kept }, (_, i) => `row-${30 - kept + i}`));
});

it("suspends under a fullscreen overlay without flushing, then replays a queued clear once it closes", async () => {
	const overlay = signal(false);
	let exitFlushes = 0;
	await using s = await memoryHost(
		() => ({
			main: Array.from({ length: 30 }, (_, i) => <rows key={`row-${i}`} lines={[`row-${i}`]} />),
			layer: () =>
				overlay() ? (
					<overlay size="full">
						<rows lines={["overlay"]} />
					</overlay>
				) : undefined,
		}),
		{
			host: {
				exitFlush: () => {
					exitFlushes++;
					return { maxRows: 10 };
				},
				frameInterval: 0,
			},
		},
	);
	let history: string[] = [];
	s.host.onFrame(frame => {
		if (frame.reset) history = [];
		for (const row of frame.history) {
			const text = row.trimEnd();
			if (text.startsWith("row-")) history.push(text);
		}
	});
	for (const node of s.surface.main()) settle(node);
	const retired = Promise.withResolvers<void>();
	const offRetired = s.host.onFrame(frame => {
		if (frame.history.length > 0) retired.resolve();
	});
	s.host.requestFrame();
	await retired.promise;
	offRetired();
	expect(history.length).toBeGreaterThan(0);
	overlay.set(true);
	const covered = Promise.withResolvers<void>();
	const offCovered = s.host.onFrame(frame => {
		if (frame.alt) covered.resolve();
	});
	s.host.requestFrame();
	await covered.promise;
	offCovered();
	s.host.replayHistory();
	const before = [...history];
	await s.host.suspend(async () => {
		expect(history).toEqual(before);
		expect(exitFlushes).toBe(0);
	});
	expect(exitFlushes).toBe(0);
	overlay.set(false);
	const replayed = Promise.withResolvers<void>();
	const offReplayed = s.host.onFrame(frame => {
		if (frame.reset) replayed.resolve();
	});
	s.host.requestFrame();
	await replayed.promise;
	offReplayed();
	await s.host.stop();
	expect(history).toEqual(Array.from({ length: 30 }, (_, i) => `row-${i}`));
	expect(exitFlushes).toBe(1);
});
