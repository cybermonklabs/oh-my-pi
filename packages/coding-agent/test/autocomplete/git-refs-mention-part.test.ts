/**
 * Contract: the Git mention list reads its recent commits with one `git log` process, not the native log, and
 * branches, tags and status do not wait for it. Its rows are the ones the native log gave; without git, or with a
 * failing git, the list works without commits and shows no error. Reading them runs no program the repository names.
 *
 * A key matches a ref by fuzzy search only when fewer than 100 refs match by substring. The fuzzy texts of the ref names
 * are built from a list's first query on, in slices, by name, and a refresh adds the new names before it publishes; a
 * key that lacks at most one slice of them builds those in its own frame. They go 15 s after the list's last query.
 * The list draws the rows, order and count it drew before.
 */
import { afterEach, describe, expect, it, setSystemTime, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { arbitrateMentions } from "../../src/autocomplete/mentions/arbiter";
import { UnifiedMentionEngine } from "../../src/autocomplete/mentions/engine";
import { GithubMentionPart } from "../../src/autocomplete/mentions/sources/forge";
import { GitMentionSource } from "../../src/autocomplete/mentions/sources/git";
import { GitRefsMentionPart } from "../../src/autocomplete/mentions/sources/vcs";
import { MATCH_TIER, type MentionQuery, type MentionSourceResult } from "../../src/autocomplete/mentions/types";
import { FuzzyQuery } from "../../src/utils/fuzzy";

const SPECIAL_SUBJECT = `fix: ünïcödé "quotes" & <tags> $(echo no) \`ticks\` 100% {braces}`;

const temps: TempDir[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const temp of temps.splice(0)) temp.removeSync();
});

