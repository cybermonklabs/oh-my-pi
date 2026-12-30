import type { GrepToolDetails } from "./details/grep";
import { earlierCalls, OBSERVED_BY } from "./earlier-calls";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import {
	type EditStore,
	type GrepMatch,
	GrepOutputMode,
	type GrepResult,
	grep,
	notebookToEditableText,
} from "@oh-my-pi/pi-natives";
import { buildPathTree, countNewlines, prompt, sanitizeText, untilAborted, walkPathTree } from "@oh-my-pi/pi-utils";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import {
	type ArchiveReader,
	type ExtractedArchiveFile,
	openArchive,
	parseArchivePathCandidates,
} from "@oh-my-pi/pi-utils/ar";
import { normalizeToLF } from "../edit/normalize";
<<<<<<< HEAD
import { getEditStore, recordUnseenSnapshot } from "../edit/store";
||||||| 571236a1085b
import { getEditStore, NO_FULL_LINE, recordFullySeenRows } from "../edit/store";
=======
import { getEditStore, NO_FULL_LINE } from "../edit/store";
>>>>>>> 899836acd5f0
import { sessionResolveContext } from "../internal-urls/context";
import { InternalUrlRouter } from "../internal-urls/router";
import { InternalUrlFilesystem } from "../internal-urls/url-filesystem";
import grepDescription from "../prompts/tools/grep.md" with { type: "text" };
import { DEFAULT_MAX_BYTES, type TruncationResult, truncateHead } from "./streaming-output";
import { sessionDelegationBias } from "../task/prompt-policy";
import { isScoutSpawnable } from "../task/spawn-policy";
import { resolveFileDisplayMode } from "../utils/file-display-mode";
import type { ToolSession } from ".";
import { resolveToolTier } from "./approval";
import { materializeSearchUrl, parseReadUrlTarget } from "./fetch";
import { createFileRecorder, formatResultPath, resultSnapshotPath } from "./file-recorder";
import { type FileMatchSection, formatFileMatches, groupedOutputRows } from "./grouped-file-output";
import { creditOutputRows } from "./output-meta";
import { formatMatchLine } from "./match-line-format";
import { findHintVisible } from "./jfind";
import {
	expandDelimitedPathEntries,
	formatPathRelativeToCwd,
	hasGlobPathChars,
	isLineInRanges,
	parseSearchPath,
	probeLiteralPathExists,
	relativeSearchResultPath,
	resolveReadPath,
	resolveSearchResultPath,
	resolveToolSearchScope,
	searchPathTier,
	searchResultName,
	splitPathAndSelPreferringLiteral,
} from "./path-utils";
import { RACY_STAMP_WINDOW_MS } from "./racy-stamp";
import { searchApprovalDetails } from "./search-approval-targets";
import { exclusionAwareApprovalCacheTargets, exclusionsForRoot, isExclusionEntry } from "./search-exclusions";
import { splitPathAndSel } from "@oh-my-pi/pi-utils";
import { type LineRange, parseLineRanges, selectorLineRanges } from "./line-ranges";
import { isReadableUrlPath } from "./details/read";
import { toPathList } from "../utils/render-utils";
import { formatCodeFrameLine } from "../utils/render-utils";
import { snapcompactRecoveryHint } from "../session/snapcompact-recovery";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";
import { resolveArtifactSpillThreshold } from "./output-meta";

import { cfgGrepContextAfter, cfgGrepContextBefore, cfgGrepMaxColumns } from "./settings";
import { cfgTaskDisabledAgents } from "../task/settings";

const searchSchema = type({
	pattern: type("string"),
	"path?": "string",
	"case?": "boolean",
	"gitignore?": "boolean",
	"skip?": type("number").or("null"),
});

export type GrepToolInput = typeof searchSchema.infer;

/** Maximum number of distinct files surfaced in a single response. The
 * agent paginates further pages via `skip`. */
export const DEFAULT_FILE_LIMIT = 20;
/** Per-file match cap for multi-file searches — keeps a single hot file
 * from crowding out diverse hits. Applied in JS after grep returns. */
export const MULTI_FILE_PER_FILE_MATCHES = 10;
/** Per-file match cap for single-file searches — there's no diversity
 * concern when the scope is one file. */
export const SINGLE_FILE_MATCHES = 50;
/** Room one result keeps besides its widest line: the file header, the line's gutter and
 * `[col N]`, and the notices after the cut. */
const GREP_LINE_RESERVE = 4096;
/** Hard safety ceiling on how many matches we fetch from native grep
 * before JS-side grouping. Sized to comfortably cover the file window
 * (DEFAULT_FILE_LIMIT files × MULTI_FILE_PER_FILE_MATCHES matches) plus
 * pagination headroom so the caller can see total file count. */
const INTERNAL_TOTAL_CAP = 2000;
/** Mirrors `MAX_FILE_BYTES` in `crates/natives/src/grep.rs`. Native grep
 * searches only the first `MAX_FILE_BYTES` of a larger file (a leading mmap
 * window) and drops the rest; matches beyond the window are not returned. We
 * surface a partial-coverage note when the caller explicitly targeted such a
 * file so they know matches past the window are not shown. */
const NATIVE_GREP_MAX_FILE_BYTES = 4 * 1024 * 1024;
/** Wall-clock budget for a single native grep invocation. Without it, an
 * aborted or runaway search (huge tree, network mount) keeps burning CPU on
 * the native thread pool after the JS promise is abandoned. */
const SEARCH_GREP_TIMEOUT_MS = 30_000;
/** Budget for checking whether gitignored files would match a search that found nothing. */
const GITIGNORE_PROBE_TIMEOUT_MS = 5_000;

/**
 * Parsed `paths` entry — a path (possibly archive-shaped) plus an optional
 * line-range selector peeled off the trailing `:N-M` (or `:N+K`, `:N,M`, …)
 * chunk via {@link splitPathAndSel}.
 */
interface GrepPathSpec {
	original: string;
	clean: string;
	literalFilesystemMatch?: boolean;
	/** An external URL entry: fetched, so never an archive member path (`file.zip:raw` is a selector). */
	externalUrl?: true;
	ranges?: [LineRange, ...LineRange[]];
}

/**
 * Mirror of read's `parseSel` selector grammar (`read.ts`) so `grep` accepts
 * exactly the internal-URL selectors `read` accepts: a single chunk that is a
 * line range, `raw`, or `conflicts`; or a two-chunk compound of exactly one `raw`
 * plus one line range. Everything else (`:1-1:1-2`, `:conflicts:1-1`,
 * `:raw:conflicts`) is rejected. Read's `:-N` tail is rejected too: a tail is
 * only meaningful once the resource's line count is known, and search filters
 * matches by absolute line number.
 *
 * This mirrors the *accepted set* of `parseSel`; `read` rejects the same shapes
 * caller-side when a peeled internal-URL selector parses as `none`, so neither
 * tool silently widens on a malformed compound. Keep in sync with `read.parseSel`.
 */
function isReadSelectorGrammar(sel: string): boolean {
	if (sel.includes(":")) {
		const chunks = sel.split(":");
		if (chunks.length !== 2) return false;
		const [a, b] = chunks as [string, string];
		const aIsRaw = a.toLowerCase() === "raw";
		const bIsRaw = b.toLowerCase() === "raw";
		const rangeChunk = aIsRaw ? b : bIsRaw ? a : null;
		return rangeChunk !== null && parseLineRanges(rangeChunk) !== null;
	}
	const lower = sel.toLowerCase();
	return lower === "raw" || lower === "conflicts" || parseLineRanges(sel) !== null;
}

/**
 * External URL entries (`https://…`) carry read's display selectors. `read`
 * forwards `:raw` to the fetch (`parseReadUrlTarget` + `isRawSelector`), so
 * grep forwards it too instead of rejecting the entry as an unsupported
 * line-range selector (issue #14092). `:conflicts` is a display-only mode
 * with no meaning for content search — the whole fetched resource is searched
 * either way. A line range stays a JS-side match filter.
 *
 * Returns `null` for entries that are not external URLs, so the caller keeps
 * its filesystem-path handling.
 */
function parseExternalUrlSpec(entry: string): { clean: string; ranges?: [LineRange, ...LineRange[]] } | null {
	const split = splitPathAndSel(entry);
	if (split.sel === undefined) return null;
	// A plain line range needs no special handling — the caller filters matches
	// by line number, exactly like it does for a filesystem path.
	if (parseLineRanges(split.sel) !== null) return null;
	if (!isReadableUrlPath(split.path)) return null;
	// `:conflicts` is display-only: drop it, then read whatever selectors precede it
	// (`…:10-20:conflicts` keeps its range, `…:-5:conflicts` is still rejected).
	const conflicts = split.sel.toLowerCase() === "conflicts";
	const target = parseReadUrlTarget(conflicts ? split.path : entry);
	if (!target) return conflicts ? { clean: split.path } : null;
	if (target.sel.kind === "tail") {
		throw new ToolError(
			`path entry "${entry}" has an invalid selector ":-${target.sel.count}" — use ":N-M" line ranges, ":raw"/":conflicts", a range plus ":raw", or percent-encode a literal ":" as %3A`,
		);
	}
	// No URL selector left: only `:conflicts` names the whole resource; anything else (`:img`) is not URL grammar.
	if (target.sel.kind === "none") return conflicts ? { clean: target.path } : null;
	if (target.sel.kind === "raw") {
		// Forward the selector verbatim — the fetch path reads it back.
		return { clean: `${target.path}:raw` };
	}
	if (target.sel.kind === "lines") {
		return {
			clean: target.sel.raw ? `${target.path}:raw` : target.path,
			ranges: target.sel.ranges,
		};
	}
	// A selector the URL grammar does not know (`:img`, a typo) — leave it to
	// the filesystem path handling, which rejects it with a clear message.
	return null;
}

