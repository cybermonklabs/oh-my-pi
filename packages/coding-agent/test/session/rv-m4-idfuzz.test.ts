/**
 * The id rule inside PostgreSQL's append statement against `storedSessionHeader`: generated
 * header bodies (title slots, window edges, nesting 63 to 1,001, escapes `jsonb` refuses, odd numbers and keys)
 * appended in pieces past offset 0, one append each and as a batch. After the pieces, the id table must hold
 * `storedSessionId` of the stored bytes (no row where it gives none), as a full write of those bytes would.
 * Each case prints whether the store took the statement's own answer or its fallback (statements after
 * the append statement). Then a stale snapshot and a MultiXact on the session row, which must fall back.
 *
 * The two body-and-split cases use `OMP_TEST_SQL_POSTGRES_ADMIN_URL` when set and otherwise use
 * `OMP_TEST_SQL_POSTGRES_URL`. The selected login must be allowed to set `max_stack_depth` on the
 * store's PostgreSQL database. Each case checks that its store connection reports `100kB` before writing.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { storedSessionHeader, storedSessionId } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { expectSameDatabase, openRvRig, type RvCounts, type RvRig } from "./rv-m4-helpers";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL ?? "";
const ADMIN_URL = process.env.OMP_TEST_SQL_POSTGRES_ADMIN_URL ?? URL_ENV;
const LABEL = process.env.RV_LABEL ?? "?";
const ID = "01a1f600-0000-7000-8000-0000000000e1";
const SLOT = serializeTitleSlot({ title: "Slot", source: "user", updatedAt: "2026-12-05T00:00:03.000Z" });
const WINDOW = 64 * 1024;

const hdr = (extra: Record<string, unknown> = {}, id: unknown = ID) =>
	JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-05T00:00:00.000Z", cwd: "/p", ...extra });
const nest = (depth: number) => `${"[".repeat(depth)}${"]".repeat(depth)}`;
const nestedHeader = (depth: number) => `{"type":"session","id":"${ID}","deep":${nest(depth - 1)}}`;
const rawSlot = (fields: string) => `{"type":"title","v":1,"title":"T","updatedAt":"u","pad":""${fields}}`;
const slotV = (v: string) => `{"type":"title","v":${v},"title":"T","updatedAt":"u","pad":""}`;

/** A header line whose newline ends exactly at byte `end` of the file, given `prefix` before it, padding with `ch`. */
function headerEndingAt(end: number, prefix: string, ch: string): string {
	const base = hdr({ pad: "" });
	const fixed = Buffer.byteLength(prefix) + Buffer.byteLength(base) + 1;
	const chBytes = Buffer.byteLength(ch);
	let need = end - fixed;
	let pad = "";
	while (need >= chBytes) {
		pad += ch;
		need -= chBytes;
	}
	pad += "a".repeat(need);
	return hdr({ pad });
}

interface Body {
	name: string;
	/** The file's bytes: at least the header region, then one more line. */
	text: string;
}

