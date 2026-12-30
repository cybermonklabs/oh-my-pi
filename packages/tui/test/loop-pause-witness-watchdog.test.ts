import { afterEach, expect, spyOn, test, vi } from "bun:test";
import { logger } from "@oh-my-pi/pi-utils";
import { CONTROL, IDLE, PENDING, productionPauseWitness, RECORD } from "../src/loop-pause-witness";
import { LoopWatchdog } from "../src/loop-watchdog";
import { ScriptedWorker, workerGlobal } from "./fixtures/loop-pause-witness-scripted";

const linux = test.skipIf(process.platform !== "linux");
const watchdogs: LoopWatchdog[] = [];
afterEach(() => {
	for (const watchdog of watchdogs.splice(0)) watchdog.stop();
	vi.restoreAllMocks();
});

const states = ["null", "implicit", "warming", "late-first", "torn", "failed", "plain", "stretch", "open"] as const;
type Evidence = (typeof states)[number];
function watchdogFixture(evidence: Evidence) {
	const worker = new ScriptedWorker();
	const construction = spyOn(workerGlobal, "Worker").mockImplementation(function () {
		return worker as unknown as Worker;
	});
	construction.mockClear();
	spyOn(performance, "now").mockReturnValue(0);
	const warnings: unknown[] = [];
	spyOn(logger, "warn").mockImplementation((event, fields) => {
		if (event === "ui.loop-blocked") warnings.push(fields);
	});
	let now = 0;
	let deliver: () => void = () => {
		throw new Error("watchdog did not arm");
	};
	const watchdog = new LoopWatchdog({
		intervalMs: 150,
		thresholdMs: 250,
		now: () => now,
		cpuNow: () => 0,
		schedule(callback) {
			deliver = callback;
			return { cancel() {}, unref() {} };
		},
		...(evidence === "implicit" ? {} : { pauseWitness: evidence === "null" ? null : productionPauseWitness }),
	});
	watchdogs.push(watchdog);
	watchdog.start();
	if (evidence !== "null" && evidence !== "implicit" && evidence !== "warming") {
		worker.ready(evidence === "late-first" ? 151 : 0, evidence === "open" ? 600 : 680);
		if (evidence === "stretch") worker.publish(0, 680, [[380, 680]]);
		if (evidence === "torn") Atomics.store(worker.views.record, RECORD.sequence, 3n);
		if (evidence === "failed") worker.dispatchEvent(new Event("error"));
	}
	return {
		watchdog,
		worker,
		construction,
		warnings,
		observe(time: number, mode: "tick" | "stop") {
			now = time;
			if (mode === "tick") deliver();
			else watchdog.stop();
		},
		setClock(time: number) {
			now = time;
		},
	};
}

function expected(evidence: Evidence) {
	const full = { blockedMs: 500, cpuMs: 0, phase: "unknown" };
	if (evidence === "plain") return full;
	if (evidence === "stretch") return { ...full, pause: "possible", possiblePauseMs: 269 };
	return { ...full, pause: "unknown" };
}

