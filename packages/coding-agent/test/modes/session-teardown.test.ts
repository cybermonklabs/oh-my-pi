import { describe, expect, it } from "bun:test";
import { postmortem } from "@oh-my-pi/pi-utils";
import { createSessionTeardown } from "../../src/modes/session-teardown";

describe("createSessionTeardown (#4080)", () => {
	it.each([
		{ draft: "unsent text", reason: postmortem.Reason.SIGTERM },
		{ draft: "", reason: undefined },
	])("persists the first draft and shutdown reason exactly once ($reason)", async ({ draft, reason }) => {
		let editorText: string = draft;
		const events: unknown[] = [];
		const release = Promise.withResolvers<void>();
		const teardown = createSessionTeardown({
			getDraftText: () => {
				events.push("snapshot");
				return editorText;
			},
			beginDispose: () => {
				events.push("begin dispose");
			},
			saveDraft: async text => {
				events.push({ save: text });
				await release.promise;
				events.push("saved");
			},
			disposeSession: async reason => {
				events.push({ dispose: reason });
			},
		});

		const first = teardown(reason);
		editorText = "late edit";
		const second = teardown(postmortem.Reason.MANUAL);
		try {
			expect(events).toEqual(["snapshot", "begin dispose", { save: draft }]);
		} finally {
			release.resolve();
		}
		await Promise.all([first, second]);
		await teardown();
		expect(events).toEqual(["snapshot", "begin dispose", { save: draft }, "saved", { dispose: reason }]);
	});

	it("still disposes when saving the draft fails", async () => {
		let disposed = false;
		const teardown = createSessionTeardown({
			getDraftText: () => "draft",
			beginDispose: () => {},
			saveDraft: async () => {
				throw new Error("disk full");
			},
			disposeSession: async () => {
				disposed = true;
			},
		});
		await teardown();
		expect(disposed).toBe(true);
	});

	it("saves the draft and disposes when its synchronous start throws, and rejects with that error", async () => {
		const failure = new Error("a session disposer failed");
		const events: string[] = [];
		const teardown = createSessionTeardown({
			getDraftText: () => "draft",
			beginDispose: () => {
				events.push("begin dispose");
				throw failure;
			},
			saveDraft: async () => {
				events.push("save");
			},
			disposeSession: async () => {
				events.push("dispose");
			},
		});

		await expect(teardown()).rejects.toBe(failure);
		await expect(teardown()).rejects.toBe(failure);

		expect(events).toEqual(["begin dispose", "save", "dispose"]);
	});

	it("rejects with the start's error and then the dispose's when both throw", async () => {
		const beginFailure = new Error("a session disposer failed");
		const disposeFailure = new Error("the transcript did not close");
		const teardown = createSessionTeardown({
			getDraftText: () => "draft",
			beginDispose: () => {
				throw beginFailure;
			},
			saveDraft: async () => {},
			disposeSession: async () => {
				throw disposeFailure;
			},
		});

		const error = await teardown().then(
			() => undefined,
			(reason: unknown) => reason,
		);

		expect(error).toBeInstanceOf(AggregateError);
		const { errors } = error as AggregateError;
		expect(errors).toHaveLength(2);
		expect(errors[0]).toBe(beginFailure);
		expect(errors[1]).toBe(disposeFailure);
	});

	// A project move that holds the session's writers refuses the session's end: the failed teardown ended nothing,
	// so the next call runs it again. A failed teardown that disposed the session (its transcript's close failed) is
	// kept, as before.
	for (const disposed of [false, true]) {
		it(`${disposed ? "keeps" : "runs again"} a failed teardown that left the session ${disposed ? "disposed" : "undisposed"}`, async () => {
			const failure = new Error(disposed ? "the transcript's close failed" : "Writer is frozen for a project move");
			const events: string[] = [];
			const teardown = createSessionTeardown({
				getDraftText: () => "",
				beginDispose: () => {
					events.push("begin dispose");
				},
				saveDraft: async () => {
					events.push("save");
				},
				disposeSession: async () => {
					events.push("dispose");
					throw failure;
				},
				isDisposed: () => disposed,
			});

			await expect(teardown()).rejects.toBe(failure);
			await expect(teardown()).rejects.toBe(failure);

			const once = ["begin dispose", "save", "dispose"];
			expect(events).toEqual(disposed ? once : [...once, ...once]);
		});
	}

	// A start that a project move refused marked nothing. A move that ends while the draft is saved lets the dispose end
	// the session, and the start's refusal refused nothing; a move that still holds the writers refuses the dispose too.
	for (const moveEnds of [true, false]) {
		it(`${moveEnds ? "resolves" : "rejects with both refusals"} when a project move refused its start and ${moveEnds ? "ended while the draft was saved" : "still holds the writers"}`, async () => {
			let held = true;
			let disposed = false;
			const refusal = new Error("Writer is frozen for a project move");
			const end = () => {
				if (held) throw refusal;
				disposed = true;
			};
			const teardown = createSessionTeardown({
				getDraftText: () => "",
				beginDispose: end,
				saveDraft: async () => {
					if (moveEnds) held = false;
				},
				disposeSession: async () => end(),
				isDisposed: () => disposed,
			});

			const error = await teardown().then(
				() => undefined,
				(reason: unknown) => reason,
			);

			expect(disposed).toBe(moveEnds);
			if (moveEnds) {
				expect(error).toBeUndefined();
				return;
			}
			expect(error).toBeInstanceOf(AggregateError);
			expect((error as AggregateError).errors).toEqual([refusal, refusal]);
		});
	}

	it("rejects with a disposer's error at its start when the dispose ends the session", async () => {
		const failure = new Error("a session disposer failed");
		let disposed = false;
		const teardown = createSessionTeardown({
			getDraftText: () => "",
			beginDispose: () => {
				disposed = true;
				throw failure;
			},
			saveDraft: async () => {},
			disposeSession: async () => {},
			isDisposed: () => disposed,
		});

		await expect(teardown()).rejects.toBe(failure);
	});
});
