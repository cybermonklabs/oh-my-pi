import { describe, expect, it } from "bun:test";
import {
	type AreaContext,
	classifyArea,
	RowOwnerTally,
	StatementTally,
} from "../scripts/session-store-harness/classify";

const sessionsRoot = "/fixture/sessions";
const roleDir = `${sessionsRoot}/--srv-work-role--`;
const otherDir = `${sessionsRoot}/--srv-work-other--`;
const opened = `${otherDir}/2026-12-01T10-00-00-000Z_01930000-0000-7000-8000-000000000001.jsonl`;
const stem = opened.slice(0, -".jsonl".length);
const sibling = `${otherDir}/2026-12-01T11-00-00-000Z_01930000-0000-7000-8000-000000000002.jsonl`;

const context = (idNamed: string[] = []): AreaContext => ({ roleDir, openedFile: opened, idNamed: new Set(idNamed) });

describe("session store harness: areas of a read", () => {
	it("puts the opened session's subdirectory, nested subagents included, in openedSubdir", () => {
		expect(classifyArea(`${stem}/Explorer.jsonl`, context())).toBe("openedSubdir");
		expect(classifyArea(`${stem}/Explorer/Reviewer.jsonl`, context())).toBe("openedSubdir");
		expect(classifyArea(`${stem}/advisor/Advisor.jsonl`, context())).toBe("openedSubdir");
	});

	it("keeps a sibling session and files named like the stem but not under it in other", () => {
		expect(classifyArea(sibling, context())).toBe("other");
		expect(classifyArea(`${sibling.slice(0, -".jsonl".length)}/Explorer.jsonl`, context())).toBe("other");
		expect(classifyArea(`${stem}.bak`, context())).toBe("other");
		expect(classifyArea(`${stem}-x/Explorer.jsonl`, context())).toBe("other");
		expect(classifyArea(`${stem}x.jsonl`, context())).toBe("other");
	});

	it("reads the opened file itself as id-named only when the id table returned it", () => {
		expect(classifyArea(opened, context())).toBe("other");
		expect(classifyArea(opened, context([opened]))).toBe("idNamed");
	});

	it("counts the role's tree first, and a read with no path as unattributed", () => {
		expect(classifyArea(`${roleDir}/current.jsonl`, context())).toBe("roleTree");
		const roleOpened = `${roleDir}/2026-12-01T12-00-00-000Z_01930000-0000-7000-8000-000000000003.jsonl`;
		const inRole: AreaContext = { roleDir, openedFile: roleOpened, idNamed: new Set() };
		expect(classifyArea(`${roleOpened.slice(0, -".jsonl".length)}/Explorer.jsonl`, inRole)).toBe("roleTree");
		expect(classifyArea(undefined, context())).toBe("unattributed");
		expect(classifyArea(null, context())).toBe("unattributed");
	});

	it("has no opened subdirectory before the opened session is known", () => {
		expect(classifyArea(`${stem}/Explorer.jsonl`, { roleDir, idNamed: new Set() })).toBe("other");
	});
});

describe("session store harness: rows and part reads by area and phase", () => {
	const rangeRead = `SELECT path, byte_len FROM "public".omp_session_files WHERE path COLLATE "C" >= $1 AND path COLLATE "C" < $2`;
	const idRead = `SELECT path FROM "public".omp_session_files_ids WHERE session_id = $1`;
	const pageWhole =
		"start_offset >= CAST($1 AS bigint) AND start_offset + octet_length(content) <= CAST($2 AS bigint)";
	const chunkRead =
		`SELECT start_offset, octet_length(content) AS len, CASE WHEN ${pageWhole} THEN content END AS content, ` +
		`CASE WHEN ${pageWhole} THEN NULL ELSE substr(convert_to(content, 'UTF8'), ` +
		`CAST(greatest(CAST($1 AS bigint), start_offset) - start_offset + 1 AS integer), ` +
		`CAST(CAST($2 AS bigint) - greatest(CAST($1 AS bigint), start_offset) AS integer)) END AS bytes ` +
		`FROM "public".omp_session_files_parts WHERE path = $3 AND start_offset >= CAST($4 AS bigint) ` +
		`AND start_offset < CAST($5 AS bigint) AND (start_offset = CAST($4 AS bigint) ` +
		`OR start_offset + octet_length(content) <= CAST($1 AS bigint) + 12582912) ` +
		`ORDER BY start_offset`;

	it("splits rows of omp_session_files by area, before and during the turn", () => {
		const tally = new RowOwnerTally(roleDir);
		const ids = tally.decoder(idRead, ["01930000-0000-7000-8000-000000000001"], 0);
		ids?.onValue(opened);
		const before = tally.decoder(rangeRead, [`${roleDir}/`, `${roleDir}0`], 0);
		for (const file of [`${roleDir}/current.jsonl`, opened]) before?.onValue(file);
		const during = tally.decoder(rangeRead, [`${stem}/`, `${stem}0`], 1);
		for (const file of [`${stem}/Explorer.jsonl`, `${stem}/Explorer/Reviewer.jsonl`, sibling]) during?.onValue(file);
		during?.onRowWithoutColumn();

		const areas = tally.areaSummary(opened);
		expect(areas.upToTurn.total).toEqual({ roleTree: 1, idNamed: 1, openedSubdir: 0, other: 0, unattributed: 0 });
		expect(areas.upToTurn.idRows).toBe(1);
		expect(areas.duringTurn.total).toEqual({ roleTree: 0, idNamed: 0, openedSubdir: 2, other: 1, unattributed: 1 });
		expect(areas.duringTurn.byClass.sessionRangeRead?.openedSubdir).toBe(2);

		// The control: with no opened session the same rows are other, so the class is what keeps "other" at 0.
		const control = tally.areaSummary(undefined);
		expect(control.duringTurn.total.openedSubdir).toBe(0);
		expect(control.duringTurn.total.other).toBe(3);
	});

	it("splits part and slice reads by area, before and during the turn", () => {
		const tally = new StatementTally(sessionsRoot);
		tally.add(chunkRead, [`${roleDir}/current.jsonl`], undefined, 0);
		tally.add(chunkRead, [opened], undefined, 0);
		tally.add(chunkRead, [`${stem}/Explorer.jsonl`], undefined, 1);
		tally.add(chunkRead, [`${stem}/Explorer/Reviewer.jsonl`], undefined, 1);
		tally.add(chunkRead, [`${stem}-x/Explorer.jsonl`], undefined, 1);

		const summary = tally.summary({ sessionsRoot, roleDir, openedFile: opened, idNamed: new Set([opened]) });
		expect(summary.total).toBe(5);
		expect(summary.phases.upToTurn.total).toBe(2);
		expect(summary.phases.upToTurn.partReadsByArea).toEqual({
			roleTree: 1,
			idNamed: 1,
			openedSubdir: 0,
			other: 0,
			unattributed: 0,
		});
		expect(summary.phases.duringTurn.partReadsByArea).toEqual({
			roleTree: 0,
			idNamed: 0,
			openedSubdir: 2,
			other: 1,
			unattributed: 0,
		});
		expect(summary.phases.duringTurn.partReadsByClassAndArea.partsChunk?.openedSubdir).toBe(2);
		expect(summary.partReadsByArea.openedSubdir).toBe(2);
	});
});
