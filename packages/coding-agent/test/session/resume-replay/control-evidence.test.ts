import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { $ } from "bun";
import { RESUME_RECORD_MAX_BYTES } from "../../../src/session/resume-record";
import type { CompactionEntry, ResumeLeftOut, ResumeRecord } from "../../../src/session/session-entries";
import type { ReplayTreeIdentity } from "./contracts";
import {
	forkControlVerdict,
	heldReplayRecord,
	type ReplayBuildReceipt,
	type ReplayReadLimit,
	ReplayBuildStop,
	readWorkCopy,
} from "./control-evidence";
import {
	REPLAY_CONTROLS,
	type ReplayControlName,
	type ReplayControlSpec,
	replayControlPatchFile,
	replayControlTree,
	replayTreeIdentity,
	replayWritersGate,
	replayWritersGateSkippable,
} from "./controls";

const scratch: string[] = [];
afterEach(async () => {
	for (const dir of scratch.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

const sha256 = (value: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(value).digest("hex");

describe("a working copy read in fixed-size reads", () => {
	const leftOut = (cause: string) => ({ reason: "size", cause, sessionId: "s", rules: "r", reducers: "d", host: "h" });
	const lines = [
		{ type: "title", title: "t" },
		{ type: "session", id: "s" },
		{ type: "compaction", id: "c1", resume: { version: 3, ids: { count: 0, bits: "" } } },
		{ type: "message", id: "m", details: { type: "compaction" } },
		{ type: "compaction", id: "c2", resume: { version: 3 } },
		{ type: "compaction", id: "c3" },
		{ type: "compaction", id: "c4", resumeLeftOut: leftOut("states") },
		{ type: "compaction", id: "c5", resumeLeftOut: leftOut("selection") },
		{ type: "compaction", id: "c6", resumeLeftOut: leftOut("states") },
	].map(line => JSON.stringify(line));
	const write = async (text: string) => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "replay-control-evidence-"));
		scratch.push(dir);
		const work = path.join(dir, "session.jsonl");
		await Bun.write(work, text);
		return work;
	};

	const records = {
		compactions: 6,
		records: 2,
		idsDropped: 1,
		firstIdsDropped: 2,
		unmarked: [3],
		leftOut: { states: 2, selection: 1 },
		firstLeftOut: 4,
	};

	it("gives the same size, hash and compactions wherever its reads split its lines", async () => {
		const text = `${lines.join("\n")}\n`;
		const work = await write(text);
		for (let chunkBytes = 1; chunkBytes <= text.length; chunkBytes++)
			expect({ chunkBytes, ...readWorkCopy(work, { checkLines: true, chunkBytes }) }).toEqual({
				chunkBytes,
				bytes: text.length,
				sha256: sha256(text),
				records,
			});
	});

	it("refuses a line that is not a whole record with an identity, and a last line with no newline", async () => {
		const at = Buffer.byteLength(`${lines.slice(0, 3).join("\n")}\n`);
		const corrupt = (line: string) => `${[...lines.slice(0, 3), line, ...lines.slice(3)].join("\n")}\n`;
		const cases = [
			{ text: corrupt('{"type":"message","id":"cut'), error: `Invalid working-copy JSON line at byte ${at}` },
			{ text: corrupt(""), error: `Invalid working-copy JSON line at byte ${at}` },
			{ text: corrupt("[1]"), error: `Invalid working-copy record at byte ${at}` },
			{ text: corrupt('{"id":"x"}'), error: `Invalid working-copy record at byte ${at}` },
			{ text: corrupt('{"type":"message"}'), error: `Working-copy record lacks identity at byte ${at}` },
			{ text: corrupt('{"type":"message","id":""}'), error: `Working-copy record lacks identity at byte ${at}` },
			{
				text: lines.join("\n"),
				error: `Working copy ends within a line at byte ${Buffer.byteLength(`${lines.slice(0, -1).join("\n")}\n`)}`,
			},
		];
		for (const { text, error } of cases) {
			const work = await write(text);
			for (let chunkBytes = 1; chunkBytes <= text.length; chunkBytes++)
				expect(() => readWorkCopy(work, { checkLines: true, chunkBytes })).toThrow(error);
		}
	});

	it("reads for a receipt a copy that a failed write left cut, decoding only its compactions", async () => {
		const cut = '{"type":"message","id":"cut';
		const cutCompaction = '{"type":"compaction","id":"c7","summary":"cut';
		const texts = [
			lines.join("\n"),
			`${[...lines.slice(0, 3), cut, ...lines.slice(3)].join("\n")}\n${cut}`,
			`${lines.join("\n")}\n${cutCompaction}`,
		];
		for (const text of texts) {
			const work = await write(text);
			for (let chunkBytes = 1; chunkBytes <= text.length; chunkBytes++)
				expect({ chunkBytes, ...readWorkCopy(work, { checkLines: false, chunkBytes }) }).toEqual({
					chunkBytes,
					bytes: text.length,
					sha256: sha256(text),
					records,
				});
		}
	});
});

describe("a control commit checked against its patch", () => {
	const CONTROL = "legion-phase-stall-removed";
	const FORK_CONTROL = "memory-transcript-17195b0b";
	const git = (dir: string, args: string[]) =>
		$`git -c user.name=replay -c user.email=replay@invalid -c commit.gpgsign=false -c core.hooksPath=/dev/null ${args}`
			.cwd(dir)
			.env({ ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" })
			.quiet();
	const commitAll = async (dir: string, message: string) => {
		await git(dir, ["add", "-A"]);
		await git(dir, ["commit", "-q", "-m", message]);
		return (await git(dir, ["rev-parse", "HEAD"])).text().trim();
	};

	/** Each file `control`'s patch changes, with a text of it that holds each hunk's old lines at the hunk's own line numbers. */
	async function patchedFiles(control: ReplayControlName): Promise<{ target: string; text: string }[]> {
		const patch = await Bun.file(replayControlPatchFile(control)).text();
		return patch
			.split(/^(?=--- a\/)/m)
			.slice(1)
			.map(file => {
				const target = /^\+\+\+ b\/(.+)$/m.exec(file)![1]!;
				const before: string[] = [];
				for (const hunk of file.split(/^(?=@@ )/m).slice(1)) {
					const start = Number(/^@@ -(\d+)/.exec(hunk)![1]);
					while (before.length < start - 1) before.push(`// line ${before.length + 1}`);
					for (const line of hunk.split("\n").slice(1))
						if (line.startsWith(" ") || line.startsWith("-")) before.push(line.slice(1));
				}
				return { target, text: `${before.join("\n")}\n` };
			});
	}

	/**
	 * A repository whose base commit holds the lines `control`'s patch changes, and whose HEAD is the control commit
	 * made the way prepare-control.sh makes it: the control's restored files taken whole from `restored`, the patch
	 * applied, then `change`, with `trailer` as its patch digest. `restored`, the base's parent, stands for the commit
	 * the control restores its files from, which a checkout without the fork's history lacks.
	 */
	async function controlRepository(
		options: { control?: ReplayControlName; change?: (dir: string) => Promise<void>; trailer?: string } = {},
	): Promise<{ dir: string; restored: string | undefined }> {
		const { control = CONTROL, change, trailer } = options;
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "replay-control-repo-"));
		scratch.push(dir);
		const patchFile = replayControlPatchFile(control);
		for (const { target, text } of await patchedFiles(control)) await Bun.write(path.join(dir, target), text);
		await git(dir, ["init", "-q"]);
		const spec: ReplayControlSpec = REPLAY_CONTROLS[control];
		const restoredPaths = spec.restored?.paths ?? [];
		let restored: string | undefined;
		if (restoredPaths.length > 0) {
			for (const file of restoredPaths) await Bun.write(path.join(dir, file), "// the restored commit's\n");
			restored = await commitAll(dir, "restored");
		}
		for (const file of restoredPaths) await Bun.write(path.join(dir, file), "// the base's\n");
		await commitAll(dir, "base");
		if (restored) await git(dir, ["checkout", "-q", restored, "--", ...restoredPaths]);
		await git(dir, ["apply", patchFile]);
		await change?.(dir);
		await git(dir, ["add", "-A"]);
		const digest = trailer ?? sha256(await Bun.file(patchFile).bytes());
		await git(dir, [
			"commit",
			"-q",
			"-m",
			`replay control ${control}`,
			"-m",
			`Replay-Control: ${control}\nReplay-Control-Patch: ${digest}`,
		]);
		return { dir, restored };
	}

	it("verifies a commit that is its patch on its base", async () => {
		const identity = await replayTreeIdentity((await controlRepository()).dir);
		expect(identity.clean).toBe(true);
		expect(identity.control).toMatchObject({ name: CONTROL, patch: "verified" });
	}, 60_000);

	it("verifies a fork-commit control's restored files when checked from a directory inside its repository", async () => {
		const { dir, restored } = await controlRepository({ control: FORK_CONTROL });
		const spec: { commit: string } = REPLAY_CONTROLS[FORK_CONTROL].restored;
		const commit = spec.commit;
		const cwd = process.cwd();
		spec.commit = restored!;
		process.chdir(path.join(dir, "packages", "coding-agent"));
		try {
			expect((await replayTreeIdentity(dir)).control).toMatchObject({ name: FORK_CONTROL, patch: "verified" });
		} finally {
			process.chdir(cwd);
			spec.commit = commit;
		}
	}, 60_000);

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
	] as const)(
		"refuses a commit that %s",
		async (_name, change, trailer, check) => {
			expect((await replayTreeIdentity((await controlRepository({ change, trailer })).dir)).control?.patch).toBe(
				check,
			);
		},
		60_000,
	);

	describe("its tree built for a check of its patch alone", () => {
		const MISSING = "1".repeat(40);

		/**
		 * A repository for the fork-commit control: its first commit holds the texts the control's patch applies to and
		 * stands for the restored commit; its base, the second, holds the first patched file's text one line lower where
		 * `shifted`, and a file the patch does not change.
		 */
		async function forkRepository(shifted: boolean) {
			const files = await patchedFiles(FORK_CONTROL);
			const first = files[0]!;
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "replay-control-repo-"));
			scratch.push(dir);
			await git(dir, ["init", "-q"]);
			for (const { target, text } of files) await Bun.write(path.join(dir, target), text);
			const restored = await commitAll(dir, "restored");
			if (shifted)
				await Bun.write(path.join(dir, first.target), `// a line the restored commit lacks\n${first.text}`);
			await Bun.write(path.join(dir, "unpatched.ts"), "// the base's\n");
			const base = await commitAll(dir, "base");
			return { repo: vcs.git(dir)!, base, restored, target: first.target };
		}

		/** The fork-commit control's tree on `base` with `restored` as its restored files, or the message of the refusal. */
		async function built(
			repo: VcsGitRepo,
			base: string,
			restored: { commit: string; paths: readonly string[] },
			restore: "all" | "patched-paths",
		): Promise<string> {
			const spec: { commit: string; paths: readonly string[] } = REPLAY_CONTROLS[FORK_CONTROL].restored;
			const kept = { ...spec };
			Object.assign(spec, restored);
			try {
				return await replayControlTree(repo, base, FORK_CONTROL, { restore }).catch(
					(error: Error) => error.message,
				);
			} finally {
				Object.assign(spec, kept);
			}
		}

		it("restores a restored file its patch changes before the patch applies", async () => {
			const { repo, base, restored, target } = await forkRepository(true);
			const tree = await built(repo, base, { commit: restored, paths: [target] }, "patched-paths");
			expect(tree).toMatch(/^[0-9a-f]{40}$/);
			expect(tree).toBe(await built(repo, base, { commit: restored, paths: [target] }, "all"));
		}, 60_000);

		it("names the restored commit a file its patch changes needs where the repository lacks it", async () => {
			const { repo, base, target } = await forkRepository(true);
			expect(await built(repo, base, { commit: MISSING, paths: [target] }, "patched-paths")).toBe(
				`replay-control-restored-commit-missing: ${MISSING}`,
			);
		}, 60_000);

		it("needs no restored commit for a restored file its patch leaves alone, where the whole tree does", async () => {
			const { repo, base } = await forkRepository(false);
			const restored = { commit: MISSING, paths: ["unpatched.ts"] };
			expect(await built(repo, base, restored, "patched-paths")).toMatch(/^[0-9a-f]{40}$/);
			expect(await built(repo, base, restored, "all")).toBe(`replay-control-restored-commit-missing: ${MISSING}`);
		}, 60_000);
	});
});