for (const evidence of states) {
	for (const mode of ["tick", "stop"] as const) {
		linux(`${mode} reports the full timer gap with ${evidence} evidence`, () => {
			const fixture = watchdogFixture(evidence);
			fixture.observe(650, mode);
			expect(fixture.warnings).toEqual([expected(evidence)]);
			expect(fixture.construction).toHaveBeenCalledTimes(evidence === "implicit" || evidence === "null" ? 0 : 1);
		});
	}
	linux(`orderly exit for ${evidence} evidence reports once with no coverage operations`, async () => {
		const child = Bun.spawn([process.execPath, `${import.meta.dir}/fixtures/loop-pause-witness-exit.ts`, evidence], {
			stdout: "pipe",
			stderr: "pipe",
			timeout: 2500,
		});
		const [out, err, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect(exitCode, err).toBe(0);
		const absent = evidence === "implicit" || evidence === "null";
		expect(JSON.parse(out)).toEqual({
			warnings: [expected(evidence)],
			constructions: absent ? 0 : 1,
			claims: 0,
			waits: 0,
			coverageStores: 0,
			stopStores: absent || evidence === "failed" ? 0 : 1,
			coverageNotifies: 0,
			stopNotifies: absent || evidence === "failed" ? 0 : 1,
		});
	});
}

linux("the tick logs unknown immediately with no later correction, or possible with prompt closure", async () => {
	const fixture = watchdogFixture("open");
	const waits = spyOn(Atomics, "wait").mockReturnValueOnce("timed-out");
	fixture.observe(650, "tick");
	expect(fixture.warnings).toEqual([expected("open")]);
	const { control } = fixture.worker.views;
	expect(Atomics.load(control, CONTROL.request)).toBe(PENDING);
	fixture.worker.publish(0, 900, [[600, 900]]);
	Atomics.store(control, CONTROL.request, IDLE);
	fixture.observe(800, "tick");
	await Promise.resolve();
	expect(fixture.warnings).toEqual([expected("open")]);
	fixture.watchdog.stop();
	const prompt = watchdogFixture("open");
	waits.mockImplementationOnce(() => {
		prompt.worker.publish(0, 900, [[600, 900]]);
		Atomics.store(prompt.worker.views.control, CONTROL.request, IDLE);
		return "ok";
	});
	prompt.observe(650, "tick");
	expect(prompt.warnings).toEqual([{ ...expected("open"), pause: "possible", possiblePauseMs: 49 }]);
});

linux("a late notification with PENDING cannot turn an open warning plain", () => {
	const fixture = watchdogFixture("open");
	spyOn(Atomics, "wait").mockReturnValueOnce("ok");
	fixture.observe(650, "tick");
	expect(Atomics.load(fixture.worker.views.control, CONTROL.request)).toBe(PENDING);
	expect(fixture.warnings).toEqual([expected("open")]);
});

linux("a healthy tick and stalled input query issue no coverage requests or waits", () => {
	const fixture = watchdogFixture("open");
	const claims = spyOn(Atomics, "compareExchange");
	const stores = spyOn(Atomics, "store");
	const notifications = spyOn(Atomics, "notify");
	const waits = spyOn(Atomics, "wait");
	fixture.worker.publish(0, 5);
	fixture.observe(150, "tick");
	expect(fixture.warnings).toEqual([]);
	fixture.setClock(800);
	expect(fixture.watchdog.isStalled()).toBe(true);
	expect([
		claims.mock.calls.length,
		stores.mock.calls.length,
		notifications.mock.calls.length,
		waits.mock.calls.length,
	]).toEqual([0, 0, 0, 0]);
	fixture.watchdog.stop();
	expect([
		claims.mock.calls.length,
		stores.mock.calls.length,
		notifications.mock.calls.length,
		waits.mock.calls.length,
	]).toEqual([0, 1, 1, 0]);
	expect(fixture.warnings).toEqual([expected("open")]);
});

linux("omitted suspend time does not schedule a warning and a measured post-resume wait preserves input grace", () => {
	const fixture = watchdogFixture("plain");
	spyOn(Date, "now").mockReturnValue(65_000);
	fixture.observe(0, "tick");
	expect(fixture.warnings).toEqual([]);
	fixture.observe(650, "tick");
	expect(fixture.warnings).toEqual([expected("plain")]);
	fixture.observe(800, "tick");
	fixture.setClock(900);
	expect(fixture.watchdog.isStalled()).toBe(true);
	fixture.setClock(901);
	expect(fixture.watchdog.isStalled()).toBe(false);
});

linux("an advancing clock reports full duration with a compatible stretch or missing evidence", () => {
	const covered = watchdogFixture("plain");
	covered.worker.publish(0, 66_000, [[680, 66_000]]);
	covered.observe(65_950, "tick");
	expect(covered.warnings).toEqual([
		{ blockedMs: 65_800, pause: "possible", possiblePauseMs: 65_269, phase: "unknown", cpuMs: 0 },
	]);
	covered.watchdog.stop();
	const missing = watchdogFixture("implicit");
	missing.observe(65_950, "tick");
	expect(missing.warnings).toEqual([{ blockedMs: 65_800, pause: "unknown", phase: "unknown", cpuMs: 0 }]);
	expect(missing.construction).not.toHaveBeenCalled();
});
