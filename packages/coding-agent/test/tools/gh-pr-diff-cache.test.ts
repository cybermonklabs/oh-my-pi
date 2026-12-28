/**
 * The `pr-diff` row's lifecycle against a fake `gh`: which reads a stored diff
 * answers, which reads go back to GitHub, and what a read stores.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getOrFetchPrDiff } from "@oh-my-pi/pi-coding-agent/tools/gh-pr-diff";
import {
	getCached,
	invalidateAllForNumber,
	invalidateAllForRepo,
	invalidatePullRequestsForRepo,
	resetForTests,
} from "@oh-my-pi/pi-coding-agent/tools/github-cache";
import type { ForgeCliResult } from "@oh-my-pi/pi-coding-agent/utils/forge-cli";
import { github } from "@oh-my-pi/pi-coding-agent/utils/github";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const REPO = "owner/repo";
const NUMBER = 90;
const AUTH_KEY = "test-credential";
const TOO_LARGE =
	"could not find pull request diff: HTTP 406: Sorry, the diff exceeded the maximum number of lines (20000)";

interface PrFile {
	filename: string;
	status: string;
	additions: number;
	deletions: number;
	patch: string;
}

/** What GitHub holds for the pull request. Tests change it between reads and during them. */
interface PullRequest {
	/** The account GitHub serves `gh`'s requests as. */
	account: string;
	base: string;
	head: string;
	/** The aggregate diff, or `undefined` while it is over GitHub's size limit. */
	aggregate: string | undefined;
	files: PrFile[];
}

