import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const fixture = path.join(import.meta.dir, "fixtures/loop-watchdog-exit.ts");
const started = (name: string) => [`${name}.cpu`, `${name}.arm`, `${name}.lease`];
const retired = (name: string) => [`${name}.cancel`, `${name}.release`];
async function runExit(mode: string, fault = "") {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "watchdog-exit-"));
	try {
		const proc = Bun.spawn([process.execPath, "--no-env-file", "--no-install", fixture, mode, dir, fault], {
			env: { ...process.env, OMP_LOG_LEVEL: "debug" },
			stdout: "pipe",
			stderr: "pipe",
			timeout: mode === "real-timer" ? 1_800 : 3_000,
			killSignal: "SIGKILL",
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		const paths = (await fs.readdir(dir)).filter(file => file.endsWith(".log"));
		const text = (await Promise.all(paths.map(file => Bun.file(path.join(dir, file)).text()))).join("\n");
		const records = text.trim()
			? text
					.trim()
					.split("\n")
					.filter(Boolean)
					.map(line => JSON.parse(line))
			: [];
		return {
			stdout,
			stderr,
			code,
			signal: proc.signalCode,
			records,
			warnings: records.filter(line => line.message === "ui.loop-blocked"),
		};
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

test.each([300, 750, 750.25])("exit at %d uses the strict unrounded deadline overshoot", async time => {
	const out = await runExit("strict", String(time));
	expect(out.code, out.stderr).toBe(0);
	if (time === 750.25) expect(out.warnings).toMatchObject([{ blockedMs: 250 }]);
	else expect(out.warnings).toEqual([]);
});

test.each(["natural", "explicit", "natural-prior", "explicit-prior", "disabled-first"])(
	"%s exit captures the overdue timer that never ran",
	async mode => {
		const out = await runExit(mode);
		expect(out.code, out.stderr).toBe(0);
		const prior = mode.endsWith("-prior");
		expect(out.warnings.map(warning => warning.blockedMs)).toEqual(prior ? [350, 350] : [350]);
		const observations = out.stdout
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		expect(observations).toEqual([
			{
				calls: [
					...(prior ? [["tick", "A", 50, 400, 450]] : []),
					["snapshot", "A", prior ? 450 : 50, prior ? 800 : 400],
					"cancel",
					...(mode === "disabled-first" ? ["cancel"] : []),
					"release A",
				],
				deliveries: prior ? 1 : 0,
				stalled: [false, false],
				newArms: 0,
			},
		]);
		expect(out.warnings.at(-1)).toMatchObject({ pause: "possible", possiblePauseMs: 30 });
	},
);

test.each(["", "restart"])(
	"a newListener observer that stops the run during exit-listener registration leaves no resources (%s)",
	async fault => {
		const out = await runExit("new-listener", fault);
		expect(out.code, out.stderr).toBe(0);
		expect(JSON.parse(out.stdout.trim())).toEqual({
			afterStart: fault ? ["observer", ...started("replacement")] : ["observer"],
			afterStartResets: fault ? [50] : [],
			afterStartListeners: 1,
			events: fault ? ["observer", ...started("replacement"), ...retired("replacement")] : ["observer"],
			exitListeners: 0,
		});
	},
);

test("a newer run started during exit-listener registration keeps the phase window", async () => {
	const out = await runExit("new-listener", "newer");
	expect(out.code, out.stderr).toBe(0);
	const afterStart = ["observer", ...started("replacement"), ...started("outer")];
	expect(JSON.parse(out.stdout.trim())).toEqual({
		afterStart,
		// Only the newer run arms the window, for its own deadline 500; the older run's deadline is 50.
		afterStartResets: [500],
		afterStartListeners: 1,
		events: [...afterStart, ...retired("outer"), ...retired("replacement")],
		exitListeners: 0,
	});
});

test("a failed exit-listener registration keeps start usable and a later start restores exit capture", async () => {
	const out = await runExit("listen-throw");
	expect(out.code, out.stderr).toBe(0);
	expect(JSON.parse(out.stdout.trim())).toEqual({ threw: false, registrations: 2 });
	expect(out.warnings).toMatchObject([{ blockedMs: 350, pause: "unknown" }]);
});

test("snapshots both runs before cancelling or releasing either", async () => {
	const out = await runExit("batch");
	expect(out.code, out.stderr).toBe(0);
	const cleanup = {
		calls: [
			["take", 400],
			["snapshot", "B", 50, 400],
			["snapshot", "A", 50, 400],
			"cancel",
			"cancel",
			"release B",
			"release A",
		],
		deliveries: 0,
		stalled: [false, false],
		newArms: 0,
	};
	expect(
		out.stdout
			.trim()
			.split("\n")
			.map(line => JSON.parse(line)),
	).toEqual([cleanup, cleanup]);
	expect(out.warnings).toMatchObject([
		{ blockedMs: 350, phase: "render", phaseMs: 350 },
		{ blockedMs: 350, phase: "unknown", pause: "possible", possiblePauseMs: 30 },
	]);
	expect(out.warnings[0]).not.toHaveProperty("pause");
	expect(out.records.every(record => record.level !== "debug")).toBe(true);
});

test("persists the first exit warning before a terminating sink runs", async () => {
	const out = await runExit("interrupt");
	expect(out.code, out.stderr).toBe(42);
	expect(out.warnings[0]).toMatchObject({ blockedMs: 350, phase: "render" });
	expect(JSON.parse(out.stdout.trim().split("\n")[0]!)).toMatchObject({ stalled: [false, false], newArms: 0 });
});

test("persists the warning before a queued debug sink exits", async () => {
	const out = await runExit("debug-sink");
	expect(out.code, out.stderr).toBe(43);
	expect(out.warnings).toMatchObject([{ blockedMs: 350, pause: "unknown" }]);
	expect(out.records[0]?.message).toBe("ui.loop-blocked");
});

test.skipIf(process.platform !== "linux")("a ready worker and the real timer each allow natural exit", async () => {
	const refs = await Promise.all([runExit("real-timer", "ref-timer"), runExit("real-timer", "ref-worker")]);
	for (const ref of refs) {
		expect(ref.stdout).toBe("ready\n");
		expect(ref.signal, ref.stderr).toBe("SIGKILL");
	}
	const normal = await runExit("real-timer");
	expect(normal.stdout).toBe("ready\n");
	expect(normal.code, normal.stderr).toBe(0);
	expect(normal.warnings).toEqual([]);
});
