import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { captureBinaryArrival, mergeBinaryTimelines } from "./fixtures/startup-write/binary-timeline";
import { ProbeEvidence, parseProbeJsonl } from "./fixtures/startup-write/evidence";
import { HeldFileAdapter } from "./fixtures/startup-write/held-file-storage";
import { driveHost, finalizeProbe, type StartupProbeResult } from "./fixtures/startup-write/run";
import { WriteControl } from "./fixtures/startup-write/write-control";

describe("startup write evidence", () => {
	test("retains an already-settled capture failure for close without an unhandled rejection", async () => {
		await using directory = await TempDir.create("omp-startup-evidence-failure-");
		const child = Bun.spawn(
			[
				process.execPath,
				path.join(import.meta.dir, "fixtures/startup-write/evidence-capture-failure.ts"),
				path.join(directory.absolute(), "evidence"),
			],
			{ cwd: directory.absolute(), stdout: "pipe", stderr: "pipe" },
		);
		const capture = Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
		try {
			const [exitCode, stdout, stderr] = await withTimeout(capture, 10_000, "Capture failure child did not exit");
			expect(exitCode, stderr).toBe(0);
			const result = JSON.parse(stdout);
			expect(result.unhandled).toEqual([]);
			expect(result.aggregate).toBe(true);
			expect(result.errors).toEqual([expect.objectContaining({ code: "ENOENT" })]);
		} finally {
			if (child.exitCode === null) child.kill("SIGKILL");
			await withTimeout(child.exited, 5_000, "Capture failure child was not reaped");
			await withTimeout(Promise.allSettled([capture]), 5_000, "Capture failure output did not drain");
		}
	});

	test("does not emit receipt_state observations before a receipt exists", async () => {
		await using directory = await TempDir.create("omp-startup-evidence-sample-");
		await using evidence = new ProbeEvidence({
			row: "S17",
			stimulus: "nonpersistent",
			interface: "startup",
			holdMs: 0,
			out: directory.path(),
			work: directory.path(),
			probeId: "missing-receipt",
		});
		evidence.sample();
		evidence.sample();
		evidence.record("checkpoint");
		const timeline = parseProbeJsonl(await Bun.file(directory.join("timeline.jsonl")).text());
		expect(timeline.filter(event => event.event === "receipt_state")).toEqual([]);
	});
	test("does not credit a request with a same-millisecond later receipt write", async () => {
		await using directory = await TempDir.create("omp-startup-causal-order-");
		const hostFile = directory.join("timeline.jsonl");
		await Bun.write(
			hostFile,
			`${JSON.stringify({
				event: "barrier_installed",
				sequence: 1,
				at: 0,
				sessionId: "original",
				receiptState: { status: "pending" },
			})}\n`,
		);
		const before = captureBinaryArrival(directory.path());
		fs.appendFileSync(
			hostFile,
			`${JSON.stringify({
				event: "receipt_written",
				sequence: 2,
				at: before.at,
				sessionId: "original",
				receiptState: { status: "written" },
			})}\n`,
		);
		const after = captureBinaryArrival(directory.path());
		const recorder = [
			{ event: "model_request", observer: "loopback-recorder", label: "before", ...before },
			{ event: "model_request", observer: "loopback-recorder", label: "after", ...after },
		]
			.map(event => `${JSON.stringify(event)}\n`)
			.join("");
		const rawHost = await Bun.file(hostFile).text();
		await Bun.write(directory.join("recorder.jsonl"), recorder);
		await mergeBinaryTimelines(directory.path());
		const merged = parseProbeJsonl(await Bun.file(hostFile).text());
		expect(merged.find(event => event.label === "before")).toMatchObject({
			observedHost: { sequence: 1, receiptState: { status: "pending" }, barrierInstalled: true },
		});
		expect(merged.find(event => event.label === "after")).toMatchObject({
			observedHost: { sequence: 2, receiptState: { status: "written" }, sessionId: "original" },
		});
		expect(merged.find(event => event.label === "before")?.receiptState).toBeUndefined();
		expect(await Bun.file(directory.join("timeline-host.jsonl")).text()).toBe(rawHost);
		expect(await Bun.file(directory.join("recorder.jsonl")).text()).toBe(recorder);
	});

	test.each([
		{ existing: false, same: false },
		{ existing: true, same: false },
		{ existing: true, same: true },
	])(
		"does not publish or confirm a held atomic rewrite after guard cancellation (existing: $existing, same bytes: $same)",
		async ({ existing, same }) => {
			await using directory = await TempDir.create("omp-startup-atomic-guard-");
			const file = directory.join("session.jsonl");
			const original = '{"id":"startup-target","content":"original"}\n';
			const replacement = same ? original : '{"id":"startup-target","content":"held replacement"}\n';
			if (existing) await Bun.write(file, original);
			const events: Record<string, unknown>[] = [];
			const control = new WriteControl(
				"startup-target",
				0,
				(event, fields) => events.push({ event, ...fields }),
				"none",
				true,
			);
			const native = new FileSessionStorage();
			const adapter = new HeldFileAdapter(native, IndexedSessionStorage, control, [file]);
			await adapter.indexed.initialize();
			control.arm();
			let current = true;
			const writing = adapter.writeTextAtomic(file, replacement, {
				expectedSize: existing ? Buffer.byteLength(original) : null,
				commitGuard: () => current,
			});
			void writing.catch(() => {});
			try {
				await withTimeout(
					control.started.promise,
					2_000,
					"Atomic rewrite did not reach the held native publication",
				);
				current = false;
				control.release();
				await writing;
				await adapter.indexed.confirmWrites(file);
				expect(await Bun.file(file).exists()).toBe(existing);
				if (existing) {
					expect(await Bun.file(file).text()).toBe(original);
					expect(adapter.indexed.statSync(file)).toMatchObject({
						size: Buffer.byteLength(original),
						mtimeMs: native.statSync(file).mtimeMs,
					});
				} else {
					expect(adapter.indexed.existsSync(file)).toBe(false);
					expect(adapter.indexed.existsConfirmedSync(file)).toBe(false);
				}
				expect(events.filter(event => event.target === true && event.event === "write_confirmed")).toEqual([]);
				// A still-current guard must perform the actual native publication.
				const accepted = '{"id":"startup-target","content":"current rewrite"}\n';
				await adapter.writeTextAtomic(file, accepted, {
					expectedSize: existing ? Buffer.byteLength(original) : null,
					commitGuard: () => true,
				});
				expect(await Bun.file(file).text()).toBe(accepted);
				expect(adapter.indexed.statSync(file).size).toBe(Buffer.byteLength(accepted));
				expect(adapter.indexed.existsConfirmedSync(file)).toBe(true);
			} finally {
				control.release();
				await Promise.allSettled([writing]);
				await adapter.indexed.drain();
			}
		},
	);

	test("rejects a failed release prerequisite without forwarding or stranding the held write", async () => {
		await using directory = await TempDir.create("omp-startup-release-failure-");
		const file = directory.join("unpublished.jsonl");
		const events: Record<string, unknown>[] = [];
		const prerequisite = Bun.file(directory.join("missing-prerequisite"))
			.text()
			.then(() => undefined);
		const control = new WriteControl(
			"startup-target",
			0,
			(event, fields) => events.push({ event, ...fields }),
			"none",
			false,
			prerequisite,
		);
		control.arm();
		// The prerequisite fails before publish installs its hold and timer.
		await prerequisite.catch(() => {});
		try {
			await expect(
				withTimeout(
					control.publish(file, "startup-target", "full", () => Bun.write(file, "startup-target")),
					2_000,
					"Failed prerequisite stranded the publication",
				),
			).rejects.toMatchObject({ code: "ENOENT" });
			expect(await Bun.file(file).exists()).toBe(false);
			expect(events.some(event => event.event === "fixture_error")).toBe(true);
			expect(events.filter(event => event.event === "write_confirmed")).toEqual([]);
		} finally {
			control.release();
		}
	});

	test("retains receipt observer file failures until evidence cleanup", async () => {
		await using directory = await TempDir.create("omp-startup-observer-failure-");
		const evidence = new ProbeEvidence({
			row: "S01",
			stimulus: "sdk",
			interface: "startup",
			holdMs: 0,
			out: directory.path(),
			work: directory.path(),
			probeId: "observer-failure",
		});
		const receipt = Promise.withResolvers<void>();
		evidence.track(
			receipt.promise.then(() => {
				fs.writeFileSync(directory.join("missing", "receipt.json"), "{}");
			}),
		);
		receipt.resolve();
		await expect(evidence.close()).rejects.toMatchObject({
			errors: [expect.objectContaining({ code: "ENOENT" })],
		});
	});

	test("closes the evidence reader and reports fixture_error when artifact hash publication fails", async () => {
		await using directory = await TempDir.create("omp-startup-finalization-failure-");
		const reader = new SQL("sqlite::memory:");
		try {
			const rows = await reader.unsafe<Array<{ value: number }>>("SELECT 1 AS value");
			expect(rows[0]?.value).toBe(1);
			await fs.promises.mkdir(directory.join("artifact-hashes.json"));
			const result: StartupProbeResult = {
				verdict: "fixture_error",
				exitCode: 2,
				row: "S01",
				stimulus: "sdk",
				violations: [],
				errors: [],
				childExitCode: null,
				out: directory.path(),
				proofGap: "Persistence boundary only; no host was launched",
			};
			await expect(
				finalizeProbe(
					result,
					{
						row: "S01",
						stimulus: "sdk",
						interface: "startup",
						holdMs: 0,
						out: directory.path(),
						work: directory.path(),
						probeId: "finalization-failure",
					},
					reader,
				),
			).rejects.toMatchObject({ code: "EISDIR" });
			expect(result.verdict).toBe("fixture_error");
			expect(result.exitCode).toBe(2);
			expect(await Bun.file(directory.join("result.json")).json()).toMatchObject({
				verdict: "fixture_error",
				exitCode: 2,
				errors: [expect.stringContaining("Evidence persistence failed:")],
			});
			await expect(reader.unsafe("SELECT 1")).rejects.toMatchObject({ code: "ERR_SQLITE_CONNECTION_CLOSED" });
		} finally {
			await reader.end();
		}
	});

	test("observes a completion marker written before the host watcher starts", async () => {
		await using directory = await TempDir.create("omp-startup-completion-marker-");
		await Bun.write(directory.join("internal-done"), "");
		// The child has a failure watchdog, not a delay used to guess watcher readiness.
		const code = await driveHost(
			[
				process.execPath,
				"-e",
				'const deadline = setTimeout(() => process.exit(7), 1000); await Bun.stdin.text(); clearTimeout(deadline); process.stdout.write("real stdin EOF");',
			],
			{
				row: "I07",
				stimulus: "sdk",
				interface: "startup",
				holdMs: 0,
				out: directory.path(),
				work: directory.path(),
				probeId: "early-completion",
			},
			{ stdinUntil: "internal-done" },
		);
		expect(code).toBe(0);
		expect(await Bun.file(directory.join("stdout.raw")).text()).toBe("real stdin EOF");
		expect(parseProbeJsonl(await Bun.file(directory.join("wire-timeline.jsonl")).text())).toEqual([
			expect.objectContaining({ direction: "stdin-eof" }),
		]);
	});
});
