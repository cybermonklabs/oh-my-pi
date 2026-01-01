/**
 * The print and RPC exits name every journal a disposal could not write. A disposal that could not finish the writes
 * a session transition left, and whose own writer then failed too, rejects with one error that carries every failure.
 * The exit recognizes the failure it reports inside it (the store failure still latched, or an
 * `OMP_SESSION_EXCLUSIVE=1` stop), and that failure names none of the journals that refused a write, so reporting it
 * alone says that something was not saved without saying where. Each case runs the mode's real exit in a process of
 * its own (disposal-refusal-exit-process.ts), since both exits end the process.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { DisposalRefusalWitness } from "../fixtures/disposal-refusal-exit-process";

const FIXTURE = path.join(import.meta.dir, "../fixtures/disposal-refusal-exit-process.ts");

describe("a disposal that rejects with the journals that refused its writes and a failure of its own writer", () => {
	it.each([
		["print", "the store failure it still holds latched", "latched"],
		["rpc", "the store failure it still holds latched", "latched"],
		["print", "an OMP_SESSION_EXCLUSIVE=1 stop", "stop"],
		["rpc", "an OMP_SESSION_EXCLUSIVE=1 stop", "stop"],
	] as const)(
		"ends %s mode 1 naming both refused journals when the session's writer failed with %s",
		async (mode, _failure, kind) => {
			using temp = TempDir.createSync("@omp-disposal-refusal-exit-");
			const child = Bun.spawn([process.execPath, FIXTURE, mode, kind], {
				cwd: temp.path(),
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
				signal: AbortSignal.timeout(25_000),
			});
			// No input: print mode needs none, and the RPC loop ends at once and leaves through its exit path.
			child.stdin.end();
			const [exitCode, , stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			const witness = (await Bun.file(temp.join("witness.json"))
				.json()
				.catch(() => undefined)) as DisposalRefusalWitness | undefined;
			if (!witness) throw new Error(`The disposal never rejected; the process exited ${exitCode}:\n${stderr}`);
			// The disposal did what the case is about, or a row that finds no journal on stderr proves nothing: it
			// rejected with one error that holds the failure the exit recognizes and names both journals.
			expect({
				aggregated: witness.aggregated,
				holdsRecognized: witness.holdsRecognized,
				named: witness.journals.map(file => witness.message.includes(file)),
			}).toEqual({ aggregated: true, holdsRecognized: true, named: [true, true] });
			expect({
				exitCode,
				durability: stderr
					.split("\n")
					.includes(
						`Session persistence is still failing at shutdown: ${witness.recognized}. The session transcript is not durable; unsaved entries are lost.`,
					),
				recognized: stderr.includes(witness.recognized),
				journals: witness.journals.map(file => stderr.includes(file)),
			}).toEqual({ exitCode: 1, durability: kind === "latched", recognized: true, journals: [true, true] });
		},
		30_000,
	);
});
