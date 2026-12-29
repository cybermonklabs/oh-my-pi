/**
 * How large the resume record of a very busy session gets with the plugins of given packs. The session is modeled on a
 * real controller's: five days at 160 Envoy messages an hour, about the rate at which pi-envoy's states grow largest,
 * with ids as random as real ones, a full to-do list, and 60 compactions. It is written twice: as the mail alone makes
 * it, and with people who write to it, which feeds every plugin reducer. `rv3-size.test.ts` asks another question of a
 * quieter session: whether the head's plugin reducers answer from the record as from the whole session.
 *
 * To run it, pack the plugins and name the packs, from packages/coding-agent:
 *
 *     OMP_TEST_RECORD_SIZE_PACKS=/abs/pi-envoy.tgz:/abs/pi-legion.tgz OMP_TEST_RECORD_SIZE_LIMIT=232000 \
 *       bun test ./test/session/record-size-busy.test.ts
 *
 * Legion packs one with `scripts/e2e/lib/pack-plugin.sh pi-envoy <out dir>`. Any number of packs may be named, and any
 * reducer they register is measured. Without packs only the control runs. Each session has 130,000 entries and takes
 * about half a minute on a machine with a fast disk, and many minutes on a slow one.
 *
 * For each session it prints the largest record of all compactions, its hour, what is left under the cap, and every state
 * with its bytes. It fails where a compaction holds no record, or one without its id set, and above
 * OMP_TEST_RECORD_SIZE_LIMIT, in bytes, where that is set.
 *
 * It also fails where a plugin reducer got no entry in the session with people, and names it: its empty state would make
 * the record look smaller than it will be. To feed such a reducer, name a module in OMP_TEST_RECORD_SIZE_ENTRIES whose
 * default export is a `MessageEntries` of `record-size-busy-fixture.ts`: for each message, it gives the entries to write,
 * from those the plugins write now.
 *
 *     export default (message, usual) => [
 *       ...usual,
 *       { customType: "envoy-host-record", data: { event_id: message.eventId, dedupe_key: message.dedupeKey } },
 *     ];
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { RESUME_RECORD_MAX_BYTES } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import { TempDir } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import type { BusySession, BusySizeResult, BusySizeRow } from "./record-size-busy-fixture";

const FIXTURE = path.join(import.meta.dir, "record-size-busy-fixture.ts");
const PACKS = (process.env.OMP_TEST_RECORD_SIZE_PACKS ?? "").split(path.delimiter).filter(Boolean);
const LIMIT = process.env.OMP_TEST_RECORD_SIZE_LIMIT;
const ENTRIES = process.env.OMP_TEST_RECORD_SIZE_ENTRIES;

type Measured = BusySizeResult & {
	/** What the host's log says of compactions without a whole record. */
	warnings: string[];
};

