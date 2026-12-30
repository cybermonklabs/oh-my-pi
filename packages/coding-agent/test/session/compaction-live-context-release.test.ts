/**
 * After a compaction and one more request, the parent's live context keeps nothing for a message before the cut,
 * so none of it grows with the session's age. The probe runs a real session in its own process: turns whose
 * prompt, tool call, tool result, steer, answer and custom note carry large bodies, a real `session.compact()`,
 * then one more request. Before the compaction it takes weak references to the values each holder keeps for those
 * messages (each must still be held then).
 *
 * After the next request every one of them must be collected: the Agent's messages, the prompt-cache warmer's
 * armed request and the conversion caches keep nothing for a message before the cut, the session entries
 * before the cut hold their bodies only in the cold store, and no large heap string may still hold the body of a
 * prompt, steer, tool result or note. The mock declares a prompt cache lifetime, so the warmer keeps a run armed
 * with the last request while the session is idle, as it does for a real provider.
 *
 * The date/cwd reminder rides on a first turn of its own, before the observed turns: the reminder injector keeps
 * its copy of that turn.
 *
 * Compiled code is counted in the heap and can keep objects alive, so the probe runs with the JIT off and has
 * the engine drop the code of functions that stopped running at the next collection.
 */
import { expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const probePath = path.join(import.meta.dir, "../fixtures/compaction-live-context-release-probe.ts");

interface ProbeResult {
	preCut: string[];
	observed: Record<string, number>;
	unheldBefore: string[];
	agentMessagesAtCompaction: string[];
	reachableAfterNextRequest: string[];
	heapStringsAfterNextRequest: string[];
	preCutEntriesWhole: string[];
	transcriptMissing: string[];
}

const LIST_FIELDS = [
	"preCut",
	"unheldBefore",
	"agentMessagesAtCompaction",
	"reachableAfterNextRequest",
	"heapStringsAfterNextRequest",
	"preCutEntriesWhole",
	"transcriptMissing",
];

function isProbeResult(value: unknown): value is ProbeResult {
	if (typeof value !== "object" || value === null) return false;
	const fields: Record<string, unknown> = { ...value };
	return LIST_FIELDS.every(key => Array.isArray(fields[key])) && typeof fields.observed === "object";
}

async function probe(root: string): Promise<{ output: string; result: ProbeResult }> {
	const child = Bun.spawn([process.execPath, probePath, root], {
		cwd: path.join(import.meta.dir, "../../../.."),
		env: {
			...process.env,
			HOME: path.join(root, "home"),
			USERPROFILE: path.join(root, "home"),
			PI_CODING_AGENT_DIR: path.join(root, "agent"),
			BUN_JSC_useJIT: "0",
			BUN_JSC_useEagerCodeBlockJettisonTiming: "1",
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(exitCode, stderr).toBe(0);
	const output = stdout.trim();
	const result: unknown = JSON.parse(output);
	if (!isProbeResult(result)) throw new Error(`Unexpected probe output: ${output}`);
	return { output, result };
}

let probed: Promise<{ output: string; result: ProbeResult }> | undefined;

/**
 * The probe's one run, which every case reads. No reading says anything unless the cut moved past every observed
 * turn and each holder kept values for those turns before it did.
 */
function probeOnce(): Promise<{ output: string; result: ProbeResult }> {
	probed ??= (async () => {
		using tempDir = TempDir.createSync("@omp-compaction-live-context-release-");
		const run = await probe(tempDir.path());
		const { output, result } = run;
		expect(result.preCut, output).toEqual(
			expect.arrayContaining(["PROMPT-0", "ARGS-0", "RESULT-0", "STEER-1", "ANSWER-0", "NOTE-0", "PROMPT-3"]),
		);
		for (const holder of [
			"body",
			"agent message",
			"convertToLlm fragment",
			"steering wrapper",
			"convertToLlm output array",
			"last request message",
		]) {
			expect(result.observed[holder] ?? 0, `${holder}: ${output}`).toBeGreaterThan(0);
		}
		expect(result.unheldBefore, output).toEqual([]);
		return run;
	})();
	return probed;
}

// If this regresses, the request after a compaction still sends the prompts, results and answers it summarized.
it("leaves the Agent no message before a compaction's cut", async () => {
	const { output, result } = await probeOnce();

	expect(result.agentMessagesAtCompaction, output).toEqual([]);
}, 180_000);

// If this regresses, a long session's memory grows with every compaction and is never given back: the
// prompts, tool calls and results, steers and notes the compaction summarized stay in memory through a cache,
// the last request or a queue's side table, although their entries moved them to the store.
it("keeps nothing of the messages before a compaction's cut once the next request ran", async () => {
	const { output, result } = await probeOnce();

	expect(result.reachableAfterNextRequest, output).toEqual([]);
	// Replies and their tool calls are left out: the walk that looks for eval activity reads them back from the
	// store, whose small cache holds the records read last.
	expect(
		result.heapStringsAfterNextRequest.filter(marker => !/^(ANSWER|ARGS)-/.test(marker)),
		output,
	).toEqual([]);
	// The entries stay as the transcript, their bodies in the store.
	expect(result.preCutEntriesWhole, output).toEqual([]);
	expect(result.transcriptMissing, output).toEqual([]);
}, 180_000);