async function parsePathSpecs(rawEntries: readonly string[], cwd: string): Promise<GrepPathSpec[]> {
	const specs: GrepPathSpec[] = [];
	const router = InternalUrlRouter.instance();
	for (const entry of rawEntries) {
		// Internal URLs (single-slash aliases included) use the router's splitter,
		// which peels selector-shaped tails only for schemes declaring line
		// selectors and leaves opaque server-defined URIs intact. Unlike filesystem paths, their
		// verbatim/index display modes (`raw`, `conflicts`) carry no meaning for
		// content search, so we accept them — searching the whole resource — and
		// still honor any embedded line range as a match filter.
		const internalSplit = router.split(entry);
		if (internalSplit.sel !== undefined) {
			// Reject selectors read's parseSel would reject (`:1-1:1-2`, `:conflicts:1-1`)
			// plus read-only tails (`:-10`) instead of silently widening the search or
			// dropping a chunk.
			if (!isReadSelectorGrammar(internalSplit.sel)) {
				throw new ToolError(
					`path entry "${entry}" has an invalid selector ":${internalSplit.sel}" — use ":N-M" line ranges, ":raw"/":conflicts", a range plus ":raw", or percent-encode a literal ":" as %3A`,
				);
			}
			const ranges = selectorLineRanges(internalSplit.sel);
			if (ranges && router.isGlob(internalSplit.path)) {
				throw new ToolError(`Line-range selector requires a single file, not a glob: ${entry}`);
			}
			specs.push({ original: entry, clean: internalSplit.path, ranges });
			continue;
		}
		// Prefer a literal filesystem match when one exists — a real file named
		// `test:1-2` (or `www.example.com:raw`) outranks the selector
		// interpretation (issue #4618).
		const strictSplit = splitPathAndSel(entry);
		const split = await splitPathAndSelPreferringLiteral(entry, cwd);
		const literalFilesystemMatch = strictSplit.sel !== undefined && split.sel === undefined;
		// External URLs are fetched, not opened from disk, so their display
		// selectors follow the read tool's URL grammar (`:raw` reaches the
		// fetch) instead of the filesystem line-range grammar.
		const externalUrlSpec = literalFilesystemMatch ? null : parseExternalUrlSpec(entry);
		if (externalUrlSpec) {
			specs.push({
				original: entry,
				clean: externalUrlSpec.clean,
				externalUrl: true,
				ranges: externalUrlSpec.ranges,
			});
			continue;
		}
		let clean = literalFilesystemMatch ? await resolveReadPath(entry, cwd) : entry;
		let ranges: [LineRange, ...LineRange[]] | undefined;
		if (!literalFilesystemMatch && split.sel) {
			const parsed = parseLineRanges(split.sel);
			if (!parsed) {
				throw new ToolError(
					`path entry "${entry}" — only line-range selectors like ":50-100" are supported (no ":raw"/":conflicts")`,
				);
			}
			if (hasGlobPathChars(split.path) && (await probeLiteralPathExists(split.path, cwd)) === "missing") {
				throw new ToolError(`Line-range selector requires a single file, not a glob: ${entry}`);
			}
			clean = split.path;
			ranges = parsed;
		}
		specs.push({
			original: entry,
			clean,
			literalFilesystemMatch,
			ranges,
		});
	}
	return specs;
}

function mergeRangesInto(map: Map<string, LineRange[]>, absKey: string, ranges: readonly LineRange[]): void {
	// Concat-without-merge is correct: `isLineInRanges` scans linearly, so
	// duplicates/overlaps only cost a few extra comparisons per match.
	const existing = map.get(absKey);
	if (existing) {
		existing.push(...ranges);
	} else {
		map.set(absKey, [...ranges]);
	}
}

/**
 * Pre-resolve any `paths` entries that point at a member inside an archive
 * (e.g. `bundle.zip:src/foo.ts`, `release.tar.gz:notes.md`). Native grep
 * cannot read archive members, so we materialize each text member to a
 * temp scratch file and substitute that path into the search inputs. After
 * grep returns, callers remap `match.path` back to the original
 * `archive:member` selector so it round-trips through the `read` tool.
 *
 * Returns the rewritten paths array (same length/order as input), a map
 * from absolute scratch path → original selector, a list of entries we
 * could not materialize (binary member, missing archive, etc.), and a
 * cleanup hook the caller MUST invoke in a `finally`.
 */
async function resolveArchiveSearchPaths(
	pathSpecs: readonly GrepPathSpec[],
	cwd: string,
): Promise<{
	resolvedPaths: string[];
	displayMap: Map<string, string>;
	displaySet: Set<string>;
	unreadable: string[];
	cleanup: () => Promise<void>;
}> {
	const resolvedPaths = pathSpecs.map(spec => spec.clean);
	const displayMap = new Map<string, string>();
	const displaySet = new Set<string>();
	const unreadable: string[] = [];
	let tempDir: string | undefined;
	const archiveCache = new Map<string, ArchiveReader>();

	for (let idx = 0; idx < pathSpecs.length; idx++) {
		const spec = pathSpecs[idx];
		if (!spec || spec.literalFilesystemMatch || spec.externalUrl) continue;
		const entry = spec.clean;
		const candidates = parseArchivePathCandidates(entry);
		const member = candidates.find(c => c.subPath !== "" && c.archivePath !== entry);
		if (!member) continue;

		const archiveAbs = await resolveReadPath(member.archivePath, cwd);
		let archive = archiveCache.get(archiveAbs);
		if (!archive) {
			try {
				archive = await openArchive(archiveAbs);
			} catch (err) {
				unreadable.push(`${entry} (cannot open archive: ${(err as Error).message})`);
				continue;
			}
			archiveCache.set(archiveAbs, archive);
		}

		let extracted: ExtractedArchiveFile;
		try {
			extracted = await archive.readFile(member.subPath);
		} catch (err) {
			unreadable.push(`${entry} (${(err as Error).message})`);
			continue;
		}
		// UTF-8 only — binary members would just produce noise through ripgrep.
		if (extracted.bytes.some(byte => byte === 0)) {
			unreadable.push(`${entry} (binary archive entry)`);
			continue;
		}
		let text: string;
		try {
			text = new TextDecoder("utf-8", { fatal: true }).decode(extracted.bytes);
		} catch {
			unreadable.push(`${entry} (non-UTF-8 archive entry)`);
			continue;
		}

		if (!tempDir) {
			tempDir = await mkdtemp(path.join(tmpdir(), "omp-search-archive-"));
		}
		// Per-entry filename keeps the scratch path unique even when two selectors
		// resolve to members with the same basename.
		const safeBase = path.basename(member.subPath).replace(/[^\w.-]+/g, "_") || "entry";
		const tempPath = path.join(tempDir, `${idx}-${safeBase}`);
		await writeFile(tempPath, text);
		resolvedPaths[idx] = tempPath;
		displayMap.set(tempPath, entry);
		displaySet.add(entry);
	}

	const cleanup = async () => {
		if (tempDir) {
			await rm(tempDir, { recursive: true, force: true }).catch(() => {});
		}
	};
	return { resolvedPaths, displayMap, displaySet, unreadable, cleanup };
}

/** Grouped-output header naming an internal URL (`## local://notes/a.md (2 matches)`). */
const URL_HEADER_RE = /^#+\s+([a-z][a-z0-9+.-]*:\/\/.*)$/i;
const HEADER_SUFFIX_RE = /\s+\([^)]*\)\s*$/;

/**
 * Stat identity a recorded snapshot tag was minted under. `ctime` moves on
 * every content write (it cannot be set by `utimes`), so an unchanged stamp
 * plus an unchanged store head means re-recording would read identical bytes.
 * `version` is the file as that read left it (the native stamp).
 */
interface SnapshotStamp {
	readonly dev: bigint;
	readonly size: bigint;
	readonly mtimeNs: bigint;
	readonly ctimeNs: bigint;
	readonly ino: bigint;
	readonly tag: string;
	readonly version: string | null;
}

const SNAPSHOT_STAMP_MAX = 256;
const snapshotStampsByStore = new WeakMap<EditStore, LRUCache<string, SnapshotStamp>>();

/**
 * Whole-file snapshot tags for `snapshotPaths`, in order, each with the file's
 * version (`dev:ino:size:mtimeNs:ctimeNs`) as the read that minted it left it
 * (null = unreadable or over the snapshot cap). Files whose stat identity is
 * unchanged since this store last recorded them, and whose recorded head still
 * carries that tag, skip the native re-read: recording identical text again
 * would only refresh recency, which `headHash` does too. Stats run
 * concurrently and BEFORE the read, so a write racing the read invalidates the
 * stamp instead of pinning a stale tag.
 */
async function recordSnapshotTags(
	store: EditStore,
	snapshotPaths: readonly string[],
): Promise<({ tag: string; stamp: string | null } | null)[]> {
	const stamps = snapshotStampsByStore.get(store) ?? new LRUCache<string, SnapshotStamp>({ max: SNAPSHOT_STAMP_MAX });
	snapshotStampsByStore.set(store, stamps);
	const stats = await Promise.all(snapshotPaths.map(filePath => stat(filePath, { bigint: true }).catch(() => null)));
	return snapshotPaths.map((filePath, index) => {
		const st = stats[index];
		if (!st) {
			stamps.delete(filePath);
<<<<<<< HEAD
			return recordUnseenSnapshot(store, filePath);
||||||| 571236a1085b
			return store.recordSnapshotFile(filePath);
=======
			const recorded = store.recordSnapshotFileWithStamp(filePath);
			return recorded ? { tag: recorded.tag, stamp: recorded.stamp ?? null } : null;
>>>>>>> 899836acd5f0
		}
		const prior = stamps.get(filePath);
		if (
			prior &&
			prior.dev === st.dev &&
			prior.size === st.size &&
			prior.mtimeNs === st.mtimeNs &&
			prior.ctimeNs === st.ctimeNs &&
			prior.ino === st.ino &&
			store.headHash(filePath) === prior.tag
		) {
			return { tag: prior.tag, stamp: prior.version };
		}
<<<<<<< HEAD
		const tag = recordUnseenSnapshot(store, filePath);
||||||| 571236a1085b
		const tag = store.recordSnapshotFile(filePath);
=======
		const recorded = store.recordSnapshotFileWithStamp(filePath);
>>>>>>> 899836acd5f0
		const changedNs = st.mtimeNs > st.ctimeNs ? st.mtimeNs : st.ctimeNs;
		// The tag's read could have landed on another file than this stat saw (the path replaced in
		// between): keep the tag only for the version the stat saw, in the native stamp's form.
		const statVersion = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
		if (
			recorded &&
			recorded.stamp === statVersion &&
			BigInt(Date.now() - RACY_STAMP_WINDOW_MS) * 1_000_000n >= changedNs
		) {
			stamps.set(filePath, {
				dev: st.dev,
				size: st.size,
				mtimeNs: st.mtimeNs,
				ctimeNs: st.ctimeNs,
				ino: st.ino,
				tag: recorded.tag,
				version: recorded.stamp,
			});
		} else {
			stamps.delete(filePath);
		}
		return recorded ? { tag: recorded.tag, stamp: recorded.stamp ?? null } : null;
	});
}