describe("the fork-commit controls' patches on this fork's HEAD (a legion-commit control's patch applies to the Legion tree, not checked here)", () => {
	it("each builds its control's tree, every hunk at its own line numbers", async () => {
		const repo = vcs.git(import.meta.dir);
		const base = repo && (await repo.headSha());
		if (!repo || !base)
			throw new Error(
				`${import.meta.dir} is in no Git checkout with a commit: this test checks the patches against its HEAD`,
			);
		const forkCommit = (Object.keys(REPLAY_CONTROLS) as ReplayControlName[]).filter(
			name => REPLAY_CONTROLS[name].mechanism === "fork-commit",
		);
		const outcome: Record<string, string> = {};
		for (const name of forkCommit)
			outcome[name] = await replayControlTree(repo, base, name, { restore: "patched-paths" }).then(
				() => "built",
				(error: Error) => error.message,
			);
		expect(outcome).toEqual(Object.fromEntries(forkCommit.map(name => [name, "built"])));
	}, 60_000);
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
	const noneDropped = { idsDropped: 0, firstIdsDropped: null, unmarked: [] };
	/** The control's build of `session`, stopped at its third and last compaction, which left its record out. */
	const controlled = (session: (typeof sessions)[number], change: Partial<Body> = {}): ReplayBuildReceipt =>
		seal({
			version: 1,
			control: CONTROL,
			writersGate: "skipped",
			trees: { fork: patched, legion: tree("/legion", { commit: "c".repeat(40) }) },
			source: session,
			work: { bytes: 50, sha256: "7".repeat(64) },
			records: { compactions: 3, records: 2, ...noneDropped, leftOut: { states: 1 }, firstLeftOut: 3 },
			readLimitDrops: [],
			manifestDigest: null,
			failure: "record-left-out-states",
			...change,
		});
	/** The same session's build with the switch off on the control commit's base, every record held. */
	const original = (session: (typeof sessions)[number], change: Partial<Body> = {}): ReplayBuildReceipt =>
		seal({
			version: 1,
			control: "",
			writersGate: "passed",
			trees: { fork: tree("/fork"), legion: tree("/legion", { commit: "c".repeat(40) }) },
			source: session,
			work: { bytes: 60, sha256: "8".repeat(64) },
			records: { compactions: 9, records: 9, ...noneDropped, leftOut: {}, firstLeftOut: null },
			readLimitDrops: [],
			manifestDigest: "9".repeat(64),
			failure: null,
			...change,
		});
	const all = () => sessions.flatMap(session => [controlled(session), original(session)]);
	const otherCodes = (receipts: ReplayBuildReceipt[], given = sessions) =>
		forkControlVerdict(CONTROL, given, receipts, PATCH).other.map(failure => failure.code);
	/**
	 * The control's builds of both sessions, each stopped at its last compaction, left out for its states, after
	 * records written without their id set: one at the fifth of eight compactions, and two from the second of six.
	 */
	const dropped = () => [
		controlled(sessions[0]!, {
			records: {
				compactions: 8,
				records: 7,
				idsDropped: 1,
				firstIdsDropped: 5,
				unmarked: [],
				leftOut: { states: 1 },
				firstLeftOut: 8,
			},
		}),
		controlled(sessions[1]!, {
			records: {
				compactions: 6,
				records: 5,
				idsDropped: 2,
				firstIdsDropped: 2,
				unmarked: [],
				leftOut: { states: 1 },
				firstLeftOut: 6,
			},
		}),
	];
	const readLimit = { bytes: 16_843_479, limit: 16_777_216 };
	/** A control build of the first session carried past its fifth compaction for its read limit, left out its sixth. */
	const readLimited = (change: Partial<NonNullable<Body["records"]>> = {}, drops = [{ k: 5, ...readLimit }]) =>
		controlled(sessions[0]!, {
			records: {
				compactions: 6,
				records: 4,
				...noneDropped,
				unmarked: [5],
				leftOut: { states: 1 },
				firstLeftOut: 6,
				...change,
			},
			readLimitDrops: drops,
		});

	it("counts the control where each session's build stopped at a record left out for its states", () => {
		expect(forkControlVerdict(CONTROL, sessions, all(), PATCH)).toEqual({
			name: CONTROL,
			predicted: "record-left-out-states",
			predictedCount: 2,
			consequent: {},
			other: [],
			counted: true,
			firstIdsDropped: { [sessions[0]!.sha256]: null, [sessions[1]!.sha256]: null },
			firstReadLimitDropped: { [sessions[0]!.sha256]: null, [sessions[1]!.sha256]: null },
		});
	});

	it("counts the records a control build wrote without their id set before its left-out one as declared, naming each session's first", () => {
		const receipts = [...dropped(), ...sessions.map(session => original(session))];
		expect(forkControlVerdict(CONTROL, sessions, receipts, PATCH)).toEqual({
			name: CONTROL,
			predicted: "record-left-out-states",
			predictedCount: 2,
			consequent: { "record-ids-dropped": 3 },
			other: [],
			counted: true,
			firstIdsDropped: { [sessions[0]!.sha256]: 5, [sessions[1]!.sha256]: 2 },
			firstReadLimitDropped: { [sessions[0]!.sha256]: null, [sessions[1]!.sha256]: null },
		});
	});

	it("counts the compactions a control build carried past for their read limit before its left-out one as declared, naming each session's first", () => {
		// The first session's control build carried past compaction 5 for its read limit and left out 6; the second's
		// wrote compaction 5 without its id set and left out 8.
		const s5 = controlled(sessions[1]!, {
			records: {
				compactions: 8,
				records: 7,
				idsDropped: 1,
				firstIdsDropped: 5,
				unmarked: [],
				leftOut: { states: 1 },
				firstLeftOut: 8,
			},
		});
		const receipts = [readLimited(), s5, ...sessions.map(session => original(session))];
		expect(forkControlVerdict(CONTROL, sessions, receipts, PATCH)).toEqual({
			name: CONTROL,
			predicted: "record-left-out-states",
			predictedCount: 2,
			consequent: { "record-ids-dropped": 1, "record-read-limit-dropped": 1 },
			other: [],
			counted: true,
			firstIdsDropped: { [sessions[0]!.sha256]: null, [sessions[1]!.sha256]: 5 },
			firstReadLimitDropped: { [sessions[0]!.sha256]: { k: 5, ...readLimit }, [sessions[1]!.sha256]: null },
		});
	});

	it("leaves the control uncounted where the switch-off build wrote a record without its id set", () => {
		const verdict = forkControlVerdict(
			CONTROL,
			sessions,
			[
				...dropped(),
				original(sessions[0]!),
				original(sessions[1]!, {
					records: {
						compactions: 9,
						records: 9,
						idsDropped: 1,
						firstIdsDropped: 4,
						unmarked: [],
						leftOut: {},
						firstLeftOut: null,
					},
				}),
			],
			PATCH,
		);
		expect(verdict.other).toEqual([
			{ code: "control-baseline-unclean", stop: -1, path: `/sessions/${sessions[1]!.sha256}` },
		]);
		expect(verdict.counted).toBe(false);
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
					records: {
						compactions: 3,
						records: 1,
						...noneDropped,
						leftOut: { states: 1, copies: 1 },
						firstLeftOut: 3,
					},
				}),
				...all().slice(1),
			],
			"record-left-out-states",
		],
		[
			"a control build went on past its first left-out record",
			() => [
				controlled(sessions[0]!, {
					records: { compactions: 4, records: 3, ...noneDropped, leftOut: { states: 1 }, firstLeftOut: 3 },
				}),
				...all().slice(1),
			],
			"record-left-out-states",
		],
		[
			"a control build's compaction with neither record nor mark is no read-limit drop of its build",
			() => [readLimited({}, []), ...all().slice(1)],
			"record-unmarked-not-read-limit-drop",
		],
		[
			"a control build's read-limit drop is no compaction its working copy holds with neither record nor mark",
			() => [readLimited({ records: 5, unmarked: [] }), ...all().slice(1)],
			"record-unmarked-not-read-limit-drop",
		],
		[
			"a control build's read-limit drop was within its limit",
			() => [readLimited({}, [{ k: 5, bytes: readLimit.limit, limit: readLimit.limit }]), ...all().slice(1)],
			"record-left-out-states",
		],
		[
			"a control build's read-limit drop is not before its left-out record",
			() => [readLimited({ unmarked: [6] }, [{ k: 6, ...readLimit }]), ...all().slice(1)],
			"record-left-out-states",
		],
		[
			"a control build's first record without its id set is not before its left-out record",
			() => [
				controlled(sessions[0]!, {
					records: {
						compactions: 3,
						records: 2,
						idsDropped: 1,
						firstIdsDropped: 3,
						unmarked: [],
						leftOut: { states: 1 },
						firstLeftOut: 3,
					},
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
					records: { compactions: 9, records: 8, ...noneDropped, leftOut: { states: 1 }, firstLeftOut: 4 },
				}),
			],
			"control-baseline-unclean",
		],
		[
			"the switch-off build carried past a compaction for its read limit",
			() => [...all().slice(0, 3), original(sessions[1]!, { readLimitDrops: [{ k: 4, ...readLimit }] })],
			"control-baseline-unclean",
		],
		[
			"the switch-off build skipped the writers gate",
			() => [...all().slice(0, 3), original(sessions[1]!, { writersGate: "skipped" })],
			"control-baseline-writers-gate-not-passed",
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

/** No control, then every control the harness runs. */
const BUILDS: readonly (ReplayControlName | "")[] = ["", ...(Object.keys(REPLAY_CONTROLS) as ReplayControlName[])];
const FORK_COMMIT = "memory-transcript-17195b0b";
const everyBuild = <T>(value: T) => Object.fromEntries(BUILDS.map(name => [name, value]));

describe("run.sh's writers gate as a build takes it", () => {
	/** What each build takes from OMP_TEST_REPLAY_WRITERS_GATE `outcome`, or the message of its refusal. */
	const taken = (outcome: string | undefined) =>
		Object.fromEntries(
			BUILDS.map(name => {
				try {
					return [name, replayWritersGate(name, outcome)];
				} catch (error) {
					return [name, (error as Error).message];
				}
			}),
		);

	it("may be skipped by a fork-commit control's build alone", () => {
		expect(BUILDS.filter(name => replayWritersGateSkippable(name))).toEqual([FORK_COMMIT]);
	});

	it("is taken as passed from any build, as skipped from a fork-commit control's alone, and refused otherwise", () => {
		expect(taken("passed")).toEqual(everyBuild("passed"));
		expect(taken("skipped")).toEqual({ ...everyBuild("replay-writers-gate-refused"), [FORK_COMMIT]: "skipped" });
		for (const outcome of [undefined, "", "skip", "PASSED", " passed"])
			expect(taken(outcome)).toEqual(everyBuild("replay-writers-gate-refused"));
	});
});

describe("the build's record gate", () => {
	const whole = { version: 3, cutEntryId: "e", ids: { count: 0, bits: "" }, carried: [] } as unknown as ResumeRecord;
	const { ids: _ids, ...withoutIds } = whole;
	/**
	 * What each build's gate does with `change` as compaction 2, with the memory transcript's read-limit warning
	 * `readLimit` logged at it: the record it holds, the read-limit drop it carries past, or where it stops.
	 */
	const gated = (change: Partial<CompactionEntry>, refusals = 0, readLimit?: ReplayReadLimit) =>
		Object.fromEntries(
			BUILDS.map(name => {
				const written = { type: "compaction", id: "c", ...change } as CompactionEntry;
				try {
					return [name, heldReplayRecord(2, written, refusals, name, readLimit)];
				} catch (error) {
					if (!(error instanceof ReplayBuildStop)) throw error;
					return [name, `${error.code} at ${error.k}`];
				}
			}),
		);

	it("stops every build but a fork-commit control's at a record without its id set, which that build holds and goes past", () => {
		expect(gated({ resume: withoutIds })).toEqual({
			...everyBuild("record-not-whole at 2"),
			[FORK_COMMIT]: withoutIds,
		});
	});

	it("stops a fork-commit control's build too at an exact refusal, a left-out record and a record missing or over the cap", () => {
		const leftOut = { reason: "size", cause: "states", sessionId: "s", rules: "r", reducers: "d", host: "h" };
		const over = {
			...withoutIds,
			carried: [{ body: "x".repeat(RESUME_RECORD_MAX_BYTES) }],
		} as unknown as ResumeRecord;
		const warned = { bytes: 17, limit: 16 };
		expect(gated({ resume: whole })).toEqual(everyBuild(whole));
		expect(gated({ resume: whole }, 0, warned)).toEqual(everyBuild(whole));
		expect(gated({ resume: whole }, 1)).toEqual(everyBuild("record-exact-refusal at 2"));
		expect(gated({}, 1, warned)).toEqual(everyBuild("record-exact-refusal at 2"));
		expect(gated({ resumeLeftOut: leftOut as ResumeLeftOut })).toEqual(everyBuild("record-left-out-states at 2"));
		expect(gated({ resumeLeftOut: leftOut as ResumeLeftOut }, 0, warned)).toEqual(
			everyBuild("record-left-out-states at 2"),
		);
		expect(gated({})).toEqual(everyBuild("record-not-whole at 2"));
		expect(gated({ resume: over })).toEqual(everyBuild("record-not-whole at 2"));
	});

	it("carries a fork-commit control's build alone past a compaction with neither record nor mark whose read-limit warning came with it", () => {
		expect(gated({}, 0, { bytes: 17, limit: 16 })).toEqual({
			...everyBuild("record-not-whole at 2"),
			[FORK_COMMIT]: { k: 2, bytes: 17, limit: 16 },
		});
	});

	it("stops every build at a compaction with neither record nor mark whose read-limit warning was within its limit", () => {
		expect(gated({}, 0, { bytes: 16, limit: 16 })).toEqual(everyBuild("record-not-whole at 2"));
	});
});
