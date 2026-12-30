/**
 * An abort during the foreign take-in after the branch summary wins (design 6, section 13): navigation awaits
 * `sessionManager.takeInForeignWrites()` after the summary, then refuses with "Retry navigation" when that take-in
 * changed the entries the summary was built from. An abort (`abortBranchSummary`: Esc in /tree) that lands in that
 * await cancels the navigation as an abort, `{ cancelled: true, aborted: true }`, and commits nothing, also when the
 * take-in changed the revision: the user stopped the navigation.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { assistantMsg, createTestSession, type TestSessionContext, userMsg } from "./utilities";

describe("a branch summary abort in the foreign take-in after the summary", () => {
	let ctx: TestSessionContext | undefined;

	afterEach(async () => {
		vi.restoreAllMocks();
		await ctx?.cleanup();
		ctx = undefined;
	});

	async function navigate(options: { abortInTakeIn: boolean; changeRevisionInTakeIn: boolean }) {
		let hookDone = false;
		ctx = await createTestSession({
			inMemory: true,
			extensionRunner: {
				hasHandlers: (type: string) => type === "session_before_tree",
				emit: async (event: { type: string }) => {
					if (event.type !== "session_before_tree") return undefined;
					hookDone = true;
					return { summary: { summary: "hook summary" } };
				},
			} as unknown as ExtensionRunner,
		});
		const { session, sessionManager } = ctx;
		const manager = sessionManager as unknown as {
			takeInForeignWrites?: () => Promise<boolean>;
			getContentRevision?: () => number;
		};
		expect(typeof manager.takeInForeignWrites, "UNKNOWN: this tree has no foreign take-in").toBe("function");
		expect(typeof manager.getContentRevision, "UNKNOWN: this tree has no content revision").toBe("function");
		const takeIn = manager.takeInForeignWrites!.bind(sessionManager);
		const revision = manager.getContentRevision!.bind(sessionManager);
		// A foreign write taken in after the summary moves the revision the summary was built from.
		let revisionMoved = false;
		vi.spyOn(manager as { getContentRevision: () => number }, "getContentRevision").mockImplementation(() =>
			revisionMoved ? revision() + 1 : revision(),
		);
		let takeInsAfterHook = 0;
		vi.spyOn(manager as { takeInForeignWrites: () => Promise<boolean> }, "takeInForeignWrites").mockImplementation(
			async () => {
				if (!hookDone) return takeIn();
				takeInsAfterHook++;
				const taken = await takeIn();
				if (options.changeRevisionInTakeIn) revisionMoved = true;
				if (options.abortInTakeIn) session.abortBranchSummary();
				return taken;
			},
		);
		const target = sessionManager.appendMessage(userMsg("first"));
		sessionManager.appendMessage(assistantMsg("first reply"));
		sessionManager.appendMessage(userMsg("second"));
		const summaryWrites = vi.spyOn(sessionManager, "branchWithSummary");
		const before = { entries: sessionManager.getEntries().length, leaf: sessionManager.getLeafId() };
		const result = await session
			.navigateTree(target, { summarize: true })
			.catch((e: unknown) => `threw: ${e instanceof Error ? e.message : String(e)}`);
		return {
			result,
			takeInsAfterHook,
			summaryWrites: summaryWrites.mock.calls.length,
			after: { entries: sessionManager.getEntries().length, leaf: sessionManager.getLeafId() },
			before,
		};
	}

	it("control: a take-in that changes nothing navigates and writes the summary", async () => {
		const row = await navigate({ abortInTakeIn: false, changeRevisionInTakeIn: false });
		expect(row.takeInsAfterHook).toBe(1);
		expect(row.summaryWrites).toBe(1);
		expect(row.result).toMatchObject({ cancelled: false });
	});

	it("control: a changed revision in the take-in without an abort shows the retry error", async () => {
		const row = await navigate({ abortInTakeIn: false, changeRevisionInTakeIn: true });
		expect(row.takeInsAfterHook).toBe(1);
		expect(row.result).toBe("threw: Session entries changed while generating the branch summary. Retry navigation.");
		expect(row.summaryWrites).toBe(0);
	});

	it("cancels as an abort when the abort lands in the take-in", async () => {
		const row = await navigate({ abortInTakeIn: true, changeRevisionInTakeIn: false });
		expect(row.takeInsAfterHook).toBe(1);
		expect(row.summaryWrites).toBe(0);
		expect(row.after).toEqual(row.before);
		expect(row.result).toEqual({ cancelled: true, aborted: true });
	});

	it("cancels as an abort, without the retry error, when the abort and a changed revision land in the take-in", async () => {
		const row = await navigate({ abortInTakeIn: true, changeRevisionInTakeIn: true });
		expect(row.takeInsAfterHook).toBe(1);
		expect(row.summaryWrites).toBe(0);
		expect(row.after).toEqual(row.before);
		expect(row.result).toEqual({ cancelled: true, aborted: true });
	});
});
