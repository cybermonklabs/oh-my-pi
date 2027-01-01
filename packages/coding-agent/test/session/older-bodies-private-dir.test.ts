/**
 * Exercise the older-entry store and the synchronous and asynchronous rewrite
 * spools in a child process. Check which directories they open, which notices
 * they emit, and what stays on disk after they exit.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { CURRENT_SESSION_VERSION, type SessionHeader } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { OlderBodiesProbeResult } from "../fixtures/older-bodies-private-dir-probe";

/** Larger than any value an entry before the cut keeps in memory. */
const BODY = "x".repeat(4096);
const TIMESTAMP = "2026-01-01T00:00:00.000Z";
const probePath = path.join(import.meta.dir, "../fixtures/older-bodies-private-dir-probe.ts");
const COLD_WARNING =
	"Older session entries are kept compressed in memory: their store cannot be made under the temporary directory";
const SPOOL_WARNING = "Session rewrites stream straight to the store: their spool file cannot be used";

/** A session whose compaction keeps `u2` on: `u1` and `a1` lie before the cut. */
async function writeSession(dir: string): Promise<string> {
	const header: SessionHeader = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: path.basename(dir),
		timestamp: TIMESTAMP,
		cwd: dir,
	};
	const reply = (text: string) => ({
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-20250514",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 2,
	});
	const records = [
		{ type: "message", id: "u1", message: { role: "user", content: `u1 ${BODY}`, timestamp: 1 } },
		{ type: "message", id: "a1", message: reply(`a1 ${BODY}`) },
		{ type: "message", id: "u2", message: { role: "user", content: `u2 ${BODY}`, timestamp: 3 } },
		{ type: "compaction", id: "c1", summary: `c1 ${BODY}`, firstKeptEntryId: "u2", tokensBefore: 1000 },
		{ type: "message", id: "a2", message: reply(`a2 ${BODY}`) },
	];
	const entries = records.map((record, index) => ({
		...record,
		parentId: index === 0 ? null : records[index - 1]!.id,
		timestamp: TIMESTAMP,
	}));
	const file = path.join(dir, "session.jsonl");
	await Bun.write(file, [header, ...entries].map(line => `${JSON.stringify(line)}\n`).join(""));
	return file;
}

const dirs: TempDir[] = [];

/** The store and spool directories a test puts under the directory standing for `os.tmpdir()`. */
interface PrivateDirs {
	/** The directories' mode bits. */
	mode: number;
	/** The account id the directories are named for; this account's by default. */
	uid?: number;
	/** Make each a link to a directory of this account's with `mode`, made elsewhere. */
	linked?: boolean;
}

/** A session, and a directory standing for `os.tmpdir()` that holds `privateDirs`, or no store or spool directory. */
async function setUp(privateDirs: PrivateDirs | undefined): Promise<{ file: string; tmp: string }> {
	const sessionDir = TempDir.createSync("@omp-private-dir-session-");
	const tmp = TempDir.createSync("@omp-private-dir-tmp-");
	// Removed after `tmp`, whose links name directories in it.
	const linkTargets = TempDir.createSync("@omp-private-dir-link-targets-");
	dirs.push(sessionDir, tmp, linkTargets);
	if (privateDirs) {
		const { mode, uid = process.getuid?.(), linked = false } = privateDirs;
		for (const kind of ["cold", "spool"]) {
			const name = `omp-${kind}-${uid}`;
			const dir = (linked ? linkTargets : tmp).join(name);
			fs.mkdirSync(dir);
			fs.chmodSync(dir, mode);
			if (linked) fs.symlinkSync(dir, tmp.join(name));
		}
	}
	return { file: await writeSession(sessionDir.path()), tmp: tmp.path() };
}

/** What the probe reports when the store and the spool refuse their directories, named for account `uid`. */
function refusedDirs(uid: number | undefined): OlderBodiesProbeResult {
	return {
		resumes: [
			{ storeInMemory: true, storeBacking: "memory", coldEntries: 2, readsBack: true, notices: expect.any(Array) },
			{ storeInMemory: true, storeBacking: "memory", coldEntries: 2, readsBack: true, notices: expect.any(Array) },
		],
		rewritesStored: [true, true],
		streamed: 2,
		opened: [],
		openedIn: [],
		warnings: [COLD_WARNING, SPOOL_WARNING],
		underTmp: [`omp-cold-${uid}`, `omp-spool-${uid}`],
	};
}

async function runProbe(scenario: string, tmp: string, file: string): Promise<string> {
	const child = Bun.spawn([process.execPath, probePath, scenario, tmp, file], {
		cwd: path.join(import.meta.dir, "../../../.."),
		env: { ...process.env, PI_CODING_AGENT_DIR: path.join(path.dirname(file), "agent") },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(exitCode, stderr).toBe(0);
	return stdout;
}

async function probe(scenario: string, tmp: string, file: string): Promise<OlderBodiesProbeResult> {
	return JSON.parse(await runProbe(scenario, tmp, file)) as OlderBodiesProbeResult;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) {
		for (const name of fs.readdirSync(dir.path())) fs.chmodSync(path.join(dir.path(), name), 0o700);
		dir.removeSync();
	}
});

