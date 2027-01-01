/**
 * Contract: the Git mention list reads its recent commits with one `git log` process, not the native log, and
 * branches, tags and status do not wait for it. Its rows are the ones the native log gave; without git, or with a
 * failing git, the list works without commits and shows no error. Reading them runs no program the repository names.
 */
import { afterEach, describe, expect, it, setSystemTime, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { UnifiedMentionEngine } from "../../src/autocomplete/mentions/engine";
import { GithubMentionPart } from "../../src/autocomplete/mentions/sources/forge";
import { GitMentionSource } from "../../src/autocomplete/mentions/sources/git";
import { GitRefsMentionPart } from "../../src/autocomplete/mentions/sources/vcs";
import { MATCH_TIER, type MentionQuery, type MentionSourceResult } from "../../src/autocomplete/mentions/types";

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
