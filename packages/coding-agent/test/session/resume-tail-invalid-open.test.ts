import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { branchFactsReducer, sessionFactsReducer } from "@oh-my-pi/pi-coding-agent/session/open-facts";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { registerSessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TOOL_RESULT_PRUNE_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/tool-result-prunes";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	deterministic,
	FIXED_NOW,
	FOLDED_CARD_TYPE,
	foldedCardsReducer,
	FullReadStorage,
	generateEveryKindSession,
	openAgentSession,
	registerFoldedCards,
	REOPEN_IDS,
	rewriteCompaction,
	withoutResumeRecords,
} from "./resume-tail-fixture";
import { countSuffixReads, readFromCutInThisCase } from "../helpers/read-from-cut";

// Cases here that open a session from its newest compaction's cut, the open INFRA-9191 turned off in production, turn
// it on for themselves (`using _cut = readFromCutInThisCase();`). A case without that line runs as production does.

const CASES = [
	"pre-cut patch",
	"pre-cut prune",
	"backward clock",
	"changed carry rule",
	"changed reducer",
	"invalid other state",
	"store mask",
] as const;

describe("invalidated resume state through the real SDK", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		setSystemTime();
		registerFoldedCards();
	});

	for (const reason of CASES) {
		const name =
			reason === "store mask"
				? "keeps masked history partial with the full open's readers and first request"
				: `loads complete history before answering readers and the first request after ${reason}`;
		it(
			name,
			async () => {
				// The subject is the read from the cut and what each invalidation makes it do: the masked store keeps
				// the session partial, and after every other invalidation the bounded read declines (a pre-cut patch
				// or prune the record no longer describes) or its record is refused at admission, so complete history
				// is loaded before the readers and the first request answer (INFRA-9191 review). Each case compares
				// that open with a full open of the file without records.
				using _cut = readFromCutInThisCase();
				using suffix = countSuffixReads();
				using dir = TempDir.createSync("@omp-resume-invalid-");
				registerFoldedCards();
				const undo = deterministic();
				const fixture = await generateEveryKindSession(dir.path());
				let changedId = fixture.olderRequest;
				if (reason === "pre-cut patch" || reason === "pre-cut prune") {
					const writer = await SessionManager.open(fixture.file, dir.path(), new FullReadStorage(), {
						suppressBreadcrumb: true,
					});
					try {
						if (reason === "pre-cut patch") {
							await writer.patchEntries([
								{ entryId: changedId, message: { content: "the patched earlier request" } },
							]);
						} else {
							const result = writer
								.getEntries()
								.find(entry => entry.type === "message" && entry.message.role === "toolResult");
							if (!result) throw new Error("The fixture must have an earlier tool result to prune");
							changedId = result.id;
							writer.appendCustomEntry(TOOL_RESULT_PRUNE_CUSTOM_TYPE, {
								results: [{ entryId: changedId, notice: "the earlier result was pruned", prunedAt: FIXED_NOW }],
							});
						}
					} finally {
						await writer.close();
					}
				}
				if (reason === "invalid other state") {
					await rewriteCompaction(fixture.file, fixture.newest, compaction => {
						if (!compaction.resume) throw new Error("The fixture must have a resume record");
						Object.assign(compaction.resume.reducers.states, {
							[branchFactsReducer.id]: "not a compressed state",
						});
					});
				}
				undo();
				if (reason === "changed carry rule") registerCarryRule(FOLDED_CARD_TYPE, "all");
				if (reason === "changed reducer")
					registerSessionReducer({ ...foldedCardsReducer, version: foldedCardsReducer.version + 1 });
				const bytes = await Bun.file(fixture.file).bytes();
				const answers: string[] = [];
				const requests: string[] = [];
				const suffixReads: number[] = [];
				for (const storage of [new FileSessionStorage(), new FullReadStorage()]) {
					await Bun.write(fixture.file, storage instanceof FullReadStorage ? withoutResumeRecords(bytes) : bytes);
					const reset = deterministic(REOPEN_IDS);
					if (reason === "backward clock") setSystemTime(new Date(FIXED_NOW - 1000));
					const settings = Settings.isolated({
						"compaction.enabled": false,
						"retry.enabled": false,
						"secrets.maskSessionStore": reason === "store mask",
					});
					const before = suffix.count;
					const opened = await openAgentSession(fixture.file, dir.path(), storage, { settings });
					suffixReads.push(suffix.count - before);
					try {
						// How the open itself read, apart from any history admitted after it: a pre-cut patch or prune
						// makes the bounded read decline, so that open reads the session whole; after every other
						// invalidation the open reads from the cut and its record is refused at admission (or, with the
						// store mask, kept). The reference storage cannot read from an offset.
						expect(opened.path).toBe(
							storage instanceof FullReadStorage || reason === "pre-cut patch" || reason === "pre-cut prune"
								? "full"
								: "partial",
						);
						expect(opened.manager.isHistoryLoaded()).toBe(
							reason !== "store mask" || storage instanceof FullReadStorage,
						);
						const errors: unknown[] = [];
						await initializeExtensions(opened.session, {
							reportSendError: (_action, error) => errors.push(error),
							reportRuntimeError: error => errors.push(error),
						});
						expect(errors).toEqual([]);
						const changed = reason === "store mask" ? undefined : opened.manager.getEntry(changedId);
						if (reason === "pre-cut patch") {
							expect(
								changed?.type === "message" && changed.message.role === "user" && changed.message.content,
							).toBe("the patched earlier request");
						}
						if (reason === "pre-cut prune") {
							expect(JSON.stringify(changed)).toContain("the earlier result was pruned");
						}
						answers.push(
							JSON.stringify({
								context: opened.manager.buildSessionContext({ model: opened.session.model }),
								facts: opened.manager.readReducer(sessionFactsReducer),
								usage: opened.manager.getUsageStatistics(),
							}),
						);
						await opened.session.prompt("the first request after invalidation");
						expect(opened.requests).toHaveLength(1);
						if (reason === "store mask") {
							expect(opened.manager.isHistoryLoaded()).toBe(storage instanceof FullReadStorage);
						}
						requests.push(JSON.stringify(opened.requests[0]));
					} finally {
						await opened.close();
						reset();
					}
				}
				expect(answers[0]).toBe(answers[1]);
				expect(requests[0]).toBe(requests[1]);
				// The arm that may read from the cut read windows back from the end, whether it then stayed bounded or
				// read the session whole; the reference arm, whose storage cannot read from an offset, read none.
				expect(suffixReads[0]).toBeGreaterThan(0);
				expect(suffixReads[1]).toBe(0);
			},
			120_000,
		);
	}
});