function git(cwd: string, ...args: string[]): void {
	const result = Bun.spawnSync(["git", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args], {
		cwd,
		env: {
			...Bun.env,
			// The box's git config (a `tag.gpgsign`, say) must not change what the test repositories hold.
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
	});
	if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
}

/** A repository with `subjects` as its commits, oldest first. */
function repository(subjects: readonly string[]): string {
	const temp = TempDir.createSync("pi-git-refs-mentions-");
	temps.push(temp);
	const dir = temp.path();
	git(dir, "init", "-q");
	for (const [index, subject] of subjects.entries()) {
		fs.writeFileSync(path.join(dir, "file.txt"), `${index}\n`);
		git(dir, "add", "file.txt");
		git(dir, "commit", "-q", "-m", subject);
	}
	return dir;
}

/** Gives the newest commit a signature, which no key made. */
function signHead(dir: string): void {
	const commit = Bun.spawnSync(["git", "cat-file", "commit", "HEAD"], { cwd: dir }).stdout.toString();
	const signed = commit.replace(
		"\n\n",
		"\ngpgsig -----BEGIN PGP SIGNATURE-----\n x\n -----END PGP SIGNATURE-----\n\n",
	);
	const write = ["git", "hash-object", "-t", "commit", "-w", "--stdin"];
	git(
		dir,
		"update-ref",
		"HEAD",
		Bun.spawnSync(write, { cwd: dir, stdin: Buffer.from(signed) })
			.stdout.toString()
			.trim(),
	);
}

const commitQuery: MentionQuery = {
	trigger: "@",
	prefix: "@git:commit:",
	query: "",
	rawBody: "git:commit:",
	syntaxLock: "vcs",
	subKind: "commit",
};
const bareQuery: MentionQuery = { trigger: "@", prefix: "@git:", query: "", rawBody: "git:", syntaxLock: "vcs" };

function rows(result: MentionSourceResult | null): string[] {
	return (result?.items ?? []).map(item => `${item.label} ${item.description ?? ""}`);
}

/** The part's answer, or "no answer" when it gives none within `ms`. */
async function answer(part: GitRefsMentionPart, q: MentionQuery, ms = 5_000) {
	const result = part.queryAsync(q, new AbortController().signal, () => {});
	return await Promise.race([result, Bun.sleep(ms).then(() => "no answer" as const)]);
}

/** The commit rows the native log gives, as the list drew them before. */
async function nativeRows(dir: string): Promise<string[]> {
	const lines = await vcs
		.git(dir)!
		.logOnelines(80)
		.catch(() => [] as string[]);
	return lines.flatMap(line => {
		const space = line.indexOf(" ");
		return space > 0 ? [`${line.slice(0, space).trim().slice(0, 7)} ${line.slice(space + 1).trim()}`] : [];
	});
}

/** Runs `body` with `PATH` set to `value`. */
async function withPath<T>(value: string, body: () => Promise<T>): Promise<T> {
	const saved = Bun.env.PATH;
	Bun.env.PATH = value;
	try {
		return await body();
	} finally {
		Bun.env.PATH = saved;
	}
}

const REAL_GIT = Bun.which("git") ?? "/usr/bin/git";

/** A `git` for the front of `PATH`, and the files its `log` runs write. */
interface FakeGit {
	readonly dir: string;
	/** A gated log waits for this file before it runs. */
	readonly gate: string;
	/** Each log run's arguments, one line per run. */
	readonly argv: string;
	/** Each log run's pid, one line per run. */
	readonly pids: string;
}

/**
 * A `git` whose `log` writes its arguments and pid, waits for the gate when `gated`, then runs the real log; with
 * `failFirst`, the first log gives nothing and fails; with `outlivesStop`, a log ignores the signal that stops it, as a
 * git held in slow I/O does, and ends only through the gate. A real process stands in for the slow log, so fake timers
 * cannot hold it. Every other command is the real git's.
 */
function fakeGit(gated: boolean, failFirst = false, outlivesStop = false): FakeGit {
	const temp = TempDir.createSync("pi-fake-git-");
	temps.push(temp);
	const dir = temp.path();
	const fake = {
		dir,
		gate: path.join(dir, "gate"),
		argv: path.join(dir, "argv"),
		pids: path.join(dir, "pids"),
	};
	const failed = path.join(dir, "failed");
	const beforeLog =
		(outlivesStop ? "trap '' TERM; " : "") +
		(gated ? `while [ ! -e '${fake.gate}' ]; do sleep 0.02; done; ` : "") +
		(failFirst ? `[ -e '${failed}' ] || { : > '${failed}'; exit 1; }; ` : "");
	fs.writeFileSync(
		path.join(dir, "git"),
		[
			"#!/bin/sh",
			'case " $* " in',
			`*" log "*) printf '%s\\n' "$*" >> '${fake.argv}'; echo $$ >> '${fake.pids}'; ${beforeLog}exec '${REAL_GIT}' "$@" ;;`,
			`*) exec '${REAL_GIT}' "$@" ;;`,
			"esac",
			"",
		].join("\n"),
	);
	fs.chmodSync(path.join(dir, "git"), 0o755);
	return fake;
}

function lines(file: string): string[] {
	return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
}

async function waitUntil(ready: () => boolean, ms = 3_000): Promise<boolean> {
	for (const deadline = Date.now() + ms; !ready(); await Bun.sleep(20)) if (Date.now() > deadline) return false;
	return true;
}

/** Whether process `pid` has ended (gone, or a zombie). */
function ended(pid: number): boolean {
	try {
		return fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.startsWith("Z") ?? true;
	} catch {
		return true;
	}
}

/** Whether the part has published a refresh of `dir` (its tag shows; the cold frame-0 list has none). */
function published(part: GitRefsMentionPart): boolean {
	return rows(part.querySync(bareQuery)).some(row => row.startsWith("v1.0"));
}

/** Holds the first branch read of any repository until `release`; later reads run at once. */
function holdFirstBranchRead(dir: string): { started: () => boolean; release: () => void } {
	const native = Object.getPrototypeOf(vcs.git(dir)!);
	const read = native.listBranches;
	const held = Promise.withResolvers<void>();
	let calls = 0;
	spyOn(native, "listBranches").mockImplementation(function (this: unknown, ...args: unknown[]) {
		return calls++ === 0 ? held.promise.then(() => read.apply(this, args)) : read.apply(this, args);
	});
	return { started: () => calls > 0, release: () => held.resolve() };
}

/** The real picker engine over the Git source. Its GitHub half would ask the network; this repository has no GitHub remote. */
function gitPicker(dir: string, refs: GitRefsMentionPart): UnifiedMentionEngine {
	spyOn(GithubMentionPart.prototype, "querySync").mockReturnValue({
		category: "vcs",
		items: [],
		bestTier: MATCH_TIER.None,
		total: 0,
		available: false,
	});
	spyOn(GithubMentionPart.prototype, "queryAsync").mockResolvedValue(null);
	return new UnifiedMentionEngine({ getBasePath: () => dir, sources: [new GitMentionSource(() => dir, refs)] });
}

describe("GitRefsMentionPart recent commits", () => {
	it("lists branches and commits while the native commit log never answers", async () => {
		const dir = repository(["first", "second"]);
		const native = Object.getPrototypeOf(vcs.git(dir)!);
		const log = spyOn(native, "logOnelines").mockImplementation(() => new Promise<string[]>(() => {}));

		const result = await answer(new GitRefsMentionPart(() => dir), bareQuery);

		expect(result).not.toBe("no answer");
		const labels = rows(result === "no answer" ? null : result);
		expect(labels.some(row => row.startsWith("main "))).toBe(true);
		expect(labels.filter(row => row.endsWith(" second") || row.endsWith(" first"))).toHaveLength(2);
		expect(log).not.toHaveBeenCalled();
	});

	it.each([
		["fewer than 80 commits, one subject with special characters", ["first", SPECIAL_SUBJECT, "third"]],
		["no commit", []],
	])("gives the rows the native log gave for a repository with %s", async (_case, subjects) => {
		const dir = repository(subjects);
		const expected = await nativeRows(dir);

		const result = await answer(new GitRefsMentionPart(() => dir), commitQuery);

		expect(result).not.toBe("no answer");
		expect(rows(result === "no answer" ? null : result)).toEqual(expected);
		expect(expected.map(row => row.slice(8))).toEqual([...subjects].reverse());
	});

	it("lists signed commits and runs no signature checker that the repository's config names", async () => {
		const dir = repository(["first", "second"]);
		const outside = TempDir.createSync("pi-named-program-");
		temps.push(outside);
		const ran = path.join(outside.path(), "ran");
		const program = path.join(outside.path(), "program");
		fs.writeFileSync(program, `#!/bin/sh\ntouch '${ran}'\nexit 1\n`);
		fs.chmodSync(program, 0o755);
		signHead(dir);
		git(dir, "config", "log.showSignature", "true");
		git(dir, "config", "gpg.program", program);
		git(dir, "log", "--oneline");
		expect(fs.existsSync(ran)).toBe(true);
		fs.rmSync(ran);

		const result = await answer(new GitRefsMentionPart(() => dir), commitQuery);

		expect(result).not.toBe("no answer");
		expect(rows(result === "no answer" ? null : result).map(row => row.slice(8))).toEqual(["second", "first"]);
		expect(fs.existsSync(ran)).toBe(false);
	});

	it("lists the commits and runs no fetch command that the repository's config names for a missing mailmap blob", async () => {
		const dir = repository(["first", "second"]);
		const outside = TempDir.createSync("pi-named-program-");
		temps.push(outside);
		const ran = path.join(outside.path(), "ran");
		const program = path.join(outside.path(), "program");
		fs.writeFileSync(program, `#!/bin/sh\ntouch '${ran}'\nexit 1\n`);
		fs.chmodSync(program, 0o755);
		// A promisor remote whose URL is a command, and a mailmap blob that is missing, so git fetches it through that remote.
		const blob = Bun.spawnSync([REAL_GIT, "-C", dir, "rev-parse", "HEAD:file.txt"]).stdout.toString().trim();
		fs.rmSync(path.join(dir, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
		const config = {
			"mailmap.blob": blob,
			"core.repositoryformatversion": "1",
			"extensions.partialClone": "o",
			"remote.o.promisor": "true",
			"remote.o.url": `ext::${program}`,
			"protocol.ext.allow": "always",
		};
		for (const [name, value] of Object.entries(config)) git(dir, "config", name, value);
		Bun.spawnSync([REAL_GIT, "-C", dir, "log", "--oneline"]);
		expect(fs.existsSync(ran)).toBe(true);
		fs.rmSync(ran);

		const result = await answer(new GitRefsMentionPart(() => dir), commitQuery);

		expect(result).not.toBe("no answer");
		expect(rows(result === "no answer" ? null : result).map(row => row.slice(8))).toEqual(["second", "first"]);
		expect(fs.existsSync(ran)).toBe(false);
	});

	it("works without commits and shows no error when git is not on the PATH", async () => {
		const dir = repository(["first"]);
		const empty = TempDir.createSync("pi-no-git-");
		temps.push(empty);
		const shown = [spyOn(logger, "warn"), spyOn(logger, "error"), spyOn(console, "error")];
		const debug = spyOn(logger, "debug");

		const result = await withPath(empty.path(), () => answer(new GitRefsMentionPart(() => dir), bareQuery));

		expect(result).not.toBe("no answer");
		const labels = rows(result === "no answer" ? null : result);
		expect(labels.some(row => row.startsWith("main "))).toBe(true);
		expect(labels.some(row => row.endsWith(" first"))).toBe(false);
		for (const spy of shown) expect(spy).not.toHaveBeenCalled();
		expect(debug.mock.calls.some(([message]) => String(message).includes("git log"))).toBe(true);
	});

	it("gives an open list the commits once a slow log has ended", async () => {
		const dir = repository(["first", "second"]);
		const fake = fakeGit(true);
		const part = new GitRefsMentionPart(() => dir);
		const partials: MentionSourceResult[] = [];

		const result = await withPath(`${fake.dir}:${Bun.env.PATH}`, async () => {
			const pending = part.queryAsync(bareQuery, new AbortController().signal, partial => partials.push(partial));
			try {
				expect(await waitUntil(() => partials.length > 0)).toBe(true);
			} finally {
				fs.writeFileSync(fake.gate, "");
			}
			return await Promise.race([pending, Bun.sleep(5_000).then(() => "no answer" as const)]);
		});

		const early = rows(partials[0]!);
		expect(early.some(row => row.startsWith("main "))).toBe(true);
		expect(early.some(row => row.endsWith(" first") || row.endsWith(" second"))).toBe(false);
		expect(result).not.toBe("no answer");
		const late = rows(result === "no answer" ? null : result);
		expect(late.filter(row => row.endsWith(" second") || row.endsWith(" first"))).toHaveLength(2);
		expect(rows(part.querySync(commitQuery)).map(row => row.slice(8))).toEqual(["second", "first"]);
	});

	it("settles an open list when a slow log gives nothing, and reads the log again after the snapshot's 15 s", async () => {
		const dir = repository(["first", "second"]);
		const fake = fakeGit(true, true);
		const part = new GitRefsMentionPart(() => dir);
		const partials: MentionSourceResult[] = [];

		try {
			await withPath(`${fake.dir}:${Bun.env.PATH}`, async () => {
				const pending = part.queryAsync(bareQuery, new AbortController().signal, partial => partials.push(partial));
				try {
					expect(await waitUntil(() => partials.length > 0)).toBe(true);
				} finally {
					fs.writeFileSync(fake.gate, "");
				}
				const failed = await Promise.race([pending, Bun.sleep(5_000).then(() => "no answer" as const)]);
				expect(failed).not.toBe("no answer");
				expect(rows(failed === "no answer" ? null : failed).some(row => row.startsWith("main "))).toBe(true);
				expect(rows(part.querySync(commitQuery))).toEqual([]);

				setSystemTime(new Date(Date.now() + 16_000));
				const next = await answer(part, commitQuery);
				expect(rows(next === "no answer" ? null : next).map(row => row.slice(8))).toEqual(["second", "first"]);
			});
		} finally {
			setSystemTime();
		}
		expect(lines(fake.pids)).toHaveLength(2);
	});

	it("reads the log of the commit that HEAD names, by its full hash before the closing `--`, in UTF-8", async () => {
		const dir = repository(["first", "second"]);
		const head = Bun.spawnSync([REAL_GIT, "-C", dir, "rev-parse", "HEAD"]).stdout.toString().trim();
		const fake = fakeGit(false);

		const result = await withPath(`${fake.dir}:${Bun.env.PATH}`, () =>
			answer(new GitRefsMentionPart(() => dir), commitQuery),
		);

		expect(result).not.toBe("no answer");
		expect(rows(result === "no answer" ? null : result).map(row => row.slice(8))).toEqual(["second", "first"]);
		const runs = lines(fake.argv).map(run => run.split(" "));
		expect(runs).toHaveLength(1);
		expect(runs[0]!.slice(-2)).toEqual([head, "--"]);
		expect(runs[0]).toContain("--encoding=UTF-8");
	});

	it("runs no log for a HEAD that does not name a full hash, and still lists the branches", async () => {
		const dir = repository(["first", "second"]);
		const native = Object.getPrototypeOf(vcs.git(dir)!);
		const written = path.join(dir, "written");
		spyOn(native, "headSync").mockReturnValue({ kind: "detached", commit: `--output=${written}` });
		const fake = fakeGit(false);

		const result = await withPath(`${fake.dir}:${Bun.env.PATH}`, () =>
			answer(new GitRefsMentionPart(() => dir), bareQuery),
		);

		expect(result).not.toBe("no answer");
		expect(rows(result === "no answer" ? null : result).some(row => row.startsWith("main "))).toBe(true);
		expect(lines(fake.argv)).toEqual([]);
		expect(fs.existsSync(written)).toBe(false);
	});

	it("publishes no commits read for a HEAD that has moved on, and the next query reads again", async () => {
		const dir = repository(["first", "second"]);
		git(dir, "tag", "v1.0");
		const fake = fakeGit(true);
		const part = new GitRefsMentionPart(() => dir);

		await withPath(`${fake.dir}:${Bun.env.PATH}`, async () => {
			const pending = part.queryAsync(bareQuery, new AbortController().signal, () => {});
			try {
				// The list is drawn (branches and tags, the log still running) when a new commit moves HEAD.
				expect(await waitUntil(() => published(part))).toBe(true);
				git(dir, "commit", "-q", "--allow-empty", "-m", "third");
			} finally {
				fs.writeFileSync(fake.gate, "");
			}
			await Promise.race([pending, Bun.sleep(5_000)]);
			await waitUntil(() => lines(fake.pids).every(pid => ended(Number(pid))));
			await Bun.sleep(50);
			expect(rows(part.querySync(commitQuery))).toEqual([]);

			const next = await answer(part, commitQuery);
			expect(rows(next === "no answer" ? null : next).map(row => row.slice(8))).toEqual([
				"third",
				"second",
				"first",
			]);
		});
	});

	it("ends the running log when a refresh for another HEAD starts", async () => {
		const dir = repository(["first"]);
		git(dir, "tag", "v1.0");
		const fake = fakeGit(true);
		const part = new GitRefsMentionPart(() => dir);
		const first = new AbortController();
		const second = new AbortController();

		await withPath(`${fake.dir}:${Bun.env.PATH}`, async () => {
			try {
				void part.queryAsync(commitQuery, first.signal, () => {});
				expect(await waitUntil(() => published(part))).toBe(true);
				first.abort();
				git(dir, "commit", "-q", "--allow-empty", "-m", "second");
				void part.queryAsync(commitQuery, second.signal, () => {});
				expect(await waitUntil(() => lines(fake.pids).length === 2)).toBe(true);
				const [older, newer] = lines(fake.pids).map(Number);

				expect(await waitUntil(() => ended(older!), 2_000)).toBe(true);
				expect(ended(newer!)).toBe(false);
			} finally {
				second.abort();
				fs.writeFileSync(fake.gate, "");
				await waitUntil(() => lines(fake.pids).every(pid => ended(Number(pid))));
			}
		});
	});

	it("reads again when a refresh for another HEAD ended the log of the snapshot still shown", async () => {
		const dir = repository(["first", "second"]);
		git(dir, "tag", "v1.0");
		const fake = fakeGit(true);
		const part = new GitRefsMentionPart(() => dir);

		await withPath(`${fake.dir}:${Bun.env.PATH}`, async () => {
			try {
				// The list of HEAD is drawn, its log still running, when HEAD goes away and comes back before that read ends.
				void part.queryAsync(commitQuery, new AbortController().signal, () => {});
				expect(await waitUntil(() => published(part))).toBe(true);
				git(dir, "checkout", "-q", "--detach", "HEAD~1");
				const away = part.queryAsync(commitQuery, new AbortController().signal, () => {});
				git(dir, "checkout", "-q", "main");
				expect(await away).toBeNull();
				expect(part.querySync(commitQuery).loading).toBe(true);
			} finally {
				fs.writeFileSync(fake.gate, "");
			}
			const back = await answer(part, commitQuery);
			expect(rows(back === "no answer" ? null : back).map(row => row.slice(8))).toEqual(["second", "first"]);
		});
		await waitUntil(() => lines(fake.pids).every(pid => ended(Number(pid))));
	});

	it("gives an open list no rows of another directory that its slow log outlived", async () => {
		const dir = repository(["first", "second"]);
		git(dir, "tag", "v1.0");
		const other = repository(["other"]);
		git(other, "tag", "v2.0");
		let cwd = dir;
		const part = new GitRefsMentionPart(() => cwd);
		const fake = fakeGit(true, false, true);

		const open = await withPath(`${fake.dir}:${Bun.env.PATH}`, async () => {
			try {
				const pending = part.queryAsync(commitQuery, new AbortController().signal, () => {});
				expect(await waitUntil(() => published(part))).toBe(true);
				// The other directory's snapshot is published while the first directory's stopped log still runs.
				cwd = other;
				void part.queryAsync(commitQuery, new AbortController().signal, () => {});
				expect(await waitUntil(() => rows(part.querySync(bareQuery)).some(row => row.startsWith("v2.0")))).toBe(
					true,
				);
				return pending;
			} finally {
				fs.writeFileSync(fake.gate, "");
			}
		});

		expect(await open).toBeNull();
		await waitUntil(() => lines(fake.pids).every(pid => ended(Number(pid))));
	});

	it.each(["HEAD", "directory"] as const)(
		"keeps a newer snapshot when an older read ends after the %s went away and back",
		async moved => {
			const dir = repository(["first", "second"]);
			const other = repository(["other"]);
			let cwd = dir;
			const part = new GitRefsMentionPart(() => cwd);
			const hold = holdFirstBranchRead(dir);
			const fake = fakeGit(true);
			const query = () => part.queryAsync(commitQuery, new AbortController().signal, () => {});

			await withPath(`${fake.dir}:${Bun.env.PATH}`, async () => {
				// The older read of `dir` waits for its branches; its log still runs when the read away stops it.
				const older = query();
				expect(hold.started()).toBe(true);
				if (moved === "HEAD") git(dir, "checkout", "-q", "--detach", "HEAD~1");
				else cwd = other;
				const away = query();
				fs.writeFileSync(fake.gate, "");
				await away;
				if (moved === "HEAD") git(dir, "checkout", "-q", "main");
				else cwd = dir;
				expect(rows(await query()).map(row => row.slice(8))).toEqual(["second", "first"]);

				hold.release();
				await older;
			});
			await Bun.sleep(50);
			const shown = part.querySync(commitQuery);
			expect(rows(shown).map(row => row.slice(8))).toEqual(["second", "first"]);
			expect(shown.loading).toBe(false);
		},
	);

	it("settles an open cold `@git:commit:` list without loading when HEAD moves during its read", async () => {
		const dir = repository(["first", "second"]);
		const hold = holdFirstBranchRead(dir);
		const picker = gitPicker(dir, new GitRefsMentionPart(() => dir));
		const text = "@git:commit:";

		const pending = picker.queryAsync([text], 0, text.length, new AbortController().signal);
		expect(hold.started()).toBe(true);
		git(dir, "commit", "-q", "--allow-empty", "-m", "third");
		hold.release();
		const settled = await Promise.race([pending, Bun.sleep(5_000).then(() => "no answer" as const)]);

		expect(settled).not.toBe("no answer");
		expect(settled === "no answer" ? undefined : settled?.mention.loading).toBe(false);
	});

	it.each([
		["gets the commits when it ends", false],
		["is left without loading when it gives nothing", true],
	] as const)("subscribes a word search to the warm snapshot's late log, which %s", async (_case, failing) => {
		const dir = repository(["first", "unicorn subject"]);
		git(dir, "tag", "v1.0");
		const fake = fakeGit(true, failing);
		const part = new GitRefsMentionPart(() => dir);
		const picker = gitPicker(dir, part);
		const text = "@unicorn";
		const found = (snapshot: { items: readonly { description?: string }[] }) =>
			snapshot.items.some(item => item.description?.includes("unicorn") === true);

		const settled = await withPath(`${fake.dir}:${Bun.env.PATH}`, async () => {
			part.warm();
			try {
				expect(await waitUntil(() => published(part))).toBe(true);
				expect(picker.querySync([text], 0, text.length)?.hasAsyncPending).toBe(true);
				return picker.queryAsync([text], 0, text.length, new AbortController().signal);
			} finally {
				fs.writeFileSync(fake.gate, "");
			}
		});

		expect(settled).not.toBeNull();
		expect(found(settled!)).toBe(!failing);
		expect(settled!.mention.loading).toBe(false);
		const after = picker.querySync([text], 0, text.length)!;
		expect(after.mention.loading).toBe(false);
		expect(found(after)).toBe(!failing);
	});
});

/** Adds `names` as refs under `refs/<kind>/`, all at HEAD, in one `git update-ref` run. */
function addRefs(dir: string, kind: "heads" | "tags", names: readonly string[]): void {
	const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: dir }).stdout.toString().trim();
	const input = names.map(name => `create refs/${kind}/${name} ${head}\n`).join("");
	const result = Bun.spawnSync(["git", "update-ref", "--stdin"], { cwd: dir, stdin: Buffer.from(input) });
	if (result.exitCode !== 0) throw new Error(`git update-ref: ${result.stderr.toString()}`);
}

/** `count` branches that match "alpha" by substring: `topic/alpha-000`, `topic/alpha-001`, ... */
function alphaBranches(count: number): string[] {
	return Array.from({ length: count }, (_, i) => `topic/alpha-${String(i).padStart(3, "0")}`);
}

/** A repository with the branches feature-parser and fix-lexer, the tag v1.0-parser and the commit "rework the parser". */
function parserRepository(): string {
	const dir = repository(["rework the parser"]);
	addRefs(dir, "heads", ["feature-parser", "fix-lexer"]);
	addRefs(dir, "tags", ["v1.0-parser"]);
	return dir;
}

/** {@link parserRepository} with 2,500 more branches, which no query here matches: more texts than one slice. */
function bigParserRepository(): string {
	const dir = parserRepository();
	addRefs(
		dir,
		"heads",
		Array.from({ length: 2_500 }, (_, i) => `topic/zz-${i}`),
	);
	return dir;
}

function gitQuery(query: string): MentionQuery {
	return { trigger: "@", prefix: `@git:${query}`, query, rawBody: `git:${query}`, syntaxLock: "vcs" };
}

/** What the list draws for `result`: its rows in order (kind and name, a commit by subject) and the Git count. */
function drawn(q: MentionQuery, result: MentionSourceResult): { rows: string[]; count: number | undefined } {
	const { items, palette } = arbitrateMentions(q, [result], [{ id: "vcs", label: "Git" }]);
	return {
		rows: items.map(item => `${item.iconName} ${item.iconName === "commit" ? item.description : item.label}`),
		count: palette.scopes.find(scope => scope.id === "git")?.count,
	};
}

/** A part whose snapshot an open list's query has loaded, with the fuzzy texts of its names. */
async function loaded(dir: string): Promise<GitRefsMentionPart> {
	const part = new GitRefsMentionPart(() => dir);
	expect(await answer(part, bareQuery)).not.toBe("no answer");
	return part;
}

/**
 * A part whose snapshot `warm()` loaded while no list was open, as at startup. The repository gets an untracked file,
 * which shows the snapshot without a query.
 */
async function warmed(dir: string, cwd: () => string = () => dir): Promise<GitRefsMentionPart> {
	fs.writeFileSync(path.join(dir, "untracked.txt"), "");
	const part = new GitRefsMentionPart(cwd);
	part.warm();
	expect(await waitUntil(() => part.dirtyFiles().size > 0)).toBe(true);
	return part;
}

/** The part's answer to `q` after its async refinement. */
async function refined(part: GitRefsMentionPart, q: MentionQuery): Promise<MentionSourceResult> {
	const result = await part.queryAsync(q, new AbortController().signal, () => {});
	expect(result).not.toBeNull();
	return result!;
}

/** Whether `a` and `b` hold the same objects in the same order. */
function sameObjects(a: readonly unknown[], b: readonly unknown[]): boolean {
	return a.length === b.length && a.every((value, i) => value === b[i]);
}

/** Under fake timers: lets a build run its next slices (ten, where 4,500 texts take three). */
async function fakeSlices(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		vi.advanceTimersByTime(1);
		for (let turn = 0; turn < 10; turn++) await Promise.resolve();
	}
}

