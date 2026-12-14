import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { classifySessionRange } from "./classify";
import {
	assessRecentFixture,
	assessRecentSurface,
	recentFixture,
	type RecentStatement,
	reclassifyRecentSurfaces,
} from "./recent";

const fixture = recentFixture("/fixture/sessions");
const rangeSql =
	'SELECT path, mtime_ms, byte_len FROM "public".omp_session_files WHERE path COLLATE "C" >= $1 AND path COLLATE "C" < $2 AND substr(path, 1, $3) COLLATE "C" = $1';
const sliceSql =
	'SELECT 0 AS kind, 0 AS start_offset, CASE WHEN true THEN content END FROM "public".omp_session_files_parts WHERE path = $1';
const fullSql = 'SELECT 0 AS kind, 0 AS start_offset, content FROM "public".omp_session_files_parts WHERE path = $1';
const fromSql = 'SELECT 0 AS kind, 0 AS start_offset, byte_len FROM "public".omp_session_files_parts WHERE path = $1';
const advisor = `${fixture.selected.path.slice(0, -6)}/__advisor`;
const answer = { sessionId: fixture.selected.id, sessionFile: fixture.selected.path, resumed: true, cancelled: false };

function statement(
	sql: string,
	params: string[],
	rows = 1,
	scope: RecentStatement["scope"] = "operation",
): RecentStatement {
	return { sql, params, rows, completed: 1, surfaceWindow: true, scope };
}

function observed(): RecentStatement[] {
	return [
		statement(rangeSql, [`${fixture.dir}/`, `${fixture.dir}0`, "<binary 4 bytes>"], 30),
		...fixture.files
			.slice(27)
			.reverse()
			.map(file => statement(sliceSql, [file])),
		statement(sliceSql, [fixture.selected.path], 1, "outside"),
		statement(fullSql, [fixture.selected.path], 2, "outside"),
		statement(fromSql, [fixture.selected.path], 1, "outside"),
		statement(rangeSql, [advisor, `${advisor.slice(0, -1)}s`, "<binary 4 bytes>"], 0, "outside"),
	];
}

