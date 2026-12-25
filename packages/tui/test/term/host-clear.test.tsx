/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * `HostOptions.clear`: a program started below another one's screen (a restart, a fresh
 * launch) erases the display in the same write as its first frame, never drawing it below.
 */
import { expect, it } from "bun:test";
import { type Host, type HostOptions, settle, signal, startHost } from "@oh-my-pi/pi-tui";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";
import { KittyTerminal } from "kitty-vt-wasm";
import { memoryHost } from "../helpers/ttui1";

/** Memory-terminal writes are synchronous; drain history/replay follow-ups without a time window. */
async function runUntilIdle(host: Host): Promise<void> {
	let idleFrames = 0;
	for (let round = 0; round < 500; round++) {
		const { promise, resolve } = Promise.withResolvers<boolean>();
		const off = host.onFrame(frame => {
			off();
			resolve(frame.history.length === 0 && !frame.reset);
		});
		host.requestFrame();
		idleFrames = (await promise) ? idleFrames + 1 : 0;
		// An empty history batch also schedules a follow-up; wait for its history-free frame.
		if (idleFrames === 2) return;
	}
	throw new Error("Host history did not settle after 500 frames");
}

/** Thirty one-row blocks above a five-row dock: pressure must retire exactly 25 blocks. */
async function overlayTranscript(covered: boolean, options: Pick<HostOptions, "exitFlush"> = {}) {
	const vt = KittyTerminal.createSync({ columns: 40, rows: 10, scrollback: 200 });
	const overlay = signal(covered);
	const hostOptions = {
		theme: () => PLAIN_THEME,
		separator: () => 0,
		frameInterval: 0,
		...options,
	};
	try {
		const s = await memoryHost(
			() => ({
				main: Array.from({ length: 30 }, (_, i) => <rows key={`row-${i}`} lines={[`row-${i}`]} />),
				dock: <rows lines={["editor", "", "", "", ""]} />,
				layer: () =>
					overlay() ? (
						<overlay size="full">
							<rows lines={["overlay"]} />
						</overlay>
					) : undefined,
			}),
			{
				terminal: { columns: 40, rows: 10, onWrite: data => vt.write(data), cursor: () => vt.cursor },
				host: hostOptions,
			},
		);
		for (const node of s.surface.main()) settle(node);
		let host = s.host;
		return {
			surface: s.surface,
			overlay,
			get host() {
				return host;
			},
			buffer: () =>
				vt
					.dump({ history: true })
					.split("\n")
					.map(row => row.trimEnd())
					.filter(Boolean),
			async restart() {
				host = await startHost({
					surface: s.surface,
					native: false,
					driver: s.term.options,
					clear: true,
					...hostOptions,
				});
			},
			async [Symbol.asyncDispose]() {
				try {
					await host.stop();
				} finally {
					s.surface.dispose();
					vt.dispose();
				}
			},
		};
	} catch (error) {
		vt.dispose();
		throw error;
	}
}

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

it("retires the same rows after closing an overlay following a handoff or a full exit", async () => {
	// A process has one terminal: a host started later takes its output from an earlier one, so each route runs alone.
	const afterClose = async (route: "handoff" | "full"): Promise<string[]> => {
		await using s = await overlayTranscript(true);
		if (route === "handoff") {
			await s.host.suspend(async () => {
				expect(s.surface.main().some(node => s.host.retired(node))).toBe(false);
				expect(s.buffer().some(row => row.startsWith("row-"))).toBe(false);
			});
		} else {
			await s.host.stop();
			expect(s.surface.main().every(node => s.host.retired(node))).toBe(true);
			expect(s.buffer().filter(row => row.startsWith("row-"))).toHaveLength(30);
			await s.restart();
		}
		await runUntilIdle(s.host);
		s.overlay.set(false);
		await runUntilIdle(s.host);
		return s.buffer();
	};
	const handoff = await afterClose("handoff");
	expect(await afterClose("full")).toEqual(handoff);
	expect(handoff).toEqual([...Array.from({ length: 30 }, (_, i) => `row-${i}`), "editor"]);
});

it("suspends under a fullscreen overlay without flushing, then replays a queued clear once it closes", async () => {
	let exitFlushes = 0;
	await using s = await overlayTranscript(false, {
		exitFlush: () => {
			exitFlushes++;
			return { maxRows: 10 };
		},
	});
	let history: string[] = [];
	s.host.onFrame(frame => {
		if (frame.reset) history = [];
		for (const row of frame.history) {
			const text = row.trimEnd();
			if (text.startsWith("row-")) history.push(text);
		}
	});
	await runUntilIdle(s.host);
	expect(s.surface.main().filter(node => s.host.retired(node))).toHaveLength(25);
	expect(history).toEqual(Array.from({ length: 25 }, (_, i) => `row-${i}`));
	s.overlay.set(true);
	await runUntilIdle(s.host);
	s.host.replayHistory();
	const before = [...history];
	await s.host.suspend(async () => {
		expect(history).toEqual(before);
		expect(exitFlushes).toBe(0);
	});
	expect(exitFlushes).toBe(0);
	s.overlay.set(false);
	await runUntilIdle(s.host);
	expect(s.buffer()).toEqual([...Array.from({ length: 30 }, (_, i) => `row-${i}`), "editor"]);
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