async function measure(session: BusySession): Promise<Measured> {
	using dir = TempDir.createSync("@omp-record-size-busy-");
	const root = dir.path();
	const child = Bun.spawn([process.execPath, FIXTURE, root, JSON.stringify(session)], {
		cwd: root,
		env: {
			PATH: process.env.PATH ?? "",
			LANG: process.env.LANG ?? "C.UTF-8",
			HOME: root,
			TMPDIR: root,
			PI_CODING_AGENT_DIR: path.join(root, "agent"),
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
	const warnings: string[] = [];
	for await (const log of new Bun.Glob(".omp/logs/*.log").scan({ cwd: root, dot: true, absolute: true })) {
		const lines = (await Bun.file(log).text()).split("\n");
		warnings.push(...lines.filter(line => line.includes('"message":"Compaction')));
	}
	return { ...(JSON.parse(stdout.trim().split("\n").at(-1)!) as BusySizeResult), warnings };
}

/** The compaction with the largest record. */
function worstOf({ rows }: BusySizeResult): BusySizeRow {
	return rows.reduce((worst, row) => ((row.bytes ?? 0) > (worst.bytes ?? 0) ? row : worst));
}

/** What keeps the records from being whole and within `limit` bytes. */
function sizeFaults({ rows, warnings }: Measured, limit?: number): string[] {
	const reason = () => warnings[0]?.slice(0, 600) ?? "the host's log gives no reason";
	return rows.flatMap(({ hour, bytes, idSet }) => {
		if (bytes === undefined) return [`hour ${hour}: no record; ${reason()}`];
		if (idSet === undefined) return [`hour ${hour}: a record without its id set; ${reason()}`];
		return limit !== undefined && bytes > limit ? [`hour ${hour}: ${bytes} bytes, over ${limit}`] : [];
	});
}

/** The packs' reducers whose state no entry of the session ever changed. */
function unfedReducers({ reducers, rows }: BusySizeResult): string[] {
	return reducers.filter(id => rows.every(row => row.unfed.includes(id)));
}

function report(title: string, result: BusySizeResult): string {
	const worst = worstOf(result);
	const bytes = worst.bytes ?? 0;
	const unfed = unfedReducers(result);
	const parts: [bytes: number, name: string][] = [
		[worst.idSet ?? 0, "the id set"],
		[worst.copies, "the copies the carry rules keep"],
		...Object.entries(worst.states).map(([id, size]): [number, string] => [
			size,
			unfed.includes(id) ? `${id} (no entry reached it)` : id,
		]),
	];
	return [
		`RECORD_SIZE, ${title}: ${bytes} bytes at hour ${worst.hour}, the largest of ${result.rows.length} compactions`,
		`${RESUME_RECORD_MAX_BYTES - bytes} bytes left under the cap of ${RESUME_RECORD_MAX_BYTES}`,
		`after ${worst.messages} messages and ${worst.entries} entries, with ${result.reducers.length} reducers of the packs`,
		...parts.sort(([a], [b]) => b - a).map(([size, name]) => `${String(size).padStart(8)}  ${name}`),
	].join("\n");
}

describe("the resume record of a very busy session", () => {
	it("shows a larger state in its row and in the total, and names a reducer that no entry reached", async () => {
		using dir = TempDir.createSync("@omp-record-size-control-");
		const kind = "test.record-size";
		// The entries of the mail, which a compaction copies where no plugin declares a rule for them.
		const mailKinds = [
			"envoy-message",
			"envoy-card-delivered",
			"envoy-replay-delivered",
			"envoy-consumer-state",
			"legion-phase-stall",
		];
		await Bun.write(
			dir.join("package", "package.json"),
			JSON.stringify({ name: "record-size-control", omp: { extensions: ["plugin.ts"] } }),
		);
		await Bun.write(
			dir.join("package", "plugin.ts"),
			`export default pi => {
	for (const type of ${JSON.stringify([kind, ...mailKinds])}) pi.registerCarryRule(type, "none");
	pi.registerSessionReducer({
		id: "${kind}", version: 1, scope: "file", retains: "the text of each of its entries",
		init: () => ({ text: "" }),
		step(state, entry) { if (entry.type === "custom" && entry.customType === "${kind}") state.text += entry.data.text; },
		read: state => state.text,
		validate: state => typeof state?.text === "string",
	});
};
`,
		);
		await $`tar -czf control.tgz package`.cwd(dir.path()).quiet();
		// Random digits do not compress away: each message adds 32 bytes, 43 in base64.
		await Bun.write(
			dir.join("entries.ts"),
			`export default (message, usual) => [...usual, { customType: "${kind}", data: {
	text: new Bun.CryptoHasher("sha256").update(String(message.index)).digest("hex") } }];
`,
		);
		const session: BusySession = { hours: 4, rate: 50, people: false, packs: [dir.join("control.tgz")] };
		const small = await measure(session);
		const large = await measure({ ...session, entriesModule: dir.join("entries.ts") });
		expect([small, large].map(result => sizeFaults(result))).toEqual([[], []]);
		expect([small, large].map(unfedReducers)).toEqual([[kind], []]);
		expect(report("small", small)).toContain(`${kind} (no entry reached it)`);
		expect(report("large", large)).toContain(`${worstOf(large).states[kind]}  ${kind}`);
		const grown = worstOf(large).states[kind]! - worstOf(small).states[kind]!;
		expect(grown).toBeGreaterThan(200 * 32);
		const total = worstOf(large).bytes!;
		// Entry ids are random, so two sessions' other states differ by a few bytes, and 200 entries more fill the id set.
		expect(Math.abs(total - worstOf(small).bytes! - grown)).toBeLessThan(grown / 4);
		expect(sizeFaults(large, total)).toEqual([]);
		expect(sizeFaults(large, total - 1)).toEqual([`hour ${worstOf(large).hour}: ${total} bytes, over ${total - 1}`]);
	}, 120_000);

	it.skipIf(PACKS.length === 0).each([
		["the mail alone", false],
		["with people who write to it", true],
	] as const)(
		"stays whole, and within OMP_TEST_RECORD_SIZE_LIMIT, over five days at 160 messages an hour: %s",
		async (title, people) => {
			const limit = LIMIT === undefined ? undefined : Number(LIMIT);
			if (limit !== undefined && !(limit > 0)) throw new Error(`OMP_TEST_RECORD_SIZE_LIMIT is no size: ${LIMIT}`);
			const result = await measure({
				hours: 120,
				rate: 160,
				people,
				packs: PACKS.map(pack => path.resolve(pack)),
				...(ENTRIES && { entriesModule: path.resolve(ENTRIES) }),
			});
			console.log(report(title, result));
			expect(sizeFaults(result, limit)).toEqual([]);
			if (people) expect(unfedReducers(result), "reducers that no entry reached").toEqual([]);
		},
		3_600_000,
	);
});