/** Under fake timers: runs the timers that are due, and lets I/O in, until `promise` settles. The clock stays. */
async function driven<T>(promise: Promise<T>): Promise<T> {
	let done = false;
	const settle = () => {
		done = true;
	};
	promise.then(settle, settle);
	while (!done) {
		vi.advanceTimersByTime(0);
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
	}
	return promise;
}

describe("GitRefsMentionPart fuzzy matches", () => {
	const topRows = alphaBranches(25).map(name => `git-branch ${name}`);
	/** The fuzzy texts `part`'s frame for `typed` matched against. */
	function matchedTexts(part: GitRefsMentionPart, typed: string): unknown[] {
		const match = spyOn(FuzzyQuery.prototype, "match");
		try {
			part.querySync(gitQuery(typed));
			return match.mock.calls.map(([text]) => text);
		} finally {
			match.mockRestore();
		}
	}

	// Besides the `topic/alpha-*` branches, four refs fail the substring tiers for "alpha": main, and alpxha-branch,
	// v0-alpxha and the commit "alpxha: rework", which match by fuzzy search. Every case draws the first 25 branches
	// and no count (100 or more matches in all).
	it.each([
		["120 substring matches", 120, 0],
		["99 substring matches and 3 fuzzy ones", 99, 4],
		["100 substring matches of branches alone, and a tag and a commit that match by fuzzy search", 100, 0],
	])("draws what it drew before for %s", async (_case, count, fuzzyCalls) => {
		const dir = repository(["alpxha: rework"]);
		addRefs(dir, "heads", [...alphaBranches(count), "alpxha-branch"]);
		addRefs(dir, "tags", ["v0-alpxha"]);
		const part = await loaded(dir);
		const match = spyOn(FuzzyQuery.prototype, "match");

		const q = gitQuery("alpha");
		expect(drawn(q, part.querySync(q))).toEqual({ rows: topRows, count: undefined });
		expect(match).toHaveBeenCalledTimes(fuzzyCalls);
	});

	it("draws what it drew before, in the key's own frame, for a query that matches only by fuzzy search", async () => {
		const part = await loaded(parserRepository());

		const q = gitQuery("prsr");
		expect(drawn(q, part.querySync(q))).toEqual({
			rows: ["git-branch feature-parser", "commit rework the parser", "tag v1.0-parser"],
			count: 3,
		});
	});

	it("builds no fuzzy texts for a snapshot that warm() read while no list was open", async () => {
		const part = await warmed(bigParserRepository());
		await Bun.sleep(50);

		expect(matchedTexts(part, "prsr")).toHaveLength(0);
	});

	it("builds the texts after a list's first query, so a later key matches by fuzzy search in its own frame", async () => {
		const part = await warmed(bigParserRepository());

		vi.useFakeTimers();
		try {
			part.querySync(bareQuery);
			await fakeSlices();
			expect(matchedTexts(part, "prsr")).toHaveLength(2_505);
		} finally {
			vi.useRealTimers();
		}
	});

	it("builds the texts a key lacks in its own frame when they are one slice at most", async () => {
		const part = await warmed(parserRepository());
		const q = gitQuery("prsr");

		part.querySync(bareQuery);
		const frame = part.querySync(q);
		expect(frame.loading).toBe(false);
		expect(drawn(q, frame).rows).toEqual([
			"git-branch feature-parser",
			"commit rework the parser",
			"tag v1.0-parser",
		]);
	});

	it("gives a key that lacks more than a slice of texts its fuzzy rows after its frame", async () => {
		const part = await warmed(bigParserRepository());
		const q = gitQuery("prsr");

		part.querySync(bareQuery);
		const match = spyOn(FuzzyQuery.prototype, "match");
		const frame = part.querySync(q);
		expect(match).not.toHaveBeenCalled();
		expect(frame.items).toHaveLength(0);
		expect(frame.loading).toBe(true);
		expect(drawn(q, await refined(part, q)).rows).toHaveLength(3);
		expect(drawn(q, part.querySync(q)).rows).toHaveLength(3);
	});

	it("gives a key that lacks more than a slice of texts its fuzzy rows once they are built, while a slow log runs", async () => {
		const dir = bigParserRepository();
		const fake = fakeGit(true);
		const q = gitQuery("prsr");

		await withPath(`${fake.dir}:${Bun.env.PATH}`, async () => {
			try {
				const part = await warmed(dir);
				part.querySync(bareQuery);
				const shown: string[][] = [];
				const result = part.queryAsync(q, new AbortController().signal, partial => {
					shown.push(drawn(q, partial).rows);
				});
				expect(await waitUntil(() => shown.some(rows => rows.includes("git-branch feature-parser")))).toBe(true);
				expect(shown[0]).not.toContain("git-branch feature-parser");
				expect(shown.at(-1)).toEqual(["git-branch feature-parser", "tag v1.0-parser"]);
				fs.writeFileSync(fake.gate, "");
				expect(drawn(q, (await result)!).rows).toEqual([
					"git-branch feature-parser",
					"commit rework the parser",
					"tag v1.0-parser",
				]);
			} finally {
				fs.writeFileSync(fake.gate, "");
			}
		});
		await waitUntil(() => lines(fake.pids).every(pid => ended(Number(pid))));
	});

	it("looks up no SHA for a key whose pass waited only for the texts, as before they could be pending", async () => {
		const dir = bigParserRepository();
		const part = await warmed(dir);
		const details = spyOn(Object.getPrototypeOf(vcs.git(dir)!), "commitDetails");
		const hex: MentionQuery = { trigger: "@", prefix: "@abcde", query: "abcde", rawBody: "abcde" };

		part.querySync(bareQuery);
		expect(part.querySync(hex).loading).toBe(true);
		await refined(part, hex);
		expect(details).not.toHaveBeenCalled();
		await refined(part, gitQuery("abcde"));
		expect(details).toHaveBeenCalledTimes(1);
	});

	it("goes on with the build when a later key comes, and stops it when the directory changes", async () => {
		const dir = repository(["first"]);
		addRefs(
			dir,
			"heads",
			Array.from({ length: 4_500 }, (_, i) => `topic/branch-${i}`),
		);
		const other = repository(["other"]);
		let cwd = dir;
		const part = await warmed(dir, () => cwd);
		const q = gitQuery("zqx");
		vi.useFakeTimers();
		try {
			// The key's wait ends at the next key; the build goes on.
			expect(matchedTexts(part, "zqx")).toHaveLength(0);
			const key = new AbortController();
			const waiting = part.queryAsync(q, key.signal, () => {});
			key.abort();
			expect(await waiting).toBeNull();
			await fakeSlices();
			expect(matchedTexts(part, "zqx")).toHaveLength(4_502);

			// After the texts went, a build that a change of directory interrupts stops there. Each query is new, so no
			// answer of the last one stands in for the texts.
			vi.advanceTimersByTime(15_000);
			expect(matchedTexts(part, "zqy")).toHaveLength(0);
			cwd = other;
			await fakeSlices();
			cwd = dir;
			expect(matchedTexts(part, "zqw")).toHaveLength(0);
			await fakeSlices();
		} finally {
			vi.useRealTimers();
		}
	});

	it("reuses a new snapshot's texts by name, and a refresh adds the new names before it publishes", async () => {
		const dir = parserRepository();
		const part = await loaded(dir);
		const first = matchedTexts(part, "prsr");
		expect(first).toHaveLength(5);

		addRefs(dir, "heads", ["new-parser"]);
		const hold = holdFirstBranchRead(dir);
		setSystemTime(new Date(Date.now() + 16_000));
		try {
			// While the refresh reads, the stale snapshot keeps its texts: its fuzzy rows still show.
			const refresh = part.queryAsync(bareQuery, new AbortController().signal, () => {});
			expect(hold.started()).toBe(true);
			const stale = part.querySync(gitQuery("prs"));
			expect(stale.loading).toBe(true);
			expect(drawn(gitQuery("prs"), stale).rows).toContain("git-branch feature-parser");
			hold.release();
			expect(await refresh).not.toBeNull();
		} finally {
			setSystemTime();
		}

		// The first frame that shows the new branch has its text; the five others are the texts built before.
		const after = matchedTexts(part, "prsr");
		expect(after).toHaveLength(6);
		expect(after.filter(text => first.includes(text))).toHaveLength(5);
		expect(drawn(gitQuery("prsr"), part.querySync(gitQuery("prsr"))).rows).toContain("git-branch new-parser");
	});

	it("ranks a key's query once, and drops the texts and the last answer 15 s after the list's last query", async () => {
		const part = await loaded(parserRepository());

		vi.useFakeTimers();
		try {
			const first = matchedTexts(part, "prsr");
			expect(first).toHaveLength(5);
			// The same query again on the same snapshot (a key asks up to three times) reuses the answer.
			expect(matchedTexts(part, "prsr")).toHaveLength(0);
			vi.advanceTimersByTime(10_000);
			expect(sameObjects(matchedTexts(part, "prs"), first)).toBe(true);
			vi.advanceTimersByTime(10_000);
			expect(sameObjects(matchedTexts(part, "prsr"), first)).toBe(true);
			// 15 s without a query: the texts and the answer are gone. The same query ranks again, with new texts.
			vi.advanceTimersByTime(15_000);
			const rebuilt = matchedTexts(part, "prsr");
			expect(rebuilt).toHaveLength(5);
			expect(rebuilt.some(text => first.includes(text))).toBe(false);
		} finally {
			vi.useRealTimers();
		}
		expect(drawn(gitQuery("prsr"), part.querySync(gitQuery("prsr"))).rows).toContain("git-branch feature-parser");
	});

	it("drops the texts 15 s after the list's last query, also when that query's refresh outlasted those 15 s", async () => {
		const dir = parserRepository();
		const part = await loaded(dir);
		const hold = holdFirstBranchRead(dir);
		const q = gitQuery("prsr");

		vi.useFakeTimers();
		try {
			setSystemTime(new Date(Date.now() + 16_000));
			const match = spyOn(FuzzyQuery.prototype, "match");
			const result = part.queryAsync(q, new AbortController().signal, () => {});
			expect(hold.started()).toBe(true);
			// The 15 s end while the refresh reads: the texts go, and the query's answer builds them again.
			vi.advanceTimersByTime(16_000);
			hold.release();
			expect(drawn(q, (await driven(result))!).rows).toHaveLength(3);
			const answered: unknown[] = match.mock.calls.map(([text]) => text);
			match.mockRestore();
			expect(answered).toHaveLength(5);

			vi.advanceTimersByTime(15_000);
			expect(matchedTexts(part, "prs").some(text => answered.includes(text))).toBe(false);
		} finally {
			vi.useRealTimers();
			setSystemTime();
		}
	});
});