const prFiles = (...names: string[]): PrFile[] =>
	names.map(filename => ({ filename, status: "modified", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-a\n+b" }));

const aggregateDiff = (...names: string[]) =>
	names.map(name => `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-a\n+b\n`).join("");

const largePullRequest = (): PullRequest => ({
	account: "alice",
	base: "base-1",
	head: "head-1",
	aggregate: undefined,
	files: prFiles("a.ts", "b.ts"),
});

/** `-f key=value` and `-F key=value` pairs, refusing any other argument. */
function graphqlFields(args: string[]): Map<string, { flag: string; value: string }> {
	const fields = new Map<string, { flag: string; value: string }>();
	for (let i = 0; i < args.length; i += 2) {
		const flag = args[i]!;
		const pair = args[i + 1] ?? "";
		const eq = pair.indexOf("=");
		if ((flag !== "-f" && flag !== "-F") || eq <= 0) throw new Error(`unexpected graphql argument: ${flag} ${pair}`);
		fields.set(pair.slice(0, eq), { flag, value: pair.slice(eq + 1) });
	}
	return fields;
}

/** GitHub's GraphQL answer, holding only the fields the query names. */
function graphqlAnswer(query: string, pr: PullRequest): unknown {
	const asks = (field: string) => new RegExp(`\\b${field}\\b`).test(query);
	const pullRequest = {
		...(asks("baseRefOid") ? { baseRefOid: pr.base } : {}),
		...(asks("headRefOid") ? { headRefOid: pr.head } : {}),
	};
	return {
		data: {
			...(asks("viewer") && asks("login") ? { viewer: { login: pr.account } } : {}),
			...(asks("repository") && asks("pullRequest") ? { repository: { pullRequest } } : {}),
		},
	};
}

/**
 * Answer `gh` as GitHub would for {@link REPO}#{@link NUMBER}, and throw on any
 * other call. Returns the labels of the calls made, in order; `afterCall` runs
 * after each one.
 */
function fakeGh(pr: PullRequest, afterCall: (label: string) => void = () => {}): string[] {
	const calls: string[] = [];
	const answer = (label: string, stdout: string, failure?: string): ForgeCliResult => {
		calls.push(label);
		afterCall(label);
		return failure ? { exitCode: 1, stdout: "", stderr: failure } : { exitCode: 0, stdout, stderr: "" };
	};
	vi.spyOn(github, "run").mockImplementation(async (_cwd, args, _signal, options) => {
		const argv = args.join(" ");
		if (argv === `pr diff ${NUMBER} --color never --repo ${REPO}`) {
			return answer("pr diff", pr.aggregate ?? "", pr.aggregate === undefined ? TOO_LARGE : undefined);
		}
		// Both ways gh reads a pull request's commit ids.
		if (argv === `pr view ${NUMBER} --json baseRefOid,headRefOid --repo ${REPO}`) {
			return answer("revision", JSON.stringify({ baseRefOid: pr.base, headRefOid: pr.head }));
		}
		if (args[0] === "api" && args[1] === "graphql") {
			const fields = graphqlFields(args.slice(2));
			const query = fields.get("query");
			const matches =
				fields.size === 4 &&
				query?.flag === "-f" &&
				fields.get("owner")?.flag === "-f" &&
				fields.get("owner")?.value === "owner" &&
				fields.get("name")?.flag === "-f" &&
				fields.get("name")?.value === "repo" &&
				fields.get("number")?.flag === "-F" &&
				fields.get("number")?.value === String(NUMBER) &&
				// A GraphQL call names no repository in its path; a gh that picks credentials by repository reads GH_REPO.
				options?.env?.GH_REPO === REPO;
			if (query && matches) return answer("revision", JSON.stringify(graphqlAnswer(query.value, pr)));
		}
		if (argv === `api --method GET /repos/${REPO}/pulls/${NUMBER}`) {
			return answer("pull request", JSON.stringify({ changed_files: pr.files.length }));
		}
		const page = new RegExp(
			`^api --method GET /repos/${REPO}/pulls/${NUMBER}/files -F per_page=100 -F page=(\\d+)$`,
		).exec(argv);
		if (page) {
			const index = Number(page[1]);
			return answer(`files page ${index}`, JSON.stringify(pr.files.slice((index - 1) * 100, index * 100)));
		}
		throw new Error(`unexpected gh call: gh ${argv}`);
	});
	return calls;
}

const read = () => getOrFetchPrDiff({ cwd: "/tmp/test", repo: REPO, number: NUMBER, cacheAuthKey: AUTH_KEY });

/** One read, with the paths it returned and the calls it made. */
async function readWithCalls(calls: string[]): Promise<{ paths: string[]; calls: string[] }> {
	const before = calls.length;
	const lookup = await read();
	return { paths: lookup.payload.files.map(file => file.path), calls: calls.slice(before) };
}

let tempDir: string;
let originalDb: string | undefined;

beforeEach(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gh-pr-diff-cache-"));
	originalDb = process.env.OMP_GITHUB_CACHE_DB;
	process.env.OMP_GITHUB_CACHE_DB = path.join(tempDir, "github-cache.db");
	resetForTests();
});

afterEach(async () => {
	vi.restoreAllMocks();
	resetForTests();
	if (originalDb === undefined) delete process.env.OMP_GITHUB_CACHE_DB;
	else process.env.OMP_GITHUB_CACHE_DB = originalDb;
	await removeWithRetries(tempDir);
});

describe("pr-diff row lifecycle", () => {
	it.each([
		{ name: "a push", invalidate: () => invalidatePullRequestsForRepo(REPO) },
		{ name: "a mutation naming no pull request", invalidate: () => invalidateAllForRepo() },
		{ name: "a mutation naming the pull request", invalidate: () => invalidateAllForNumber(NUMBER, REPO) },
	])(
		"keeps a verified large diff through $name, and asks for the aggregate diff again once the head moves",
		async ({ invalidate }) => {
			const pr = largePullRequest();
			const calls = fakeGh(pr);
			expect(await readWithCalls(calls)).toEqual({
				paths: ["a.ts", "b.ts"],
				calls: ["revision", "pr diff", "pull request", "files page 1", "revision"],
			});

			invalidate();
			expect(await readWithCalls(calls)).toEqual({ paths: ["a.ts", "b.ts"], calls: ["revision"] });

			// The pull request now fits GitHub's limit at a new head.
			pr.head = "head-2";
			pr.aggregate = aggregateDiff("c.ts");
			expect(await readWithCalls(calls)).toEqual({ paths: ["c.ts"], calls: ["revision", "pr diff", "revision"] });
		},
	);

	it("keeps a large diff verified across an invalidation that ran while its files were read", async () => {
		const pr = largePullRequest();
		const calls = fakeGh(pr, label => {
			if (label === "files page 1") invalidateAllForRepo();
		});
		await read();

		expect(await readWithCalls(calls)).toEqual({ paths: ["a.ts", "b.ts"], calls: ["revision"] });
	});

	it("does not serve a stored diff to another GitHub account", async () => {
		const pr: PullRequest = { ...largePullRequest(), aggregate: aggregateDiff("a.ts") };
		const calls = fakeGh(pr);
		await read();

		// The wrapper behind gh switched accounts: omp's credential files and the cache key did not change.
		// The second account's read answers with another file, so the result shows which read produced it.
		pr.account = "bob";
		pr.aggregate = aggregateDiff("b.ts");
		expect(await readWithCalls(calls)).toEqual({ paths: ["b.ts"], calls: ["revision", "pr diff", "revision"] });
	});

	it("refuses a large diff whose account changed while its files were read, and stores nothing", async () => {
		const pr = largePullRequest();
		fakeGh(pr, label => {
			if (label === "files page 1") pr.account = "bob";
		});

		await expect(read()).rejects.toThrow(/changed while/i);
		expect(getCached(REPO, "pr-diff", NUMBER, false, AUTH_KEY)).toBeNull();
	});
});