describe("recent-session whole-command observations", () => {
	it("keeps zero-row advisor metadata apart from the seeded directory and counts files rather than statements", () => {
		const result = assessRecentSurface("open-session", fixture, answer, observed(), "optimized");
		expect(result.violations).toEqual([]);
		expect(result.surfaceWindow.seededDirectoryReads).toBe(1);
		expect(result.surfaceWindow.advisorPrefixReads).toBe(1);
		expect(result.surfaceWindow.rangeReads.map(read => [read.scope, read.rows])).toEqual([
			["seededDirectory", 30],
			["advisorPrefix", 0],
		]);
		expect(result.surfaceWindow.partReadStatements).toBe(6);
		expect(result.surfaceWindow.partReadFiles).toBe(3);
		expect(result.surfaceWindow.partReadsByPath[fixture.selected.path]).toBe(4);
		expect(result.innerSelection.partReadStatements).toBe(3);
		expect(result.outsideInnerSelection.partReadStatements).toBe(3);
	});

	it("does not accept two loads of the same directory even when they read the right three files", () => {
		const rows = observed();
		rows.push(statement(rangeSql, [`${fixture.dir}/`, `${fixture.dir}0`], 30, "outside"));
		const result = assessRecentSurface("continue", fixture, answer, rows, "optimized");
		expect(result.ok).toBe(false);
		expect(result.surfaceWindow.seededDirectoryReads).toBe(2);
		expect(result.violations.some(message => message.includes("seeded directory"))).toBe(true);
	});

	it("does not count a neighboring, superset, ambiguous or malformed range as the seeded directory", () => {
		const rows = observed();
		rows[0] = statement(rangeSql, [`${fixture.dir}-other/`, `${fixture.dir}-other0`], 30);
		expect(assessRecentSurface("open-session", fixture, answer, rows, "optimized").ok).toBe(false);
		expect(
			classifySessionRange(rangeSql, [`${fixture.dir}/`, `${fixture.dir}1`], fixture.dir, fixture.selected.path)
				.scope,
		).toBe("otherRange");
		expect(classifySessionRange(rangeSql, [advisor, `${advisor}0`], fixture.dir, fixture.selected.path).scope).toBe(
			"otherRange",
		);
		const ambiguous = `${rangeSql} OR (path COLLATE "C" >= $4 AND path COLLATE "C" < $5)`;
		const ambiguousParams = [
			`${fixture.dir}/`,
			`${fixture.dir}0`,
			"<binary 4 bytes>",
			`${fixture.sessionsRoot}/`,
			`${fixture.sessionsRoot}0`,
		];
		expect(classifySessionRange(ambiguous, ambiguousParams, fixture.dir, fixture.selected.path).scope).toBe(
			"unattributedRange",
		);
		const hidden = [...observed(), statement(ambiguous, ambiguousParams, 30, "outside")];
		expect(assessRecentSurface("open-session", fixture, answer, hidden, "optimized").ok).toBe(false);
		const superset = [
			...observed(),
			statement(rangeSql, [`${fixture.sessionsRoot}/`, `${fixture.sessionsRoot}0`], 30, "outside"),
		];
		const covered = assessRecentSurface("open-session", fixture, answer, superset, "optimized");
		expect(covered.surfaceWindow.seededDirectoryReads).toBe(1);
		expect(covered.ok).toBe(false);
	});

	it("refuses a missing or invalid seeded session, a selected session with no cwd and a directory read that returns another row count", () => {
		const text = (
			n: number,
			header = JSON.stringify({ type: "session", version: 3, id: fixture.ids[n], cwd: "/work/role" }),
		) => {
			const message = JSON.stringify({
				type: "message",
				id: "m1",
				parentId: null,
				message: { role: "user", content: "prompt" },
			});
			return n < 28 ? `${header}\n${message}\n` : `${header}\n`;
		};
		const stored = (texts: string[]) => ({
			listing: fixture.files
				.map((file, n) => ({
					path: file,
					mtime_ms: 1_796_428_800_000 + n * 1000,
					byte_len: Buffer.byteLength(texts[n]),
				}))
				.reverse(),
			content: fixture.files.flatMap((file, n) => [
				{ path: file, kind: 0, start_offset: 0, content: "" },
				{ path: file, kind: 1, start_offset: 0, content: texts[n] },
			]),
		});
		const valid = stored(fixture.files.map((_, n) => text(n)));
		const assessed = assessRecentFixture(fixture, valid.listing, valid.content);
		expect(assessed.violations).toEqual([]);
		expect(assessed.selectedCwd).toBe("/work/role");
		const short = assessRecentFixture(fixture, valid.listing.slice(1), valid.content);
		expect(short.missing).toEqual([fixture.files[29]]);
		expect(short.ok).toBe(false);
		const invalid = stored(fixture.files.map((_, n) => (n === 29 ? text(n, "{not a header") : text(n))));
		expect(assessRecentFixture(fixture, invalid.listing, invalid.content).ok).toBe(false);
		const cwdless = stored(
			fixture.files.map((_, n) =>
				n === 27 ? text(n, JSON.stringify({ type: "session", version: 3, id: fixture.ids[n] })) : text(n),
			),
		);
		expect(assessRecentFixture(fixture, cwdless.listing, cwdless.content).ok).toBe(false);
		const rows = observed();
		rows[0] = statement(rangeSql, [`${fixture.dir}/`, `${fixture.dir}0`], 29);
		expect(assessRecentSurface("open-session", fixture, answer, rows, "optimized").ok).toBe(false);
	});

	it("rejects three distinct files when one is not a candidate, while retaining repeated opening reads", () => {
		const rows = observed().map(row => ({
			...row,
			params: row.params.map(value => (value === fixture.files[29] ? fixture.files[26] : value)),
		}));
		const result = assessRecentSurface("open-session", fixture, answer, rows, "optimized");
		expect(result.surfaceWindow.partReadFiles).toBe(3);
		expect(result.surfaceWindow.partReadStatements).toBe(6);
		expect(result.ok).toBe(false);
		expect(result.violations.some(message => message.includes("candidate files"))).toBe(true);
	});

	it("rejects a whole metadata load even when a bounded directory read is also present", () => {
		const rows = [
			...observed(),
			statement('SELECT path, mtime_ms, byte_len FROM "public".omp_session_files', [], 1000, "outside"),
		];
		const result = assessRecentSurface("open-session", fixture, answer, rows, "optimized");
		expect(result.ok).toBe(false);
		expect(result.surfaceWindow.summary.byClass.sessionWholeLoad).toBe(1);
		expect(result.surfaceWindow.otherMetadata).toHaveLength(1);
	});

	it("keeps startup and shutdown costs without adding them to the RPC request window", () => {
		const rows = observed();
		rows.unshift({ ...statement(rangeSql, ["/initial/", "/initial0"], 0, "outside"), surfaceWindow: false });
		rows.push({ ...statement(rangeSql, [advisor, `${advisor.slice(0, -1)}s`], 0, "outside"), surfaceWindow: false });
		const result = assessRecentSurface("open-session", fixture, answer, rows, "optimized");
		expect(result.ok).toBe(true);
		expect(result.wholeChild.statements).toBe(10);
		expect(result.surfaceWindow.statements).toBe(8);
		expect(result.outsideSurfaceWindow.statements).toBe(2);
		expect(result.wholeChild.advisorPrefixReads).toBe(2);
	});

	it("reclassifies saved CLI and RPC records without replacing their original observations", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-store-recent-test-"));
		try {
			const cli = [...observed(), statement(rangeSql, [`${fixture.dir}/`, `${fixture.dir}0`], 30, "outside")];
			const rpc = observed();
			const records = [
				{
					clause: "continue",
					response: answer,
					rawProxyStatements: "/old/cli.proxy.jsonl",
					ops: [{ wire: { statements: 9, completedStatements: 9 } }],
				},
				{
					clause: "open-session",
					response: answer,
					rawProxyStatements: "/old/rpc.proxy.jsonl",
					ops: [{ wire: { statements: 8, completedStatements: 8 } }],
				},
			];
			const original = records.map(record => JSON.stringify(record)).join("\n");
			const input = path.join(dir, "original.jsonl");
			const stateFile = path.join(dir, "fixtures-state.json");
			await Bun.write(input, original);
			await Bun.write(
				stateFile,
				JSON.stringify({
					sessionsRoot: fixture.sessionsRoot,
					agentDir: "/fixture/agent",
					meta: {},
					seededTemplate: "omp_bl_fx_seeded",
					headRevision: "10f91a97b251",
					steps: [{ step: "fixtures", ok: true }],
				}),
			);
			await Bun.write(path.join(dir, "cli.proxy.jsonl"), cli.map(row => JSON.stringify(row)).join("\n"));
			await Bun.write(path.join(dir, "rpc.proxy.jsonl"), rpc.map(row => JSON.stringify(row)).join("\n"));
			const results = await reclassifyRecentSurfaces({ input, stateFile, rawDir: dir, expectation: "optimized" });
			expect(results.map(result => result.assessment.ok)).toEqual([false, true]);
			expect(results[0].assessment.surfaceWindow.seededDirectoryReads).toBe(2);
			expect(results[1].assessment.surfaceWindow.rangeReads.map(read => [read.scope, read.rows])).toEqual([
				["seededDirectory", 30],
				["advisorPrefix", 0],
			]);
			expect(await Bun.file(input).text()).toBe(original);
			records[1].ops[0].wire.statements++;
			await Bun.write(input, records.map(record => JSON.stringify(record)).join("\n"));
			const incomplete = await reclassifyRecentSurfaces({ input, stateFile, rawDir: dir, expectation: "optimized" });
			expect(incomplete[1].assessment.ok).toBe(false);
			const failedSeed = path.join(dir, "failed-seed-state.json");
			await Bun.write(
				failedSeed,
				JSON.stringify({
					...JSON.parse(await Bun.file(stateFile).text()),
					steps: [{ step: "fixtures", ok: false }],
				}),
			);
			await expect(
				reclassifyRecentSurfaces({ input, stateFile: failedSeed, rawDir: dir, expectation: "optimized" }),
			).rejects.toThrow("The fixture state does not record completed seed steps");
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});
