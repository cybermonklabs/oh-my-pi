/**
 * After a compaction, the parent's live context keeps nothing for a message before the cut, so none of it
 * grows with the session's age. The probe runs a real session in its own process: turns whose prompt, tool
 * call, tool result, steer, answer and custom note carry large bodies, a real `session.compact()`, then one
 * more request. Before the compaction it takes weak references to the values each holder keeps for those
 * messages (each must still be held then).
 *
 * Right after `session.compact()` returns, before any further request (an idle session after `/compact` may
 * send none for a long time), every one of them must be collected: the Agent's messages, the append-only log
 * (whose entries include the session's own assistant messages, so the probe also reads what it holds), the
 * prompt-cache warmer's armed request, the conversion caches and the date/cwd reminder injector keep nothing
 * for a message before the cut, and no large heap string may still hold the body of a prompt, steer, tool
 * result or note. The mock declares a prompt cache lifetime, so the warmer keeps a run armed with the last
 * request while the session is idle, as it does for a real provider. After the next request the same holds,
 * the session entries before the cut hold their bodies only in the cold store, and the Agent's tokenizer
 * keeps no estimate for them.
 *
 * Two holders key every message by a short string, which the probe looks for among the heap's strings: the
 * session's persisted-message index (`sessionMessagePersistenceKey`) and the date/cwd reminder injector
 * (role and timestamp). Neither may keep a key for a message before the cut at the compaction, nor after the
 * next request, whose persistence builds the index again after a custom entry moved the leaf. The probe looks
 * for the keys of assistant turns and tool results, which tell the two apart: a user turn's key is the same
 * string in both, and the session's journal of the reminders placed (part of the transcript) holds the first
 * turn's. The injector's state for that turn shows in the copy of it the injector sent.
 *
 * The date/cwd reminder rides on a first turn of its own, before the observed turns, whose copy with the
 * reminder the probe observes on its own. The heap check covers the assistant's bodies too: the eval state
 * snapshot tells eval activity before the cut from what a cold entry keeps in memory, so no context rebuild
 * reads them back into the cold store's cache of the records it read last.
 *
 * A request's own copies of those messages are not values the live context keeps: every message reaches an
 * api as a copy built new from its role's provider fields (`toProviderContext`), its content and blocks built
 * new too, and a turn with a tool call as fragments of its own, each made for the one request. They are read
 * apart from the holders above, by identity, because a holder that keeps one after its request may discard the
 * body first, leaving the message itself as all there is to see. So each is followed whether or not it carries
 * a body's marker, and judged by the turn it belongs to: the warm-up turn and its answer carry none. Both copies
 * are followed: the one `stream` hands the provider route, and the one the mock projects from it and reads. They
 * are followed for every request before the compaction, from the warm-up's on, not only for the last: a holder may
 * keep a copy of an earlier request.
 *
 * The mock provider keeps nothing between requests, so the probe does not cover what a real provider keeps.
 * Some keep the wire form of the last request, for the next request on that session to extend or diff
 * against: the Anthropic message-thread anchor (with message threads on), openai-codex `lastRequest`, the
 * openai-responses chain's `lastParams`, the Responses session transport's `#lastRequest`, and a paused GitLab
 * Duo workflow's `startPayload`. Each keeps that request's text until the next request on that session
 * replaces or clears it, or the session closes. A request with per-call context messages goes without a
 * thread, so the Anthropic anchor stays until the next request that has one. Cursor keeps a conversation's
 * serialized turns in a blob store that no request prunes, a compaction included, until the conversation
 * leaves its cache of 128 conversations or its id is rotated.
 * A body copied out of its string as bytes is in no string either: the readings count the heap's buffers of
 * a body's worth of bytes, and the probe keeps one of its own so that a reading showing none says it saw no
 * buffer at all rather than reading as a release.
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
	persistedKeyTargets: number;
	dateCwdKeyTargets: number;
	persistedKeysSeenBefore: number;
	dateCwdKeysSeenBefore: number;
	keysUnseenBefore: string[];
	requestCopiesObserved: number;
	unmarkedRequestCopiesObserved: number;
	sentRequestCopiesObserved: number;
	warmUpRequestCopyObserved: boolean;
	reachableAtCompaction: string[];
	requestCopiesAtCompaction: string[];
	agentMessagesAtCompaction: string[];
	appendOnlyLogAtCompaction: string[];
	heapStringsAtCompaction: string[];
	largeBuffersAtCompaction: string[];
	bufferWitnessAtCompaction: number;
	persistedKeysAtCompaction: string[];
	dateCwdKeysAtCompaction: string[];
	dateCwdInjectionAtCompaction: boolean;
	reachableAfterNextRequest: string[];
	requestCopiesAfterNextRequest: string[];
	dateCwdInjectionAfterNextRequest: boolean;
	heapStringsAfterNextRequest: string[];
	largeBuffersAfterNextRequest: string[];
	bufferWitnessAfterNextRequest: number;
	persistedKeysAfterNextRequest: string[];
	dateCwdKeysAfterNextRequest: string[];
	tokenizerChecked: number;
	tokenizerKeptEstimates: number;
	preCutEntriesWhole: string[];
	transcriptMissing: string[];
	bufferBaseline: string[];
	bufferBaselineOfBodySize: string[];
	bufferOverhead: number;
	byteCopyWitnessAtCompaction: string[];
	byteCopyWitnessAfterNextRequest: string[];
	heldBufferWitnessAtCompaction: string[];
	heldBufferWitnessAfterNextRequest: string[];
	heldBufferWitnessBytes: number;
	bodyBytes: Record<string, number>;
	bufferWitnessBytes: number;
}

const LIST_FIELDS = [
	"preCut",
	"unheldBefore",
	"keysUnseenBefore",
	"reachableAtCompaction",
	"requestCopiesAtCompaction",
	"agentMessagesAtCompaction",
	"appendOnlyLogAtCompaction",
	"heapStringsAtCompaction",
	"largeBuffersAtCompaction",
	"persistedKeysAtCompaction",
	"dateCwdKeysAtCompaction",
	"reachableAfterNextRequest",
	"requestCopiesAfterNextRequest",
	"heapStringsAfterNextRequest",
	"largeBuffersAfterNextRequest",
	"persistedKeysAfterNextRequest",
	"dateCwdKeysAfterNextRequest",
	"preCutEntriesWhole",
	"transcriptMissing",
	"bufferBaseline",
	"bufferBaselineOfBodySize",
	"byteCopyWitnessAtCompaction",
	"byteCopyWitnessAfterNextRequest",
	"heldBufferWitnessAtCompaction",
	"heldBufferWitnessAfterNextRequest",
];

function isProbeResult(value: unknown): value is ProbeResult {
	if (typeof value !== "object" || value === null) return false;
	const fields: Record<string, unknown> = { ...value };
	return (
		LIST_FIELDS.every(key => Array.isArray(fields[key])) &&
		typeof fields.observed === "object" &&
		typeof fields.persistedKeyTargets === "number" &&
		typeof fields.dateCwdKeyTargets === "number" &&
		typeof fields.persistedKeysSeenBefore === "number" &&
		typeof fields.dateCwdKeysSeenBefore === "number" &&
		typeof fields.dateCwdInjectionAfterNextRequest === "boolean" &&
		typeof fields.dateCwdInjectionAtCompaction === "boolean" &&
		typeof fields.tokenizerChecked === "number" &&
		typeof fields.tokenizerKeptEstimates === "number" &&
		typeof fields.requestCopiesObserved === "number" &&
		typeof fields.unmarkedRequestCopiesObserved === "number" &&
		typeof fields.sentRequestCopiesObserved === "number" &&
		typeof fields.warmUpRequestCopyObserved === "boolean" &&
		typeof fields.bufferWitnessAtCompaction === "number" &&
		typeof fields.bufferWitnessAfterNextRequest === "number" &&
		typeof fields.bufferWitnessBytes === "number" &&
		typeof fields.heldBufferWitnessBytes === "number" &&
		typeof fields.bufferOverhead === "number" &&
		typeof fields.bodyBytes === "object"
	);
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
 * The probe's one run, which every case reads: its reading after the next request follows the one at the
 * compaction in the same session. No reading says anything unless the cut moved past every observed turn,
 * each holder kept values for those turns before it did, the probe was given copies of messages before the
 * cut to follow by identity, each buffer reading showed the probe's own buffer, and the heap snapshot showed
 * all but a couple of each holder's keys: a key it cannot show is one this precondition does not read as
 * unheld. The readings after the cut still look for every key, and what they find is held.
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
			"append-only log entry",
		]) {
			expect(result.observed[holder] ?? 0, `${holder}: ${output}`).toBeGreaterThan(0);
		}
		// No message of the last request is a value a holder of the session keeps: the provider boundary builds
		// each one new (`toProviderContext`), so the request's messages are all its own copies, which the
		// readings follow by identity (`requestCopiesObserved` below): the route's (`sent`) and the mock's. They
		// follow a copy with no marker as one with a marker: the warm-up turn's, whose user message and answer
		// carry no body.
		expect(result.observed["last request message"] ?? 0, output).toBe(0);
		expect(result.unheldBefore, output).toEqual([]);
		expect(result.persistedKeyTargets, output).toBeGreaterThan(0);
		expect(result.dateCwdKeyTargets, output).toBeGreaterThan(0);
		// Each holder's keys must be ones the snapshot can show, which is what the readings read: it shows a
		// live string's text only while no other live string of its length hashes to the same 24 bits, and
		// then only the first of the two it writes (the probe's comment on `seenOf`), so a key it misses is
		// one the precondition cannot read as unheld. It misses about one key in 11,500, so a holder's dozen
		// loses exactly two in about 5e-7 of runs, and either holder loses three or more in about 3e-10:
		// more than two means the holder keys its turns under other strings, or keys none, which is a
		// change in the product.
		const unseenAllowed = 2;
		const persistedUnseen = result.persistedKeyTargets - result.persistedKeysSeenBefore;
		const dateCwdUnseen = result.dateCwdKeyTargets - result.dateCwdKeysSeenBefore;
		expect(result.persistedKeysSeenBefore, output).toBeGreaterThan(0);
		expect(result.dateCwdKeysSeenBefore, output).toBeGreaterThan(0);
		expect(persistedUnseen, output).toBeLessThanOrEqual(unseenAllowed);
		expect(dateCwdUnseen, output).toBeLessThanOrEqual(unseenAllowed);
		// A reading over no copy, or one whose snapshot shows no buffer, is blind rather than clean: the
		// copies of the request are what a holder of a message without its body keeps, and a body copied out
		// of its string as bytes is in no string. The probe holds one buffer of a body's size to the end, and
		// each buffer reading names what the session holds beyond the buffers it had before any body was sent,
		// and every buffer the size of a body before the cut whatever it held then.
		expect(result.requestCopiesObserved, output).toBeGreaterThan(0);
		expect(result.unmarkedRequestCopiesObserved, output).toBeGreaterThan(0);
		expect(result.sentRequestCopiesObserved, output).toBeGreaterThan(0);
		expect(result.warmUpRequestCopyObserved, output).toBe(true);
		expect(result.bufferWitnessBytes, output).toBeGreaterThan(0);
		expect(result.bufferWitnessAtCompaction, output).toBeGreaterThanOrEqual(result.bufferWitnessBytes);
		expect(result.bufferWitnessAfterNextRequest, output).toBeGreaterThanOrEqual(result.bufferWitnessBytes);
		// Each body is its own length, which is how a buffer of its bytes is read as that body's: the reading
		// counts that length plus what the snapshot counts for a buffer beyond its bytes, which the probe reads
		// from its own buffer. A buffer of a body's length is named in the readings whatever the heap held before
		// any body was sent, so one there that a copy took the place of still reads as that copy.
		const bodyLengths = Object.values(result.bodyBytes);
		expect(bodyLengths.length, output).toBeGreaterThan(0);
		expect(new Set(bodyLengths).size, output).toBe(bodyLengths.length);
		expect(result.bufferOverhead, output).toBeGreaterThanOrEqual(0);
		expect(result.bufferOverhead, output).toBeLessThanOrEqual(256);
		// A copy of part of a body has no body's length, and its size can be one the session always holds: the
		// reading names a copy by what it holds, so the probe keeps one copy of the first prompt's first bytes
		// to the end and every reading must name it. A reading that does not name it read no copy at all. Its
		// size is in the baseline, so a reading that names it cannot be naming it by the baseline or a length.
		const witness = `Uint8Array ${65_536 + result.bufferOverhead} PROMPT-0`;
		expect(result.bufferBaseline, output).toContain(`Uint8Array ${65_536 + result.bufferOverhead}`);
		expect(result.byteCopyWitnessAtCompaction, output).toEqual([witness]);
		expect(result.byteCopyWitnessAfterNextRequest, output).toEqual([witness]);
		// What made a view says nothing about the bytes behind it: a view of a kind no maker of a copy
		// returns holds a body as well as one of a kind they all return. Every reading reads the bytes of
		// the buffers themselves, and the probe writes the first prompt into one of its own through such a
		// view and holds it to the end. A reading that does not name it read no buffer's bytes at all.
		const heldBuffer = `ArrayBuffer ${result.heldBufferWitnessBytes} PROMPT-0`;
		expect(result.heldBufferWitnessBytes, output).toBeGreaterThan(0);
		expect(result.heldBufferWitnessAtCompaction, output).toEqual([heldBuffer]);
		expect(result.heldBufferWitnessAfterNextRequest, output).toEqual([heldBuffer]);
		return run;
	})();
	return probed;
}

// If this regresses, a session left idle after `/compact` (or after a compaction that ended a run) keeps the
// prompts, tool calls and results, steers and notes the compaction summarized in memory until its next request,
// which may not come for a long time: through the append-only log, the cache warmer's armed request, the
// Agent's messages, a conversion cache or the date/cwd reminder injector; and the persisted-message index and
// the injector keep a key for each of them. A holder of one of those messages keeps it whether or not it still
// carries its body, and a copy of a body as bytes is in no string, so both are read on their own.
it("keeps nothing of the messages before a compaction's cut at the compaction, before any further request", async () => {
	const { output, result } = await probeOnce();

	expect(result.reachableAtCompaction, output).toEqual([]);
	expect(result.requestCopiesAtCompaction, output).toEqual([]);
	expect(result.dateCwdInjectionAtCompaction, output).toBe(false);
	expect(result.agentMessagesAtCompaction, output).toEqual([]);
	expect(result.appendOnlyLogAtCompaction, output).toEqual([]);
	expect(result.heapStringsAtCompaction, output).toEqual([]);
	expect(result.largeBuffersAtCompaction, output).toEqual([]);
	expect(result.persistedKeysAtCompaction, output).toEqual([]);
	expect(result.dateCwdKeysAtCompaction, output).toEqual([]);
}, 180_000);

// If this regresses, a long session's memory grows with every compaction and is never given back: the
// prompts, tool calls and results, steers and notes the compaction summarized stay in memory through a cache,
// the request mirror, a queue's side table or the tokenizer, although their entries moved them to the store.
it("keeps nothing of the messages before a compaction's cut once the next request ran", async () => {
	const { output, result } = await probeOnce();

	expect(result.reachableAfterNextRequest, output).toEqual([]);
	expect(result.requestCopiesAfterNextRequest, output).toEqual([]);
	expect(result.heapStringsAfterNextRequest, output).toEqual([]);
	expect(result.largeBuffersAfterNextRequest, output).toEqual([]);
	expect(result.dateCwdKeysAfterNextRequest, output).toEqual([]);
	expect(result.tokenizerChecked, output).toBeGreaterThan(0);
	expect(result.tokenizerKeptEstimates, output).toBe(0);
	// The entries stay as the transcript, their bodies in the store.
	expect(result.preCutEntriesWhole, output).toEqual([]);
	expect(result.transcriptMissing, output).toEqual([]);
}, 180_000);

// If this regresses, every lookup after a compaction (each persisted message, a new custom entry or label moving
// the leaf first) builds the persisted-message index from the whole branch again, so a long session keeps a key
// for every message its compactions summarized; or the date/cwd reminder injector keeps the turns a compaction cut
// for as long as the session runs, its copy of them sent with their reminders and a key for each.
it("builds the persisted-message index again from the cut on after a compaction", async () => {
	const { output, result } = await probeOnce();

	expect(result.persistedKeysAfterNextRequest, output).toEqual([]);
	// The injector's state after the rebuild: no key of a cut turn (also read once the next request ran), and not
	// the copy of the cut first turn it sent.
	expect(result.dateCwdKeysAfterNextRequest, output).toEqual([]);
	expect(result.dateCwdInjectionAfterNextRequest, output).toBe(false);
}, 180_000);
