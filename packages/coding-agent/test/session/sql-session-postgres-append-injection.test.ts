/**
 * No value from a session reaches SQL text in the PostgreSQL append's first round trip: session ids at
 * and past the canonical form, claimed and unclaimed (the fence of a session the store holds no claim on, whose id
 * comes from the file name), with the content and every simple query recorded by the proxy of sql-session-postgres-append-counting-fixture.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { openRvRig } from "./sql-session-postgres-append-counting-fixture";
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

describe.skipIf(!URL_ENV)("identifiers in the first PostgreSQL round trip", () => {
	const original = getAgentDir();
	let agentDir: TempDir | undefined;
	beforeEach(() => {
		agentDir = TempDir.createSync("@pg-append-inj-");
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
					result = {
						claimError,
						rt: c.roundTrips,
						storedExactly: stored === header + first + second,
						contentInSimple: simple.some(t => t.includes(MARK)),
						sidLiteralInSimple: simple.some(t => t.includes(`'${sid}'`)),
						sidInSimple,
						sidBound: c.statements.some(s => s.kind === "B" && s.params.includes(sid)),
					};
				} catch (err) {
					result = { claimError, error: String(err).slice(0, 300) };
				}
				release?.();
				console.log(`RVINJ ${JSON.stringify({ label: LABEL, mode, name, ...result })}`);
				expect(result.contentInSimple).toBe(false);
				if (name !== "canonical") expect(result.sidInSimple).toBe(false);
			}
			// Every simple query this store sent in the whole test, opening and fences included.
			expect(rig.proxy.everSimple.some(t => t.includes(MARK))).toBe(false);
			for (const [name, sid] of IDS) {
				if (name === "canonical") continue;
				// The id quoted whole (the canonical id is a longer string that holds the 35-character prefix).
				expect(
					rig.proxy.everSimple.filter(
						t => t.includes(`'${sid}'`) || t.includes("pg_sleep(3)") || t.includes(`$omp$${BASE}`),
					),
				).toEqual([]);
			}
		}, 120_000);
	}
});