function bodies(): Body[] {
	const out: Body[] = [];
	const add = (name: string, firstLines: string[]) =>
		out.push({ name, text: `${firstLines.map(l => `${l}\n`).join("")}{"type":"custom","id":"t1"}\n` });
	add("plain header", [hdr()]);
	add("slot + header", [SLOT.slice(0, -1), hdr()]);
	add("upper-case id", [hdr({}, ID.toUpperCase())]);
	add("escaped id letters", [`{"type":"session","id":"\\u0041bc-\\u0044"}`]);
	add("escaped quote and backslash in id", [`{"type":"session","id":"a\\"b\\\\c"}`]);
	add("non-ASCII id", [hdr({}, "É中😀-id")]);
	add("id of 255 UTF-16 units (astral)", [hdr({}, `${"😀".repeat(127)}a`)]);
	add("id of 256 UTF-16 units (astral)", [hdr({}, "😀".repeat(128))]);
	add("id of 255 ASCII", [hdr({}, "a".repeat(255))]);
	add("id of 256 ASCII", [hdr({}, "a".repeat(256))]);
	add("empty id", [hdr({}, "")]);
	add("numeric id", [hdr({}, 5)]);
	add("null id", [hdr({}, null)]);
	add("no id", [`{"type":"session","version":3}`]);
	add("type Session", [`{"type":"Session","id":"${ID}"}`]);
	add("array header", [`[{"type":"session","id":"${ID}"}]`]);
	add("string header", [`"{\\"type\\":\\"session\\"}"`]);
	add("invalid JSON", [`{"type":"session","id":"${ID}"`]);
	add("trailing garbage", [`${hdr()} x`]);
	add("BOM-prefixed", [`\ufeff${hdr()}`]);
	add("leading spaces and trailing CR", [`  ${hdr()}\r`]);
	add("raw tab in a string", [`{"type":"session","id":"${ID}","x":"a\tb"}`]);
	add("raw DEL and U+2028 in strings", [`{"type":"session","id":"${ID}","x":"a\u007fb\u2028"}`]);
	add("vertical tab outside strings", [`{"type":"session",\u000b"id":"${ID}"}`]);
	add("duplicate id keys", [`{"type":"session","id":"aaa","id":"${ID}"}`]);
	add("duplicate type keys", [`{"type":"x","type":"session","id":"${ID}"}`]);
	add("escaped NUL in another field", [`{"type":"session","id":"${ID}","x":"\\u0000"}`]);
	add("escaped lone surrogate in another field", [`{"type":"session","id":"${ID}","x":"\\ud800"}`]);
	add("escaped surrogate pair in id", [`{"type":"session","id":"\\ud83d\\ude00x"}`]);
	add("escaped lone surrogate in id", [`{"type":"session","id":"\\udc00x"}`]);
	add("1e1000000 in another field", [`{"type":"session","id":"${ID}","x":1e1000000}`]);
	add("1e-1000000 in another field", [`{"type":"session","id":"${ID}","x":1e-1000000}`]);
	add("huge integer in another field", [`{"type":"session","id":"${ID}","x":1${"0".repeat(400)}}`]);
	for (const depth of [63, 64, 65, 66, 669, 670, 999, 1000, 1001, 1100])
		add(`header nested ${depth}`, [nestedHeader(depth)]);
	for (const depth of [64, 65, 1000, 1001])
		add(`slot-like first line nested ${depth}, then header`, [
			`{"type":"title","v":1,"title":"T","updatedAt":"u","pad":"","n":${nest(depth - 1)}}`,
			hdr(),
		]);
	add("slot with v 1.0", [slotV("1.0"), hdr()]);
	add("slot with v 1e0", [slotV("1e0"), hdr()]);
	add("slot with v 10e-1", [slotV("10e-1"), hdr()]);
	add("slot with v 1.0000000000000001", [slotV("1.0000000000000001"), hdr()]);
	add("slot with v 0.99999999999999999", [slotV("0.99999999999999999"), hdr()]);
	add("slot with v 1.00000000000000000000000000001", [slotV("1.00000000000000000000000000001"), hdr()]);
	add('slot with v "1"', [slotV('"1"'), hdr()]);
	add("slot with v true", [slotV("true"), hdr()]);
	add("slot with source null", [rawSlot(',"source":null'), hdr()]);
	add("slot with source auto", [rawSlot(',"source":"auto"'), hdr()]);
	add("slot with source other", [rawSlot(',"source":"other"'), hdr()]);
	add("slot with escaped type", [`{"type":"titl\\u0065","v":1,"title":"T","updatedAt":"u","pad":""}`, hdr()]);
	add("slot with pad number", [`{"type":"title","v":1,"title":"T","updatedAt":"u","pad":1}`, hdr()]);
	add("slot without pad", [`{"type":"title","v":1,"title":"T","updatedAt":"u"}`, hdr()]);
	add("slot with extra fields", [rawSlot(',"x":[1,{"y":2}]'), hdr()]);
	add("slot as array", [`[${SLOT.slice(0, -1)}]`, hdr()]);
	add("slot then slot then header", [SLOT.slice(0, -1), SLOT.slice(0, -1), hdr()]);
	add("slot with escaped NUL in title", [`{"type":"title","v":1,"title":"\\u0000","updatedAt":"u","pad":""}`, hdr()]);
	add("slot then header with 1e1000000", [SLOT.slice(0, -1), `{"type":"session","id":"${ID}","x":1e1000000}`]);
	add("slot then header nested 65", [SLOT.slice(0, -1), nestedHeader(65)]);
	add("slot then non-JSON header", [SLOT.slice(0, -1), "not json"]);
	add("slot then empty line", [SLOT.slice(0, -1), ""]);
	add("empty first line", ["", hdr()]);
	for (const end of [WINDOW - 1, WINDOW, WINDOW + 1, WINDOW + 2]) {
		for (const ch of ["a", "é", "中", "😀"]) {
			add(`header newline at byte ${end} (pad ${ch})`, [headerEndingAt(end, "", ch).slice(0)]);
			add(`slot + header newline at byte ${end} (pad ${ch})`, [SLOT.slice(0, -1), headerEndingAt(end, SLOT, ch)]);
		}
	}
	add("first line slot ending past the window", [
		`{"type":"title","v":1,"title":"${"x".repeat(WINDOW)}","updatedAt":"u","pad":""}`,
		hdr(),
	]);
	return out;
}

