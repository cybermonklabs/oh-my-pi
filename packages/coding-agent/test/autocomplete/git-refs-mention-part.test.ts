/**
 * Contract: the Git mention list reads its recent commits with one `git log` process, not the native log, and
 * branches, tags and status do not wait for it. Its rows are the ones the native log gave; without git, or with a
 * failing git, the list works without commits and shows no error. Reading them runs no program the repository names.
 */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { GitRefsMentionPart } from "../../src/autocomplete/mentions/sources/vcs";
import type { MentionQuery, MentionSourceResult } from "../../src/autocomplete/mentions/types";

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

	it("draws branches before a slow log answers and adds its commits when they come", async () => {
		const dir = repository(["first"]);
		const fake = TempDir.createSync("pi-slow-git-");
		temps.push(fake);
		// A real process stands in for the slow log, so fake timers cannot hold it: it answers once `gate` exists.
		const gate = path.join(fake.path(), "gate");
		const script = path.join(fake.path(), "git");
		fs.writeFileSync(
			script,
			`#!/bin/sh\nwhile [ ! -e '${gate}' ]; do sleep 0.02; done\necho "abcdef0123 LATE_SUBJECT"\n`,
		);
		fs.chmodSync(script, 0o755);
		const part = new GitRefsMentionPart(() => dir);

		const early = await withPath(`${fake.path()}:${Bun.env.PATH}`, async () => {
			const result = await answer(part, bareQuery);
			fs.writeFileSync(gate, "");
			return result;
		});
		expect(early).not.toBe("no answer");
		const drawn = rows(early === "no answer" ? null : early);
		expect(drawn.some(row => row.startsWith("main "))).toBe(true);
		expect(drawn.some(row => row.includes("LATE_SUBJECT"))).toBe(false);

		let late = rows(part.querySync(commitQuery));
		for (let tries = 0; tries < 250 && late.length === 0; tries++) {
			await Bun.sleep(20);
			late = rows(part.querySync(commitQuery));
		}
		expect(late).toEqual(["abcdef0 LATE_SUBJECT"]);
	});
});
