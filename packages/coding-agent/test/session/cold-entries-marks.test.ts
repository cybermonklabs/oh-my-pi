import { describe, expect, it } from "bun:test";
import { SYSTEM_PROMPT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/append-only-system-prompt";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { convertToColdEntry, copyColdEntry, hydrateColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import { ColdEntryStore } from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";
import {
	approvedPlanFileOf,
	coldApprovedPlanFileMark,
	coldEvalCallMark,
	coldJournaledPrompt,
	coldLiveVoiceScopeMark,
	coldRolloverRequestMark,
	coldStoredPromptSummaryMark,
	isEvalActivityEntry,
} from "@oh-my-pi/pi-coding-agent/session/cold-message";
import { LIVE_DELEGATION_MESSAGE_TYPE, LIVE_ENDED_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import type {
	CustomEntry,
	CustomMessageEntry,
	ModeChangeEntry,
	SessionEntry,
	SessionMessageEntry,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	journaledPromptDigestOf,
	storedPromptOfEntry,
	storedPromptSummaryOf,
} from "@oh-my-pi/pi-coding-agent/session/stored-system-prompt";
import { TempDir } from "@oh-my-pi/pi-utils";

const BODY = "x".repeat(4096);
const TIMESTAMP = "2026-01-01T00:00:00.000Z";

/** Tree fields for a standalone record, as a transcript reader supplies them. */
function fields(id: string) {
	return { id, parentId: null, timestamp: TIMESTAMP };
}

describe("cold-entry marks across copying and hydration", () => {
	// A persisted copy and a fork copy cold entries over the same record. Losing a voice-scope mark would make each
	// context rebuild read older message bodies, even if the other cold marks survived the copy.
	it("copies open, closed and unchanged voice scopes without reading bodies, and clears them on hydration", () => {
		using dir = TempDir.createSync("@omp-cold-voice-marks-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			for (const [customType, expected] of [
				[LIVE_DELEGATION_MESSAGE_TYPE, "open"],
				[LIVE_ENDED_MESSAGE_TYPE, "closed"],
				["fixture-note", "none"],
			] as const) {
				const entry: CustomMessageEntry = {
					...fields(customType),
					type: "custom_message",
					customType,
					content: BODY,
					display: false,
					attribution: "agent",
				};
				expect(convertToColdEntry(entry, () => store, { imagesExternalized: true })).toBe(true);
				const before = store.materializations;
				const copy = copyColdEntry(entry);
				expect(coldLiveVoiceScopeMark(entry)).toBe(expected);
				expect(coldLiveVoiceScopeMark(copy)).toBe(expected);
				expect(store.materializations).toBe(before);
				expect(hydrateColdEntry(copy)).toBe(true);
				expect(coldLiveVoiceScopeMark(copy)).toBeUndefined();
				// Hydrating a copy must not clear the source's mark over the shared record.
				expect(coldLiveVoiceScopeMark(entry)).toBe(expected);
			}
		} finally {
			store.close();
		}
	});

	// These three readers decide which request a rollover recovers, which plan a resume restores, and whether a
	// resumed process reports lost eval state. They must answer from a copied cold entry, then use edits after it is
	// made whole rather than a stale mark.
	it("keeps rollover, plan and eval answers cold on copies and uses the edited body after hydration", () => {
		using dir = TempDir.createSync("@omp-cold-reader-marks-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const request: CustomMessageEntry = {
				...fields("request"),
				type: "custom_message",
				customType: "irc:incoming",
				content: BODY,
				display: false,
				details: { fromParent: true, text: BODY },
			};
			const plan: ModeChangeEntry = {
				...fields("plan"),
				type: "mode_change",
				mode: "plan",
				data: { approvedPlanFilePath: "approved.md", objective: BODY },
			};
			const call: SessionMessageEntry = {
				...fields("eval"),
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "eval-1", name: "eval", arguments: { code: BODY } }],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					stopReason: "toolUse",
					timestamp: 1,
					usage: {
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				},
			};
			const entries: SessionEntry[] = [request, plan, call];
			for (const entry of entries) {
				expect(convertToColdEntry(entry, () => store, { imagesExternalized: true })).toBe(true);
			}
			const before = store.materializations;
			const copiedRequest = copyColdEntry(request);
			const copiedPlan = copyColdEntry(plan);
			const copiedCall = copyColdEntry(call);
			if (copiedPlan.type !== "mode_change" || copiedCall.type !== "message") throw new Error("Wrong copied entry");
			expect(coldRolloverRequestMark(copiedRequest)).toBe(true);
			expect(approvedPlanFileOf(copiedPlan)).toBe("approved.md");
			expect(isEvalActivityEntry(copiedCall)).toBe(true);
			expect(store.materializations).toBe(before);
			for (const entry of [copiedRequest, copiedPlan, copiedCall]) expect(hydrateColdEntry(entry)).toBe(true);
			expect(coldRolloverRequestMark(copiedRequest)).toBeUndefined();
			expect(coldApprovedPlanFileMark(copiedPlan)).toBeUndefined();
			expect(coldEvalCallMark(copiedCall)).toBeUndefined();
			copiedPlan.data = { approvedPlanFilePath: "updated.md" };
			if (copiedCall.message.role !== "assistant") throw new Error("Expected assistant turn");
			copiedCall.message.content = [{ type: "text", text: "No eval call" }];
			expect(approvedPlanFileOf(copiedPlan)).toBe("updated.md");
			expect(isEvalActivityEntry(copiedCall)).toBe(false);
		} finally {
			store.close();
		}
	});

	// Same prompt bytes may have been sent with any of the four exact request-switch pairs. A digest-only
	// existence shortcut would hide a changed pair; a full-record lookup would pull cold prompt blocks into memory.
	it("keeps current and provable legacy request switches in cold summaries, independently of the digest", () => {
		using dir = TempDir.createSync("@omp-cold-prompt-marks-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			for (const pruneToolDescriptions of [false, true]) {
				for (const intentTracing of [false, true]) {
					for (const legacy of [false, true]) {
						const switches = { pruneToolDescriptions, intentTracing };
						const entry: CustomEntry = {
							...fields(`prompt-${pruneToolDescriptions}-${intentTracing}-${legacy}`),
							type: "custom",
							customType: SYSTEM_PROMPT_CUSTOM_TYPE,
							data: {
								digest: "same-prompt",
								blocks: [BODY],
								toolNames: ["eval"],
								skills: [],
								operatorDigest: "operator",
								...(legacy
									? {
											xdevNames: ["lookup"],
											settingsRead: [
												{ id: "inlineToolDescriptors", value: pruneToolDescriptions ? "on" : "off" },
												{ id: "tools.intentTracing", value: intentTracing },
											],
										}
									: { toolCommandNames: ["lookup"], requestSwitches: switches }),
							},
						};
						expect(convertToColdEntry(entry, () => store, { imagesExternalized: true })).toBe(true);
						const before = store.materializations;
						const copy = copyColdEntry(entry);
						expect(storedPromptSummaryOf(copy)).toEqual({ digest: "same-prompt", requestSwitches: switches });
						expect(store.materializations).toBe(before);
						// A full read still supplies the command inventory used by resume notices, historical spelling included.
						expect(storedPromptOfEntry(copy)?.toolCommandNames).toEqual(["lookup"]);
						expect(hydrateColdEntry(copy)).toBe(true);
						expect(coldStoredPromptSummaryMark(copy)).toBeUndefined();
						if (copy.type !== "custom") throw new Error("Expected prompt record");
						copy.data = { modelKey: "append-only", digest: "same-prompt", blocks: [BODY] };
						expect(storedPromptSummaryOf(copy)).toBeUndefined();
					}
				}
			}
		} finally {
			store.close();
		}
	});

	it("recognizes a cold journal-only prompt without reading it or treating it as a replay record", () => {
		using dir = TempDir.createSync("@omp-cold-journal-prompt-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const entry: CustomEntry = {
				...fields("journal-prompt"),
				type: "custom",
				customType: SYSTEM_PROMPT_CUSTOM_TYPE,
				data: { digest: "d1", blocks: [BODY], journalOnly: true },
			};
			expect(convertToColdEntry(entry, () => store, { imagesExternalized: true })).toBe(true);
			const before = store.materializations;
			const copy = copyColdEntry(entry);
			expect(journaledPromptDigestOf(copy)).toBe("d1");
			expect(coldJournaledPrompt(copy)?.journalOnly).toBe(true);
			expect(storedPromptSummaryOf(copy)).toBeUndefined();
			expect(store.materializations).toBe(before);
		} finally {
			store.close();
		}
	});
});
