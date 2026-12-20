import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import type { ReplayTreeIdentity } from "./contracts";
import { forkControlVerdict, leftOutRecords, type ReplayBuildReceipt } from "./control-evidence";
import { replayControlPatchFile, replayTreeIdentity } from "./controls";

const scratch: string[] = [];
afterEach(async () => {
	for (const dir of scratch.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

const sha256 = (value: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(value).digest("hex");

it("counts a working copy's compactions by record and by the cause each left its record out for", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "replay-control-evidence-"));
	scratch.push(dir);
	const leftOut = (cause: string) => ({ reason: "size", cause, sessionId: "s", rules: "r", reducers: "d", host: "h" });
	const lines = [
		{ type: "session", id: "s" },
		{ type: "compaction", id: "c1", resume: { version: 3 } },
		{ type: "message", id: "m", details: { type: "compaction" } },
		{ type: "compaction", id: "c2", resumeLeftOut: leftOut("states") },
		{ type: "compaction", id: "c3", resumeLeftOut: leftOut("selection") },
		{ type: "compaction", id: "c4", resumeLeftOut: leftOut("states") },
	];
	const work = path.join(dir, "session.jsonl");
	await Bun.write(work, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`);
	expect(await leftOutRecords(work)).toEqual({
		compactions: 4,
		records: 1,
		leftOut: { states: 2, selection: 1 },
		firstLeftOut: 2,
	});
});

describe("a control commit checked against its patch", () => {
	const CONTROL = "legion-phase-stall-removed";
	const git = (dir: string, args: string[]) =>
		$`git -c user.name=replay -c user.email=replay@invalid -c commit.gpgsign=false -c core.hooksPath=/dev/null ${args}`
			.cwd(dir)
			.env({ ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" })
			.quiet();

	/**
	 * A repository whose base commit holds the lines the control's patch changes, and whose HEAD is the control commit
	 * made the way prepare-control.sh makes it: the patch applied, then `change`, with `trailer` as its patch digest.
	 */
	async function controlRepository(change?: (dir: string) => Promise<void>, trailer?: string): Promise<string> {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "replay-control-repo-"));
		scratch.push(dir);
		const patchFile = replayControlPatchFile(CONTROL);
		const patch = await Bun.file(patchFile).text();
		const target = /^\+\+\+ b\/(.+)$/m.exec(patch)![1]!;
		const start = Number(/^@@ -(\d+),/m.exec(patch)![1]);
		const before = patch
			.split("\n")
			.filter(line => line.startsWith(" ") || (line.startsWith("-") && !line.startsWith("---")))
			.map(line => line.slice(1));
		const filler = Array.from({ length: start - 1 }, (_, index) => `// line ${index + 1}`);
		await Bun.write(path.join(dir, target), `${[...filler, ...before].join("\n")}\n`);
		await git(dir, ["init", "-q"]);
		await git(dir, ["add", "-A"]);
		await git(dir, ["commit", "-q", "-m", "base"]);
		await git(dir, ["apply", patchFile]);
		await change?.(dir);
		await git(dir, ["add", "-A"]);
		const digest = trailer ?? sha256(await Bun.file(patchFile).bytes());
		await git(dir, [
			"commit",
			"-q",
			"-m",
			`replay control ${CONTROL}`,
			"-m",
			`Replay-Control: ${CONTROL}\nReplay-Control-Patch: ${digest}`,
		]);
		return dir;
	}

	it("verifies a commit that is its patch on its base", async () => {
		const identity = await replayTreeIdentity(await controlRepository());
		expect(identity.clean).toBe(true);
		expect(identity.control).toMatchObject({ name: CONTROL, patch: "verified" });
	});

	it.each([
		[
			"changes a file its patch does not name",
			async (dir: string) => {
				await Bun.write(path.join(dir, "other.txt"), "unnamed change\n");
			},
			undefined,
			"tree-mismatch",
		],
		["names another patch's digest", undefined, "0".repeat(64), "patch-digest-mismatch"],
	] as const)("refuses a commit that %s", async (_name, change, trailer, check) => {
		expect((await replayTreeIdentity(await controlRepository(change, trailer))).control?.patch).toBe(check);
	});
});

describe("the fork-commit control's build receipts", () => {
	const CONTROL = "memory-transcript-17195b0b";
	const PATCH = "1".repeat(64);
	const BASE = "a".repeat(40);
	const sessions = [
		{ bytes: 100, entries: 10, sha256: "5".repeat(64) },
		{ bytes: 200, entries: 20, sha256: "6".repeat(64) },
	];
	const tree = (root: string, change: Partial<ReplayTreeIdentity> = {}): ReplayTreeIdentity => ({
		root,
		commit: BASE,
		clean: true,
		control: null,
		...change,
	});
	const patched = tree("/scratch", {
		commit: "b".repeat(40),
		control: { name: CONTROL, patchSha256: PATCH, base: BASE, patch: "verified" },
	});
	type Body = Omit<ReplayBuildReceipt, "receiptDigest">;
	function seal(body: Body): ReplayBuildReceipt {
		return { ...body, receiptDigest: sha256(JSON.stringify(body)) };
	}
	/** The control's build of `session`, stopped at its third and last compaction, which left its record out. */
	const controlled = (session: (typeof sessions)[number], change: Partial<Body> = {}): ReplayBuildReceipt =>
		seal({
			version: 1,
			control: CONTROL,
			trees: { fork: patched, legion: tree("/legion", { commit: "c".repeat(40) }) },
			source: session,
			work: { bytes: 50, sha256: "7".repeat(64) },
			records: { compactions: 3, records: 2, leftOut: { states: 1 }, firstLeftOut: 3 },
			manifestDigest: null,
			failure: "record-left-out-states",
			...change,
		});
	/** The same session's build with the switch off on the control commit's base, every record held. */
	const original = (session: (typeof sessions)[number], change: Partial<Body> = {}): ReplayBuildReceipt =>
		seal({
			version: 1,
			control: "",
			trees: { fork: tree("/fork"), legion: tree("/legion", { commit: "c".repeat(40) }) },
			source: session,
			work: { bytes: 60, sha256: "8".repeat(64) },
			records: { compactions: 9, records: 9, leftOut: {}, firstLeftOut: null },
			manifestDigest: "9".repeat(64),
			failure: null,
			...change,
		});
	const all = () => sessions.flatMap(session => [controlled(session), original(session)]);
	const otherCodes = (receipts: ReplayBuildReceipt[], given = sessions) =>
		forkControlVerdict(CONTROL, given, receipts, PATCH).other.map(failure => failure.code);

	it("counts the control where each session's build stopped at a record left out for its states", () => {
		expect(forkControlVerdict(CONTROL, sessions, all(), PATCH)).toEqual({
			name: CONTROL,
			predicted: "record-left-out-states",
			predictedCount: 2,
			consequent: {},
			other: [],
			counted: true,
		});
	});

	it.each([
		["one session's control build is missing", () => all().slice(1), "control-build-missing-or-duplicate"],
		[
			"a control build stopped at another gate",
			() => [controlled(sessions[0]!, { failure: "record-exact-refusal" }), ...all().slice(1)],
			"record-exact-refusal",
		],
		[
			"a control build also left a record out for another cause",
			() => [
				controlled(sessions[0]!, {
					records: { compactions: 3, records: 1, leftOut: { states: 1, copies: 1 }, firstLeftOut: 3 },
				}),
				...all().slice(1),
			],
			"record-left-out-states",
		],
		[
			"a control build went on past its first left-out record",
			() => [
				controlled(sessions[0]!, {
					records: { compactions: 4, records: 3, leftOut: { states: 1 }, firstLeftOut: 3 },
				}),
				...all().slice(1),
			],
			"record-left-out-states",
		],
		[
			"a control build finished",
			() => [controlled(sessions[0]!, { failure: null }), ...all().slice(1)],
			"control-predicted-code-missing",
		],
		[
			"the control commit does not verify against its patch",
			() => [
				controlled(sessions[0]!, {
					trees: {
						fork: { ...patched, control: { ...patched.control!, patch: "tree-mismatch" } },
						legion: tree("/legion", { commit: "c".repeat(40) }),
					},
				}),
				...all().slice(1),
			],
			"control-patch-unverified",
		],
		[
			"a control build's Legion tree holds a change",
			() => [
				controlled(sessions[0]!, {
					trees: { fork: patched, legion: tree("/legion", { commit: "c".repeat(40), clean: false }) },
				}),
				...all().slice(1),
			],
			"control-tree-unclean",
		],
		[
			"the switch-off build left a record out",
			() => [
				...all().slice(0, 3),
				original(sessions[1]!, {
					records: { compactions: 9, records: 8, leftOut: { states: 1 }, firstLeftOut: 4 },
				}),
			],
			"control-baseline-unclean",
		],
		[
			"the switch-off build ran another fork commit",
			() => [
				...all().slice(0, 3),
				original(sessions[1]!, {
					trees: {
						fork: tree("/fork", { commit: "d".repeat(40) }),
						legion: tree("/legion", { commit: "c".repeat(40) }),
					},
				}),
			],
			"control-baseline-missing",
		],
		[
			"a receipt was changed after the build sealed it",
			() => [{ ...controlled(sessions[0]!), work: null }, ...all().slice(1)],
			"build-receipt-binding-invalid",
		],
	] as const)("leaves the control uncounted where %s", (_name, receipts, code) => {
		const verdict = forkControlVerdict(CONTROL, sessions, [...receipts()], PATCH);
		expect(verdict.other.map(failure => failure.code)).toContain(code);
		expect(verdict.counted).toBe(false);
	});

	it("requires a result for both replayed sessions", () => {
		expect(otherCodes(all(), sessions.slice(0, 1))).toEqual(["control-sessions-incomplete"]);
	});

	it("refuses a control commit whose patch digest is not the harness's patch", () => {
		const verdict = forkControlVerdict(CONTROL, sessions, all(), "2".repeat(64));
		expect(verdict.other.map(failure => failure.code)).toEqual([
			"control-patch-unverified",
			"control-patch-unverified",
		]);
	});
});
