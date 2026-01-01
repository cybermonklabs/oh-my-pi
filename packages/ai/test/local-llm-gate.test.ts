/**
 * The local Ollama legs (./helpers/local-ollama.ts) in each file that holds them: they run only when
 * `PI_TEST_LOCAL_LLM` is set and `PI_TEST_NO_LOCAL_LLM` is not, the opt-out winning, and a setup that fails fails
 * the legs instead of passing with no model run. A stand-in `ollama` on PATH logs each command and fails it. The
 * readiness wait ends at its deadline: an answer after it is a failure.
 */
import { describe, expect, it } from "bun:test";
import { chmod } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { withEnv } from "./helpers";
import { startOllama } from "./helpers/local-ollama";

const LEGS = [
	{ file: "./test/context-overflow.test.ts", pattern: "gpt-oss:20b - should detect overflow" },
	{ file: "./test/stream.test.ts", pattern: "Ollama Provider" },
];

const SETTINGS = [
	{ optIn: false, optOut: false, runs: false },
	{ optIn: false, optOut: true, runs: false },
	{ optIn: true, optOut: true, runs: false },
	{ optIn: true, optOut: false, runs: true },
];

describe.skipIf(process.platform === "win32")("the local Ollama legs", () => {
	for (const { file, pattern } of LEGS) {
		it(`in ${file} run only when opted in and not opted out, and fail when the setup fails`, async () => {
			using scratch = TempDir.createSync("local-llm-gate-");
			const bin = scratch.path();
			await Bun.write(join(bin, "ollama"), '#!/bin/sh\nprintf "%s\\n" "$1" >> "$OLLAMA_STAND_IN_LOG"\nexit 1\n');
			await chmod(join(bin, "ollama"), 0o700);
			const seen: Record<string, unknown>[] = [];
			for (const { optIn, optOut } of SETTINGS) {
				const log = join(bin, `calls-${optIn}-${optOut}`);
				const env: Record<string, string> = {
					PATH: `${bin}${delimiter}${Bun.env.PATH}`,
					HOME: bin,
					E2E: "0",
					OLLAMA_STAND_IN_LOG: log,
				};
				if (optIn) env.PI_TEST_LOCAL_LLM = "1";
				if (optOut) env.PI_TEST_NO_LOCAL_LLM = "1";
				const child = Bun.spawn(
					[process.execPath, "test", "--timeout", "20000", "--test-name-pattern", pattern, file],
					{ cwd: join(import.meta.dir, ".."), env, stdout: "pipe", stderr: "pipe" },
				);
				const [exit, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
				const report = stdout + stderr;
				// Control: the child ran the file, so a count of 0 below is the file's, not a child that never started.
				expect(report.includes(file.slice("./test/".length))).toBe(true);
				const calls = (await Bun.file(log).exists()) ? (await Bun.file(log).text()).trim().split("\n") : [];
				seen.push({ optIn, optOut, calls, exit, passed: Number(report.match(/\b(\d+) pass\b/)?.[1] ?? 0) });
			}
			expect(seen).toEqual(
				SETTINGS.map(({ optIn, optOut, runs }) => ({
					optIn,
					optOut,
					calls: runs ? ["list", "pull"] : [],
					exit: runs ? 1 : 0,
					passed: 0,
				})),
			);
		}, 120_000);
	}

	it("refuses a readiness answer that comes after the setup deadline, and stops waiting at it", async () => {
		using scratch = TempDir.createSync("local-llm-gate-");
		const standIn = join(scratch.path(), "ollama");
		await Bun.write(standIn, '#!/bin/sh\nif [ "$1" = list ]; then printf "gate-model\\n"; fi\n');
		await chmod(standIn, 0o700);
		const originalFetch = globalThis.fetch;
		let answer = async (_signal: AbortSignal | undefined): Promise<void> => {};
		let probes = 0;
		globalThis.fetch = Object.assign(
			async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
				if (String(input) !== "http://localhost:11434/api/tags") throw new Error("unexpected request");
				probes++;
				await answer(init?.signal ?? undefined);
				return new Response("ready");
			},
			{ preconnect: originalFetch.preconnect },
		);
		const attempt = async (readyWithinMs: number) => {
			const started = Date.now();
			const outcome = await startOllama("gate-model", readyWithinMs).then(
				child => {
					child.kill("SIGTERM");
					return { rejected: false, named: false };
				},
				(error: unknown) => ({ rejected: true, named: String(error).includes("ollama serve") }),
			);
			return { ...outcome, waitedMs: Date.now() - started };
		};
		try {
			await withEnv({ PATH: `${scratch.path()}${delimiter}${Bun.env.PATH}` }, async () => {
				// Control: an answer inside the deadline is ready on the first probe.
				const inTime = await attempt(1000);
				// An answer after the deadline from a fetch that sees the abort only when it answers.
				answer = async signal => {
					await Bun.sleep(200);
					signal?.throwIfAborted();
				};
				const lateAborted = await attempt(30);
				// An answer after the deadline from a fetch that ignores the abort.
				answer = () => Bun.sleep(200);
				const lateIgnored = await attempt(30);
				// A fetch that does not answer for 5 s: the wait ends at the deadline, not when the fetch gives up.
				answer = signal =>
					new Promise<void>((_, reject) => {
						const timer = setTimeout(() => reject(new Error("no answer")), 5000);
						signal?.addEventListener("abort", () => {
							clearTimeout(timer);
							reject(signal?.reason);
						});
					});
				const silent = await attempt(30);
				expect({
					probes,
					inTime: inTime.rejected,
					lateAborted: { rejected: lateAborted.rejected, named: lateAborted.named },
					lateIgnored: { rejected: lateIgnored.rejected, named: lateIgnored.named },
					silent: { rejected: silent.rejected, stoppedNearDeadline: silent.waitedMs < 2000 },
				}).toEqual({
					probes: 4,
					inTime: false,
					lateAborted: { rejected: true, named: true },
					lateIgnored: { rejected: true, named: true },
					silent: { rejected: true, stoppedNearDeadline: true },
				});
			});
		} finally {
			globalThis.fetch = originalFetch;
		}
	}, 20_000);
});