/** Code point offsets of `text` (cut points that never split a surrogate pair). */
function codePointCuts(text: string): number[] {
	const cuts: number[] = [];
	let at = 0;
	for (const ch of text) {
		at += ch.length;
		cuts.push(at);
	}
	return cuts;
}

let rng = 0x12345678;
function random(n: number): number {
	rng = (rng * 1103515245 + 12345) & 0x7fffffff;
	return rng % n;
}

/** Split plans: each a list of piece texts, the last one or more possibly sent as one batch. */
function plans(body: Body): Array<{ plan: string; pieces: string[]; batchFrom?: number }> {
	const text = body.text;
	const firstNl = text.indexOf("\n");
	const secondNl = text.indexOf("\n", firstNl + 1);
	const headerEnd = secondNl > 0 && storedSessionHeader(text.slice(0, firstNl + 1)) === undefined ? secondNl : firstNl;
	const cuts = codePointCuts(text).filter(c => c > 0 && c < text.length);
	const within = cuts.filter(c => c <= headerEnd);
	const pick = (list: number[]) => list[random(list.length)] ?? 1;
	const out: Array<{ plan: string; pieces: string[]; batchFrom?: number }> = [];
	const cut1 = pick(within.filter(c => c < firstNl).length ? within.filter(c => c < firstNl) : within);
	out.push({ plan: "cut in first line", pieces: [text.slice(0, cut1), text.slice(cut1)] });
	if (firstNl + 1 < text.length)
		out.push({ plan: "first line alone", pieces: [text.slice(0, firstNl + 1), text.slice(firstNl + 1)] });
	out.push({ plan: "cut before header newline", pieces: [text.slice(0, headerEnd), text.slice(headerEnd)] });
	const a = pick(within);
	const b = pick(cuts.filter(c => c > a));
	if (b > a) out.push({ plan: "three pieces", pieces: [text.slice(0, a), text.slice(a, b), text.slice(b)] });
	// One append at offset 0, then the rest as one batch of two or three pieces.
	const c1 = pick(within);
	const rest = text.slice(c1);
	const restCuts = codePointCuts(rest).filter(c => c > 0 && c < rest.length);
	const r1 = restCuts[random(restCuts.length)] ?? 0;
	if (r1 > 0)
		out.push({
			plan: "append then batch",
			pieces: [text.slice(0, c1), rest.slice(0, r1), rest.slice(r1)],
			batchFrom: 1,
		});
	return out;
}

async function idRow(rig: RvRig, file: string): Promise<string | undefined | string[]> {
	const rows = await rig.db.sql(`SELECT session_id FROM ${rig.db.table}_ids WHERE path = @1`, [file]);
	if (rows.length > 1) return rows.map(r => String(r.session_id));
	return rows[0] ? String(rows[0].session_id) : undefined;
}

/**
 * The body-and-split rig on the admin URL, on the smallest stack PostgreSQL allows. A login that may not set
 * `max_stack_depth` fails with the variable to set, the server's own error kept as the cause; any other error,
 * another permission denial (42501) included, is thrown as it came.
 */
async function openFuzzRig(claims: boolean): Promise<RvRig> {
	try {
		return await openRvRig(ADMIN_URL, { claims, connection: { max_stack_depth: "100kB" } });
	} catch (err) {
		const stackDenied =
			err instanceof Error &&
			"errno" in err &&
			err.errno === "42501" &&
			err.message.includes('permission denied to set parameter "max_stack_depth"');
		if (!stackDenied) throw err;
		throw new Error(
			"the fuzz rig's login may not set max_stack_depth: set OMP_TEST_SQL_POSTGRES_ADMIN_URL to a superuser " +
				"login on the store's own database",
			{ cause: err },
		);
	}
}

