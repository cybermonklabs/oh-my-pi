/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * `HostOptions.clear`: a program started below another one's screen (a restart, a fresh
 * launch) erases the display in the same write as its first frame, never drawing it below.
 */
import { expect, it } from "bun:test";
import { settle, signal } from "@oh-my-pi/pi-tui";
import { KittyTerminal } from "kitty-vt-wasm";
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
	for (const node of s.surface.main()) settle(node);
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

it("flushes every settled inline block before handing the terminal to an external program", async () => {
	let exitFlushes = 0;
	await using s = await memoryHost(
		() => ({
			main: Array.from({ length: 30 }, (_, i) => <rows lines={[`row-${i}`]} />),
		}),
		{
			host: {
				exitFlush: () => {
					exitFlushes++;
					return { maxRows: 10 };
				},
			},
		},
	);
	for (const node of s.surface.main()) settle(node);
	const written: string[] = [];
	s.host.onFrame(frame => {
		for (const row of frame.history) if (row.startsWith("row-")) written.push(row.trimEnd());
	});
	await s.host.suspend(async () => {
		expect(written).toEqual(Array.from({ length: 30 }, (_, i) => `row-${i}`));
		expect(s.surface.main().every(node => s.host.retired(node))).toBe(true);
		expect(exitFlushes).toBe(0);
	});
	expect(exitFlushes).toBe(0);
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

it.each([undefined, 3])(
	"cancels a destructive replay at a %s-row exit without erasing committed scrollback",
	async maxRows => {
		const vt = KittyTerminal.createSync({ columns: 20, rows: 6, scrollback: 200 });
		vt.write("shell notice\r\n");
		try {
			await using s = await memoryHost(
				() => ({
					main: Array.from({ length: 30 }, (_, i) => <rows lines={[`row-${i}`]} />),
				}),
				{
					terminal: { onWrite: data => vt.write(data), cursor: () => vt.cursor },
					host: { separator: () => 0, exitFlush: () => ({ maxRows }) },
				},
			);
			const written: string[] = [];
			s.host.onFrame(frame => {
				expect(frame.reset).toBe(false);
				written.push(...frame.history.map(row => row.trimEnd()).filter(row => row.startsWith("row-")));
			});
			for (const node of s.surface.main()) settle(node);
			const retired = Promise.withResolvers<void>();
			const off = s.host.onFrame(frame => {
				if (frame.history.length > 0) retired.resolve();
			});
			s.host.requestFrame();
			await retired.promise;
			off();
			expect(written).toHaveLength(24);
			const before = s.term.output.length;
			s.host.replayHistory();
			await s.host.stop();
			const expected = [
				...Array.from({ length: 24 }, (_, i) => `row-${i}`),
				...Array.from(
					{ length: maxRows === undefined ? 6 : 3 },
					(_, i) => `row-${(maxRows === undefined ? 24 : 27) + i}`,
				),
			];
			expect(written).toEqual(expected);
			const dump = vt.dump({ history: true });
			expect(dump).toContain("shell notice");
			expect(
				dump
					.split("\n")
					.map(row => row.trimEnd())
					.filter(row => row.startsWith("row-")),
			).toEqual(expected);
			expect(s.term.output.slice(before).join("")).not.toContain("\x1b[3J");
		} finally {
			vt.dispose();
		}
	},
);

it.each(["manual", "exit"])(
	"flushes through the real postmortem %s registration before restoring the driver",
	async route => {
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				`import { createSurface, jsx, settle, startHost } from "@oh-my-pi/pi-tui";
			import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
			import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";
			import * as postmortem from "@oh-my-pi/pi-utils/postmortem";
			const term = memoryTerminal({ columns: 20, rows: 6 });
			const surface = createSurface(() => ({
				main: Array.from({ length: 30 }, (_, i) => jsx("rows", { lines: ["row-" + i] })),
				layer: jsx("overlay", { size: "full", children: jsx("rows", { lines: ["overlay"] }) }),
			}));
			const host = await startHost({
				surface, theme: () => PLAIN_THEME, native: false, driver: term.options,
				exitFlush: () => ({ maxRows: 10 }),
			});
			for (const node of surface.main()) settle(node);
			const rows = [];
			host.onFrame(frame => {
				for (const row of frame.history) if (row.startsWith("row-")) rows.push(row.trimEnd());
			});
			const report = () => process.stdout.write(JSON.stringify({ rows, raw: term.options.stdin.isRaw }));
			if (${JSON.stringify(route)} === "exit") {
				process.on("exit", report);
				process.exit(0);
			} else {
				await postmortem.cleanup();
				report();
			}`,
			],
			{ stdin: "ignore", stdout: "pipe", stderr: "pipe" },
		);
		const [status, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect(status, stderr).toBe(0);
		expect(JSON.parse(stdout)).toEqual({
			rows: Array.from({ length: 5 }, (_, i) => `row-${25 + i}`),
			raw: false,
		});
	},
);
