// A check of the full way resume.test.ts compares each comparison stop's partial resume with: where the newest record
// carries a wrong state that still reads, the two ways must answer apart. Skipped unless OMP_TEST_REPLAY_PROBE=1, as
// CI runs none of the replay.
import { expect, it } from "bun:test";
import * as fs from "node:fs";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SessionManager } from "../../../src/session/session-manager";
import { encodeReducerState } from "../../../src/session/session-reducers";
import {
	deterministic,
	type EveryKindSession,
	foldedCardsReducer,
	generateEveryKindSession,
	recordsWithOffsets,
	registerFoldedCards,
	rewriteCompaction,
} from "../resume-tail-fixture";
import { canonical, compareAnswers, referenceView } from "./compare";
import { PrefixStorage } from "./prefix-storage";

it.skipIf(process.env.OMP_TEST_REPLAY_PROBE !== "1")(
	"the full reference folds every entry, so a wrong state a record carries makes the two ways differ",
	async () => {
		using dir = TempDir.createSync("@omp-replay-reference-");
		registerFoldedCards();
		const undo = deterministic();
		let fixture: EveryKindSession;
		try {
			fixture = await generateEveryKindSession(dir.path());
		} finally {
			undo();
		}
		const { file, newest } = fixture;
		// The cards before the newest cut are 1 and 2: its record says 1, 2 and 99, a state that validates and reads.
		await rewriteCompaction(file, newest, entry => {
			entry.resume!.reducers.states[foldedCardsReducer.id] = encodeReducerState([1, 2, 99]);
		});
		const compactions = (await recordsWithOffsets(file))
			.filter(record => record.entry.type === "compaction")
			.map(record => ({ start: record.offset, bytes: Buffer.byteLength(record.line, "utf8") + 1 }));
		const end = fs.statSync(file).size;
		const read = async (storage: PrefixStorage) => {
			const manager = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
			try {
				return { cards: canonical(manager.readReducer(foldedCardsReducer)), whole: manager.isHistoryLoaded() };
			} finally {
				await manager.close();
				storage.release();
			}
		};
		const partial = await read(new PrefixStorage(file, end));
		const reference = await read(referenceView(file, end, compactions));
		expect(partial).toEqual({ cards: "[1,2,99]", whole: false });
		expect(reference).toEqual({ cards: "[1,2]", whole: true });
		expect(compareAnswers({ cards: partial.cards }, { cards: reference.cards }).readers).toEqual({ cards: "differ" });
	},
	120_000,
);