describe("older entry bodies and rewrite bodies by the temporary directory", () => {
	// Each case here names its directories for the account id and checks them against it; the links of
	// the linked case also need a privilege on Windows, which has no account id.
	describe.skipIf(process.getuid === undefined)("where the account id can be read", () => {
		// If this regresses, a session keeps its older bodies whole in memory, or every rewrite streams
		// from the live entries, on a host whose store and spool directories are exactly as omp makes them.
		it("use a file in a directory this account owns with mode 0700", async () => {
			const { file, tmp } = await setUp({ mode: 0o700 });
			const result = await probe("private", tmp, file);
			const uid = process.getuid!();
			expect({
				...result,
				opened: result.opened.map(name => path.dirname(name)),
			}).toEqual({
				resumes: [
					{ storeInMemory: false, storeBacking: "primary", coldEntries: 2, readsBack: true, notices: [] },
					{ storeInMemory: false, storeBacking: "primary", coldEntries: 2, readsBack: true, notices: [] },
				],
				rewritesStored: [true, true],
				streamed: 2,
				opened: [`omp-cold-${uid}`, `omp-cold-${uid}`, `omp-spool-${uid}`, `omp-spool-${uid}`],
				openedIn: Array.from({ length: 4 }, () => ({ mode: 0o700, uid })),
				warnings: [],
				underTmp: [`omp-cold-${uid}`, `omp-spool-${uid}`],
			});
			// Every file was unlinked as soon as it was open.
			for (const name of result.underTmp) expect(await fs.promises.readdir(path.join(tmp, name))).toEqual([]);
		}, 30_000);

		it("removes the fresh spool directory before an exit can run after creation", async () => {
			const { file, tmp } = await setUp({ mode: 0o755 });
			const uid = process.getuid!();
			const fresh = await runProbe("exit-during-spool-open", tmp, file);
			expect(fresh).toMatch(new RegExp(`^omp-spool-${uid}-[a-zA-Z0-9]+$`));
			expect(fs.readdirSync(tmp).sort()).toEqual([`omp-cold-${uid}`, `omp-spool-${uid}`]);
		}, 30_000);

		it("logs a fresh cold-store directory once across two resumes", async () => {
			const { file, tmp } = await setUp({ mode: 0o755 });
			const result = await probe("fallback", tmp, file);
			expect(result.resumes.map(resume => resume.storeBacking)).toEqual(["fallback", "fallback"]);
			expect(result.warnings.filter(warning => warning.includes("fresh private temporary directory"))).toEqual([
				"Older session entries use a fresh private temporary directory",
			]);
		}, 30_000);

		it.each([
			["an owner-only 0300 directory", { mode: 0o300 }, /EACCES|must be mode 0700/],
			["a symlink to a private directory", { mode: 0o700, linked: true }, /is a symlink/],
			["a refused file open", { mode: 0o700 }, /EACCES: test refused/],
		] as const)(
			"uses a fresh private directory for cold records and both rewrites after %s",
			async (failure, dirs, reason) => {
				const scenario = failure === "a refused file open" ? "open-failure" : "fallback";
				const { file, tmp } = await setUp(dirs);
				const result = await probe(scenario, tmp, file);
				const uid = process.getuid!();
				expect(result.resumes).toEqual(
					Array.from({ length: 2 }, () => ({
						storeInMemory: false,
						storeBacking: "fallback",
						coldEntries: 2,
						readsBack: true,
						notices: [expect.stringMatching(reason)],
					})),
				);
				expect(result.rewritesStored).toEqual([true, true]);
				expect(result.streamed).toBe(2);
				const parents = result.opened.map(name => path.dirname(name));
				expect(parents).toEqual([
					expect.stringMatching(new RegExp(`^omp-cold-${uid}-.+$`)),
					expect.stringMatching(new RegExp(`^omp-cold-${uid}-.+$`)),
					expect.stringMatching(new RegExp(`^omp-spool-${uid}-.+$`)),
					expect.stringMatching(new RegExp(`^omp-spool-${uid}-.+$`)),
				]);
				expect(new Set(parents).size).toBe(4);
				expect(result.openedIn).toEqual(Array.from({ length: 4 }, () => ({ mode: 0o700, uid })));
				expect(result.underTmp).toEqual([`omp-cold-${uid}`, `omp-spool-${uid}`]);
				// The open-failure child exits with both stores still live.
				expect(fs.readdirSync(tmp).sort()).toEqual(result.underTmp);
				for (const parent of parents) expect(fs.existsSync(path.join(tmp, parent))).toBe(false);
				expect(result.warnings).not.toContain(SPOOL_WARNING);
			},
			30_000,
		);

		// If this regresses, the store or the spool writes unmasked bodies into a directory another account
		// made first under this account's name, which that account can read whatever its mode.
		it("keep the bodies in memory and stream the rewrites, warning once each, in 0700 directories another account owns", async () => {
			// The probe reads this account's id plus one as its own (`other-account`), so the directories
			// named for that id, which this account makes, are another account's to it.
			const other = (process.getuid?.() ?? 0) + 1;
			const { file, tmp } = await setUp({ mode: 0o700, uid: other });
			const result = await probe("other-account", tmp, file);
			expect(result).toEqual(refusedDirs(other));
			for (const resume of result.resumes) {
				expect(resume.notices).toEqual([expect.stringContaining("is owned by uid")]);
			}
		}, 30_000);
	});

	// If this regresses, a session where the account id cannot be read (Windows) writes its older
	// bodies or its rewrites to files under the temporary directory, or logs a warning for a host
	// that has nothing wrong with it.
	it("keep the bodies compressed in memory, make no file and log nothing where the account id cannot be read", async () => {
		const { file, tmp } = await setUp(undefined);
		const result = await probe("no-account-id", tmp, file);
		expect(result).toEqual({
			resumes: [
				{ storeInMemory: true, storeBacking: "memory", coldEntries: 2, readsBack: true, notices: [] },
				{ storeInMemory: true, storeBacking: "memory", coldEntries: 2, readsBack: true, notices: [] },
			],
			rewritesStored: [true, true],
			streamed: 2,
			opened: [],
			openedIn: [],
			warnings: [],
			underTmp: [],
		});
	}, 30_000);
});
