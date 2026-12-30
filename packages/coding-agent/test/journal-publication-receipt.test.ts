import { expect, it } from "bun:test";
import {
	bindJournalSnapshot,
	type JournalSnapshot,
	JournalWrite,
	JournalWriteRefusedError,
	startJournalWrite,
} from "@oh-my-pi/pi-coding-agent/session/journal-publication";

const file = "/journal.jsonl";
const expected: JournalSnapshot = { identity: "live", revision: "first", bytes: Buffer.from('{"type":"session"}\n') };
const row = '{"type":"compaction","id":"handoff"}\n';
const published: JournalSnapshot = {
	identity: expected.identity,
	revision: "second",
	bytes: Buffer.concat([expected.bytes, Buffer.from(row)]),
	mutation: "original-attempt",
};
const storage = {};
bindJournalSnapshot(storage, file, expected);

for (const publication of ["original-attempt", "foreign-attempt", undefined]) {
	it(`attributes identical journal bytes only to their own mutation (${publication})`, async () => {
		const submitted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const write = new JournalWrite();
		const receipt = startJournalWrite(
			storage,
			file,
			expected,
			[row],
			{ entryId: "handoff", signal: new AbortController().signal, beforeSubmit() {}, receipt: write },
			async () => ({ ...published, mutation: publication }),
			async submit => {
				submit(undefined, { kind: "journal", value: "original-attempt" });
				submitted.resolve();
				await release.promise;
				throw new Error("acknowledgement lost");
			},
		);
		try {
			await submitted.promise;
			expect(receipt.attempt.mutation).toEqual({ kind: "journal", value: "original-attempt" });
			const outcome = publication === "original-attempt" ? "committed" : "unresolved";
			expect((await write.check!()).kind).toBe(outcome);
			expect(write.view().kind).toBe("unresolved");
			expect((await receipt.reconcile()).kind).toBe(outcome);
			expect(write.view().kind).toBe(outcome);
		} finally {
			release.resolve();
			await receipt.result;
		}
	});
}

for (const first of ["refused", "committed"] as const) {
	it(`keeps an attributed receipt ${first} when the other result arrives later`, async () => {
		const submitted = Promise.withResolvers<void>();
		const releaseWrite = Promise.withResolvers<void>();
		const reading = Promise.withResolvers<void>();
		const releaseRead = Promise.withResolvers<void>();
		const receipt = startJournalWrite(
			storage,
			file,
			expected,
			[row],
			{ entryId: "handoff", signal: new AbortController().signal, beforeSubmit() {} },
			async () => {
				reading.resolve();
				await releaseRead.promise;
				return published;
			},
			async submit => {
				submit(undefined, { kind: "journal", value: "original-attempt" });
				submitted.resolve();
				await releaseWrite.promise;
				throw new JournalWriteRefusedError("write refused");
			},
		);
		await submitted.promise;
		const checked = receipt.reconcile();
		await reading.promise;
		try {
			if (first === "refused") {
				releaseWrite.resolve();
				expect((await receipt.result).kind).toBe(first);
				releaseRead.resolve();
				expect((await checked).kind).toBe(first);
			} else {
				releaseRead.resolve();
				expect((await checked).kind).toBe(first);
				releaseWrite.resolve();
				expect((await receipt.result).kind).toBe(first);
			}
			expect(receipt.view().kind).toBe(first);
		} finally {
			releaseRead.resolve();
			releaseWrite.resolve();
			await Promise.all([receipt.result, checked]);
		}
	});
}
