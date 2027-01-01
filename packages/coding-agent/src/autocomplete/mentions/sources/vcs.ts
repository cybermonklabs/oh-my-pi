/**
 * The repository-refs half of the Git mention category (diffs, branches, commits, tags), one half
 * of the composite in `sources/git.ts`; the GitHub half is `sources/forge.ts`.
 *
 * Uses a stale-while-revalidate per-repo snapshot. Branches, status and the default branch come
 * from `@oh-my-pi/pi-natives/vcs`, tags from {@link listGitTags}. The recent commits come from one
 * `git log` process ({@link gitLogOnelines}): the native log needs many seconds of CPU per commit
 * in a clone with many pack files. `headSync()` checks for HEAD movement in <0.1ms on every
 * keystroke; stale snapshots refresh in the background without blocking frame 0.
 */
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { logger, postmortem } from "@oh-my-pi/pi-utils";
import { listGitTags } from "../../../internal-urls/git-protocol";
import { FuzzyQuery, FuzzyText } from "../../../utils/fuzzy";
import {
	MATCH_TIER,
	type MatchTier,
	type MentionItem,
	type MentionPart,
	type MentionQuery,
	type MentionSourceResult,
	type MentionSubKind,
	rankedSourceResult,
} from "../types";

const MAX_VCS_ITEMS = 25;
const COMMIT_LOG_COUNT = 80;
/** The `git log` process ends after this; the snapshot then has no commits. */
const COMMIT_LOG_TIMEOUT_MS = 10_000;
/** How long a refresh waits for the commits after the other reads; later commits join the snapshot when they come. */
const COMMIT_LOG_WAIT_MS = 250;
/** Variables that point git at another repository than the one its working dir is in. */
const GIT_LOCATION_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"] as const;
/**
 * The list reads a repository before anyone has trusted it, so its git runs no program that the repository's config
 * names, as the native reads do: no fsmonitor hook (empty, since git before 2.36 would run `false` as a hook), no
 * signature checker, and no remote command for a lazy fetch.
 */