describe.skipIf(!URL_ENV)("rv-m4 id rule in the append statement", () => {
	const original = getAgentDir();
	let agentDir: TempDir | undefined;
	beforeEach(() => {
		agentDir = TempDir.createSync("@rv-m4-fuzz-");
		setAgentDir(agentDir.path());
	});
	afterEach(() => {
		setAgentDir(original);
		agentDir?.removeSync();
	});

	for (const claims of [false, true]) {
		it(`gives storedSessionId of the stored bytes for every body and split (claims ${claims})`, async () => {
			// A server that parses JSON on the smallest stack PostgreSQL allows: no append may fail on it. The rig
			// opens on the admin URL, which must reach the store's own database for the case to test that store.
			await expectSameDatabase(ADMIN_URL, URL_ENV);
			await using rig = await openFuzzRig(claims);
			const [stack] = (await rig.client.unsafe("SHOW max_stack_depth")) as Array<Record<string, unknown>>;
			expect(stack?.max_stack_depth).toBe("100kB");
			let index = 0;
			const mismatches: unknown[] = [];
			const tally = { cases: 0, decided: 0, fallback: 0, errors: 0 };
			for (const body of bodies()) {
				for (const { plan, pieces, batchFrom } of plans(body)) {
					index++;
					const id = `01a1f600-0000-7000-8000-${index.toString(16).padStart(12, "0")}`;
					const file = path.join(
						rig.db.dir.path(),
						"sessions",
						`-f${claims ? "c" : "n"}-`,
						`2026-12-05T00-00-00-000Z_${id}.jsonl`,
					);
					const release = claims ? await rig.storage.acquireSessionClaim?.(id, file) : undefined;
					const writer = rig.storage.openWriter(file);
					let fallback = false;
					let error: string | undefined;
					try {
						for (let i = 0; i < pieces.length; i++) {
							if (batchFrom !== undefined && i >= batchFrom) {
								rig.proxy.reset();
								for (const p of pieces.slice(i)) writer.appendSync?.(p);
								await writer.flush();
								fallback ||= rig.proxy.counts().statements.length > 3 && i > 0;
								break;
							}
							rig.proxy.reset();
							await writer.append(pieces[i] ?? "");
							if (i > 0) fallback ||= rig.proxy.counts().statements.length > 3;
						}
						await writer.close();
					} catch (err) {
						error = String(err).slice(0, 200);
					}
					release?.();
					const stored = (await rig.db.row(file))?.content ?? "";
					const want = storedSessionId(stored);
					const got = await idRow(rig, file);
					tally.cases++;
					if (error) tally.errors++;
					else if (fallback) tally.fallback++;
					else tally.decided++;
					const line = {
						label: LABEL,
						claims,
						name: body.name,
						plan,
						storedIsBody: stored === body.text,
						want,
						got,
						fallback,
						error,
					};
					if (want !== got || error || stored !== body.text) {
						mismatches.push(line);
						console.log(`RVFUZZ-MISMATCH ${JSON.stringify(line)}`);
					}
					console.log(
						`RVFUZZ ${JSON.stringify({ label: LABEL, claims, name: body.name, plan, ok: want === got && !error, fallback })}`,
					);
				}
			}
			console.log(
				`RVFUZZ-TALLY ${JSON.stringify({ label: LABEL, claims, ...tally, mismatches: mismatches.length })}`,
			);
			expect(mismatches).toEqual([]);
		}, 600_000);
	}

	it("falls back when another writer changed the file while the statement waited for the row (stale snapshot)", async () => {
		await using rig = await openRvRig(URL_ENV, { claims: false });
		const file = path.join(rig.db.dir.path(), "sessions", "-stale-", `2026-12-05T00-00-00-000Z_${ID}.jsonl`);
		const writer = rig.storage.openWriter(file);
		await writer.append(SLOT);
		const headerA = `${hdr({}, "aaaaaaaa-0000-7000-8000-000000000001")}\n`;
		const headerB = `${hdr({}, "bbbbbbbb-0000-7000-8000-000000000002")}\n`;
		// Another transaction grows the file with header A and holds the row, as another store's append would.
		await using other = new SQL(URL_ENV, { max: 1 });
		const holding = Promise.withResolvers<void>();
		const commit = Promise.withResolvers<void>();
		let holderPid = 0;
		const tx = other.begin(async t => {
			const [me] = (await t.unsafe("SELECT pg_catalog.pg_backend_pid() AS pid")) as Array<{ pid: number }>;
			holderPid = Number(me?.pid);
			const len = Buffer.byteLength(headerA);
			await t.unsafe(`UPDATE ${rig.db.table} SET byte_len = byte_len + $2 WHERE path = $1`, [file, len]);
			await t.unsafe(`INSERT INTO ${rig.db.table}_parts (path, start_offset, content) VALUES ($1, $2, $3)`, [
				file,
				Buffer.byteLength(SLOT),
				headerA,
			]);
			await t.unsafe(
				`INSERT INTO ${rig.db.table}_ids (path, session_id) VALUES ($1, $2) ON CONFLICT (path) DO UPDATE SET session_id = excluded.session_id`,
				[file, "aaaaaaaa-0000-7000-8000-000000000001"],
			);
			holding.resolve();
			await commit.promise;
		});
		// A holder that fails before it holds the row fails the case here, so the rig's disposal still runs.
		tx.catch(err => holding.reject(err));
		let appending: Promise<void> | undefined;
		// Wait until a backend waits on this holder, which touched only this fixture's rows, so no other client's lock
		// wait can count; then let the holder commit. It commits even when the wait is never seen.
		let waited = false;
		try {
			await holding.promise;
			rig.proxy.reset();
			appending = writer.append(headerB);
			// Its rejection is read below; this only keeps it from counting as unhandled if the holder throws first.
			appending.catch(() => undefined);
			for (let i = 0; i < 200 && !waited; i++) {
				const [w] = await rig.db.sql(
					"SELECT count(*) AS n FROM pg_catalog.pg_stat_activity WHERE @1::int = ANY(pg_catalog.pg_blocking_pids(pid))",
					[holderPid],
				);
				waited = Number(w?.n) > 0;
				// A real server's lock queue has no event to await: poll it at a short interval.
				if (!waited) await Bun.sleep(25);
			}
		} finally {
			commit.resolve();
			await tx;
		}
		let error: string | undefined;
		try {
			await appending;
			await writer.close();
		} catch (err) {
			error = String(err);
		}
		const c = rig.proxy.counts();
		const stored = (await rig.db.row(file))?.content ?? "";
		const result = {
			label: LABEL,
			kind: "stale snapshot",
			error,
			statements: c.statements.map(s => s.sql.slice(0, 40)),
			want: storedSessionId(stored),
			got: await idRow(rig, file),
			stored: stored === SLOT + headerA + headerB,
			waited,
		};
		console.log(`RVSTALE ${JSON.stringify(result)}`);
		// Without the wait the append ran after the holder committed, and the case would pass on a fresh snapshot.
		expect(result.waited).toBe(true);
		// Header A alone carries the id the case expects, so the id checks below pass even when header B is refused.
		expect(result.error).toBeUndefined();
		expect(result.stored).toBe(true);
		expect(result.got).toBe(result.want);
		expect(result.got).toBe("aaaaaaaa-0000-7000-8000-000000000001");
	}, 60_000);

	it("falls back when another transaction holds the session row FOR KEY SHARE (a MultiXact xmax)", async () => {
		await using rig = await openRvRig(URL_ENV, { claims: false });
		const file = path.join(rig.db.dir.path(), "sessions", "-multi-", `2026-12-05T00-00-00-000Z_${ID}.jsonl`);
		const writer = rig.storage.openWriter(file);
		await writer.append(SLOT);
		await using other = new SQL(URL_ENV, { max: 1 });
		const holding = Promise.withResolvers<void>();
		const done = Promise.withResolvers<void>();
		const tx = other.begin(async t => {
			await t.unsafe(`SELECT 1 FROM ${rig.db.table} WHERE path = $1 FOR KEY SHARE`, [file]);
			holding.resolve();
			await done.promise;
		});
		// A holder that fails before it holds the row fails the case here, so the rig's disposal still runs.
		tx.catch(err => holding.reject(err));
		let error: string | undefined;
		let c: RvCounts;
		try {
			await holding.promise;
			rig.proxy.reset();
			try {
				await writer.append(`${hdr()}\n`);
			} catch (err) {
				error = String(err);
			}
			c = rig.proxy.counts();
		} finally {
			done.resolve();
			await tx;
		}
		await writer.close();
		const stored = (await rig.db.row(file))?.content ?? "";
		const result = {
			label: LABEL,
			kind: "multixact",
			error,
			statements: c.statements.map(s => s.sql.slice(0, 40)),
			want: storedSessionId(stored),
			got: await idRow(rig, file),
		};
		console.log(`RVSTALE ${JSON.stringify(result)}`);
		// The fallback reads the file back after the append statement (the fuzz cases count it the same way);
		// without the holder's lock the statement decides alone, and the id checks below would pass all the same.
		expect(result.statements.length).toBeGreaterThan(3);
		expect(result.got).toBe(result.want);
		expect(result.got).toBe(ID);
	}, 60_000);
});