/**
 * Whether grep may record a file's rows as seen on its version alone: every row came from one read
 * of the file (`readStamps`, each match's native `stamp`) whose version equals the one the tag's
 * read left (`tagStamp`), and that version last changed (the later of mtime and ctime) before
 * `sinceNs`. Equal versions name the same file (device and inode) with no change its timestamps
 * record between the two reads, so the rows were read from the text the tag names, whatever the
 * path did in between; the window rules out a change inside one timestamp granule. A version with
 * no real inode or ctime (0, as FUSE or virtual file systems report) tells no two reads apart, so it
 * vouches for nothing. Anything else, a missing stamp included, has its rows compared with the
 * snapshot instead.
 */
function sameVersionSince(
	readStamps: Iterable<string | null | undefined>,
	tagStamp: string | null | undefined,
	sinceNs: bigint,
): boolean {
	if (!tagStamp) return false;
	let any = false;
	for (const readStamp of readStamps) {
		if (readStamp !== tagStamp) return false;
		any = true;
	}
	if (!any) return false;
	const [, ino, , mtimeNs, ctimeNs] = tagStamp.split(":");
	if (ino === undefined || mtimeNs === undefined || ctimeNs === undefined) return false;
	if (BigInt(ino) === 0n || BigInt(ctimeNs) <= 0n) return false;
	const latest = BigInt(mtimeNs) > BigInt(ctimeNs) ? BigInt(mtimeNs) : BigInt(ctimeNs);
	return latest < sinceNs;
}

/**
 * Per-file native fetch budget that guarantees the JS range filter can still
 * surface `perFileKeep` in-range hits. Matches arrive one entry per matched
 * line in line order, so a bounded range's hits all sit within the first
 * `endLine` entries, and an open-ended range starting at S is preceded by at
 * most S-1 out-of-range entries — S-1+perFileKeep entries cover the kept
 * window or exhaust the file. Clamped to the native file-size ceiling, which
 * keeps the scaled global budget inside the native layer's u32 bounds; a
 * range past that many matched lines is not fetched.
 */
function lineRangeFetchCap(pathSpecs: readonly GrepPathSpec[], perFileKeep: number): number {
	let cap = 0;
	for (const spec of pathSpecs) {
		if (!spec.ranges) continue;
		for (const range of spec.ranges) {
			cap = Math.max(cap, range.endLine ?? range.startLine - 1 + perFileKeep);
		}
	}
	return Math.min(cap, NATIVE_GREP_MAX_FILE_BYTES);
}

/**
 * The end (exclusive) of the run of cut rows that one full-width fetch reads, starting at
 * `start`. `ordinals` are the cut rows' places among their file's first-fetch matches, ascending;
 * `firstFetchCuts` says which of those matches the first fetch cut. A run stops before a match
 * between two cut rows that the first fetch also cut, a long line the result does not show (such
 * as one a line range left out), and after `roomRows` rows, the most the result can still take.
 */
export function wideningRunEnd(
	ordinals: readonly number[],
	firstFetchCuts: readonly boolean[],
	start: number,
	roomRows: number,
): number {
	let end = start + 1;
	while (end < ordinals.length && end - start < roomRows) {
		for (let ordinal = ordinals[end - 1]! + 1; ordinal < ordinals[end]!; ordinal++) {
			if (firstFetchCuts[ordinal]) return end;
		}
		end++;
	}
	return end;
}

/** grep's error for a native search that ran out of time, or `undefined` for any other failure. */
function searchTimeoutError(err: unknown): ToolError | undefined {
	if (!(err instanceof Error) || !err.message.includes("Aborted: Timeout")) return undefined;
	return new ToolError(
		`Grep timed out after ${SEARCH_GREP_TIMEOUT_MS / 1000}s; narrow paths or pattern, or scope with \`glob\` first`,
	);
}

const WHITE_SPACE_UNIT = /\p{White_Space}/u;

/**
 * `text` without trailing Unicode white space, as native grep (Rust's `trim_end`) prints a line.
 * A backward scan, one test per UTF-16 unit, since every White_Space character is one unit; an
 * end-anchored regex retries at each position of an inner run and is quadratic in it.
 */
function trimEndWhiteSpace(text: string): string {
	let end = text.length;
	while (end > 0 && WHITE_SPACE_UNIT.test(text[end - 1]!)) end--;
	return end === text.length ? text : text.slice(0, end);
}

/** Names of the files a per-file cap trimmed: the first few, then a count. */
function formatCappedFiles(paths: readonly string[]): string {
	const shown = paths.slice(0, 5).join(", ");
	const rest = paths.length - 5;
	return rest > 0 ? `${shown} and ${rest} more ${rest === 1 ? "file" : "files"}` : shown;
}

type SearchParams = typeof searchSchema.infer;

/**
 * Construction-time overrides for callers that are not the model.
 *
 * The model-facing schema deliberately does not grow these: Cursor's native
 * grep frames carry context widths and match caps that the shared tool cannot
 * accept per call. Unset means "use session settings / built-in caps" for
 * ordinary model-issued calls.
 */
export interface GrepToolOptions {
	/** Overrides both context widths unless the corresponding direction is also supplied. */
	context?: number;
	/** Overrides the number of lines before each match. */
	contextBefore?: number;
	/** Overrides the number of lines after each match. */
	contextAfter?: number;
	/** Caps total surfaced matches. Applied on top of the built-in per-file and file-window caps, never above them. */
	totalMatchLimit?: number;
}

