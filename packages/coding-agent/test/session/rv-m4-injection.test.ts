/**
 * No content of a session reaches SQL text in the PostgreSQL append's first round trip, and a session id reaches it
 * only as a plain literal of word characters and `.:@+=-`, or else as its UTF-8 bytes in hex, never raw: session ids
 * at and past the canonical form, claimed and unclaimed (the fence of a session the store holds no claim on, whose
 * id comes from the file name), with the content and every simple query recorded by the proxy of rv-m4-helpers.ts.
 * An id with white space at an edge is refused before the store sends anything: its claim, and the write of the file
 * its name gives.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { hasEdgeWhitespace } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { openRvRig } from "./rv-m4-helpers";
import { transcript } from "./sql-session-lease-fixture";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL ?? "";
const LABEL = process.env.RV_LABEL ?? "?";
const BASE = "01a1f600-0000-7000-8000-0000000000d";
const IDS: Array<[string, string]> = [
	["canonical", `${BASE}1`],
	["upper-case canonical", `${BASE}2`.toUpperCase()],
	["canonical + trailing newline", `${BASE}3\n`],
	["canonical + quote and SQL", `${BASE}4' OR pg_sleep(3) IS NULL OR '1'='1`],
	["one hex digit too many", `${BASE}5f`],
	["one hex digit too few", `${BASE}`],
	["canonical with a non-ASCII digit", `${BASE}٦`],
	["dollar-quote tag", `$omp$${BASE}7$omp$`],
];
const MARK = "rv-inj-content";
/** The ids a fence may write in as themselves (`LEASE_LITERAL_ID_RE`); every other goes in as hex. */
const PLAIN_ID = /^[\w.:@+=-]{1,512}$/;

describe.skipIf(!URL_ENV)("rv-m4 identifiers in the first round trip", () => {
	const original = getAgentDir();
	let agentDir: TempDir | undefined;
	beforeEach(() => {
		agentDir = TempDir.createSync("@rv-m4-inj-");
		setAgentDir(agentDir.path());
	});
	afterEach(() => {
		setAgentDir(original);
		agentDir?.removeSync();
	});

	for (const mode of ["claimed", "unclaimed"] as const) {
		it(`appends with each id form, ${mode}`, async () => {
			await using rig = await openRvRig(URL_ENV, { claims: true });
			for (const [name, sid] of IDS) {
				const file = path.join(rig.db.dir.path(), "sessions", `-${mode}-`, `2026-12-05T00-00-00-000Z_${sid}.jsonl`);
				let release: (() => void) | undefined;
				let claimError: string | undefined;
				if (mode === "claimed") {
					try {
						release = (await rig.storage.acquireSessionClaim?.(sid, file)) ?? undefined;
						if (!release) claimError = "claim answered none";
					} catch (err) {
						claimError = String(err);
					}
				}
				const header = transcript(sid, "inj");
				let result: Record<string, unknown>;
				try {
					await rig.storage.writeText(file, header);
					const writer = rig.storage.openWriter(file);
					const first = `${JSON.stringify({ type: "custom", customType: MARK, data: `${sid} 1` })}\n`;
					await writer.append(first);
					const second = `${JSON.stringify({ type: "custom", customType: MARK, data: `${sid} 2 '\\" $$` })}\n`;
					rig.proxy.reset();
					await writer.append(second);
					const c = rig.proxy.counts();
					await writer.close();
					const stored = (await rig.db.row(file))?.content;
					const simple = c.statements.filter(s => s.kind === "Q").map(s => s.sql);
					const sidInSimple = simple.some(
						t => t.includes(`'${sid}'`) || t.includes("pg_sleep(3)") || t.includes(`$omp$${BASE}`),
					);
					const hex = Buffer.from(sid, "utf8").toString("hex");
					result = {
						claimError,
						rt: c.roundTrips,
						storedExactly: stored === header + first + second,
						contentInSimple: simple.some(t => t.includes(MARK)),
						sidLiteralInSimple: simple.some(t => t.includes(`'${sid}'`)),
						sidInSimple,
						sidHexInSimple: simple.some(t => t.includes(`pg_catalog.decode('${hex}', 'hex')`)),
						sidBound: c.statements.some(s => s.kind === "B" && s.params.includes(sid)),
					};
				} catch (err) {
					result = { claimError, error: String(err).slice(0, 300) };
				}
				release?.();
				console.log(`RVINJ ${JSON.stringify({ label: LABEL, mode, name, ...result })}`);
				if (hasEdgeWhitespace(sid)) {
					const refused = (error: unknown): boolean => String(error).startsWith("SessionKeyWhitespaceError: ");
					expect({
						name,
						claim: mode === "unclaimed" || refused(result.claimError),
						write: refused(result.error),
					}).toEqual({ name, claim: true, write: true });
					continue;
				}
				expect(result.contentInSimple).toBe(false);
				if (!PLAIN_ID.test(sid)) {
					expect({ name, sidInSimple: result.sidInSimple }).toEqual({ name, sidInSimple: false });
					// Seen nothing is not a pass: a claimed append's fence wrote this id in, in hex.
					if (mode === "claimed" && result.claimError === undefined && result.error === undefined) {
						expect({ name, sidHexInSimple: result.sidHexInSimple }).toEqual({ name, sidHexInSimple: true });
					}
				}
			}
			// Every simple query this store sent in the whole test, opening and fences included.
			expect(rig.proxy.everSimple.some(t => t.includes(MARK))).toBe(false);
			for (const [, sid] of IDS) {
				if (PLAIN_ID.test(sid)) continue;
				// Neither the id quoted whole nor the SQL or the dollar-quote tag it carries, in any simple query.
				expect(
					rig.proxy.everSimple.filter(
						t => t.includes(`'${sid}'`) || t.includes("pg_sleep(3)") || t.includes(`$omp$${BASE}`),
					),
				).toEqual([]);
			}
		}, 120_000);
	}
});