const GIT_UNTRUSTED_ARGS = ["-c", "core.fsmonitor=", "-c", "log.showSignature=false"] as const;
const GIT_UNTRUSTED_ENV = { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" } as const;
const SNAPSHOT_TTL_MS = 15_000;
/**
 * Past this many substring matches a fuzzy match shows nowhere: the list draws the strongest tiers first, at most
 * {@link MAX_VCS_ITEMS} rows, and a count only up to 99 (the arbiter's `shownCount`).
 */
const FUZZY_PASS_MAX_MATCHES = 100;
/** The fuzzy texts (about 1.2 KB each) go this long after a list's last query. */
const FUZZY_TEXTS_IDLE_MS = SNAPSHOT_TTL_MS;
/**
 * Fuzzy texts built in one slice, a few milliseconds of work, before the build lets input and frames run. A key that
 * lacks at most this many builds them in its own frame.
 */
const FUZZY_TEXT_SLICE = 2_000;
const HEX_PREFIX_RE = /^[0-9a-f]{5,40}$/i;
/** A whole SHA-1 or SHA-256 commit id: HEAD of a repository nobody trusted yet goes into argv only in this form. */
const FULL_HASH_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const TAG_HINT_RE = /^v\d/i;

/**
 * The `git log --oneline` lines of `commit` and its `count - 1` newest ancestors in the repository at `cwd`; none when
 * git is missing, fails or runs past {@link COMMIT_LOG_TIMEOUT_MS}. The process runs beside the program and holds no
 * exit (an unref'd `Bun.spawn`: `ptree`'s wrapper keeps the event loop alive while it reads); `signal` or a cleanup pass
 * (the session's end, the process's exit) ends it.
 */
async function gitLogOnelines(cwd: string, commit: string, count: number, signal: AbortSignal): Promise<string[]> {
	const env: Record<string, string | undefined> = {
		...Bun.env,
		...GIT_UNTRUSTED_ENV,
		GIT_OPTIONAL_LOCKS: "0",
		GIT_TERMINAL_PROMPT: "0",
	};
	for (const name of GIT_LOCATION_ENV) delete env[name];
	let child: Bun.Subprocess<"ignore", "pipe", "ignore"> | undefined;
	const stop = () => child?.kill();
	const unregister = postmortem.register("mention-git-log", stop);
	signal.addEventListener("abort", stop, { once: true });
	const timer = setTimeout(stop, COMMIT_LOG_TIMEOUT_MS);
	timer.unref();
	try {
		child = Bun.spawn(
			[
				"git",
				...GIT_UNTRUSTED_ARGS,
				"-C",
				cwd,
				"--no-pager",
				"log",
				`-${count}`,
				"--oneline",
				"--no-decorate",
				"--no-color",
				"--encoding=UTF-8",
				commit,
				"--",
			],
			{
				env,
				stdin: "ignore",
				stdout: "pipe",
				stderr: "ignore",
				windowsHide: true,
			},
		);
		child.unref();
		const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
		if (code === 0) return out.split("\n");
		logger.debug("git log for the Git mentions gave no commits", { cwd, code, signal: child.signalCode });
	} catch (error) {
		logger.debug("git log for the Git mentions did not run", { cwd, error: String(error) });
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", stop);
		unregister();
	}
	return [];
}

/** Resolves once `promise` settles or `signal` aborts, whichever comes first. */
async function settledOrAborted(promise: Promise<unknown>, signal: AbortSignal): Promise<void> {
	const aborted = Promise.withResolvers<void>();
	signal.addEventListener("abort", () => aborted.resolve(), { once: true });
	await Promise.race([promise, aborted.promise]);
}

interface CommitEntry {
	readonly sha: string;
	readonly subject: string;
}

interface VcsSnapshot {
	readonly cwd: string;
	readonly headKey: string;
	readonly currentBranch: string | undefined;
	readonly branches: readonly string[];
	readonly commits: readonly CommitEntry[];
	readonly tags: readonly string[];
	readonly dirtyFiles: ReadonlySet<string>;
	/** Tracked paths with staged / unstaged edits (untracked files excluded: `git://diff` skips them). */
	readonly staged: number;
	readonly unstaged: number;
	/** Default branch name, when HEAD is on another branch (base of the branch diff row). */
	readonly defaultBranch: string | undefined;
	readonly loadedAt: number;
}

type DiffRowKind = "uncommitted" | "staged" | "branch";

/** Staged / unstaged tracked-path counts from `git status --porcelain` (XY columns). */
function parsePorcelainCounts(porcelain: string): { staged: number; unstaged: number } {
	let staged = 0;
	let unstaged = 0;
	for (const line of porcelain.split("\n")) {
		if (line.length < 4 || line.startsWith("??") || line.startsWith("!!")) continue;
		if (line[0] !== " ") staged++;
		if (line[1] !== " ") unstaged++;
	}
	return { staged, unstaged };
}

function buildDiffItem(kind: DiffRowKind, detail: string, tier: MatchTier, base?: string): MentionItem {
	const url = kind === "uncommitted" ? "git://diff" : kind === "staged" ? "git://diff/staged" : `git://diff/${base}`;
	const label =
		kind === "uncommitted" ? "Uncommitted changes" : kind === "staged" ? "Staged changes" : `Changes vs ${base}`;
	return {
		category: "vcs",
		tier,
		value: url,
		insertText: url,
		appendSpace: true,
		label,
		description: detail,
		nativeDetail: detail,
		icon: currentTheme().symbols.symbol("mention.diff"),
		iconName: "diff",
		pickerItem: {
			id: `vcs:diff:${kind}:${base ?? ""}`,
			label,
			detail,
			icon: "diff",
			facts: { right: "diff" },
		},
	};
}

function plural(n: number, word: string): string {
	return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** Diff rows the snapshot supports, most useful first. */
function diffRows(snap: VcsSnapshot): Array<{ kind: DiffRowKind; detail: string; base?: string; keywords: string }> {
	const rows: Array<{ kind: DiffRowKind; detail: string; base?: string; keywords: string }> = [];
	const changed = snap.dirtyFiles.size;
	if (snap.staged > 0 || snap.unstaged > 0) {
		rows.push({
			kind: "uncommitted",
			detail: plural(changed, "file"),
			keywords: "diff changes uncommitted working dirty",
		});
	}
	if (snap.staged > 0) {
		rows.push({ kind: "staged", detail: plural(snap.staged, "file"), keywords: "diff changes staged index cached" });
	}
	if (snap.defaultBranch && snap.currentBranch && snap.currentBranch !== snap.defaultBranch) {
		rows.push({
			kind: "branch",
			base: snap.defaultBranch,
			detail: `${snap.currentBranch} since ${snap.defaultBranch}`,
			keywords: `diff changes branch review pr ${snap.defaultBranch}`,
		});
	}
	return rows;
}

function parseOnelines(lines: readonly string[]): CommitEntry[] {
	const out: CommitEntry[] = [];
	for (const line of lines) {
		const space = line.indexOf(" ");
		if (space <= 0) continue;
		const sha = line.slice(0, space).trim();
		const subject = line.slice(space + 1).trim();
		if (sha) out.push({ sha, subject });
	}
	return out;
}

function parsePorcelainDirtyPaths(porcelain: string): Set<string> {
	const dirty = new Set<string>();
	for (const rawLine of porcelain.split("\n")) {
		if (rawLine.length < 4) continue;
		const rest = rawLine.slice(3).trim();
		if (!rest) continue;
		const arrow = rest.lastIndexOf(" -> ");
		const filePath = arrow >= 0 ? rest.slice(arrow + 4) : rest;
		const unquoted = filePath.startsWith('"') && filePath.endsWith('"') ? filePath.slice(1, -1) : filePath;
		if (unquoted) dirty.add(unquoted.replaceAll("\\", "/"));
	}
	return dirty;
}

/** HEAD as a snapshot keys it: `key` names the kind, branch and commit. */
interface HeadKey {
	readonly key: string;
	readonly branch: string | undefined;
	/** HEAD's full commit hash, the one form that goes into `git log`'s arguments; undefined for any other value. */
	readonly commit: string | undefined;
}

function headCacheKey(repo: VcsGitRepo): HeadKey {
	try {
		const head = repo.headSync();
		return {
			key: `${head.kind}:${head.branch ?? ""}:${head.commit ?? ""}`,
			branch: head.branch ?? undefined,
			commit: head.commit && FULL_HASH_RE.test(head.commit) ? head.commit : undefined,
		};
	} catch {
		return { key: "", branch: undefined, commit: undefined };
	}
}

function buildBranchItem(name: string, isCurrent: boolean, tier: MatchTier): MentionItem {
	const url = `git://branch/${name}`;
	return {
		category: "vcs",
		tier,
		value: url,
		insertText: url,
		appendSpace: true,
		label: name,
		description: isCurrent ? "current branch" : "branch",
		nativeDetail: isCurrent ? "current branch" : "branch",
		state: isCurrent ? "HEAD" : undefined,
		icon: currentTheme().symbols.symbol("mention.branch"),
		iconName: "git-branch",
		pickerItem: {
			id: `vcs:branch:${name}`,
			label: name,
			detail: isCurrent ? "current branch" : "branch",
			icon: "git-branch",
			mono: true,
			...(isCurrent ? { dot: "accent" as const, badges: [{ text: "HEAD", tone: "accent" as const }] } : {}),
		},
	};
}

function buildCommitItem(entry: CommitEntry, tier: MatchTier): MentionItem {
	const shortSha = entry.sha.slice(0, 7);
	const url = `git://commit/${shortSha}`;
	return {
		category: "vcs",
		tier,
		value: url,
		insertText: url,
		appendSpace: true,
		label: shortSha,
		description: entry.subject,
		nativeDetail: entry.subject,
		state: "commit",
		icon: currentTheme().symbols.symbol("mention.commit"),
		iconName: "commit",
		pickerItem: {
			id: `vcs:commit:${shortSha}`,
			label: shortSha,
			detail: entry.subject,
			icon: "commit",
			mono: true,
			facts: { right: "commit" },
		},
	};
}

function buildTagItem(name: string, tier: MatchTier): MentionItem {
	const url = `git://tag/${name}`;
	return {
		category: "vcs",
		tier,
		value: url,
		insertText: url,
		appendSpace: true,
		label: name,
		description: "tag",
		nativeDetail: "tag",
		icon: currentTheme().symbols.symbol("mention.tag"),
		iconName: "tag",
		pickerItem: {
			id: `vcs:tag:${name}`,
			label: name,
			detail: "tag",
			icon: "tag",
			mono: true,
			facts: { right: "tag" },
		},
	};
}

interface ScoredVcsItem {
	readonly item: MentionItem;
	readonly kindOrder: number;
	readonly score: number;
}

/** Whether the refs half answers `subKind` at all (a GitHub narrow is the GitHub half's). */
function wantsRefs(subKind: MentionSubKind | undefined): boolean {
	return (
		subKind === undefined || subKind === "branch" || subKind === "commit" || subKind === "tag" || subKind === "diff"
	);
}

/**
 * The fuzzy texts of one directory's ref names and commit subjects, by text. `complete` is the snapshot whose every
 * name has its text.
 */
interface FuzzyTexts {
	readonly cwd: string;
	readonly byText: Map<string, FuzzyText>;
	complete?: VcsSnapshot;
}

/** The one `git log` a {@link GitRefsMentionPart} runs, by directory and HEAD. */
interface CommitLog {
	readonly key: string;
	readonly lines: Promise<string[]>;
	readonly stop: AbortController;
	/** The published snapshot its lines are still to join; `joined` settles once they joined it or were dropped. */
	late?: { readonly snapshot: VcsSnapshot; readonly joined: Promise<void> };
}

/** The refs half of Git: branches, recent commits, tags, and diffs with warm SWR caching. */
export class GitRefsMentionPart implements MentionPart {
	readonly #getCwd: () => string;
	#snapshot: VcsSnapshot | undefined;
	#inflight: { key: string; promise: Promise<VcsSnapshot | undefined> } | undefined;
	#log: CommitLog | undefined;
	/**
	 * The fuzzy texts while a list is in use: building one costs far more than matching it, and a new snapshot reuses
	 * the texts of the names it shares with the old one.
	 */
	#texts: FuzzyTexts | undefined;
	/**
	 * Runs from a list's query until {@link FUZZY_TEXTS_IDLE_MS} after its last one; then the texts and the last answer
	 * go.
	 */
	#idle: NodeJS.Timeout | undefined;
	/** The build of a snapshot's missing texts that a list's query started. */
	#build: { readonly snap: VcsSnapshot; readonly done: Promise<boolean> } | undefined;
	/**
	 * The last whole answer: one key asks the same snapshot the same query up to three times (the sync pass, then the
	 * Git source's baseline and refinement), all before its frame.
	 */
	#lastAnswer:
		| { snap: VcsSnapshot; query: string; subKind: MentionSubKind | undefined; result: MentionSourceResult }
		| undefined;

	constructor(getCwd: () => string) {
		this.#getCwd = getCwd;
	}

	/** Synchronously return known dirty paths from the cached VCS snapshot (for boosting Files). */
	dirtyFiles(): ReadonlySet<string> {
		const cwd = this.#getCwd();
		if (this.#snapshot?.cwd === cwd) return this.#snapshot.dirtyFiles;
		return new Set();
	}

	/**
	 * Kick off a non-blocking background warm of branches, commits, tags, and dirty status. It builds no fuzzy texts:
	 * only a list's query does.
	 */
	warm(): void {
		const cwd = this.#getCwd();
		const repo = vcs.git(cwd);
		if (!repo) return;
		const head = headCacheKey(repo);
		if (this.#isFresh(cwd, head.key)) return;
		void this.#refresh(cwd, repo, head);
	}

	#isFresh(cwd: string, headKey: string): boolean {
		const snap = this.#snapshot;
		if (!snap || snap.cwd !== cwd) return false;
		if (headKey && snap.headKey !== headKey) return false;
		return Date.now() - snap.loadedAt < SNAPSHOT_TTL_MS;
	}

	#refresh(cwd: string, repo: VcsGitRepo, head: HeadKey): Promise<VcsSnapshot | undefined> {
		const key = `${cwd}\0${head.key}`;
		if (this.#inflight?.key === key) return this.#inflight.promise;
		const { promise, resolve } = Promise.withResolvers<VcsSnapshot | undefined>();
		this.#inflight = { key, promise };
		// One log per provider: a refresh for another directory or HEAD ends the running one first.
		if (this.#log?.key !== key) {
			const ended = this.#log;
			ended?.stop.abort();
			// Its early snapshot, if still the current one, never gets the commits: it counts as stale, so a query there
			// reads again rather than showing it without commits and without loading until its 15 s are over.
			if (ended?.late && ended.late.snapshot === this.#snapshot)
				this.#snapshot = { ...ended.late.snapshot, loadedAt: 0 };
			const stop = new AbortController();
			const started = head.commit
				? { key, stop, lines: gitLogOnelines(cwd, head.commit, COMMIT_LOG_COUNT, stop.signal) }
				: undefined;
			this.#log = started;
			// A log with lines stays for its HEAD; one that gave none (it failed or met its limit) goes, so the next
			// refresh reads again.
			void started?.lines.then(lines => {
				if (lines.length === 0 && this.#log === started) this.#log = undefined;
			});
		}
		const log = this.#log;
		const commitLines = log?.lines ?? Promise.resolve([]);
		// Neither phase is published once the directory or HEAD has changed: the next query reads again.
		const current = () => this.#getCwd() === cwd && headCacheKey(repo).key === head.key;
		void (async () => {
			try {
				const [branches, tags, porcelain, defaultBranch] = await Promise.all([
					repo.listBranches(false).catch(() => [] as string[]),
					listGitTags(repo).catch(() => [] as string[]),
					repo.statusPorcelain({}).catch(() => ""),
					repo.defaultBranch().catch(() => null),
				]);
				// A slow log does not hold back the rest: past a short wait, the commits join the snapshot when they come.
				const early = await Promise.race([commitLines, Bun.sleep(COMMIT_LOG_WAIT_MS).then(() => undefined)]);
				// A refresh that a newer one replaced publishes nothing either: its snapshot would hide the newer one.
				if (!current() || this.#inflight?.promise !== promise) {
					resolve(undefined);
					return;
				}
				const snapshot: VcsSnapshot = {
					cwd,
					headKey: head.key,
					currentBranch: head.branch,
					branches,
					commits: parseOnelines(early ?? []),
					tags,
					dirtyFiles: parsePorcelainDirtyPaths(porcelain),
					...parsePorcelainCounts(porcelain),
					defaultBranch: defaultBranch ?? undefined,
					loadedAt: Date.now(),
				};
				// While a list is in use, the new snapshot comes with the texts of its names; the stale one keeps its own until
				// then.
				if (this.#idle) {
					await this.#addTexts(snapshot);
					if (!current() || this.#inflight?.promise !== promise) {
						resolve(undefined);
						return;
					}
				}
				this.#snapshot = snapshot;
				if (log && !early) {
					const joined = commitLines.then(async lines => {
						if (this.#snapshot !== snapshot || !current()) return;
						const withCommits = { ...snapshot, commits: parseOnelines(lines) };
						if (this.#idle) await this.#addTexts(withCommits);
						if (this.#snapshot === snapshot && current()) this.#snapshot = withCommits;
					});
					log.late = { snapshot, joined };
				}
				resolve(snapshot);
			} catch {
				resolve(this.#snapshot);
			} finally {
				if (this.#inflight?.promise === promise) this.#inflight = undefined;
			}
		})();
		return promise;
	}

	/** A list asked: the texts stay until {@link FUZZY_TEXTS_IDLE_MS} after this. */
	#touch(): void {
		clearTimeout(this.#idle);
		this.#idle = setTimeout(() => {
			this.#idle = undefined;
			this.#texts = undefined;
			this.#lastAnswer = undefined;
		}, FUZZY_TEXTS_IDLE_MS);
		this.#idle.unref();
	}

	/**
	 * `cwd`'s texts. New ones come with their drop: a query whose refresh or log outlasted the list's idle time builds
	 * them after that time ended, and they would otherwise stay until the next query.
	 */
	#textsOf(cwd: string): FuzzyTexts {
		if (this.#texts?.cwd !== cwd) {
			this.#texts = { cwd, byText: new Map() };
			if (!this.#idle) this.#touch();
		}
		return this.#texts;
	}

	/**
	 * Adds the texts `snap` lacks, a slice at a time, letting input and frames run before each slice, so no key waits for
	 * more than one slice. True once every name of `snap` has its text; false when the list's idle time ended or the
	 * directory changed first.
	 */
	async #addTexts(snap: VcsSnapshot): Promise<boolean> {
		const texts = this.#textsOf(snap.cwd);
		if (texts.complete === snap) return true;
		const ended = () => this.#texts !== texts || this.#getCwd() !== snap.cwd;
		await Bun.sleep(0);
		if (ended()) return false;
		const missing: string[] = [];
		for (const name of snap.branches) if (!texts.byText.has(name)) missing.push(name);
		for (const name of snap.tags) if (!texts.byText.has(name)) missing.push(name);
		for (const { subject } of snap.commits) if (!texts.byText.has(subject)) missing.push(subject);
		for (let start = 0; start < missing.length; start += FUZZY_TEXT_SLICE) {
			if (start > 0) {
				await Bun.sleep(0);
				if (ended()) return false;
			}
			for (const text of missing.slice(start, start + FUZZY_TEXT_SLICE)) {
				if (!texts.byText.has(text)) texts.byText.set(text, new FuzzyText(text));
			}
		}
		texts.complete = snap;
		return true;
	}

	/** Builds `snap`'s missing texts once; a later key does not stop the build, only the list's idle time or a new directory. */
	#buildTexts(snap: VcsSnapshot): Promise<boolean> {
		if (this.#texts?.cwd === snap.cwd && this.#texts.complete === snap) return Promise.resolve(true);
		if (this.#build?.snap === snap) return this.#build.done;
		const build = { snap, done: this.#addTexts(snap) };
		this.#build = build;
		void build.done.finally(() => {
			if (this.#build === build) this.#build = undefined;
		});
		return build.done;
	}

	/**
	 * The answer to `q`. `pending` when it lacks fuzzy matches because more than {@link FUZZY_TEXT_SLICE} of their texts
	 * are not built yet (in a big repository's first frames after a list's first query): {@link #buildTexts} builds them.
	 */
	#querySnapshot(
		q: MentionQuery,
		snap: VcsSnapshot,
		loading: boolean,
	): { result: MentionSourceResult; pending: boolean } {
		const last = this.#lastAnswer;
		if (last?.snap === snap && last.query === q.query && last.subKind === q.subKind) {
			return { result: { ...last.result, loading }, pending: false };
		}
		const answer = this.#rankSnapshot(q, snap, loading);
		if (!answer.pending) this.#lastAnswer = { snap, query: q.query, subKind: q.subKind, result: answer.result };
		return answer;
	}

	#rankSnapshot(
		q: MentionQuery,
		snap: VcsSnapshot,
		loading: boolean,
	): { result: MentionSourceResult; pending: boolean } {
		const trimmed = q.query.trim();
		const lower = trimmed.toLowerCase();
		const wantBranches = !q.subKind || q.subKind === "branch";
		const wantCommits = !q.subKind || q.subKind === "commit";
		const wantTags = !q.subKind || q.subKind === "tag";
		// Diffs are the category's default rows, not a `branch:`-style narrow: they show for the
		// whole Git scope (`@git:`, `@git:abc`) but never beside a narrowed kind.
		const wantDiffs = !q.subKind || q.subKind === "diff";
		const diffs = wantDiffs ? diffRows(snap) : [];

		// Bare query: diffs first, then current branch + latest commits (and tags when scoped to tags).
		if (!trimmed) {
			const items: MentionItem[] = diffs.map(row =>
				buildDiffItem(row.kind, row.detail, MATCH_TIER.Medium, row.base),
			);
			if (wantBranches) {
				const orderedBranches = snap.currentBranch
					? [snap.currentBranch, ...snap.branches.filter(b => b !== snap.currentBranch)]
					: snap.branches;
				const cap = q.subKind === "branch" ? MAX_VCS_ITEMS : 3;
				for (const branch of orderedBranches.slice(0, cap)) {
					items.push(buildBranchItem(branch, branch === snap.currentBranch, MATCH_TIER.Medium));
				}
			}
			if (wantCommits) {
				const cap = q.subKind === "commit" ? MAX_VCS_ITEMS : 3;
				for (const commit of snap.commits.slice(0, cap)) {
					items.push(buildCommitItem(commit, MATCH_TIER.Medium));
				}
			}
			if (wantTags) {
				const cap = q.subKind === "tag" ? MAX_VCS_ITEMS : 2;
				for (const tag of snap.tags.slice(0, cap)) {
					items.push(buildTagItem(tag, MATCH_TIER.Medium));
				}
			}
			const total =
				diffs.length +
				(wantBranches ? snap.branches.length : 0) +
				(wantCommits ? snap.commits.length : 0) +
				(wantTags ? snap.tags.length : 0);
			const result: MentionSourceResult = {
				category: "vcs",
				items: items.slice(0, MAX_VCS_ITEMS),
				bestTier: items.length > 0 ? MATCH_TIER.Medium : MATCH_TIER.None,
				total,
				loading,
				available: true,
			};
			return { result, pending: false };
		}

		const fuzzyQuery = new FuzzyQuery(trimmed);
		const looksHex = HEX_PREFIX_RE.test(trimmed);
		const looksTag = TAG_HINT_RE.test(trimmed);
		const looksBranch = trimmed.includes("/");
		const scored: ScoredVcsItem[] = [];
		const addBranch = (branch: string, tier: MatchTier, score: number) => {
			const currentBonus = branch === snap.currentBranch ? -3 : 0;
			const kindOrder = looksBranch ? 0 : looksHex || looksTag ? 2 : 0;
			scored.push({
				item: buildBranchItem(branch, branch === snap.currentBranch, tier),
				kindOrder,
				score: score + currentBonus,
			});
		};
		const addCommit = (idx: number, tier: MatchTier, score: number) => {
			const item = buildCommitItem(snap.commits[idx]!, tier);
			scored.push({ item, kindOrder: looksHex ? 0 : 1, score: idx * 0.1 + score });
		};
		const addTag = (tag: string, tier: MatchTier, score: number) => {
			scored.push({ item: buildTagItem(tag, tier), kindOrder: looksTag ? 0 : 2, score });
		};
		// The refs no substring tier matched: the fuzzy pass's candidates.
		const unmatchedBranches: string[] = [];
		const unmatchedCommits: number[] = [];
		const unmatchedTags: string[] = [];

		for (const row of diffs) {
			const words = `${row.keywords} ${row.detail}`.toLowerCase().split(/\s+/);
			let tier: MatchTier | null = null;
			if (words.includes(lower)) tier = MATCH_TIER.Exact;
			else if (words.some(word => word.startsWith(lower))) tier = MATCH_TIER.Strong;
			else if (q.subKind === "diff" && words.some(word => word.includes(lower))) tier = MATCH_TIER.Medium;
			if (tier === null) continue;
			scored.push({ item: buildDiffItem(row.kind, row.detail, tier, row.base), kindOrder: 0, score: 0 });
		}

		if (wantBranches) {
			for (const branch of snap.branches) {
				const bLower = branch.toLowerCase();
				if (bLower === lower) {
					addBranch(branch, MATCH_TIER.Exact, 0);
				} else if (bLower.startsWith(lower) || bLower.includes(`/${lower}`) || bLower.includes(`-${lower}`)) {
					addBranch(branch, MATCH_TIER.Strong, bLower.startsWith(lower) ? 5 : 15);
				} else if (bLower.includes(lower)) {
					addBranch(branch, MATCH_TIER.Medium, 30);
				} else {
					unmatchedBranches.push(branch);
				}
			}
		}

		if (wantCommits) {
			for (let idx = 0; idx < snap.commits.length; idx++) {
				const commit = snap.commits[idx]!;
				const shaLower = commit.sha.toLowerCase();
				const subjLower = commit.subject.toLowerCase();
				if (shaLower === lower || shaLower.startsWith(lower)) {
					addCommit(idx, shaLower === lower || lower.length >= 7 ? MATCH_TIER.Exact : MATCH_TIER.Strong, 0);
				} else if (subjLower.startsWith(lower)) {
					addCommit(idx, MATCH_TIER.Strong, 12);
				} else if (subjLower.includes(lower)) {
					addCommit(idx, MATCH_TIER.Medium, 25);
				} else {
					unmatchedCommits.push(idx);
				}
			}
		}

		if (wantTags) {
			for (const tag of snap.tags) {
				const tLower = tag.toLowerCase();
				if (tLower === lower) {
					addTag(tag, MATCH_TIER.Exact, 0);
				} else if (tLower.startsWith(lower)) {
					addTag(tag, MATCH_TIER.Strong, 8);
				} else if (tLower.includes(lower)) {
					addTag(tag, MATCH_TIER.Medium, 28);
				} else {
					unmatchedTags.push(tag);
				}
			}
		}

		// From 100 substring matches on, no fuzzy match would show. Below that, each candidate needs its text.
		const fuzzyPass = scored.length < FUZZY_PASS_MAX_MATCHES;
		let texts = this.#texts?.cwd === snap.cwd ? this.#texts.byText : undefined;
		let pending = false;
		if (fuzzyPass) {
			const missing: string[] = [];
			const need = (text: string) => {
				if (missing.length <= FUZZY_TEXT_SLICE && !texts?.has(text)) missing.push(text);
			};
			for (const branch of unmatchedBranches) need(branch);
			for (const idx of unmatchedCommits) need(snap.commits[idx]!.subject);
			for (const tag of unmatchedTags) need(tag);
			// A slice at most: built here, so the key draws the rows it will keep, in its own frame.
			pending = missing.length > FUZZY_TEXT_SLICE;
			if (!pending && missing.length > 0) {
				texts = this.#textsOf(snap.cwd).byText;
				for (const text of missing) if (!texts.has(text)) texts.set(text, new FuzzyText(text));
			}
		}
		if (fuzzyPass && !pending) {
			for (const branch of unmatchedBranches) {
				const hit = fuzzyQuery.match(texts!.get(branch)!);
				if (hit.matches) addBranch(branch, MATCH_TIER.Weak, 60 + hit.score);
			}
			for (const idx of unmatchedCommits) {
				const hit = fuzzyQuery.match(texts!.get(snap.commits[idx]!.subject)!);
				if (hit.matches) addCommit(idx, MATCH_TIER.Weak, 70 + hit.score);
			}
			for (const tag of unmatchedTags) {
				const hit = fuzzyQuery.match(texts!.get(tag)!);
				if (hit.matches) addTag(tag, MATCH_TIER.Weak, 65 + hit.score);
			}
		}

		// Ties keep the order above: a kind's refs in list order, and every fuzzy match after the stronger tiers.
		scored.sort((a, b) => a.item.tier - b.item.tier || a.kindOrder - b.kindOrder || a.score - b.score);
		const result = rankedSourceResult("vcs", scored, MAX_VCS_ITEMS, { loading: loading || pending, available: true });
		return { result, pending };
	}

	querySync(q: MentionQuery): MentionSourceResult {
		const cwd = this.#getCwd();
		const repo = vcs.git(cwd);
		if (!repo || !wantsRefs(q.subKind)) {
			return { category: "vcs", items: [], bestTier: MATCH_TIER.None, total: 0, available: false };
		}
		this.#touch();
		const { key, branch } = headCacheKey(repo);
		const fresh = this.#isFresh(cwd, key);
		if (this.#snapshot?.cwd === cwd) {
			// A list's first query starts the build of the texts its later keys need.
			void this.#buildTexts(this.#snapshot);
			// An early snapshot counts as loading until its own late log has settled, so the picker waits for the commits.
			return this.#querySnapshot(q, this.#snapshot, !fresh || this.#log?.late?.snapshot === this.#snapshot).result;
		}
		// Cold snapshot: still emit HEAD branch synchronously on frame 0 while full refresh runs.
		const cold: VcsSnapshot = {
			cwd,
			headKey: key,
			currentBranch: branch,
			branches: branch ? [branch] : [],
			commits: [],
			tags: [],
			dirtyFiles: new Set(),
			staged: 0,
			unstaged: 0,
			defaultBranch: undefined,
			loadedAt: 0,
		};
		return this.#querySnapshot(q, cold, true).result;
	}

	async queryAsync(
		q: MentionQuery,
		signal: AbortSignal,
		onPartial: (result: MentionSourceResult) => void,
	): Promise<MentionSourceResult | null> {
		const cwd = this.#getCwd();
		const repo = vcs.git(cwd);
		if (!repo || signal.aborted || !wantsRefs(q.subKind)) return null;
		this.#touch();
		const head = headCacheKey(repo);
		let snap = this.#snapshot?.cwd === cwd ? this.#snapshot : undefined;
		// The list runs this pass for a stale snapshot, a query in the Git scope, a late log, or a pending answer. A pending
		// answer adds only its fuzzy matches: it looks up no SHA, as the list did not before the matches could be pending.
		const stale = !this.#isFresh(cwd, head.key);
		if (stale) {
			snap = await this.#refresh(cwd, repo, head);
			if (signal.aborted || !snap) return null;
		}
		if (!snap) return null;
		const late = this.#log?.late?.snapshot === snap ? this.#log.late : undefined;
		if (late) {
			// An open list shows what there is and gets the commits once the log has ended (or met its limit); a key that
			// waits for its texts gets its fuzzy rows once they are built, not only at that end.
			const first = this.#querySnapshot(q, snap, true);
			onPartial(first.result);
			let joined = false;
			if (first.pending) {
				void this.#buildTexts(late.snapshot).then(built => {
					if (built && !joined && !signal.aborted) onPartial(this.#querySnapshot(q, late.snapshot, true).result);
				});
			}
			await settledOrAborted(late.joined, signal);
			joined = true;
			if (signal.aborted || this.#snapshot?.cwd !== cwd) return null;
			snap = this.#snapshot;
		}

		const answer = this.#querySnapshot(q, snap, false);
		let base = answer.result;
		if (answer.pending) {
			// The key came before the texts its list's first query started were built: wait for them (a later key ends the
			// wait, not the build) and answer again.
			await settledOrAborted(this.#buildTexts(snap), signal);
			if (signal.aborted) return null;
			const again = this.#querySnapshot(q, snap, false);
			base = again.pending ? { ...again.result, loading: false } : again.result;
			if (!stale && !late && q.syntaxLock !== "vcs") return base;
		}

		// For a hex SHA query not in the top 80 commits, resolve directly via native git.
		const trimmed = q.query.trim();
		if (
			HEX_PREFIX_RE.test(trimmed) &&
			(!q.subKind || q.subKind === "commit") &&
			!base.items.some(
				item =>
					item.value.startsWith("git://commit/") && item.label.toLowerCase().startsWith(trimmed.toLowerCase()),
			)
		) {
			try {
				const details = await repo.commitDetails(trimmed, signal);
				if (signal.aborted) return null;
				const subject = details.message.split("\n", 1)[0]?.trim() ?? "";
				const extra = buildCommitItem({ sha: details.sha, subject }, MATCH_TIER.Exact);
				return {
					...base,
					items: [extra, ...base.items].slice(0, MAX_VCS_ITEMS),
					bestTier: MATCH_TIER.Exact,
					total: base.total + 1,
					loading: false,
				};
			} catch {
				// Not a valid commit SHA; keep snapshot result.
			}
		}

		return base;
	}
}