export class GrepTool implements AgentTool<typeof searchSchema, GrepToolDetails> {
	readonly name = "grep";
	readonly approval = searchPathTier;
	/**
	 * `always-ask-cached` keys: every file and folder this grep searches, so a
	 * folder grant recorded by a `read` covers a search of it and a search of one
	 * file shares that file's read grant. Roots are split the way `execute` splits
	 * them (`splitPathAndSel` peels a line-range selector, `parseSearchPath` finds
	 * the walkable base of a glob) and each costs a single stat; see
	 * {@link exclusionAwareApprovalCacheTargets}.
	 */
	readonly approvalCacheTargets = (args: unknown): readonly string[] | undefined => {
		const a = args as { path?: string | string[]; paths?: string | string[] } | null | undefined;
		return exclusionAwareApprovalCacheTargets(
			toPathList(a?.path ?? a?.paths),
			this.session.cwd,
			entry => parseSearchPath(splitPathAndSel(entry).path).basePath,
		);
	};
	readonly formatApprovalDetails = (args: unknown): string[] => {
		const a = args as { pattern?: unknown; path?: string | string[]; paths?: string | string[] } | null | undefined;
		return searchApprovalDetails(this.session.cwd, toPathList(a?.path ?? a?.paths), {
			label: "Pattern",
			value: a?.pattern,
		});
	};
	readonly label = "Grep";
	readonly loadMode = "discoverable";
	readonly summary = "Search file contents by regex";
	get description(): string {
		const hasFind = findHintVisible(this.session);
		const eagerDelegation = sessionDelegationBias(this.session) === "eager";
		const scoutAvailable = isScoutSpawnable(
			cfgTaskDisabledAgents.get(this.session.settings),
			this.session.getSessionSpawns?.() ?? "*",
		);
		// Every render input is a boolean; pack them so repeat reads skip the template render.
		const key = (hasFind ? 1 : 0) | (eagerDelegation ? 2 : 0) | (scoutAvailable ? 4 : 0);
		if (key !== this.#descriptionKey) {
			this.#description = prompt.render(grepDescription, {
				hasFind,
				eagerDelegation,
				scoutAvailable,
			});
			this.#descriptionKey = key;
		}
		return this.#description;
	}
	readonly parameters = searchSchema;
	readonly strict = true;

	readonly #contextBeforeOverride?: number;
	readonly #contextAfterOverride?: number;
	readonly #totalMatchLimit?: number;
	#descriptionKey = -1;
	#description = "";

	constructor(
		private readonly session: ToolSession,
		options?: GrepToolOptions,
	) {
		const before = options?.contextBefore ?? options?.context;
		const after = options?.contextAfter ?? options?.context;
		this.#contextBeforeOverride = before !== undefined ? Math.max(0, Math.floor(before)) : undefined;
		this.#contextAfterOverride = after !== undefined ? Math.max(0, Math.floor(after)) : undefined;
		const total = options?.totalMatchLimit;
		this.#totalMatchLimit = total !== undefined ? Math.max(1, Math.floor(total)) : undefined;
	}

	async execute(
		_toolCallId: string,
		params: SearchParams,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<GrepToolDetails>,
		toolContext?: AgentToolContext,
	): Promise<AgentToolResult<GrepToolDetails>> {
		const earlier = earlierCalls(toolContext, signal, OBSERVED_BY.read);
		if (earlier) await earlier;
		const { pattern, path: rawPath, case: caseSensitive, gitignore, skip } = params;

		return untilAborted(signal, async () => {
			// Preserve the pattern verbatim — leading/trailing whitespace is
			// meaningful in regexes (indentation anchors, trailing-space matches).
			if (!pattern.trim()) {
				throw new ToolError("Pattern must not be empty");
			}
			const normalizedPattern = pattern;

			const normalizedSkip =
				skip === undefined || skip === null ? 0 : Number.isFinite(skip) ? Math.floor(skip) : Number.NaN;
			if (normalizedSkip < 0 || !Number.isFinite(normalizedSkip)) {
				throw new ToolError("Skip must be a non-negative number");
			}
			const scopedPaths = toPathList(rawPath);
			const effectivePaths = scopedPaths.length > 0 ? scopedPaths : ["."];
			const resolveContext = sessionResolveContext(this.session, { signal });
			// Internal URLs resolve inside the native search, bounded by the tier this call was approved at.
			const urlFilesystem = new InternalUrlFilesystem({
				context: resolveContext,
				tier: resolveToolTier(this, params),
			});
			const expandedEntries = await expandDelimitedPathEntries(effectivePaths, this.session.cwd, {
				exclusionParts: true,
				mixedLocalPaths: urlFilesystem,
			});
			// `!glob` entries exclude; the rest are what to search (all of cwd when only exclusions were given).
			// A file or folder whose name really starts with `!` is still searched.
			const exclusions: string[] = [];
			const searchEntries: string[] = [];
			for (const entry of expandedEntries) {
				if (isExclusionEntry(entry, this.session.cwd)) exclusions.push(entry.slice(1));
				else searchEntries.push(entry);
			}
			const rawEntries = searchEntries.length > 0 ? searchEntries : ["."];
			const pathSpecs = await parsePathSpecs(rawEntries, this.session.cwd);
			const filesystem = urlFilesystem.shellFilesystem();
			const {
				resolvedPaths,
				displayMap,
				displaySet,
				unreadable: archiveUnreadable,
				cleanup: cleanupArchiveScratch,
			} = await resolveArchiveSearchPaths(pathSpecs, this.session.cwd);
			// Notebook projections the full-width fetch reads again; removed when the search ends.
			let notebookScratch: string | undefined;
			try {
				const rangesByAbsPath = new Map<string, LineRange[]>();

				if (archiveUnreadable.length > 0 && resolvedPaths.length === archiveUnreadable.length) {
					// All inputs were archive selectors we couldn't materialize; surface the
					// reason instead of a downstream "path not found" from the scope resolver.
					throw new ToolError(
						`Cannot search archive member(s): ${archiveUnreadable.join(", ")}. ` +
							`Read the member with \`read <archive>:<member>\` and inspect the returned text, ` +
							`or pass a UTF-8 text member.`,
					);
				}
				const normalizedContextBefore =
					this.#contextBeforeOverride ?? cfgGrepContextBefore.get(this.session.settings);
				const normalizedContextAfter = this.#contextAfterOverride ?? cfgGrepContextAfter.get(this.session.settings);
				// The most text one result shows: the 50 KB cap, or the spill threshold when a lower one
				// applies (`spillLargeResultToArtifact` reads it from the same context), so the spill never
				// cuts a result whose rows grep has already recorded as seen.
				const resultBytes = toolContext?.sessionManager
					? Math.min(DEFAULT_MAX_BYTES, Math.floor(resolveArtifactSpillThreshold(toolContext.settings)))
					: DEFAULT_MAX_BYTES;
				// Bytes of each reported match line kept before it is cut. No line can be longer than the
				// room the result leaves for one, so 0 (no cut) and any larger value cut there: such a
				// line comes back windowed around its match and named as cut, not dropped whole by the
				// byte cap below. The bound also keeps the value inside native grep's 32-bit field.
				const lineRoom = Math.max(cfgGrepMaxColumns.default, resultBytes - GREP_LINE_RESERVE);
				const configuredMaxColumns = Math.max(0, Math.floor(cfgGrepMaxColumns.get(this.session.settings)));
				const maxColumns = configuredMaxColumns > 0 ? Math.min(configuredMaxColumns, lineRoom) : lineRoom;
				// Native grep fetches every line at most the default width, as it does with the setting
				// unset: context lines stay that short, so a long neighbour cannot push its match out, and
				// the fetch costs what it did. Match rows the fetch cut are fetched again at `maxColumns`
				// below, only as many as one result has room for.
				const fetchColumns = Math.min(maxColumns, cfgGrepMaxColumns.default);
				const ignoreCase = !(caseSensitive ?? true);
				const useGitignore = gitignore ?? true;
				const patternHasNewline = normalizedPattern.includes("\n") || normalizedPattern.includes("\\n");
				const effectiveMultiline = patternHasNewline;

				const scope = await resolveToolSearchScope({
					rawPaths: resolvedPaths,
					cwd: this.session.cwd,
					internalUrlAction: "search",
					filesystem: urlFilesystem,
					resolveExternalUrl: rawPath => materializeSearchUrl(this.session, rawPath, signal),
					surfaceExactFilePaths: true,
					fanOutFileTargets: true,
					multipathStatHint: " (`path` list entries must each exist relative to cwd)",
					missingPathHint: paths => snapcompactRecoveryHint(this.session, paths),
				});
				const { searchPath, isDirectory, multiTargets, exactFilePaths, missingPaths, globFilter } = scope;
				// Build the per-file line-range filter after URL materialization has run:
				// archive entries are keyed by scratch path, external URL entries by read-cache
				// content path, internal URLs by their URL, and ordinary files by their resolved path.
				const router = InternalUrlRouter.instance();
				for (let idx = 0; idx < pathSpecs.length; idx++) {
					const spec = pathSpecs[idx];
					if (!spec.ranges) continue;
					const resolved = resolvedPaths[idx];
					if (!resolved) continue;
					const urlFile = scope.urlFiles.get(spec.clean);
					if (urlFile) {
						mergeRangesInto(rangesByAbsPath, urlFile, spec.ranges);
						continue;
					}
					if (resolved === spec.clean && !displayMap.has(resolved)) {
						// Non-archive entry; ensure the cleaned path resolves to a regular file.
						const absKey = router.canHandle(resolved)
							? resolved
							: path.resolve(await resolveReadPath(resolved, this.session.cwd));
						const stats = await urlFilesystem.stat(absKey).catch(() => null);
						if (!stats) {
							const hint = router.canHandle(resolved) ? "" : snapcompactRecoveryHint(this.session, [resolved]);
							throw new ToolError(`Path not found for line-range selector: ${spec.original}${hint}`);
						}
						if (stats.type !== "file") {
							throw new ToolError(`Line-range selector requires a single file: ${spec.original} is a directory`);
						}
						mergeRangesInto(rangesByAbsPath, absKey, spec.ranges);
					} else {
						mergeRangesInto(rangesByAbsPath, path.resolve(resolved), spec.ranges);
					}
				}
				// When the only input was an archive selector, surface that selector instead
				// of the temp scratch path the resolver substituted in.
				const scopePath =
					(resolvedPaths.length === 1 ? searchResultName(displayMap, searchPath) : undefined) ?? scope.scopePath;
				for (const [file, name] of scope.pageNames) {
					displayMap.set(file, name);
					displaySet.add(name);
				}
				if (missingPaths.length > 0 && missingPaths.length === resolvedPaths.length) {
					const archiveHint =
						archiveUnreadable.length > 0
							? ` (archive members were not searchable: ${archiveUnreadable.join(", ")})`
							: "";
					const hint = snapcompactRecoveryHint(this.session, missingPaths);
					throw new ToolError(
						`Path not found: ${missingPaths.join(", ")}; list each target in the semicolon-delimited \`path\`${archiveHint}${hint}`,
					);
				}
				const baseDisplayMode = resolveFileDisplayMode(this.session);

				const effectiveOutputMode = GrepOutputMode.Content;
				const isMultiScope = isDirectory || Boolean(exactFilePaths) || Boolean(multiTargets);
				const perFileMatchCap = isMultiScope ? MULTI_FILE_PER_FILE_MATCHES : SINGLE_FILE_MATCHES;
				// Range filtering happens in JS after the native fetch, so out-of-range
				// matches consume fetch budget. Widen the per-file budget just enough
				// that filtering can still yield `perFileMatchCap` in-range hits, and
				// scale the global safety ceiling by the same amplification so ranged
				// searches keep the baseline file coverage while staying finite.
				const hasLineRangeFilters = pathSpecs.some(spec => spec.ranges);
				const nativeMaxCountPerFile = hasLineRangeFilters
					? Math.max(perFileMatchCap + 1, lineRangeFetchCap(pathSpecs, perFileMatchCap + 1))
					: perFileMatchCap + 1;
				const nativeMaxCount = hasLineRangeFilters
					? Math.ceil(INTERNAL_TOTAL_CAP / (perFileMatchCap + 1)) * nativeMaxCountPerFile
					: INTERNAL_TOTAL_CAP;

				// Run grep
				let result: GrepResult = {
					matches: [],
					totalMatches: 0,
					filesWithMatches: 0,
					filesSearched: 0,
					limitReached: false,
				};
				let skippedOversizedCount = 0;
				let binaryMatches: string[] = [];
				// Native sets `limitReached` for the per-file cap too; only the total cap
				// stops the walk before every file has been surfaced.
				let totalCapReached = false;
				// A tagged file not written since this moment (less the racy window, for file systems with
				// coarse timestamps) holds the text this search read.
				const searchStartNs = BigInt(Date.now() - RACY_STAMP_WINDOW_MS) * 1_000_000n;
				// Only a glob spelled without a directory prefix matches at any depth.
				// The parsed base alone cannot distinguish `*.ts` from `./*.ts`.
				try {
					if (exactFilePaths || multiTargets) {
						const matches: GrepMatch[] = [];
						const seenMatchKeys = new Set<string>();
						let limitReached = false;
						let totalMatches = 0;
						let filesSearched = 0;
						let literalFallback: string | undefined;
						const targets = exactFilePaths
							? exactFilePaths.map(filePath => ({
									basePath: filePath,
									glob: undefined as string | undefined,
									bareGlob: false,
								}))
							: (multiTargets ?? []);
						for (const target of targets) {
							const targetResult = await grep(
								{
									pattern: normalizedPattern,
									path: target.basePath,
									glob: target.glob,
									recursive: target.bareGlob === true,
									ignoreCase,
									multiline: effectiveMultiline,
									hidden: true,
									gitignore: useGitignore,
									// Skills are often linked into place, file by file or whole trees; read follows those links too.
									followLinks: target.basePath.startsWith("skill://"),
									maxCount: nativeMaxCount,
									contextBefore: normalizedContextBefore,
									contextAfter: normalizedContextAfter,
									maxColumns: fetchColumns,
									mode: effectiveOutputMode,
									maxCountPerFile: nativeMaxCountPerFile,
									exclude: exclusionsForRoot(exclusions, this.session.cwd, target.basePath),
									signal,
									timeoutMs: SEARCH_GREP_TIMEOUT_MS,
									filesystem,
								},
								undefined,
							);
							literalFallback ??= targetResult.literalFallback;
							skippedOversizedCount += targetResult.skippedOversized ?? 0;
							for (const binaryPath of targetResult.binaryMatches ?? []) {
								const absolute = resolveSearchResultPath(target.basePath, binaryPath);
								binaryMatches.push(relativeSearchResultPath(searchPath, absolute));
							}
							limitReached = limitReached || Boolean(targetResult.limitReached);
							totalCapReached ||= targetResult.matches.length >= nativeMaxCount;
							totalMatches += targetResult.totalMatches;
							filesSearched += targetResult.filesSearched;
							for (const match of targetResult.matches) {
								const absolute = resolveSearchResultPath(target.basePath, match.path);
								// Overlapping targets (a directory plus a file nested
								// inside it) surface the same physical line twice;
								// keep the first occurrence.
								const matchKey = `${absolute}\0${match.lineNumber}`;
								if (seenMatchKeys.has(matchKey)) {
									totalMatches = Math.max(0, totalMatches - 1);
									continue;
								}
								seenMatchKeys.add(matchKey);
								matches.push({ ...match, path: relativeSearchResultPath(searchPath, absolute) });
							}
						}
						result = {
							matches,
							totalMatches: exactFilePaths ? matches.length : totalMatches,
							filesWithMatches: new Set(matches.map(match => match.path)).size,
							filesSearched: exactFilePaths ? exactFilePaths.length : filesSearched,
							limitReached,
							literalFallback,
						};
					} else {
						result = await grep(
							{
								pattern: normalizedPattern,
								path: searchPath,
								glob: globFilter,
								recursive: scope.bareGlob,
								ignoreCase,
								multiline: effectiveMultiline,
								hidden: true,
								gitignore: useGitignore,
								followLinks: searchPath.startsWith("skill://"),
								maxCount: nativeMaxCount,
								contextBefore: normalizedContextBefore,
								contextAfter: normalizedContextAfter,
								maxColumns: fetchColumns,
								mode: effectiveOutputMode,
								maxCountPerFile: nativeMaxCountPerFile,
								exclude: exclusionsForRoot(exclusions, this.session.cwd, searchPath),
								signal,
								timeoutMs: SEARCH_GREP_TIMEOUT_MS,
								filesystem,
							},
							undefined,
						);
						skippedOversizedCount = result.skippedOversized ?? 0;
						binaryMatches = result.binaryMatches ?? [];
						totalCapReached = result.matches.length >= nativeMaxCount;
					}
				} catch (err) {
					if (err instanceof Error && /^regex(?: parse)? error/i.test(err.message)) {
						throw new ToolError(err.message.replace(/^regex(?: parse)? error:?\s*/i, "Invalid regex: "));
					}
					const timeout = searchTimeoutError(err);
					if (timeout) throw timeout;
					throw err;
				}
				// read and edit work on a notebook's cell projection, not its JSON: search
				// that projection too, so line numbers, ranges and anchors agree with them.
				// A notebook that cannot be projected keeps its JSON matches, unanchored.
				const projectedNotebooks = new Map<string, { tag: string | null; path: string; projection: string }>();
				const notebookPaths = new Set(
					result.matches.map(match => match.path).filter(matchPath => matchPath.toLowerCase().endsWith(".ipynb")),
				);
				if (notebookPaths.size > 0) {
					notebookScratch = await mkdtemp(path.join(tmpdir(), "omp-grep-ipynb-"));
					const projectedMatches = new Map<string, GrepMatch[]>();
					for (const notebookPath of notebookPaths) {
						const absolute = resolveSearchResultPath(searchPath, notebookPath);
						if (!path.isAbsolute(absolute)) continue;
						let text: string;
						try {
							text = normalizeToLF(notebookToEditableText(await Bun.file(absolute).text(), notebookPath));
						} catch {
							continue;
						}
						const scratchPath = path.join(notebookScratch, `${projectedMatches.size}.txt`);
						await writeFile(scratchPath, text);
						const projected = await grep(
							{
								pattern: normalizedPattern,
								path: scratchPath,
								ignoreCase,
								multiline: effectiveMultiline,
								hidden: true,
								gitignore: false,
								contextBefore: normalizedContextBefore,
								contextAfter: normalizedContextAfter,
								maxColumns: fetchColumns,
								mode: effectiveOutputMode,
								maxCountPerFile: nativeMaxCountPerFile,
								signal,
								timeoutMs: SEARCH_GREP_TIMEOUT_MS,
							},
							undefined,
						);
						projectedMatches.set(
							notebookPath,
							projected.matches.map(match => ({ ...match, path: notebookPath })),
						);
						const tag = baseDisplayMode.hashLines
							? getEditStore(this.session).recordSnapshot(absolute, text)
							: null;
						projectedNotebooks.set(notebookPath, { tag, path: absolute, projection: scratchPath });
					}
					if (projectedMatches.size > 0) {
						const matches: GrepMatch[] = [];
						for (const match of result.matches) {
							const projected = projectedMatches.get(match.path);
							if (!projected) {
								matches.push(match);
								continue;
							}
<<<<<<< HEAD
							const scratchPath = path.join(scratch, `${projectedMatches.size}.txt`);
							await writeFile(scratchPath, text);
							const projected = await grep(
								{
									pattern: normalizedPattern,
									path: scratchPath,
									ignoreCase,
									multiline: effectiveMultiline,
									hidden: true,
									gitignore: false,
									contextBefore: normalizedContextBefore,
									contextAfter: normalizedContextAfter,
									maxColumns: DEFAULT_MAX_COLUMN,
									mode: effectiveOutputMode,
									maxCountPerFile: nativeMaxCountPerFile,
									signal,
									timeoutMs: SEARCH_GREP_TIMEOUT_MS,
								},
								undefined,
							);
							projectedMatches.set(
								notebookPath,
								projected.matches.map(match => ({ ...match, path: notebookPath })),
							);
							const tag = baseDisplayMode.hashLines
								? recordUnseenSnapshot(getEditStore(this.session), absolute, text)
								: null;
							projectedNotebooks.set(notebookPath, { tag, path: absolute });
||||||| 571236a1085b
							const scratchPath = path.join(scratch, `${projectedMatches.size}.txt`);
							await writeFile(scratchPath, text);
							const projected = await grep(
								{
									pattern: normalizedPattern,
									path: scratchPath,
									ignoreCase,
									multiline: effectiveMultiline,
									hidden: true,
									gitignore: false,
									contextBefore: normalizedContextBefore,
									contextAfter: normalizedContextAfter,
									maxColumns: DEFAULT_MAX_COLUMN,
									mode: effectiveOutputMode,
									maxCountPerFile: nativeMaxCountPerFile,
									signal,
									timeoutMs: SEARCH_GREP_TIMEOUT_MS,
								},
								undefined,
							);
							projectedMatches.set(
								notebookPath,
								projected.matches.map(match => ({ ...match, path: notebookPath })),
							);
							const tag = baseDisplayMode.hashLines
								? getEditStore(this.session).recordSnapshot(absolute, text)
								: null;
							projectedNotebooks.set(notebookPath, { tag, path: absolute });
=======
							matches.push(...projected);
							projectedMatches.set(match.path, []);
>>>>>>> 899836acd5f0
						}
						result = {
							...result,
							matches,
							totalMatches: matches.length,
							filesWithMatches: new Set(matches.map(match => match.path)).size,
						};
					}
				}
				// Each match's place among its file's native matches, and whether the first fetch cut it,
				// taken before the line-range filter drops any: the full-width fetch below starts at a cut
				// row (`offset`) and reads on only across matches that are cheap to read again. A projected
				// notebook's native file is its projection.
				const nativeOrdinals = new Map<string, number>();
				const firstFetchCuts = new Map<string, boolean[]>();
				if (maxColumns > fetchColumns) {
					for (const match of result.matches) {
						const nativePath =
							projectedNotebooks.get(match.path)?.projection ?? resolveSearchResultPath(searchPath, match.path);
						let cuts = firstFetchCuts.get(nativePath);
						if (!cuts) firstFetchCuts.set(nativePath, (cuts = []));
						nativeOrdinals.set(`${nativePath}\0${match.lineNumber}`, cuts.length);
						cuts.push(Boolean(match.truncated));
					}
				}
				// A cross-line match is kept by its first line alone, so it carries its file's
				// ranges to the renderer, which hides the continuation rows they exclude.
				const rangesByMatch = new Map<GrepMatch, LineRange[]>();
				if (rangesByAbsPath.size > 0) {
					const filteredMatches: GrepMatch[] = [];
					for (const match of result.matches) {
						const abs = resolveSearchResultPath(searchPath, match.path);
						// Native absolute matches can retain forward slashes on Windows; range keys use path.resolve.
						const ranges = rangesByAbsPath.get(path.isAbsolute(match.path) ? path.resolve(abs) : abs);
						if (!ranges) {
							// Path has no line-range constraint (e.g. a peer entry without `:N-M`).
							filteredMatches.push(match);
							continue;
						}
						if (!isLineInRanges(match.lineNumber, ranges)) continue;
						// Drop context lines that fall outside the allowed ranges; they would
						// otherwise leak content the caller explicitly excluded.
						const trimBefore = match.contextBefore?.filter(c => isLineInRanges(c.lineNumber, ranges));
						const trimAfter = match.contextAfter?.filter(c => isLineInRanges(c.lineNumber, ranges));
						const kept: GrepMatch = {
							...match,
							contextBefore: trimBefore && trimBefore.length > 0 ? trimBefore : undefined,
							contextAfter: trimAfter && trimAfter.length > 0 ? trimAfter : undefined,
						};
						filteredMatches.push(kept);
						rangesByMatch.set(kept, ranges);
					}
					result = {
						...result,
						matches: filteredMatches,
						totalMatches: filteredMatches.length,
						filesWithMatches: new Set(filteredMatches.map(match => match.path)).size,
					};
				}
<<<<<<< HEAD
				if (displayMap.size > 0) {
||||||| 571236a1085b
				if (archiveDisplayMap.size > 0) {
=======
				// Each match's native file, as above, taken before archive members get their display paths,
				// for fetching its row again at full width.
				const nativePaths = new Map<GrepMatch, string>();
				if (maxColumns > fetchColumns) {
					for (const match of result.matches) {
						nativePaths.set(
							match,
							projectedNotebooks.get(match.path)?.projection ?? resolveSearchResultPath(searchPath, match.path),
						);
					}
				}
				if (archiveDisplayMap.size > 0) {
>>>>>>> 899836acd5f0
					for (const match of result.matches) {
						const display = searchResultName(displayMap, searchPath, match.path);
						if (display) match.path = display;
					}
				}

				const formatPath = (filePath: string): string =>
					displaySet.has(filePath)
						? filePath
						: formatResultPath(filePath, isDirectory, searchPath, this.session.cwd);

				// Single-file scopes can't paginate — there is one file by definition.
				const canPaginate = isMultiScope;
				// A caller with a total match cap is not paginating: the cap bounds the
				// output, and the only consumer that sets one (`pi_grep`) has no `skip`
				// field to follow a "use skip=N" suggestion with. Windowing it to the
				// first 20 files would silently return fewer matches than it asked for
				// while reporting the cap as unreached.
				//
				// The window is cap+1 files, not cap: with one match per file, a cap
				// of N over exactly N files is complete, while over N+1 files it is
				// clipped — and only reading that extra file distinguishes the two.
				// The cap below then does the trimming and records that it bit, so
				// `match_limit_reached` reaches the frame set.
				const fileWindow = this.#totalMatchLimit !== undefined ? this.#totalMatchLimit + 1 : DEFAULT_FILE_LIMIT;
				const windowStart = canPaginate ? normalizedSkip : 0;
				const windowEnd = canPaginate ? normalizedSkip + fileWindow : Number.POSITIVE_INFINITY;
				// Group matches by file in encounter order. Every file is counted so
				// per-file overflow is detected BEFORE truncation (the renderer surfaces
				// that a hot file was trimmed for diversity), but match lists are only
				// kept — already capped — for files inside the page window.
				const fileGroups = new Map<string, { count: number; list?: GrepMatch[] }>();
				const windowLists: GrepMatch[][] = [];
				let perFileLimitReached = false;
				// Files in the page window whose matches past the cap were dropped.
				const cappedFiles: string[] = [];
				for (const match of result.matches) {
					const group = fileGroups.get(match.path);
					if (!group) {
						const order = fileGroups.size;
						const list = order >= windowStart && order < windowEnd ? [match] : undefined;
						if (list) windowLists.push(list);
						fileGroups.set(match.path, { count: 1, list });
						continue;
					}
					group.count++;
					if (group.count > perFileMatchCap) {
						perFileLimitReached = true;
						if (group.count === perFileMatchCap + 1 && group.list) cappedFiles.push(match.path);
						continue;
					}
					group.list?.push(match);
				}
				const totalFiles = fileGroups.size;
				// When native grep stopped at its total cap, files past the cap were
				// never surfaced — the file total is only a lower bound.
				const totalFilesLabel = totalCapReached ? `${totalFiles}+` : `${totalFiles}`;
				const skipFiles = canPaginate ? Math.min(normalizedSkip, totalFiles) : 0;
				const fileLimitReached = canPaginate && totalFiles > skipFiles + fileWindow;
				const selectedMatches: GrepMatch[] = [];
				let totalMatchLimitReached = false;
				// Round-robin interleaves files for diversity, so the cap is applied
				// after selection rather than as a per-list bound: trimming
				// mid-rotation would silently favour whichever files sort first.
				// Selection stops one past the cap — enough to know the cap bit.
				const cap = this.#totalMatchLimit;
				const selectLimit = cap === undefined ? Number.POSITIVE_INFINITY : cap + 1;
				let anyAdded = windowLists.length > 0;
				for (let round = 0; anyAdded && selectedMatches.length < selectLimit; round++) {
					anyAdded = false;
					for (const list of windowLists) {
						if (round >= list.length) continue;
						selectedMatches.push(list[round]);
						anyAdded = true;
						if (selectedMatches.length >= selectLimit) break;
					}
				}
				if (cap !== undefined && selectedMatches.length > cap) {
					selectedMatches.length = cap;
					totalMatchLimitReached = true;
				}
				const nextSkip = skipFiles + windowLists.length;
				const limitMessage = fileLimitReached
					? `Showing files ${skipFiles + 1}-${nextSkip} of ${totalFilesLabel}. Use skip=${nextSkip} for the next page, or narrow paths/pattern.`
					: "";
				const { record: recordFile, list: fileList } = createFileRecorder();
				const fileMatchCounts = new Map<string, number>();
				const limitMb = Math.floor(NATIVE_GREP_MAX_FILE_BYTES / (1024 * 1024));
				// Native streams an explicitly named file whole, except in multiline
				// mode, which holds the file in memory and so reads only its first
				// NATIVE_GREP_MAX_FILE_BYTES; without this note the caller might miss
				// that matches beyond the window (or "no matches") reflect partial
				// coverage, not the whole file.
				const oversizedNote = await (async (): Promise<string | undefined> => {
					if (!effectiveMultiline) return undefined;
					const explicitFileTargets: string[] = [];
					if (exactFilePaths) {
						explicitFileTargets.push(...exactFilePaths);
					} else if (!isDirectory && !multiTargets) {
						explicitFileTargets.push(searchPath);
					}
					if (explicitFileTargets.length === 0) return undefined;
					const oversized: string[] = [];
					await Promise.all(
						explicitFileTargets.map(async target => {
							try {
								const st = await urlFilesystem.stat(target);
								if (st.type === "file" && st.size > NATIVE_GREP_MAX_FILE_BYTES) {
									oversized.push(
										searchResultName(displayMap, target) ?? formatPathRelativeToCwd(target, this.session.cwd),
									);
								}
							} catch {
								// Stat failures here are surfaced by other code paths.
							}
						}),
					);
					if (oversized.length === 0) return undefined;
					return `Multiline search read only the first ${limitMb}MB of large files (matches past the ${limitMb}MB window are not shown; search without a newline in the pattern, or use \`read\`, for the rest): ${oversized.join(", ")}`;
				})();
				// Directory/multi-target scopes: native counts files it could not map
				// even a prefix of (rare mmap failures), but cannot name them.
				const oversizedScanNote =
					!oversizedNote && skippedOversizedCount > 0
						? `Skipped ${skippedOversizedCount} unreadable large file(s); target them directly with \`read\``
						: undefined;
				// Binary files are skipped unless named; native lists only those whose content matches.
				const binaryMatchPaths = binaryMatches.map(filePath =>
					formatResultPath(filePath, true, searchPath, this.session.cwd),
				);
				const binaryMatchNote =
					binaryMatchPaths.length > 0
						? `Binary files also match (name one as \`path\` to search it as text): ${formatCappedFiles(binaryMatchPaths)}`
						: undefined;
				const archiveNote =
					archiveUnreadable.length > 0
						? `Skipped archive entries (search supports text members only): ${archiveUnreadable.join(", ")}`
						: undefined;
				// Suppress entries we already explained via archiveNote — they would otherwise
				// double up (the unreadable selector also failed the scope's existence check).
				const archiveUnreadablePaths = new Set(archiveUnreadable.map(s => s.replace(/ \(.*\)$/, "")));
				const missingPathsForNote = missingPaths.filter(p => !archiveUnreadablePaths.has(p));
				const missingPathsNote =
					missingPathsForNote.length > 0 ? `Skipped missing paths: ${missingPathsForNote.join(", ")}` : undefined;
				const literalFallbackNote = result.literalFallback
					? `[Invalid regex (${sanitizeText(result.literalFallback)}); searched as literal text]`
					: undefined;
				const warningNote =
					[literalFallbackNote, missingPathsNote, archiveNote, oversizedNote, oversizedScanNote, binaryMatchNote]
						.filter((s): s is string => Boolean(s))
						.join("\n") || undefined;
				if (selectedMatches.length === 0) {
					const details: GrepToolDetails = {
						scopePath,
						searchPath,
						cwd: this.session.cwd,
						matchCount: 0,
						fileCount: 0,
						files: [],
						truncated: false,
						binaryMatches: binaryMatchPaths.length > 0 ? binaryMatchPaths : undefined,
						missingPaths: missingPaths.length > 0 ? missingPaths : undefined,
					};
					const skipPastEnd = canPaginate && normalizedSkip > 0 && totalFiles > 0 && skipFiles >= totalFiles;
					const noMatchText = skipPastEnd
						? `No more results (${totalFilesLabel} files total; skip=${normalizedSkip} is past the end)`
						: oversizedNote
							? `No matches in searched content (multiline search limited large files to their first ${limitMb}MB)`
							: binaryMatchNote
								? "No matches in text files"
								: "No matches found";
					// A directory search that respected .gitignore and found nothing says
					// whether ignored files would have matched, so "no matches" is not
					// mistaken for absence (generated docs, plans, vendored sources).
					let ignoredNote: string | undefined;
					if (useGitignore && isDirectory && !multiTargets && !exactFilePaths && !skipPastEnd) {
						const ignored = await grep(
							{
								pattern: normalizedPattern,
								path: searchPath,
								glob: globFilter,
								recursive: scope.bareGlob,
								ignoreCase,
								multiline: effectiveMultiline,
								hidden: true,
								gitignore: false,
								followLinks: searchPath.startsWith("skill://"),
								maxCount: 1,
								mode: GrepOutputMode.FilesWithMatches,
								exclude: exclusionsForRoot(exclusions, this.session.cwd, searchPath),
								signal,
								timeoutMs: GITIGNORE_PROBE_TIMEOUT_MS,
								filesystem,
							},
							undefined,
						).catch(error => {
							// Best effort: a probe that times out or fails leaves the plain no-match result.
							if (signal?.aborted) throw error;
							return undefined;
						});
						const example = ignored?.matches[0]?.path;
						if (example !== undefined) {
							ignoredNote = `Gitignored files match (e.g. ${formatPath(example)}); pass \`gitignore: false\` to search them.`;
						}
					}
					const text = [noMatchText, ignoredNote, warningNote].filter(Boolean).join("\n");
					// Zero matches is useless regardless of warnings: by the time
					// compaction runs, the follow-up call has already corrected course.
					return toolResult(details).text(text).useless().done();
				}
				const outputLines: string[] = [];
				let linesTruncated = false;
				// The rows the full-width fetch below replaced: a cut row among them was cut at `maxColumns`,
				// any other cut row at `fetchColumns`.
				const widened = new Set<GrepMatch>();
				const matchesByFile = new Map<string, GrepMatch[]>();
				for (const match of selectedMatches) {
					const relativePath = formatPath(match.path);
					recordFile(relativePath);
					if (!matchesByFile.has(relativePath)) {
						matchesByFile.set(relativePath, []);
					}
					matchesByFile.get(relativePath)!.push(match);
				}
				// Match rows the fetch cut at `fetchColumns` are fetched again at `maxColumns`, file by file
				// and row by row in the order the result shows them, until the rows fetched again fill the
				// result alone. Every row after that point falls past the byte cap below and keeps its
				// fetch-width cut; the column notice counts only the rows the cap keeps.
				if (maxColumns > fetchColumns) {
					// Files in the order the result shows them: the grouped layout walks the path tree,
					// which puts each directory's own files before its subdirectories.
					const shownOrder =
						isDirectory || isMultiScope
							? [
									...walkPathTree(
										buildPathTree(fileList.map(file => ({ path: file, isDir: false, key: file }))),
									),
								].flatMap(event => (event.kind === "file" ? [event.key] : []))
							: fileList;
					let widenedBytes = 0;
					const projections = new Set(Array.from(projectedNotebooks.values(), notebook => notebook.projection));
					widen: for (const relativePath of shownOrder) {
						const cut = (matchesByFile.get(relativePath) ?? []).filter(match => match.truncated);
						const nativePath = cut[0] && nativePaths.get(cut[0]);
						if (!nativePath) continue;
						const ordinals = cut.map(match => nativeOrdinals.get(`${nativePath}\0${match.lineNumber}`));
						const cuts = firstFetchCuts.get(nativePath);
						const known = cuts !== undefined && ordinals.every(ordinal => ordinal !== undefined);
						for (let start = 0; start < cut.length;) {
							// One fetch reads a run of cut rows: from the first, native `offset` skips the matches
							// before it without reading them out. Each cut row is longer than `fetchColumns`, so
							// the result can take at most `roomRows` more of them.
							const roomRows = Math.floor((resultBytes - widenedBytes) / fetchColumns) + 1;
							const end = known ? wideningRunEnd(ordinals as number[], cuts, start, roomRows) : cut.length;
							const offset = known ? ordinals[start]! : 0;
							const maxCount = known ? ordinals[end - 1]! - offset + 1 : nativeMaxCountPerFile;
							let wide: GrepResult;
							// A notebook's projection is a scratch file: read it as its first fetch did.
							const projection = projections.has(nativePath);
							try {
								wide = await grep(
									{
										pattern: normalizedPattern,
										path: nativePath,
										ignoreCase,
										multiline: effectiveMultiline,
										hidden: true,
										gitignore: useGitignore && !projection,
										followLinks: nativePath.startsWith("skill://"),
										offset,
										maxCount,
										contextBefore: 0,
										contextAfter: 0,
										maxColumns,
										mode: effectiveOutputMode,
										signal,
										timeoutMs: SEARCH_GREP_TIMEOUT_MS,
										filesystem: projection ? undefined : filesystem,
									},
									undefined,
								);
							} catch (err) {
								const timeout = searchTimeoutError(err);
								if (timeout) throw timeout;
								if (signal?.aborted || (err instanceof Error && err.message.startsWith("Aborted"))) throw err;
								// A file deleted or made unreadable since the first fetch keeps that fetch's cut rows.
								continue widen;
							}
							const wideByLine = new Map(wide.matches.map(match => [match.lineNumber, match]));
							for (const match of cut.slice(start, end)) {
								const full = wideByLine.get(match.lineNumber);
								// A row the second fetch no longer finds (the file changed) keeps its cut.
								if (!full) continue;
								match.line = full.line;
								widened.add(match);
								match.truncated = full.truncated;
								match.column = full.column;
								// The row now shows this second read: one of another file version leaves it with no
								// version (its context lines still came from the first read), so it is compared.
								if (full.stamp !== match.stamp) match.stamp = undefined;
								widenedBytes += Buffer.byteLength(full.line);
								if (widenedBytes > resultBytes) break widen;
							}
							start = end;
						}
					}
				}
				const displayLines: string[] = [];
<<<<<<< HEAD
				const hashContexts = new Map<string, { tag: string; path: string; cutLines?: Set<number> }>();
||||||| 571236a1085b
				const hashContexts = new Map<string, { tag: string; path: string }>();
=======
				const hashContexts = new Map<string, { tag: string; path: string; stamp: string | null }>();
>>>>>>> 899836acd5f0
				if (baseDisplayMode.hashLines) {
					// Notebook JSON lines never anchor an edit; projected notebooks got their tag above.
					const candidates = fileList.filter(
						relativePath => !displaySet.has(relativePath) && !relativePath.toLowerCase().endsWith(".ipynb"),
					);
					for (const [notebookPath, { tag, path: snapshotPath }] of projectedNotebooks) {
						if (tag) hashContexts.set(formatPath(notebookPath), { tag, path: snapshotPath, stamp: null });
					}
					// Immutable schemes get no host file; mutable URLs (`local://`) bind to their backing file.
					const snapshotPaths = await Promise.all(
						candidates.map(relativePath => resultSnapshotPath(relativePath, this.session.cwd, resolveContext)),
					);
					const editable: Array<{ relativePath: string; snapshotPath: string }> = [];
					for (let index = 0; index < candidates.length; index++) {
						const snapshotPath = snapshotPaths[index];
						if (snapshotPath === undefined) continue;
						editable.push({ relativePath: candidates[index], snapshotPath });
					}
					// Mint a whole-file content tag so any anchor validates while the
					// file is unchanged; over-cap / unreadable files get no tag (and
					// therefore plain, non-editable line output).
					const tags = await recordSnapshotTags(
						getEditStore(this.session),
						editable.map(entry => entry.snapshotPath),
					);
					for (let index = 0; index < editable.length; index++) {
						const tag = tags[index];
						if (tag) {
							hashContexts.set(editable[index].relativePath, {
								tag: tag.tag,
								path: editable[index].snapshotPath,
								stamp: tag.stamp,
							});
						}
					}
				}
<<<<<<< HEAD
||||||| 571236a1085b
				// Rows count as seen only once the byte cap below has kept them.
				const seenSections: Array<{
					relativePath: string;
					path: string;
					tag: string;
					rows: string[];
					cutLines: Set<number> | undefined;
				}> = [];
=======
				// Each tagged snapshot's lines, copied out of the store (byHashText copies the whole text) at
				// most once per snapshot, and only when a row has to be judged against them. A snapshot is a
				// path and a tag: two aliases of one file (a local:// URL and its backing path) can be
				// tagged on either side of a write.
				const snapshotLinesBySnapshot = new Map<string, string[] | null>();
				const snapshotLinesOf = (tag: { tag: string; path: string }): string[] | null => {
					const key = `${tag.path}\0${tag.tag}`;
					let lines = snapshotLinesBySnapshot.get(key);
					if (lines === undefined) {
						lines = getEditStore(this.session).byHashText(tag.path, tag.tag)?.split("\n") ?? null;
						snapshotLinesBySnapshot.set(key, lines);
					}
					return lines;
				};
				// Each file's rows, judged only once the byte cap below has decided which of them the
				// model gets: a row the cap leaves out was never shown, so it is not recorded as seen and
				// its cut does not raise the column notice.
				const renderedFiles: Array<{
					relativePath: string;
					hashContext: { tag: string; path: string; stamp: string | null } | undefined;
					rowLines: Array<number | undefined>;
					rowTexts: Array<string | undefined>;
					cutLines: Set<number> | undefined;
					cutMatchRows: Array<{ index: number; width: number }>;
				}> = [];
>>>>>>> 899836acd5f0
				const renderMatchesForFile = (relativePath: string): FileMatchSection => {
					const modelOut: string[] = [];
					const displayOut: string[] = [];
					// The source line number of each `modelOut` row, and the text native grep printed for it;
					// undefined for a `...` gap.
					const rowLines: Array<number | undefined> = [];
					const rowTexts: Array<string | undefined> = [];
					let cutLines: Set<number> | undefined;
					// The `modelOut` index of each match row native grep cut, and the width it was cut at.
					const cutMatchRows: Array<{ index: number; width: number }> = [];
					const fileMatches = matchesByFile.get(relativePath) ?? [];
					// A cross-line match arrives as one block; give each line it spans its own numbered row.
					const matchRows = fileMatches.map(match => match.line.split(/\r?\n/));
					const hashContext = hashContexts.get(relativePath);
					const useHashLines = hashContext !== undefined;
					// A context line native grep cut ends in `...`, but so can a whole one. Native grep trims a
					// line's trailing Unicode white space (Rust's `trim_end`) and cuts it only when what is left
					// is longer than `fetchColumns`, so a context line ending in `...` counts as whole only when
					// its line in the tagged snapshot, trimmed the same way, fits that width and is the printed
					// text. The trim is Rust's set, not JavaScript's: U+0085 goes, U+FEFF stays. Without a tag
					// nothing is recorded as seen, so nothing needs judging.
					const isWholeContextLine = (tag: { tag: string; path: string }, lineNumber: number, line: string) => {
						const source = snapshotLinesOf(tag)?.[lineNumber - 1];
						if (source === undefined) return false;
						const trimmed = trimEndWhiteSpace(source);
						// The snapshot drops a byte-order mark that native grep reads as part of line 1.
						const bom = lineNumber === 1 && line.startsWith("\uFEFF");
						if (Buffer.byteLength(trimmed) + (bom ? 3 : 0) > fetchColumns) return false;
						return trimmed === (bom ? line.slice(1) : line);
					};
					const lineNumberWidth = fileMatches.reduce((width, match, index) => {
						let nextWidth = Math.max(width, String(match.lineNumber + matchRows[index].length - 1).length);
						for (const ctx of match.contextBefore ?? []) {
							nextWidth = Math.max(nextWidth, String(ctx.lineNumber).length);
						}
						for (const ctx of match.contextAfter ?? []) {
							nextWidth = Math.max(nextWidth, String(ctx.lineNumber).length);
						}
						return nextWidth;
					}, 0);
					let lastEmittedLine: number | undefined;
					const gutterPad = " ".repeat(lineNumberWidth + 1);
					for (const [index, match] of fileMatches.entries()) {
						const pushLine = (lineNumber: number, line: string, isMatch: boolean, printed = line) => {
							line = sanitizeText(line);
							if (lastEmittedLine !== undefined && lineNumber > lastEmittedLine + 1) {
								modelOut.push("...");
								rowLines.push(undefined);
								rowTexts.push(undefined);
								displayOut.push(`${gutterPad}│...`);
							}
							modelOut.push(formatMatchLine(lineNumber, line, isMatch, { useHashLines }));
							rowLines.push(lineNumber);
							rowTexts.push(printed);
							if (
								!isMatch &&
								hashContext &&
								line.endsWith("...") &&
								!isWholeContextLine(hashContext, lineNumber, printed)
							) {
								(cutLines ??= new Set()).add(lineNumber);
							}
							displayOut.push(formatCodeFrameLine(isMatch ? "*" : " ", lineNumber, line, lineNumberWidth));
							lastEmittedLine = lineNumber;
						};
						if (match.contextBefore) {
							for (const ctx of match.contextBefore) {
								pushLine(ctx.lineNumber, ctx.line, false);
							}
						}
						const rows = matchRows[index];
						// A cut line shows a window around its first match; name where that match sits.
						const printedFirst = rows[0];
						if (match.column !== undefined) rows[0] = `${rows[0]} [col ${match.column}]`;
						if (match.truncated) {
							// The cut window is contiguous, so only the block's first and last rows may be partial.
							(cutLines ??= new Set()).add(match.lineNumber).add(match.lineNumber + rows.length - 1);
						}
						const ranges = rangesByMatch.get(match);
						for (let row = 0; row < rows.length; row++) {
							const lineNumber = match.lineNumber + row;
							// Like context lines, rows outside the selected ranges are neither shown nor recorded as seen.
							if (ranges && !isLineInRanges(lineNumber, ranges)) continue;
							pushLine(lineNumber, rows[row], row === 0, row === 0 ? printedFirst : rows[row]);
							if (row === 0 && match.truncated) {
								cutMatchRows.push({
									index: modelOut.length - 1,
									width: widened.has(match) ? maxColumns : fetchColumns,
								});
							}
						}
						if (match.contextAfter) {
							for (const ctx of match.contextAfter) {
								pushLine(ctx.lineNumber, ctx.line, false);
							}
						}
						fileMatchCounts.set(relativePath, (fileMatchCounts.get(relativePath) ?? 0) + 1);
					}
<<<<<<< HEAD
					if (hashContext) hashContext.cutLines = cutLines;
||||||| 571236a1085b
					if (hashContext?.tag) {
						seenSections.push({
							relativePath,
							path: hashContext.path,
							tag: hashContext.tag,
							rows: modelOut,
							cutLines,
						});
					}
=======
					renderedFiles.push({ relativePath, hashContext, rowLines, rowTexts, cutLines, cutMatchRows });
>>>>>>> 899836acd5f0
					return { model: modelOut, display: displayOut, tag: hashContext?.tag };
				};
				const matchOutput = formatFileMatches(fileList, isDirectory || isMultiScope, renderMatchesForFile);
				outputLines.push(...matchOutput.model);
				displayLines.push(...matchOutput.display);
				const trailer = (shownCapped: readonly string[]): string => {
					const capNotice =
						shownCapped.length === 0
							? ""
							: isMultiScope
								? `More than ${perFileMatchCap} matches in ${formatCappedFiles(shownCapped)}; grep keeps the first ${perFileMatchCap} per file when searching several. Search one file alone for up to ${SINGLE_FILE_MATCHES}.`
								: `More than ${perFileMatchCap} matches; grep keeps the first ${perFileMatchCap} in a file. Add a line range (\`path:N-M\`) or narrow the pattern for the rest.`;
					return [limitMessage, warningNote, capNotice]
						.filter(Boolean)
						.map(note => `\n\n${note}`)
						.join("");
				};
				// The page, warning and cap notices sit past the byte cap so a long result
				// cannot cut them off. A multi-file notice names only files the kept text
				// shows with a full cap's worth of matches: a smaller total limit (`pi_grep`)
				// can leave a capped file short, and the byte cap can drop its section. A
				// single file's notice names no file, so it stays when the byte cap cuts it.
				const rawOutput = outputLines.join("\n");
				// The byte cap keeps whole physical lines, and a row can hold several (a file name holding a
				// line feed puts one in its header row), so each row's end is counted in physical lines:
				// `rowEnds[i]` is the number of physical lines up to and including row `i`.
				const rowEnds: number[] = [];
				let physicalLines = 0;
				for (const row of outputLines) {
					physicalLines += countNewlines(row) + 1;
					rowEnds.push(physicalLines);
				}
				const cappedCandidates = cappedFiles
					.map(formatPath)
					.filter(relativePath => fileMatchCounts.get(relativePath) === perFileMatchCap);
				let suffix = trailer(cappedCandidates);
				let truncation: TruncationResult;
				for (;;) {
					const reserved = Buffer.byteLength(suffix);
					truncation = truncateHead(rawOutput, {
						maxLines: Number.MAX_SAFE_INTEGER,
						maxBytes: Math.max(0, resultBytes - reserved),
					});
					const keptPhysical = truncation.truncated ? (truncation.outputLines ?? 0) : physicalLines;
					const shownCapped = isMultiScope
						? cappedCandidates.filter(relativePath => {
								const end = matchOutput.modelEnds.get(relativePath);
								return end !== undefined && (rowEnds[end - 1] ?? Number.POSITIVE_INFINITY) <= keptPhysical;
							})
						: cappedCandidates;
					suffix = trailer(shownCapped);
					// Fewer files named can still mean longer names; re-cut until the notice fits its room.
					if (Buffer.byteLength(suffix) <= reserved) break;
				}
<<<<<<< HEAD
||||||| 571236a1085b
				// The byte cap keeps whole lines from the top: record only the rows of each file it kept.
				const editStore = getEditStore(this.session);
				for (const section of seenSections) {
					const end = matchOutput.modelEnds.get(section.relativePath);
					if (end === undefined) continue;
					const firstRow = end - section.rows.length;
					// Dropped with its header: this output never showed the tag.
					if (keptLines < firstRow) continue;
					const keptRows = section.rows.slice(0, keptLines - firstRow);
					if (keptRows.length === 0) {
						// Only the header survived: it shows the tag, so record provenance that anchors no line.
						editStore.recordSeenLines(section.path, section.tag, [NO_FULL_LINE]);
					} else {
						recordFullySeenRows(editStore, section.path, section.tag, keptRows.join("\n"), section.cutLines);
					}
				}
=======
				const keptPhysical = truncation.truncated ? (truncation.outputLines ?? 0) : physicalLines;
				// Native grep prints a line trimmed of trailing Unicode white space (Rust's `trim_end`), with a
				// byte-order mark on line 1 that the snapshot drops.
				const rowMatchesSnapshot = (tag: { tag: string; path: string }, lineNumber: number, printed: string) => {
					const source = snapshotLinesOf(tag)?.[lineNumber - 1];
					if (source === undefined) return false;
					const printedLine = lineNumber === 1 ? printed.replace(/^\uFEFF/, "") : printed;
					return trimEndWhiteSpace(source) === trimEndWhiteSpace(printedLine);
				};
				// The narrowest width a cut row the model sees was cut at, for the column notice.
				let shownCutWidth: number | undefined;
				for (const { relativePath, hashContext, rowLines, rowTexts, cutLines, cutMatchRows } of renderedFiles) {
					const end = matchOutput.modelEnds.get(relativePath);
					if (end === undefined) continue;
					// A file's rows end its section; the cap keeps whole lines from the top.
					const first = end - rowLines.length;
					let shownRows = 0;
					while (
						shownRows < rowLines.length &&
						(rowEnds[first + shownRows] ?? Number.POSITIVE_INFINITY) <= keptPhysical
					) {
						shownRows++;
					}
					// The column notice names a cut the model sees: a cut match row whose first line was kept.
					for (const { index, width } of cutMatchRows) {
						if ((rowEnds[first + index - 1] ?? 0) < keptPhysical) {
							linesTruncated = true;
							shownCutWidth = Math.min(shownCutWidth ?? width, width);
						}
					}
					if (!hashContext) continue;
					// Dropped with its header: this output never showed the tag.
					if ((rowEnds[first - 1] ?? 0) > keptPhysical) continue;
					// Seen lines come from each row's own line number, never from its text: `7: value` in a
					// line does not make it line 7.
					const seenLines: number[] = [];
					let anyUnseen = false;
					// grep printed each row from its search, but minted the tag from a later read of the path:
					// rows are trusted on the file's version alone only when the two reads saw one version.
					const checkRows = !sameVersionSince(
						(matchesByFile.get(relativePath) ?? []).map(match => match.stamp),
						hashContext.stamp,
						searchStartNs,
					);
					for (let index = 0; index < rowLines.length; index++) {
						const lineNumber = rowLines[index];
						if (lineNumber === undefined) continue;
						if (
							index < shownRows &&
							!cutLines?.has(lineNumber) &&
							(!checkRows || rowMatchesSnapshot(hashContext, lineNumber, rowTexts[index] ?? ""))
						) {
							seenLines.push(lineNumber);
						} else {
							anyUnseen = true;
						}
					}
					if (anyUnseen) seenLines.push(NO_FULL_LINE);
					getEditStore(this.session).recordSeenLines(hashContext.path, hashContext.tag, seenLines);
				}
>>>>>>> 899836acd5f0
				const output = truncation.content + suffix;
				const displayText = displayLines.join("\n");
				let displayTargets: Record<string, string> | undefined;
				for (const [file, name] of scope.pageNames) (displayTargets ??= {})[name] = file;
				// Only grouped headers start with `#`; code-frame rows start with their gutter.
				for (const line of displayLines) {
					if (line.charCodeAt(0) !== 35 /* # */) continue;
					const header = URL_HEADER_RE.exec(line);
					if (!header) continue;
					const target = header[1]!.trimEnd().replace(HEADER_SUFFIX_RE, "");
					const resolved = router.locateSync(target);
					if (resolved) (displayTargets ??= {})[target] = resolved;
				}
				const truncated = Boolean(
					fileLimitReached ||
					perFileLimitReached ||
					totalMatchLimitReached ||
					result.limitReached ||
					truncation.truncated ||
					linesTruncated,
				);
				const details: GrepToolDetails = {
					scopePath,
					searchPath,
					cwd: this.session.cwd,
					matchCount: selectedMatches.length,
					fileCount: fileList.length,
					files: fileList,
					fileMatches: fileList.map(path => ({
						path,
						count: fileMatchCounts.get(path) ?? 0,
					})),
					truncated,
					binaryMatches: binaryMatchPaths.length > 0 ? binaryMatchPaths : undefined,
					fileLimitReached: fileLimitReached ? fileWindow : undefined,
					perFileLimitReached: totalMatchLimitReached
						? this.#totalMatchLimit
						: perFileLimitReached
							? perFileMatchCap
							: undefined,
					displayContent: displayText,
					displayTargets,
					missingPaths: missingPaths.length > 0 ? missingPaths : undefined,
				};
				if (truncation.truncated) details.truncation = truncation;
				if (linesTruncated) details.linesTruncated = true;
				const resultBuilder = toolResult(details)
					.text(output)
					.limits({ columnMax: shownCutWidth, columnUnit: "bytes" });
				if (truncation.truncated) {
					// No `:N` continuation: grep cannot read on from a line of its own output, and `skip`
					// pages by file, not past a cut inside one.
					resultBuilder.truncation(truncation, { direction: "head", nextOffset: null });
				}
				const capped = resultBuilder.done();
				const rows = groupedOutputRows(matchOutput, hashContexts, keptLines);
				creditOutputRows(this, capped, getEditStore(this.session), rows);
				return capped;
			} finally {
				await cleanupArchiveScratch();
				if (notebookScratch) await rm(notebookScratch, { recursive: true, force: true });
			}
		});
	}
}
