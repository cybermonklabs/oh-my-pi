#!/usr/bin/env bun

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $, Glob } from "bun";

const CHANGELOG_GLOB = "packages/*/CHANGELOG.md";
const ORDERED_SECTION_TITLES = ["Breaking Changes", "Added", "Changed", "Fixed", "Removed"] as const;
const CHANGELOG_BASELINE_REF = "refs/clog";
const CHANGELOG_BASELINE_NAME = "clog";
/** Per-file size ceiling; larger changelogs get their oldest releases collapsed into an archive link. */
export const MAX_CHANGELOG_BYTES = 256 * 1024;
const ARCHIVE_REPO = process.env.OMP_REPO ?? process.env.GITHUB_REPOSITORY ?? "can1357/oh-my-pi";
const ARCHIVE_LINK_PATTERN = /^Older entries are archived in \[[^\]]+@[0-9a-f]{7,40}\]\(https:\/\/[^)]+\)\.$/;

export interface NumberedLine {
	text: string;
	lineNumber: number;
}

export interface Subsection {
	title: string;
	lines: NumberedLine[];
}

export interface ReleaseSection {
	heading: string;
	title: string;
	leadingLines: NumberedLine[];
	subsections: Subsection[];
}

export interface ChangelogDocument {
	prefixLines: NumberedLine[];
	sections: ReleaseSection[];
}

export interface ParsedItem {
	startLine: number;
	endLine: number;
	lines: string[];
}

interface FixCounters {
	promotedItems: number;
	mergedDuplicateHeadings: number;
	removedEmptyHeadings: number;
	droppedReleasedDuplicates: number;
}

export interface FixChangelogContentResult extends FixCounters {
	content: string;
}

interface AddedItemCandidate {
	lineNumber: number;
	text: string;
	hunk: number;
	pairedWithRemoval: boolean;
}

interface RemovedItemOccurrence {
	text: string;
	hunk: number;
	pairedWithAddition: boolean;
}

export interface ChangedChangelogSummary extends FixCounters {
	path: string;
	collapsedReleases: number;
}

export interface RunChangelogFixerOptions {
	repoRoot?: string;
	since?: string;
	write?: boolean;
	recover?: boolean;
	/**
	 * Read each changelog as committed at HEAD, never the file on disk, as `--check` (the gate) does
	 * first. Such a run never writes. The default reads the files on disk, which write mode rewrites.
	 */
	committed?: boolean;
	/**
	 * With the default read from disk: read a changelog HEAD holds that is missing on disk from HEAD's
	 * blob, as `--check` does when a changelog on disk differs from HEAD. Such a run never writes.
	 */
	missingFromHead?: boolean;
	/** Size ceiling override in bytes; defaults to {@link MAX_CHANGELOG_BYTES}. */
	maxBytes?: number;
}

/** A changelog whose late notes a run could not read, and why. */
export interface UnreadChangelog {
	path: string;
	reason: string;
}

export interface RunChangelogFixerResult {
	/** The late-note baseline ({@link resolveSince}); undefined when there is none. */
	since: string | undefined;
	/** Why the baseline is the one it is, or why there is none. */
	baselineReason: string;
	/** Each changelog the run read. */
	paths: string[];
	/**
	 * Each changelog whose late notes the run could not read, in the order of {@link paths}. None
	 * under `recover`, which reads no late notes.
	 */
	unreadChangelogs: UnreadChangelog[];
	/**
	 * Under `committed`: each changelog whose file on disk differs from what HEAD holds, is gone from
	 * disk, or is on disk only.
	 */
	differOnDisk: string[];
	/** Under `missingFromHead`: each changelog read from HEAD's blob, as it is missing on disk. */
	readFromHead: string[];
	changedFiles: ChangedChangelogSummary[];
}

interface CliOptions {
	mode: "write" | "dry-run" | "check";
	repoRoot?: string;
	since?: string;
	recover: boolean;
	pin: boolean;
	help: boolean;
}

interface HistoricalReleaseRecovery {
	itemKeys: Set<string>;
	sectionsByTitle: Map<string, ReleaseSection>;
}

/**
 * A heading coding-agent's `/changelog` reads as a release: a line that starts with `## ` and holds
 * `## <major>.<minor>.<patch>`, bracketed or bare (`## [1.2.3] - date`, `## 1.2.3`), the test
 * `parseChangelogContent` and `parseStartupChangelogFile` in
 * packages/coding-agent/src/utils/changelog.ts make. Keep the two in step: a release the
 * application shows must be a release here, or its notes are folded into the section above it.
 */
function isReleaseHeading(line: string): boolean {
	return line.startsWith("## ") && /##\s+\[?\d+\.\d+\.\d+/.test(line);
}

/**
 * A heading that starts a section: every line that starts with `## `, as in `/changelog`, which
 * ends the release it is reading at any such line. A section is `[Unreleased]`, a release (see
 * {@link isReleaseHeading}), or another section such as `## [Upgrade notes]` or `## Upgrade notes`,
 * which is no release: its notes are never promoted, never count as released and never count
 * toward the releases a collapse keeps.
 */
function isSectionHeading(line: string): boolean {
	return line.startsWith("## ");
}

function isSubsectionHeading(line: string): boolean {
	return /^###\s+\S/.test(line);
}

function parseReleaseTitle(heading: string): string {
	const match = heading.match(/^## \[([^\]]+)\]/);
	return match?.[1] ?? heading.replace(/^##\s+/, "").trim();
}

/** The version a release heading starts with, and its pre-release or build suffix if any. */
const RELEASE_VERSION = /^##\s+\[?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)/;

/**
 * The identity of a release heading: its version, whatever follows it. `## [1.5.0] - 2026-01-01`,
 * `## 1.5.0` and `## 1.5.0 - 2026-01-01` are all release 1.5.0, so a date added to or changed on a
 * heading leaves it the same release. A pre-release or build suffix (`1.5.0-rc.1`) is part of it.
 */
function releaseIdentity(releaseHeading: string): string {
	return releaseHeading.match(RELEASE_VERSION)?.[1] ?? releaseHeading;
}

function parseSubsectionTitle(heading: string): string {
	return heading.replace(/^###\s+/, "").trim();
}

function isListItemLine(line: string): boolean {
	return line.trimStart().startsWith("- ");
}

function normalizeItemText(text: string): string {
	return text.trim();
}

function splitContentLines(content: string): string[] {
	const normalized = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
	if (normalized.endsWith("\n")) {
		return normalized.slice(0, -1).split("\n");
	}
	return normalized.split("\n");
}

function createNumberedLine(text: string, lineNumber: number): NumberedLine {
	return { text, lineNumber };
}

export function parseChangelog(content: string): ChangelogDocument {
	const lines = splitContentLines(content);
	const numberedLines = lines.map((text, index) => createNumberedLine(text, index + 1));
	const prefixLines: NumberedLine[] = [];
	const sections: ReleaseSection[] = [];
	let index = 0;

	while (index < numberedLines.length && !isSectionHeading(numberedLines[index]?.text ?? "")) {
		const line = numberedLines[index];
		if (line) prefixLines.push(line);
		index++;
	}

	while (index < numberedLines.length) {
		const headingLine = numberedLines[index];
		if (!headingLine) break;
		index++;

		const bodyLines: NumberedLine[] = [];
		while (index < numberedLines.length && !isSectionHeading(numberedLines[index]?.text ?? "")) {
			const line = numberedLines[index];
			if (line) bodyLines.push(line);
			index++;
		}

		sections.push(parseReleaseSection(headingLine.text, bodyLines));
	}

	return { prefixLines, sections };
}

function parseReleaseSection(heading: string, bodyLines: readonly NumberedLine[]): ReleaseSection {
	const leadingLines: NumberedLine[] = [];
	const subsections: Subsection[] = [];
	let index = 0;

	while (index < bodyLines.length && !isSubsectionHeading(bodyLines[index]?.text ?? "")) {
		const line = bodyLines[index];
		if (line) leadingLines.push(line);
		index++;
	}

	while (index < bodyLines.length) {
		const headingLine = bodyLines[index];
		if (!headingLine) break;
		index++;

		const lines: NumberedLine[] = [];
		while (index < bodyLines.length && !isSubsectionHeading(bodyLines[index]?.text ?? "")) {
			const line = bodyLines[index];
			if (line) lines.push(line);
			index++;
		}

		subsections.push({ title: parseSubsectionTitle(headingLine.text), lines });
	}

	return {
		heading,
		title: parseReleaseTitle(heading),
		leadingLines,
		subsections,
	};
}

function trimBlankLines(lines: readonly string[]): string[] {
	let start = 0;
	let end = lines.length;
	while (start < end && lines[start]?.trim() === "") start++;
	while (end > start && lines[end - 1]?.trim() === "") end--;
	return lines.slice(start, end);
}

function numberedText(lines: readonly NumberedLine[]): string[] {
	return lines.map(line => line.text);
}

function syntheticLines(lines: readonly string[]): NumberedLine[] {
	return lines.map(text => ({ text, lineNumber: 0 }));
}

function appendSubsectionLines(target: Subsection, sourceLines: readonly string[]): void {
	const trimmedSource = trimBlankLines(sourceLines);
	if (trimmedSource.length === 0) return;

	const existing = trimBlankLines(numberedText(target.lines));
	if (existing.length === 0) {
		target.lines = syntheticLines(trimmedSource);
		return;
	}

	const lastExisting = existing[existing.length - 1] ?? "";
	const firstSource = trimmedSource[0] ?? "";
	const separator = isListItemLine(lastExisting) && isListItemLine(firstSource) ? [] : [""];
	target.lines = syntheticLines([...existing, ...separator, ...trimmedSource]);
}

export function parseItems(lines: readonly NumberedLine[]): ParsedItem[] {
	const items: ParsedItem[] = [];
	let index = 0;

	while (index < lines.length) {
		const line = lines[index];
		if (!line || !isListItemLine(line.text)) {
			index++;
			continue;
		}

		const start = index;
		index++;
		while (index < lines.length && !isListItemLine(lines[index]?.text ?? "")) {
			index++;
		}

		const itemLines = lines.slice(start, index);
		const firstLine = itemLines[0];
		const lastLine = itemLines[itemLines.length - 1];
		if (firstLine && lastLine) {
			items.push({
				startLine: firstLine.lineNumber,
				endLine: lastLine.lineNumber,
				lines: trimBlankLines(numberedText(itemLines)),
			});
		}
	}

	return items;
}

export function lineRangeSet(items: readonly ParsedItem[]): Set<number> {
	const lines = new Set<number>();
	for (const item of items) {
		for (let line = item.startLine; line <= item.endLine; line++) {
			lines.add(line);
		}
	}
	return lines;
}

function itemTextKey(itemLines: readonly string[]): string {
	return trimBlankLines(itemLines).join("\n");
}

function subsectionHasItem(subsection: Subsection, itemLines: readonly string[]): boolean {
	const wanted = itemTextKey(itemLines);
	if (!wanted) return true;
	for (const item of parseItems(subsection.lines)) {
		if (itemTextKey(item.lines) === wanted) return true;
	}
	return false;
}

function collectReleasedItemKeys(document: ChangelogDocument): Set<string> {
	const keys = new Set<string>();
	for (const section of document.sections) {
		if (!isReleaseHeading(section.heading)) continue;
		for (const subsection of section.subsections) {
			for (const item of parseItems(subsection.lines)) {
				const key = itemTextKey(item.lines);
				if (key) keys.add(key);
			}
		}
	}
	return keys;
}

/**
 * Drop items from [Unreleased] that already appear verbatim in a release
 * section — the residue of a release that copied [Unreleased] into the new
 * version section without clearing it. The released copy is authoritative, so
 * the Unreleased duplicate is removed. Only a release heading's section counts
 * as released: a note under `## Upgrade notes` is its own section, never
 * dropped here and never the reason for a drop. Runs before promotion (while
 * parse line numbers are still real) and only ever mutates the Unreleased section.
 */
function dropUnreleasedDuplicatesOfReleased(
	document: ChangelogDocument,
	historicalReleasedItemKeys: ReadonlySet<string> = new Set<string>(),
): number {
	const unreleased = document.sections.find(section => section.title === "Unreleased");
	if (!unreleased) return 0;
	const releasedKeys = collectReleasedItemKeys(document);
	for (const key of historicalReleasedItemKeys) releasedKeys.add(key);
	if (releasedKeys.size === 0) return 0;

	let dropped = 0;
	for (const subsection of unreleased.subsections) {
		const duplicates = parseItems(subsection.lines).filter(item => releasedKeys.has(itemTextKey(item.lines)));
		if (duplicates.length === 0) continue;
		const linesToRemove = lineRangeSet(duplicates);
		subsection.lines = subsection.lines.filter(line => !linesToRemove.has(line.lineNumber));
		dropped += duplicates.length;
	}
	return dropped;
}

function getOrCreateUnreleasedSection(document: ChangelogDocument): ReleaseSection {
	const existing = document.sections.find(section => section.title === "Unreleased");
	if (existing) return existing;

	const section: ReleaseSection = {
		heading: "## [Unreleased]",
		title: "Unreleased",
		leadingLines: [],
		subsections: [],
	};
	document.sections.unshift(section);
	return section;
}

function getOrCreateSubsection(section: ReleaseSection, title: string): Subsection {
	const existing = section.subsections.findLast(subsection => subsection.title === title);
	if (existing) return existing;

	const subsection: Subsection = { title, lines: [] };
	section.subsections.push(subsection);
	return subsection;
}

function titleOrder(title: string): number {
	const index = ORDERED_SECTION_TITLES.indexOf(title as (typeof ORDERED_SECTION_TITLES)[number]);
	return index === -1 ? ORDERED_SECTION_TITLES.length : index;
}

function compactAdjacentListSpacing(lines: readonly string[]): string[] {
	const trimmedLines = trimBlankLines(lines);
	if (trimmedLines.length === 0) return [];

	const parsedItems = parseItems(syntheticLines(trimmedLines));
	if (parsedItems.length === 0) return [...trimmedLines];

	const flattenedItems = parsedItems.flatMap(item => item.lines);
	const nonBlankOriginal = trimmedLines.filter(line => line.trim() !== "");
	const nonBlankFlattened = flattenedItems.filter(line => line.trim() !== "");
	if (
		nonBlankOriginal.length !== nonBlankFlattened.length ||
		!nonBlankOriginal.every((line, index) => line === nonBlankFlattened[index])
	) {
		return [...trimmedLines];
	}

	return flattenedItems;
}

function normalizeSection(section: ReleaseSection): FixCounters {
	const counters: FixCounters = {
		promotedItems: 0,
		mergedDuplicateHeadings: 0,
		removedEmptyHeadings: 0,
		droppedReleasedDuplicates: 0,
	};
	const subsectionByTitle = new Map<string, Subsection>();
	const normalizedSubsections: Subsection[] = [];

	for (const subsection of section.subsections) {
		const trimmedLines = compactAdjacentListSpacing(trimBlankLines(numberedText(subsection.lines)));

		if (trimmedLines.length === 0) {
			counters.removedEmptyHeadings++;
			continue;
		}

		const existing = subsectionByTitle.get(subsection.title);
		if (existing) {
			appendSubsectionLines(existing, trimmedLines);
			counters.mergedDuplicateHeadings++;
			continue;
		}

		const normalized: Subsection = {
			title: subsection.title,
			lines: syntheticLines(trimmedLines),
		};
		subsectionByTitle.set(subsection.title, normalized);
		normalizedSubsections.push(normalized);
	}

	if (section.title === "Unreleased") {
		normalizedSubsections.sort((a, b) => titleOrder(a.title) - titleOrder(b.title));
	}

	section.leadingLines = syntheticLines(trimBlankLines(numberedText(section.leadingLines)));
	section.subsections = normalizedSubsections;
	return counters;
}

function cloneReleaseSection(section: ReleaseSection): ReleaseSection {
	return {
		heading: section.heading,
		title: section.title,
		leadingLines: syntheticLines(trimBlankLines(numberedText(section.leadingLines))),
		subsections: section.subsections.map(subsection => ({
			title: subsection.title,
			lines: syntheticLines(trimBlankLines(numberedText(subsection.lines))),
		})),
	};
}

function sectionHasContent(section: ReleaseSection): boolean {
	if (trimBlankLines(numberedText(section.leadingLines)).length > 0) return true;
	return section.subsections.some(subsection => trimBlankLines(numberedText(subsection.lines)).length > 0);
}

function compareVersionTitlesDesc(left: string, right: string): number {
	const leftParts = left.split(".").map(part => Number.parseInt(part, 10));
	const rightParts = right.split(".").map(part => Number.parseInt(part, 10));
	const limit = Math.max(leftParts.length, rightParts.length);
	for (let index = 0; index < limit; index++) {
		const difference = (rightParts[index] ?? 0) - (leftParts[index] ?? 0);
		if (difference !== 0) return difference;
	}
	return 0;
}

function sortReleaseSections(document: ChangelogDocument): void {
	const unreleasedSections = document.sections.filter(section => section.title === "Unreleased");
	const releasedSections = document.sections
		.filter(section => section.title !== "Unreleased")
		.sort((left, right) => compareVersionTitlesDesc(left.title, right.title));
	document.sections = [...unreleasedSections, ...releasedSections];
}

/**
 * `content` with each release section taken from history (`historicalSectionsByTitle`, the
 * release sections of the tags {@link recoveryTags} names) and each release history holds that
 * `content` lacks added back. When `content` had an archive footer (`collapsed`), the releases
 * that sort below its oldest release are behind that footer, collapsed by an earlier run: they stay
 * there, and only a release that sorts above it, missing from the kept part, is added back.
 */
function rebuildReleasedSectionsFromHistory(
	content: string,
	historicalSectionsByTitle: ReadonlyMap<string, ReleaseSection>,
	collapsed = false,
): string {
	if (historicalSectionsByTitle.size === 0) return content;

	const document = parseChangelog(content);
	const unreleasedSections: ReleaseSection[] = [];
	const releasedSections: ReleaseSection[] = [];
	const seenTitles = new Set<string>();
	for (const section of document.sections) {
		if (section.title === "Unreleased") {
			unreleasedSections.push(section);
			continue;
		}
		if (seenTitles.has(section.title)) continue;
		seenTitles.add(section.title);

		const historical = historicalSectionsByTitle.get(section.title);
		if (historical) {
			releasedSections.push({
				heading: section.heading,
				title: section.title,
				leadingLines: syntheticLines(trimBlankLines(numberedText(historical.leadingLines))),
				subsections: historical.subsections.map(subsection => ({
					title: subsection.title,
					lines: syntheticLines(trimBlankLines(numberedText(subsection.lines))),
				})),
			});
			continue;
		}

		releasedSections.push(section);
	}

	const keptReleases = document.sections.filter(section => isReleaseHeading(section.heading));
	const oldestKept = keptReleases.reduce<ReleaseSection | undefined>(
		(oldest, section) =>
			oldest === undefined || compareVersionTitlesDesc(section.title, oldest.title) > 0 ? section : oldest,
		undefined,
	);
	for (const [title, section] of historicalSectionsByTitle) {
		if (seenTitles.has(title)) continue;
		if (collapsed && (oldestKept === undefined || compareVersionTitlesDesc(title, oldestKept.title) > 0)) continue;
		releasedSections.push(cloneReleaseSection(section));
	}

	document.sections = [...unreleasedSections, ...releasedSections];
	sortReleaseSections(document);
	return renderChangelog(document);
}

export function renderChangelog(document: ChangelogDocument): string {
	const output: string[] = [];
	const prefix = trimBlankLines(numberedText(document.prefixLines));
	if (prefix.length > 0) {
		output.push(...prefix, "");
	}

	for (const section of document.sections) {
		output.push(section.heading);
		const leading = trimBlankLines(numberedText(section.leadingLines));
		if (leading.length > 0) {
			output.push("", ...leading);
		}

		for (const subsection of section.subsections) {
			const lines = trimBlankLines(numberedText(subsection.lines));
			if (lines.length === 0) continue;
			output.push("", `### ${subsection.title}`, "", ...lines);
		}

		output.push("");
	}

	while (output.length > 0 && output[output.length - 1] === "") {
		output.pop();
	}
	return `${output.join("\n")}\n`;
}
/** Markdown line pointing at the last commit whose blob still contains the collapsed sections. */
function archiveLinkLine(changelogPath: string, commit: string): string {
	return `Older entries are archived in [${changelogPath}@${commit.slice(0, 12)}](https://github.com/${ARCHIVE_REPO}/blob/${commit}/${changelogPath}).`;
}

/**
 * Split a trailing archive-link footer (written by a previous collapse) from
 * `content` so the fixer never parses it as release-section body text. The
 * returned body keeps its trailing newline; `archiveLink` is the bare footer
 * line when present.
 */
export function splitArchiveFooter(content: string): { body: string; archiveLink: string | undefined } {
	const lines = splitContentLines(content);
	let end = lines.length;
	while (end > 0 && (lines[end - 1] ?? "").trim() === "") end--;
	const last = lines[end - 1];
	if (!last || !ARCHIVE_LINK_PATTERN.test(last)) return { body: content, archiveLink: undefined };
	let bodyEnd = end - 1;
	while (bodyEnd > 0 && (lines[bodyEnd - 1] ?? "").trim() === "") bodyEnd--;
	return { body: `${lines.slice(0, bodyEnd).join("\n")}\n`, archiveLink: last };
}

function appendArchiveFooter(body: string, archiveLink: string): string {
	return `${body}\n${archiveLink}\n`;
}

/**
 * Releases a collapse always keeps below `[Unreleased]`, by changelog path; any
 * other changelog keeps one. coding-agent's automatic and default `/changelog`
 * views show the newest `RECENT_CHANGELOG_ENTRY_LIMIT` (3) releases of the
 * packaged CHANGELOG.md (`src/utils/changelog.ts`), and two of its tests read
 * that live file: `test/slash-commands/changelog.test.ts` needs more releases
 * than that limit, and the `parseChangelog` test in `test/utils/changelog.test.ts`
 * needs a release before the newest. Four keeps both.
 */
const MIN_KEPT_RELEASES_BY_PATH: Partial<Record<string, number>> = { "packages/coding-agent/CHANGELOG.md": 4 };

/** The bytes of `text`, whose line breaks are LF, when it is written with `lineBreak` for each LF. */
function serializedBytes(text: string, lineBreak: "\n" | "\r\n"): number {
	return Buffer.byteLength(lineBreak === "\n" ? text : text.replaceAll("\n", lineBreak), "utf8");
}

/**
 * Collapse the oldest sections of a rendered changelog until the file
 * (including the `archiveLink` footer) fits in `maxBytes`. The first section
 * (`[Unreleased]`) and every section through the `minKeptReleases`-th release
 * heading after it are always kept, so the result may exceed `maxBytes` when
 * those alone are over budget. Only a release heading counts toward that floor:
 * a section such as `## [Upgrade notes]` is kept with its neighbours but is no
 * release, so the application still shows `minKeptReleases` releases. The size is
 * that of the file as written, with `lineBreak` for each line break. Returns
 * the body without the footer appended, with LF line breaks.
 */
export function collapseChangelogTail(
	content: string,
	archiveLink: string,
	maxBytes: number = MAX_CHANGELOG_BYTES,
	minKeptReleases = 1,
	lineBreak: "\n" | "\r\n" = "\n",
): { content: string; collapsedReleases: number } {
	const footerBytes = serializedBytes(`\n${archiveLink}\n`, lineBreak);
	if (serializedBytes(content, lineBreak) + footerBytes <= maxBytes) {
		return { content, collapsedReleases: 0 };
	}

	const lines = splitContentLines(content);
	const headingLines: number[] = [];
	for (let index = 0; index < lines.length; index++) {
		if (isSectionHeading(lines[index] ?? "")) headingLines.push(index);
	}
	let minKeptSections = 1;
	for (let kept = 0; kept < minKeptReleases && minKeptSections < headingLines.length; minKeptSections++) {
		if (isReleaseHeading(lines[headingLines[minKeptSections] ?? 0] ?? "")) kept++;
	}
	if (headingLines.length <= minKeptSections) return { content, collapsedReleases: 0 };

	// cumulativeBytes[i] = byte length of lines[0..i) as written, with a line break after each line.
	// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
	const cumulativeBytes = new Array<number>(lines.length + 1);
	cumulativeBytes[0] = 0;
	for (let index = 0; index < lines.length; index++) {
		cumulativeBytes[index + 1] =
			(cumulativeBytes[index] ?? 0) + serializedBytes(`${lines[index] ?? ""}\n`, lineBreak);
	}

	const bodyEndBeforeLine = (headingLine: number): number => {
		let end = headingLine;
		while (end > 0 && (lines[end - 1] ?? "").trim() === "") end--;
		return end;
	};

	const budget = maxBytes - footerBytes;
	let keptSections = minKeptSections;
	for (let candidate = headingLines.length - 1; candidate >= minKeptSections; candidate--) {
		if ((cumulativeBytes[bodyEndBeforeLine(headingLines[candidate] ?? 0)] ?? 0) <= budget) {
			keptSections = candidate;
			break;
		}
	}

	const bodyEnd = bodyEndBeforeLine(headingLines[keptSections] ?? 0);
	return {
		content: `${lines.slice(0, bodyEnd).join("\n")}\n`,
		collapsedReleases: headingLines.length - keptSections,
	};
}

/**
 * Normalize a changelog. An item added since the baseline (`promotableAddedItemStartLines`) is
 * promoted to [Unreleased] only when the section it sits under in this content is a release that
 * was already released at the baseline (its {@link releaseIdentity} in `releasedAtBaseline`; every
 * release when that set is not given). Where Git put the release heading in the diff does not
 * matter: the notes of a release cut since the baseline stay in it, and a section that is no release
 * keeps its notes.
 */
export function fixChangelogContent(
	content: string,
	promotableAddedItemStartLines: ReadonlySet<number>,
	historicalReleasedItemKeys: ReadonlySet<string> = new Set<string>(),
	releasedAtBaseline?: ReadonlySet<string>,
): FixChangelogContentResult {
	const document = parseChangelog(content);
	let unreleased = document.sections.find(section => section.title === "Unreleased");
	let promotedItems = 0;

	const droppedReleasedDuplicates = dropUnreleasedDuplicatesOfReleased(document, historicalReleasedItemKeys);

	for (const section of document.sections) {
		if (!isReleaseHeading(section.heading)) continue;
		if (releasedAtBaseline && !releasedAtBaseline.has(releaseIdentity(section.heading))) continue;

		for (const subsection of section.subsections) {
			const items = parseItems(subsection.lines).filter(item => promotableAddedItemStartLines.has(item.startLine));
			if (items.length === 0) continue;

			const linesToRemove = lineRangeSet(items);
			subsection.lines = subsection.lines.filter(line => !linesToRemove.has(line.lineNumber));

			unreleased ??= getOrCreateUnreleasedSection(document);
			const targetSubsection = getOrCreateSubsection(unreleased, subsection.title);
			for (const item of items) {
				if (!subsectionHasItem(targetSubsection, item.lines)) {
					appendSubsectionLines(targetSubsection, item.lines);
				}
				promotedItems++;
			}
		}
	}

	let mergedDuplicateHeadings = 0;
	let removedEmptyHeadings = 0;
	for (const section of document.sections) {
		const counters = normalizeSection(section);
		mergedDuplicateHeadings += counters.mergedDuplicateHeadings;
		removedEmptyHeadings += counters.removedEmptyHeadings;
	}

	sortReleaseSections(document);
	const renderedContent = renderChangelog(document);
	return {
		content: renderedContent,
		promotedItems,
		mergedDuplicateHeadings,
		removedEmptyHeadings,
		droppedReleasedDuplicates,
	};
}

/**
 * Whether an item that starts on a line of `itemStartLines` sits under a release heading of
 * `content`. Only such an item can {@link fixChangelogContent} promote, so only then does a run need
 * the releases the changelog held at the baseline.
 */
function hasItemUnderRelease(content: string, itemStartLines: ReadonlySet<number>): boolean {
	return parseChangelog(content).sections.some(
		section =>
			isReleaseHeading(section.heading) &&
			section.subsections.some(subsection =>
				parseItems(subsection.lines).some(item => itemStartLines.has(item.startLine)),
			),
	);
}

/** The escapes Git's C-style path quoting writes by name; any other byte it quotes is octal. */
const GIT_NAMED_ESCAPES = new Map<number, string>([
	[0x07, "a"],
	[0x08, "b"],
	[0x09, "t"],
	[0x0a, "n"],
	[0x0b, "v"],
	[0x0c, "f"],
	[0x0d, "r"],
	[0x22, '"'],
	[0x5c, "\\"],
]);

/**
 * `name` as Git prints it in a patch header with `core.quotePath` on: unchanged unless it holds a
 * control byte, `"`, `\`, DEL or a byte outside ASCII, else in double quotes with each such byte
 * escaped (`\t`, `\"`, `\\`, octal `\303\274` for `ü`).
 */
function gitQuotedPath(name: string): string {
	let quoted = "";
	let needsQuotes = false;
	for (const byte of Buffer.from(name, "utf8")) {
		const named = GIT_NAMED_ESCAPES.get(byte);
		if (named !== undefined) {
			quoted += `\\${named}`;
			needsQuotes = true;
		} else if (byte < 0x20 || byte >= 0x7f) {
			quoted += `\\${byte.toString(8).padStart(3, "0")}`;
			needsQuotes = true;
		} else {
			quoted += String.fromCharCode(byte);
		}
	}
	return needsQuotes ? `"${quoted}"` : name;
}

/**
 * The `diff --git` line that opens the changelog's own part of {@link changelogOwnDiff}'s patch:
 * the changelog at `oldPath` when `since` was cut, now at `newPath` (the same path unless Git sees
 * it as renamed), as Git prints them under the prefixes and quoting that diff pins.
 */
function changelogDiffHeader(oldPath: string, newPath: string): string {
	return `diff --git ${gitQuotedPath(`a/${oldPath}`)} ${gitQuotedPath(`b/${newPath}`)}`;
}

/**
 * The new-file line numbers of the list items one changelog's diff adds that are neither moves
 * (paired with the same item's removal) nor edits (paired with an unpaired removal in the same
 * hunk). `diffText` is that changelog's own diff ({@link changelogOwnDiff}): the changelog at
 * `oldPath` when `since` was cut, at `newPath` now. Only the part that opens with the changelog's
 * own `diff --git` line ({@link changelogDiffHeader}) counts, and every other part is skipped, also
 * one for a file below a directory at either path: the pathspecs keep such files out, and this
 * line is the second guard. A diff in which that line opens no part, or more than one (two renames
 * can print the same line), is refused with an error that names both paths, as the changelog's own
 * hunks are then not certain. Within its part, everything before the first hunk is skipped unread,
 * so the `---`/`+++` lines decide nothing. Whether such an item is promoted depends on the section
 * it sits under in the new file ({@link fixChangelogContent}), not on what else its hunk adds.
 * When `fileText` (the changelog as the run reads it) is given, each added or context line of the
 * part must be that line of `fileText`, or the diff is refused with an error that names the
 * changelog: a diff of other bytes than the formatter edits (a clean filter, a setting) would move
 * the wrong note by its line number.
 */
export function collectPromotableAddedItemLines(
	diffText: string,
	oldPath: string,
	newPath: string,
	fileText?: string,
): Set<number> {
	const candidates: AddedItemCandidate[] = [];
	const ownHeader = changelogDiffHeader(oldPath, newPath);
	const removals: RemovedItemOccurrence[] = [];
	// One splitter, the formatter's, for the file and the diff: a lone CR is a line break in both.
	const fileLines = fileText === undefined ? undefined : splitContentLines(fileText);
	let ownParts = 0;
	let inOwnFile = false;
	let newLine = 0;
	let hunk = -1;
	const expectFileLine = (text: string) => {
		if (fileLines === undefined || fileLines[newLine - 1] === text) return;
		throw new Error(
			`Line ${newLine} of the diff of the changelog at ${newPath} reads \`${text}\`, but that line of the file reads \`${fileLines[newLine - 1] ?? "nothing (the file is shorter)"}\`, so the diff is not of the text the formatter edits.`,
		);
	};
	for (const rawLine of splitContentLines(diffText)) {
		// A hunk line starts with its marker (`+`, `-`, ` `, `\`), so this is always a file header.
		if (rawLine.startsWith("diff --git ")) {
			const own = rawLine === ownHeader;
			if (own) ownParts++;
			if (ownParts > 1) {
				throw new Error(
					`Two parts of the diff of the changelog at ${oldPath} (at the tag) and ${newPath} (now) open with its line \`${ownHeader}\`, so its own hunks are not certain.`,
				);
			}
			inOwnFile = own;
			continue;
		}
		if (!inOwnFile) continue;

		const hunkMatch = rawLine.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
		if (hunkMatch) {
			newLine = Number(hunkMatch[2]);
			hunk++;
			continue;
		}

		if (hunk < 0 || rawLine.length === 0) continue;

		const marker = rawLine[0];
		const text = rawLine.slice(1);
		if (marker === "+") {
			expectFileLine(text);
			if (isListItemLine(text)) {
				candidates.push({ lineNumber: newLine, text, hunk, pairedWithRemoval: false });
			}
			newLine++;
			continue;
		}

		if (marker === "-") {
			if (isListItemLine(text)) {
				removals.push({ text, hunk, pairedWithAddition: false });
			}
			continue;
		}

		if (marker === " ") {
			expectFileLine(text);
			newLine++;
		}
	}
	if (ownParts === 0) {
		throw new Error(
			`No part of the diff of the changelog at ${oldPath} (at the tag) and ${newPath} (now) opens with its line \`${ownHeader}\`, so its own hunks are not certain.`,
		);
	}

	const removalsByItem = new Map<string, RemovedItemOccurrence[]>();
	for (const removal of removals) {
		const key = normalizeItemText(removal.text);
		const existing = removalsByItem.get(key);
		if (existing) {
			existing.push(removal);
		} else {
			removalsByItem.set(key, [removal]);
		}
	}

	for (const candidate of candidates) {
		const sameItemRemovals = removalsByItem.get(normalizeItemText(candidate.text));
		const matchingRemoval = sameItemRemovals?.find(removal => !removal.pairedWithAddition);
		if (matchingRemoval) {
			matchingRemoval.pairedWithAddition = true;
			candidate.pairedWithRemoval = true;
		}
	}

	const unpairedRemovalCountByHunk = new Map<number, number>();
	for (const removal of removals) {
		if (removal.pairedWithAddition) continue;
		unpairedRemovalCountByHunk.set(removal.hunk, (unpairedRemovalCountByHunk.get(removal.hunk) ?? 0) + 1);
	}

	const lines = new Set<number>();
	for (const candidate of candidates) {
		if (candidate.pairedWithRemoval) continue;
		const unpairedRemovalCount = unpairedRemovalCountByHunk.get(candidate.hunk) ?? 0;
		if (unpairedRemovalCount > 0) {
			unpairedRemovalCountByHunk.set(candidate.hunk, unpairedRemovalCount - 1);
			continue;
		}
		lines.add(candidate.lineNumber);
	}

	return lines;
}

/**
 * The `GIT_*` variables a git call keeps: those that say which repository, objects and working tree
 * to read (a hook, a linked worktree, a quarantined push). {@link gitEnvironment} drops every other.
 */
const GIT_REPOSITORY_VARIABLES = new Set([
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_COMMON_DIR",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_QUARANTINE_PATH",
	"GIT_CEILING_DIRECTORIES",
	"GIT_DISCOVERY_ACROSS_FILESYSTEM",
]);

/**
 * The environment of every git call: this process's without any `GIT_*` variable but
 * {@link GIT_REPOSITORY_VARIABLES}, plus `extra`. So no variable changes what git prints:
 * `GIT_DIFF_OPTS` (whose `--unified` wins over the command line's), `GIT_EXTERNAL_DIFF`,
 * `GIT_CONFIG_*` and `GIT_CONFIG_PARAMETERS` (config as `-c` gives it), the pathspec switches
 * (`GIT_LITERAL_PATHSPECS`, `GIT_NOGLOB_PATHSPECS`, `GIT_GLOB_PATHSPECS`, `GIT_ICASE_PATHSPECS`),
 * `GIT_ATTR_SOURCE`, `GIT_SHALLOW_FILE`, `GIT_REPLACE_REF_BASE`, `GIT_INDEX_FILE`, or one git adds
 * later.
 */
function gitEnvironment(extra: Readonly<Record<string, string>> = {}): Record<string, string> {
	const environment: Record<string, string> = {};
	for (const [name, value] of Object.entries(process.env)) {
		if (value === undefined) continue;
		if (name.toUpperCase().startsWith("GIT_") && !GIT_REPOSITORY_VARIABLES.has(name)) continue;
		environment[name] = value;
	}
	return { ...environment, ...extra };
}

/**
 * The options of every git call. Git reads each object as stored, never a replacement from
 * `refs/replace/` (`git replace`): a local replacement for the baseline tag's commit whose tree
 * holds a late note would make git see no change since the tag, whatever the caller's
 * `GIT_NO_REPLACE_OBJECTS` (dropped by {@link gitEnvironment}). The `core.useReplaceRefs=false`
 * beside `--no-replace-objects` is for a git older than 2.43, whose repository config could set
 * replacements back on. Also no fsmonitor, untracked cache or tag pruning.
 */
const GIT_GLOBAL_OPTIONS = [
	"--no-replace-objects",
	"-c",
	"core.useReplaceRefs=false",
	"-c",
	"core.fsmonitor=false",
	"-c",
	"core.untrackedCache=false",
	"-c",
	"fetch.pruneTags=false",
];

async function git(
	args: readonly string[],
	cwd: string,
	extraEnvironment: Readonly<Record<string, string>> = {},
): Promise<string> {
	const result = await $`git ${GIT_GLOBAL_OPTIONS} ${args}`.cwd(cwd).env(gitEnvironment(extraEnvironment)).quiet();
	return result.text();
}

/** {@link git}'s standard output as bytes, not decoded. */
async function gitBytes(args: readonly string[], cwd: string): Promise<Uint8Array> {
	return (await $`git ${GIT_GLOBAL_OPTIONS} ${args}`.cwd(cwd).env(gitEnvironment()).quiet()).stdout;
}

/** Strict UTF-8 that keeps a byte-order mark, so the text encodes back to the same bytes. */
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * A changelog's text from its bytes, only when they are UTF-8 text, which encodes back to the same
 * bytes; otherwise it throws, and the changelog is unread (UNKNOWN): never read, or rewritten, in
 * another encoding. A NUL byte is no text: a `working-tree-encoding` of UTF-16LE writes ASCII text
 * with a NUL in every other byte, which is valid UTF-8 but not the changelog's lines.
 */
function changelogText(bytes: Uint8Array): string {
	if (bytes.includes(0)) throw new Error("it holds a NUL byte, so it is not UTF-8 text");
	try {
		return UTF8.decode(bytes);
	} catch {
		throw new Error("it is not valid UTF-8");
	}
}

/** {@link git} with `input` (text as UTF-8, or bytes) on its standard input. */
async function gitWithInput(
	args: readonly string[],
	cwd: string,
	input: string | Uint8Array,
	extraEnvironment: Readonly<Record<string, string>> = {},
): Promise<string> {
	const bytes = typeof input === "string" ? Buffer.from(input, "utf8") : Buffer.from(input);
	const result = await $`git ${GIT_GLOBAL_OPTIONS} ${args} < ${bytes}`
		.cwd(cwd)
		.env(gitEnvironment(extraEnvironment))
		.quiet();
	return result.text();
}

/** The first line git printed on stderr for a failed call, else the error's message. */
function gitErrorLine(error: unknown): string {
	const stderr = (error as { stderr?: Buffer }).stderr?.toString().trim();
	const said = stderr || (error instanceof Error ? error.message : String(error));
	return said.split("\n")[0]?.trim() ?? "";
}

export async function resolveRepoRoot(repoRoot: string | undefined): Promise<string> {
	if (repoRoot) return path.resolve(repoRoot);
	return (await git(["rev-parse", "--show-toplevel"], process.cwd())).trim();
}

async function changelogBaselineCommit(repoRoot: string): Promise<string | undefined> {
	return (await gitMaybe(["rev-parse", "--verify", "--quiet", CHANGELOG_BASELINE_REF], repoRoot))?.trim() || undefined;
}

/** Whether commit `ancestor` is in the history of `descendant`; false when git cannot tell. */
async function isAncestor(repoRoot: string, ancestor: string, descendant: string): Promise<boolean> {
	return (await gitMaybe(["merge-base", "--is-ancestor", ancestor, descendant], repoRoot)) !== undefined;
}

/**
 * A tag as `for-each-ref` lists it: `name`, its refname after `refs/tags/`, to show and to sort by
 * ({@link compareTagNames}), and `ref`, its full refname, which every git lookup of it uses.
 */
interface ListedTag {
	name: string;
	ref: string;
}

/**
 * The tags `for-each-ref` lists under `pattern` with `filters`, oldest version first. A tag is read
 * as `refs/tags/<name>` exactly, never by its bare name, which git can resolve to another object (a
 * tag named `HEAD` to the checkout's HEAD), and its name is never trimmed (a name may end in
 * U+00A0). `unresolved` names each tag whose full refname, as read here, does not resolve to the
 * object `for-each-ref` listed for it (a name whose bytes are not UTF-8): no snapshot of it can be
 * read. One `cat-file --batch-check` resolves every refname.
 */
async function listTags(
	repoRoot: string,
	filters: readonly string[],
	pattern: string,
): Promise<{ tags: ListedTag[]; unresolved: string[] }> {
	const listed = await git(["for-each-ref", ...filters, "--format=%(objectname) %(refname)", pattern], repoRoot);
	const rows = listed
		.split("\n")
		.filter(line => line.length > 0)
		.map(line => ({ object: line.slice(0, line.indexOf(" ")), ref: line.slice(line.indexOf(" ") + 1) }));
	if (rows.length === 0) return { tags: [], unresolved: [] };
	const resolved = (
		await gitWithInput(
			["cat-file", "--batch-check=%(objectname)"],
			repoRoot,
			rows.map(row => `${row.ref}\n`).join(""),
		)
	).split("\n");
	const tags: ListedTag[] = [];
	const unresolved: string[] = [];
	for (const [index, row] of rows.entries()) {
		const name = row.ref.slice("refs/tags/".length);
		if (resolved[index] === row.object) tags.push({ name, ref: row.ref });
		else unresolved.push(name);
	}
	tags.sort((left, right) => compareTagNames(left.name, right.name));
	return { tags, unresolved };
}

/**
 * The newest `v*` tag in HEAD's history, by {@link compareTagNames}: of the tags `for-each-ref
 * --merged=HEAD` lists ({@link listTags}), so that a tag on another line of history is never the
 * baseline. Undefined when HEAD holds none, or when git cannot list them. `unresolved` names each
 * listed `v*` tag that cannot be read as `refs/tags/<name>`.
 */
async function newestMergedVersionTag(repoRoot: string): Promise<{ tag: ListedTag | undefined; unresolved: string[] }> {
	try {
		const { tags, unresolved } = await listTags(repoRoot, ["--merged=HEAD"], "refs/tags/v*");
		return { tag: tags.at(-1), unresolved };
	} catch {
		return { tag: undefined, unresolved: [] };
	}
}

/**
 * The late-note baseline of a run, and why it is that one: `since` to show, `rev` for git to read
 * (a tag's full refname); both undefined when there is none.
 */
interface ChangelogBaseline {
	since: string | undefined;
	rev: string | undefined;
	reason: string;
}

/**
 * The late-note baseline: the commit whose changelogs say which releases were out, so that a note
 * added since under one of them is late. `--since` when given (none when it names no commit).
 * Otherwise the `clog` ref (the last authoritative rewrite) when it is in HEAD's history and the
 * newest `v*` tag merged into HEAD ({@link newestMergedVersionTag}) does not hold it, a `--recover`
 * that landed after the last release; else that tag. So the pin expires when the next release tags
 * a commit that holds it, and a ref off HEAD's history (another clone's pin, a rewritten branch) is
 * never the baseline: its changelogs need not hold HEAD's releases, which would hide every late note.
 * With neither there is no baseline, and each changelog's late notes go unread.
 *
 * The baseline lives in a custom ref outside `refs/tags/`, not a tag: this repo runs background
 * `git maintenance` with `fetch.pruneTags=true`, which deletes any local tag not on the remote — a
 * lightweight `clog` tag would vanish. A non-tag ref is never touched by tag pruning and is never
 * one of the tags read here.
 */
async function resolveSince(repoRoot: string, since: string | undefined): Promise<ChangelogBaseline> {
	if (since) {
		return (await gitMaybe(["rev-parse", "--verify", "--quiet", `${since}^{commit}`], repoRoot)) === undefined
			? { since: undefined, rev: undefined, reason: `--since ${since} names no commit` }
			: { since, rev: since, reason: "given by --since" };
	}
	const { tag, unresolved } = await newestMergedVersionTag(repoRoot);
	const [refused] = unresolved;
	if (refused !== undefined) {
		// Which v* tag is the newest is not known when one of them cannot be read.
		return {
			since: undefined,
			rev: undefined,
			reason: `the v* tag ${refused} cannot be read as refs/tags/${refused}`,
		};
	}
	const baseline = await changelogBaselineCommit(repoRoot);
	const pin = baseline && `${CHANGELOG_BASELINE_REF} ${baseline.slice(0, 12)}`;
	if (baseline && (await isAncestor(repoRoot, baseline, "HEAD"))) {
		if (tag && (await isAncestor(repoRoot, baseline, tag.ref))) {
			return { since: tag.name, rev: tag.ref, reason: `the newest v* tag merged into HEAD, which holds ${pin}` };
		}
		return {
			since: CHANGELOG_BASELINE_REF,
			rev: CHANGELOG_BASELINE_REF,
			reason: tag
				? `${pin} is in HEAD's history and not in that of ${tag.name}, the newest v* tag merged into HEAD`
				: `${pin} is in HEAD's history and no v* tag is merged into HEAD`,
		};
	}
	const why = baseline ? `${pin} is not in HEAD's history` : `there is no ${CHANGELOG_BASELINE_REF}`;
	return tag
		? { since: tag.name, rev: tag.ref, reason: `the newest v* tag merged into HEAD; ${why}` }
		: { since: undefined, rev: undefined, reason: `${why} and no v* tag is merged into HEAD` };
}

/**
 * Negative when tag `left` sorts before `right`, with each run of digits compared as a number, so
 * `v1.9.0` comes before `v1.10.0` and `v1.0.0` before `v1.0.0-rc`. No git config changes this
 * order, as `versionsort.suffix` changes the order of `git tag --sort=v:refname`.
 */
function compareTagNames(left: string, right: string): number {
	const leftParts = left.match(/\d+|\D+/g) ?? [];
	const rightParts = right.match(/\d+|\D+/g) ?? [];
	for (let index = 0; index < Math.min(leftParts.length, rightParts.length); index++) {
		const leftPart = leftParts[index] ?? "";
		const rightPart = rightParts[index] ?? "";
		if (/^\d/.test(leftPart) && /^\d/.test(rightPart)) {
			const leftNumber = leftPart.replace(/^0+(?=\d)/, "");
			const rightNumber = rightPart.replace(/^0+(?=\d)/, "");
			if (leftNumber.length !== rightNumber.length) return leftNumber.length - rightNumber.length;
			if (leftNumber !== rightNumber) return leftNumber < rightNumber ? -1 : 1;
		} else if (leftPart !== rightPart) {
			return leftPart < rightPart ? -1 : 1;
		}
	}
	if (leftParts.length !== rightParts.length) return leftParts.length - rightParts.length;
	return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Tags whose released bullets `--recover` treats as authoritative, oldest version first
 * ({@link listTags}): only tags in HEAD's history (`--merged=HEAD`), so a release from another line
 * of history (another branch's tag, an `evidence/*` tag) never enters these changelogs. Bounded to
 * the commits at or after the `clog` baseline when HEAD's history holds it, as {@link resolveSince}
 * takes it, so a recovery never resurrects a bullet that was intentionally dropped before the last
 * authoritative rewrite. A `clog` ref off HEAD's history bounds nothing: no tag HEAD holds contains
 * it, so it would leave no tag to read and every changelog would read clean. Without a baseline in
 * HEAD's history it reads every tag HEAD holds. Listed by `for-each-ref` with a fixed format, which
 * no git config changes (`column.ui` can put `git tag`'s list in columns).
 */
async function recoveryTags(repoRoot: string): Promise<{ tags: ListedTag[]; unresolved: string[] }> {
	const pin = await changelogBaselineCommit(repoRoot);
	const baseline = pin && (await isAncestor(repoRoot, pin, "HEAD")) ? pin : undefined;
	return listTags(repoRoot, ["--merged=HEAD", ...(baseline ? [`--contains=${baseline}`] : [])], "refs/tags/");
}

async function pinChangelogBaseline(repoRoot: string): Promise<string> {
	const head = (await git(["rev-parse", "HEAD"], repoRoot)).trim();
	await git(["update-ref", CHANGELOG_BASELINE_REF, head], repoRoot);
	return head;
}

async function gitMaybe(args: readonly string[], cwd: string): Promise<string | undefined> {
	const result = await $`git ${GIT_GLOBAL_OPTIONS} ${args}`.cwd(cwd).env(gitEnvironment()).quiet().nothrow();
	if (result.exitCode !== 0) return undefined;
	return result.text();
}

/** A changelog blob in history whose bytes are not UTF-8 text: that changelog is unread, never rewritten. */
class HistoricalTextError extends Error {}

/**
 * The changelog at `changelogPath` in commit `rev` (shown as `label`, a tag's name), which holds that
 * path, read as the run reads the changelog itself ({@link changelogText}): only UTF-8 text with no
 * NUL byte. Bytes that are not that, or a blob git cannot read (an object missing from the store),
 * throw a {@link HistoricalTextError} that names `label`: a file the tree holds is never taken as
 * absent.
 */
async function historicalChangelogText(
	repoRoot: string,
	rev: string,
	changelogPath: string,
	label = rev,
): Promise<string> {
	let bytes: Uint8Array;
	try {
		bytes = await gitBytes(["cat-file", "blob", `${rev}:${changelogPath}`], repoRoot);
	} catch (error) {
		throw new HistoricalTextError(
			`its text at ${label} could not be read: git could not read it: ${gitErrorLine(error)}`,
		);
	}
	try {
		return changelogText(bytes);
	} catch (error) {
		throw new HistoricalTextError(`its text at ${label} could not be read: ${(error as Error).message}`);
	}
}

/**
 * Each `## ` section of `text`, by its heading line: the set of its other lines that are not blank,
 * each trimmed and with each run of whitespace as one space, so that what the formatter changes in a
 * section it keeps (a `###` heading's spacing, a dropped blank line, a merged heading) is no
 * difference.
 */
function sectionLineSets(text: string): Map<string, Set<string>> {
	const sections = new Map<string, Set<string>>();
	let lines: Set<string> | undefined;
	for (const line of splitContentLines(text)) {
		const key = line.trim().replace(/\s+/g, " ");
		if (isSectionHeading(line)) {
			lines = sections.get(key) ?? new Set<string>();
			sections.set(key, lines);
		} else if (lines && key !== "") {
			lines.add(key);
		}
	}
	return sections;
}

/**
 * The commit a collapse's footer links: the first of `candidates` (commits, or tags' full refnames)
 * whose copy of the changelog holds each line of each section of `removed`, the text the collapse
 * cuts, under the same heading, and ends with `priorFooter`, the footer the collapse replaces, when
 * there is one, so that the new footer still reaches every note the collapse cuts. Undefined when
 * none does (a release the run restored, an edit not committed yet).
 */
async function archiveHoldingTail(
	repoRoot: string,
	changelogPath: string,
	removed: string,
	priorFooter: string | undefined,
	candidates: readonly string[],
): Promise<string | undefined> {
	const needed = sectionLineSets(removed);
	for (const candidate of candidates) {
		let copy: { body: string; archiveLink: string | undefined };
		try {
			copy = splitArchiveFooter(await historicalChangelogText(repoRoot, candidate, changelogPath));
		} catch {
			continue;
		}
		const held = sectionLineSets(copy.body);
		const holdsTail = [...needed].every(([heading, lines]) => [...lines].every(line => held.get(heading)?.has(line)));
		if (!holdsTail || (priorFooter !== undefined && copy.archiveLink !== priorFooter)) continue;
		return (await git(["rev-parse", "--verify", `${candidate}^{commit}`], repoRoot)).trim();
	}
	return undefined;
}

/**
 * The releases `--recover` restores, from every tag's snapshot of each changelog, each tag read as
 * `refs/tags/<name>` ({@link listTags}), and those tags, oldest version first. A tag's tree says
 * which changelogs it holds; one it does not hold is skipped. A changelog whose snapshot at some tag
 * cannot be read as text (not UTF-8 text, or a blob git cannot read), or every changelog when git
 * cannot read a tag's tree or a tag cannot be read as `refs/tags/<name>`, is in `unread`, with a
 * reason that names the tag, and has no recovery: the run never rewrites it.
 */
async function collectHistoricalReleaseRecovery(
	repoRoot: string,
	paths: readonly string[],
	unread: Map<string, string>,
): Promise<{ recoveryByPath: Map<string, HistoricalReleaseRecovery>; tags: ListedTag[] }> {
	const { tags, unresolved } = await recoveryTags(repoRoot);
	const recoveryByPath = new Map<string, HistoricalReleaseRecovery>();
	const [refused] = unresolved;
	if (refused !== undefined) {
		for (const changelogPath of paths) {
			unread.set(changelogPath, `the tag ${refused} cannot be read as refs/tags/${refused}`);
		}
		return { recoveryByPath, tags: [] };
	}

	for (const tag of tags) {
		let held: Map<string, string>;
		try {
			held = await committedChangelogModes(repoRoot, tag.ref);
		} catch (error) {
			for (const changelogPath of paths) {
				if (unread.has(changelogPath)) continue;
				unread.set(changelogPath, `the tree of ${tag.name} could not be read: ${gitErrorLine(error)}`);
				recoveryByPath.delete(changelogPath);
			}
			continue;
		}
		for (const changelogPath of paths) {
			if (unread.has(changelogPath) || !held.has(changelogPath)) continue;
			let content: string;
			try {
				content = await historicalChangelogText(repoRoot, tag.ref, changelogPath, tag.name);
			} catch (error) {
				unread.set(changelogPath, (error as Error).message);
				recoveryByPath.delete(changelogPath);
				continue;
			}

			const document = parseChangelog(content);
			let recovery = recoveryByPath.get(changelogPath);
			for (const section of document.sections) {
				// Only a release is history: a section that is no release (`## Upgrade notes`) is
				// neither restored from a tag nor a reason to drop an [Unreleased] note.
				if (!isReleaseHeading(section.heading) || !sectionHasContent(section)) continue;
				if (!recovery) {
					recovery = { itemKeys: new Set<string>(), sectionsByTitle: new Map<string, ReleaseSection>() };
					recoveryByPath.set(changelogPath, recovery);
				}
				if (!recovery.sectionsByTitle.has(section.title)) {
					recovery.sectionsByTitle.set(section.title, cloneReleaseSection(section));
				}
				if (recovery.sectionsByTitle.get(section.title) !== undefined) {
					for (const subsection of section.subsections) {
						for (const item of parseItems(subsection.lines)) {
							recovery.itemKeys.add(itemTextKey(item.lines));
						}
					}
				}
			}
		}
	}

	return { recoveryByPath, tags };
}

export async function changelogPaths(repoRoot: string): Promise<string[]> {
	const glob = new Glob(CHANGELOG_GLOB);
	const paths: string[] = [];
	for await (const changelogPath of glob.scan(repoRoot)) {
		const relative = path.isAbsolute(changelogPath) ? path.relative(repoRoot, changelogPath) : changelogPath;
		// Repo-relative paths feed git pathspecs and GitHub archive URLs, so they
		// must use `/` even when the glob reports Windows separators.
		paths.push(relative.split(path.sep).join("/"));
	}
	paths.sort();
	return paths;
}

/**
 * Rename detection for the changelog diffs, set on the command line whatever `diff.renames` and
 * `diff.renameLimit` say: renames at Git's default 50% similarity, with Git's default limit of 1000.
 */
const RENAME_FLAGS = ["-M", "-l1000"];

/**
 * Each `git diff` option that decides the hunks {@link collectPromotableAddedItemLines} reads, set
 * on the command line so that no git config changes them: no context and no fused hunks
 * (`diff.context`, `diff.interHunkContext`); one algorithm and one slider rule (`diff.algorithm`,
 * `diff.indentHeuristic`, a diff driver's algorithm); the text of the file itself (a binary
 * attribute from `core.attributesFile`, `diff.<driver>.binary`, a textconv or external driver,
 * `diff.external`); no colour (`color.diff`, `color.ui`); and paths from the top (`diff.relative`).
 */
const CHANGELOG_HUNK_FLAGS = [
	"--unified=0",
	"--inter-hunk-context=0",
	"--diff-algorithm=myers",
	"--indent-heuristic",
	"--text",
	"--no-textconv",
	"--no-ext-diff",
	"--no-color",
	"--no-relative",
];

/** A changelog's path when the baseline was cut, and whether Git sees it as added since (no file there). */
interface FormerChangelog {
	path: string;
	added: boolean;
}

/**
 * The changelogs Git sees as changed between the baseline `since` and `tree`, each current path with
 * the path it had there: the path it was renamed from, else its own, and whether it is added (no
 * file at the baseline). A changelog that is not listed has no diff. Read from `-z` output, whose
 * paths Git never quotes, so a path with a space or a non-ASCII byte is the path on disk.
 */
async function changedChangelogs(repoRoot: string, since: string, tree: string): Promise<Map<string, FormerChangelog>> {
	const formerPaths = new Map<string, FormerChangelog>();
	const output = await git(
		[
			"diff",
			"--name-status",
			"-z",
			...RENAME_FLAGS,
			"--no-color",
			"--no-relative",
			since,
			tree,
			"--",
			CHANGELOG_GLOB,
		],
		repoRoot,
	);
	const fields = output.split("\0");
	for (let index = 0; index < fields.length; index++) {
		const status = fields[index] ?? "";
		if (status.startsWith("R")) {
			formerPaths.set(fields[index + 2] ?? "", { path: fields[index + 1] ?? "", added: false });
			index += 2;
		} else if (status.startsWith("C")) {
			index += 2;
		} else if (status) {
			formerPaths.set(fields[index + 1] ?? "", { path: fields[index + 1] ?? "", added: status.startsWith("A") });
			index += 1;
		}
	}
	return formerPaths;
}

/**
 * The diff between the baseline `since` and `tree` of one changelog only: the changelog at `oldPath`
 * when `since` was cut, at `newPath` in `tree` (the same path unless Git sees it as renamed). Two
 * trees, never the working tree, so no clean filter or line-ending conversion applies. The
 * pathspecs name those two paths literally, from the top of the repository, and leave out the files
 * below a directory at either path, so no other file has a part in this diff. Its hunks are those
 * {@link CHANGELOG_HUNK_FLAGS} decide, and its prefixes and path quoting are set on the command line,
 * whatever `diff.noprefix`, `diff.mnemonicPrefix`, `diff.srcPrefix`, `diff.dstPrefix` or
 * `core.quotePath` say, so the changelog's part opens with the line {@link changelogDiffHeader}
 * builds for it.
 */
async function changelogOwnDiff(
	repoRoot: string,
	since: string,
	tree: string,
	oldPath: string,
	newPath: string,
): Promise<string> {
	const pathspecs = [...new Set([oldPath, newPath])].flatMap(changelogPath => [
		`:(top,literal)${changelogPath}`,
		`:(top,literal,exclude)${changelogPath}/`,
	]);
	return git(
		[
			"-c",
			"core.quotePath=true",
			"diff",
			...RENAME_FLAGS,
			...CHANGELOG_HUNK_FLAGS,
			"--src-prefix=a/",
			"--dst-prefix=b/",
			since,
			tree,
			"--",
			...pathspecs,
		],
		repoRoot,
	);
}

/**
 * The identities ({@link releaseIdentity}) of the releases the changelog held at the baseline
 * `since` (`rev` for git: a tag's full refname), read from `baselinePath`, its path there, which the
 * baseline's tree holds (the diff since the baseline says so). Bytes there that are not UTF-8 text,
 * or a blob git cannot read, throw a {@link HistoricalTextError} that names `since`.
 */
async function baselineReleaseIdentities(
	repoRoot: string,
	rev: string,
	since: string,
	baselinePath: string,
): Promise<Set<string>> {
	const identities = new Set<string>();
	const content = await historicalChangelogText(repoRoot, rev, baselinePath, since);
	for (const section of parseChangelog(splitArchiveFooter(content).body).sections) {
		if (isReleaseHeading(section.heading)) identities.add(releaseIdentity(section.heading));
	}
	return identities;
}

/**
 * Where a run reads the changelogs ({@link committedChangelogs}, {@link changelogsOnDisk}): their
 * paths, the text of each, and the tree the late-note diff compares with the baseline. That diff is
 * between two trees, never against the working tree, so no clean or smudge filter and no line-ending
 * conversion changes what it reads.
 */
interface ChangelogSource {
	paths: string[];
	/** Of {@link paths}, each read from HEAD's blob because it is missing on disk. */
	readFromHead: string[];
	/** The changelog's text ({@link changelogText}); throws when its bytes cannot be read as that. */
	read(changelogPath: string): Promise<string>;
	tree(): Promise<string>;
}

/** A changelog path as {@link CHANGELOG_GLOB} matches it. */
const CHANGELOG_PATH = /^packages\/[^/]+\/CHANGELOG\.md$/;

/** The changelogs `rev`'s tree holds ({@link CHANGELOG_PATH}), each path with its file mode. */
async function committedChangelogModes(repoRoot: string, rev: string): Promise<Map<string, string>> {
	const modes = new Map<string, string>();
	for (const entry of (await git(["ls-tree", "-r", "-z", "--full-tree", rev, "packages/"], repoRoot)).split("\0")) {
		const tab = entry.indexOf("\t");
		const [mode, type] = entry.slice(0, Math.max(tab, 0)).split(" ");
		const entryPath = entry.slice(tab + 1);
		if (tab > 0 && type === "blob" && CHANGELOG_PATH.test(entryPath)) modes.set(entryPath, mode ?? "100644");
	}
	return modes;
}

/**
 * `bytes` with each CRLF and each lone CR as LF: the line breaks {@link splitContentLines} reads.
 * Done on bytes, not text, as CR and LF are never part of a UTF-8 sequence.
 */
function withLfLineBreaks(bytes: Uint8Array): Uint8Array {
	if (!bytes.includes(0x0d)) return bytes;
	return Buffer.from(Buffer.from(bytes).toString("latin1").replace(/\r\n?/g, "\n"), "latin1");
}

/** Writes `bytes` to the object store as a blob, through no filter, and returns its id. */
async function blobOf(repoRoot: string, bytes: Uint8Array): Promise<string> {
	return (await gitWithInput(["hash-object", "-w", "--no-filters", "--stdin"], repoRoot, bytes)).trim();
}

/**
 * The tree of `base` with `entries` (`git update-index --index-info` lines; mode 0 drops a path) in
 * place, built in a temporary index; its objects are written to the repository.
 */
async function treeWith(repoRoot: string, base: string, entries: readonly string[]): Promise<string> {
	const indexDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "fix-changelogs-index-"));
	const index = { GIT_INDEX_FILE: path.join(indexDirectory, "index") };
	try {
		await git(["read-tree", base], repoRoot, index);
		await gitWithInput(["update-index", "--index-info"], repoRoot, entries.join(""), index);
		return (await git(["write-tree"], repoRoot, index)).trim();
	} finally {
		await fs.rm(indexDirectory, { recursive: true, force: true });
	}
}

/**
 * `rev`'s tree with each changelog's line breaks as LF ({@link withLfLineBreaks}); `rev` itself when
 * no changelog there holds a CR. Each late-note diff is between two such trees, so git splits a
 * changelog's lines as the formatter does: a CRLF copy is no change to every line, and a lone CR
 * moves no line number.
 */
async function lfTree(repoRoot: string, rev: string): Promise<string> {
	const entries: string[] = [];
	for (const [changelogPath, mode] of await committedChangelogModes(repoRoot, rev)) {
		const bytes = await gitBytes(["cat-file", "blob", `${rev}:${changelogPath}`], repoRoot);
		const lf = withLfLineBreaks(bytes);
		if (lf !== bytes) entries.push(`${mode} ${await blobOf(repoRoot, lf)}\t${changelogPath}\n`);
	}
	return entries.length === 0 ? rev : treeWith(repoRoot, rev, entries);
}

/** The changelogs as committed at HEAD: what `--check`, the gate, reads first, whatever is on disk. */
async function committedChangelogs(repoRoot: string): Promise<ChangelogSource> {
	return {
		paths: [...(await committedChangelogModes(repoRoot, "HEAD")).keys()].sort(),
		readFromHead: [],
		read: async changelogPath =>
			changelogText(await gitBytes(["cat-file", "blob", `HEAD:${changelogPath}`], repoRoot)),
		tree: () => lfTree(repoRoot, "HEAD"),
	};
}

/**
 * The changelogs on disk, which write mode rewrites, read through {@link treeOfChangelogsOnDisk}.
 * Under `missingFromHead` (--check, when a changelog on disk differs from HEAD), a changelog HEAD
 * holds that is missing on disk is read from HEAD's blob, so the working copy only adds what differs.
 */
async function changelogsOnDisk(repoRoot: string, missingFromHead = false): Promise<ChangelogSource> {
	const onDisk = await changelogPaths(repoRoot);
	const missing = missingFromHead
		? [...(await committedChangelogModes(repoRoot, "HEAD")).keys()].filter(
				changelogPath => !onDisk.includes(changelogPath),
			)
		: [];
	return {
		paths: [...onDisk, ...missing].sort(),
		readFromHead: missing,
		read: async changelogPath =>
			changelogText(
				missing.includes(changelogPath)
					? await gitBytes(["cat-file", "blob", `HEAD:${changelogPath}`], repoRoot)
					: await Bun.file(path.join(repoRoot, changelogPath)).bytes(),
			),
		tree: () => treeOfChangelogsOnDisk(repoRoot, onDisk, missing),
	};
}

/**
 * {@link lfTree} of HEAD with each changelog in `paths` as its bytes on disk, read by this process
 * (no git filter), with LF line breaks; each changelog in `fromHead` as HEAD holds it; and without
 * any other changelog HEAD holds that is gone from disk.
 */
async function treeOfChangelogsOnDisk(
	repoRoot: string,
	paths: readonly string[],
	fromHead: readonly string[] = [],
): Promise<string> {
	const committed = await committedChangelogModes(repoRoot, "HEAD");
	const blobs: string[] = [];
	for (const changelogPath of paths) {
		blobs.push(await blobOf(repoRoot, withLfLineBreaks(await Bun.file(path.join(repoRoot, changelogPath)).bytes())));
	}
	const absent = "0".repeat((await git(["rev-parse", "HEAD"], repoRoot)).trim().length);
	const entries = [
		...paths.map(
			(changelogPath, index) => `${committed.get(changelogPath) ?? "100644"} ${blobs[index]}\t${changelogPath}\n`,
		),
		...[...committed.keys()]
			.filter(changelogPath => !paths.includes(changelogPath) && !fromHead.includes(changelogPath))
			.map(gone => `0 ${absent}\t${gone}\n`),
	];
	return treeWith(repoRoot, await lfTree(repoRoot, "HEAD"), entries);
}

export async function runChangelogFixer(options: RunChangelogFixerOptions = {}): Promise<RunChangelogFixerResult> {
	const repoRoot = await resolveRepoRoot(options.repoRoot);
	const baseline = await resolveSince(repoRoot, options.since);
	const since = baseline.since;
	const sinceRev = baseline.rev;
	const source = options.committed
		? await committedChangelogs(repoRoot)
		: await changelogsOnDisk(repoRoot, options.missingFromHead === true);
	const paths = source.paths;
	// The late notes of each changelog are read against the baseline, or the changelog is unread: no
	// baseline, no file at the baseline, or a diff git could not give.
	const unread = new Map<string, string>();
	let formerPaths = new Map<string, FormerChangelog>();
	let tree: string | undefined;
	// The baseline as an LF tree ({@link lfTree}), the side the diffs compare `tree` with.
	let baseTree: string | undefined;
	if (!options.recover) {
		if (since === undefined || sinceRev === undefined) {
			for (const changelogPath of paths) unread.set(changelogPath, baseline.reason);
		} else {
			try {
				tree = await source.tree();
				baseTree = await lfTree(repoRoot, sinceRev);
				formerPaths = await changedChangelogs(repoRoot, baseTree, tree);
			} catch (error) {
				tree = undefined;
				baseTree = undefined;
				for (const changelogPath of paths) {
					unread.set(changelogPath, `git could not diff the changelogs against ${since}: ${gitErrorLine(error)}`);
				}
			}
			for (const changelogPath of paths) {
				if (formerPaths.get(changelogPath)?.added) unread.set(changelogPath, `it has no file at ${since}`);
			}
		}
	}
	// A changelog whose snapshot at a tag cannot be read as text: never rewritten.
	const historicalUnread = new Map<string, string>();
	const historical = options.recover
		? await collectHistoricalReleaseRecovery(repoRoot, paths, historicalUnread)
		: { recoveryByPath: new Map<string, HistoricalReleaseRecovery>(), tags: [] };
	const historicalRecoveryByPath = historical.recoveryByPath;
	// The tags a recovery read, newest first: what a collapse may link after the last commit that
	// changed the changelog, as a release the recovery restored is in no commit since.
	const archiveTags = historical.tags.map(tag => tag.ref).reverse();
	const changedFiles: ChangedChangelogSummary[] = [];
	const differOnDisk: string[] = [];

	for (const changelogPath of paths) {
		const historicalReason = historicalUnread.get(changelogPath);
		if (historicalReason !== undefined) {
			unread.set(changelogPath, historicalReason);
			continue;
		}
		const absolutePath = path.join(repoRoot, changelogPath);
		let rawContent: string;
		try {
			rawContent = await source.read(changelogPath);
		} catch (error) {
			// Text that cannot be read (HEAD's blob absent from the object store, bytes that are not
			// UTF-8 text) is no clean text, and a changelog not read is never rewritten.
			unread.set(changelogPath, `its text could not be read: ${gitErrorLine(error)}`);
			continue;
		}
		if (options.committed) {
			const onDisk = Bun.file(absolutePath);
			// Byte for byte: the text read encodes back to HEAD's bytes (changelogText).
			if (!(await onDisk.exists()) || !Buffer.from(rawContent, "utf8").equals(await onDisk.bytes())) {
				differOnDisk.push(changelogPath);
			}
		}
		const { body: currentContent, archiveLink: existingArchiveLink } = splitArchiveFooter(rawContent);
		const historicalRecovery = historicalRecoveryByPath.get(changelogPath);
		const recoveredContent =
			historicalRecovery === undefined
				? currentContent
				: rebuildReleasedSectionsFromHistory(
						currentContent,
						historicalRecovery.sectionsByTitle,
						existingArchiveLink !== undefined,
					);
		const former = formerPaths.get(changelogPath);
		let promotable = new Set<number>();
		let baselineReleases: Set<string> | undefined;
		if (
			since !== undefined &&
			sinceRev !== undefined &&
			baseTree !== undefined &&
			tree !== undefined &&
			former !== undefined &&
			!former.added
		) {
			try {
				promotable = collectPromotableAddedItemLines(
					await changelogOwnDiff(repoRoot, baseTree, tree, former.path, changelogPath),
					former.path,
					changelogPath,
					rawContent,
				);
				// The baseline's copy is read only for an added note under a release heading: only that
				// copy tells a late note from a note of a release cut since the baseline.
				if (hasItemUnderRelease(recoveredContent, promotable)) {
					baselineReleases = await baselineReleaseIdentities(repoRoot, sinceRev, since, former.path);
				}
			} catch (error) {
				promotable = new Set<number>();
				baselineReleases = undefined;
				if (error instanceof HistoricalTextError) {
					// The baseline's text cannot be read: the changelog is unread and never rewritten.
					unread.set(changelogPath, error.message);
					continue;
				}
				unread.set(changelogPath, `its diff against ${since} could not be read: ${gitErrorLine(error)}`);
			}
		}
		const result = fixChangelogContent(
			recoveredContent,
			promotable,
			historicalRecovery?.itemKeys ?? new Set<string>(),
			baselineReleases,
		);

		let body = result.content;
		let archiveLink = existingArchiveLink;
		let collapsedReleases = 0;
		// The formatter's text breaks lines with LF; the file keeps its own line break: CRLF when each
		// of its line breaks is CRLF, else LF (a lone CR, a line break by the same rule, becomes LF).
		// The size ceiling is that of the file as written, in that line break.
		const lineBreak = rawContent.includes("\r\n") && !/\r(?!\n)|(?<!\r)\n/.test(rawContent) ? "\r\n" : "\n";
		const maxBytes = options.maxBytes ?? MAX_CHANGELOG_BYTES;
		const projectedBytes =
			serializedBytes(body, lineBreak) + (archiveLink ? serializedBytes(`\n${archiveLink}\n`, lineBreak) : 0);
		if (projectedBytes > maxBytes) {
			// The footer a collapse writes must reach every line the collapse cuts. The last commit that
			// changed the file holds them, unless the run restored them from a tag or the file holds an
			// edit not committed yet: so the footer links the first of that commit and the tags the
			// recovery read whose copy holds them ({@link archiveHoldingTail}), and with none the file
			// is unread and not rewritten.
			const lastCommit = (await gitMaybe(["rev-list", "-1", "HEAD", "--", changelogPath], repoRoot))?.trim();
			if (lastCommit) {
				const collapsed = collapseChangelogTail(
					body,
					archiveLinkLine(changelogPath, lastCommit),
					maxBytes,
					MIN_KEPT_RELEASES_BY_PATH[changelogPath],
					lineBreak,
				);
				if (collapsed.collapsedReleases > 0) {
					const candidates = [lastCommit, ...archiveTags];
					// The collapse keeps the first lines of the body; the rest is what it cuts.
					const kept = splitContentLines(collapsed.content).length;
					const removed = splitContentLines(body).slice(kept).join("\n");
					const archive = await archiveHoldingTail(
						repoRoot,
						changelogPath,
						removed,
						existingArchiveLink,
						candidates,
					);
					if (archive === undefined) {
						unread.set(
							changelogPath,
							`it is over the size ceiling, and no commit a collapse could link (${lastCommit.slice(0, 12)}, ` +
								`the last that changed it${archiveTags.length > 0 ? ", or a tag the recovery read" : ""}) ` +
								"holds all the text the collapse would cut, so it is left as it is: commit it, then run again",
						);
						continue;
					}
					body = collapsed.content;
					collapsedReleases = collapsed.collapsedReleases;
					archiveLink = archiveLinkLine(changelogPath, archive);
				}
			}
		}

		const formatted = (archiveLink ? appendArchiveFooter(body, archiveLink) : body).replace(/\r\n?/g, "\n");
		const finalContent = lineBreak === "\n" ? formatted : formatted.replaceAll("\n", "\r\n");
		if (finalContent === rawContent) continue;

		changedFiles.push({
			path: changelogPath,
			promotedItems: result.promotedItems,
			mergedDuplicateHeadings: result.mergedDuplicateHeadings,
			droppedReleasedDuplicates: result.droppedReleasedDuplicates,
			removedEmptyHeadings: result.removedEmptyHeadings,
			collapsedReleases,
		});

		if (options.write !== false && !options.committed && !options.missingFromHead) {
			await Bun.write(absolutePath, finalContent);
		}
	}
	if (options.committed) {
		for (const changelogPath of await changelogPaths(repoRoot)) {
			if (!paths.includes(changelogPath)) differOnDisk.push(changelogPath);
		}
	}

	return {
		since,
		baselineReason: baseline.reason,
		paths,
		unreadChangelogs: paths.flatMap(changelogPath => {
			const reason = unread.get(changelogPath);
			return reason === undefined ? [] : [{ path: changelogPath, reason }];
		}),
		differOnDisk,
		readFromHead: source.readFromHead,
		changedFiles,
	};
}

async function dirtyChangelogs(repoRoot: string): Promise<string[]> {
	const paths = await changelogPaths(repoRoot);
	if (paths.length === 0) return [];
	// One line per changed changelog, untracked ones too, whatever `status.showUntrackedFiles` or `status.renames` say.
	return (await git(["status", "--porcelain", "--untracked-files=all", "--no-renames", "--", ...paths], repoRoot))
		.split("\n")
		.map(line => line.trim())
		.filter(line => line.length > 0);
}

function parseCliArgs(args: readonly string[]): CliOptions {
	const options: CliOptions = { mode: "write", recover: false, pin: false, help: false };
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		switch (arg) {
			case "--dry-run":
				options.mode = "dry-run";
				break;
			case "--check":
				options.mode = "check";
				break;
			case "--recover":
				options.recover = true;
				break;
			case "--pin":
				options.pin = true;
				break;
			case "--since": {
				const value = args[index + 1];
				if (!value) throw new Error("--since requires a tag or commit");
				options.since = value;
				index++;
				break;
			}
			case "--repo-root": {
				const value = args[index + 1];
				if (!value) throw new Error("--repo-root requires a path");
				options.repoRoot = value;
				index++;
				break;
			}
			case "-h":
			case "--help":
				options.help = true;
				break;
			default:
				throw new Error(`Unknown argument: ${arg}`);
		}
	}
	return options;
}

function usage(): string {
	return [
		"Usage: bun scripts/fix-changelogs.ts [--dry-run|--check] [--since <tag>] [--recover] [--pin]",
		"",
		"Moves changelog items added since the baseline from released sections into [Unreleased],",
		"drops [Unreleased] items that already appear verbatim in a released section, removes",
		"blank separators between adjacent bullet items, then removes duplicate or empty",
		"### category headings.",
		"",
		`Changelogs over ${MAX_CHANGELOG_BYTES / 1024} KiB are collapsed: the oldest release sections are removed`,
		"and replaced with a footer linking a commit whose copy holds them, and the previous footer:",
		"the last commit that changed the file, else a tag --recover read. When no such commit holds",
		"them (releases --recover restored that no one tag holds, an edit not committed yet), the",
		"changelog is named on an UNKNOWN line and left as it is. Repeated collapses chain — each",
		"footer's commit carries the previous footer.",
		"",
		`The late-note baseline is the '${CHANGELOG_BASELINE_NAME}' ref (the last authoritative rewrite) when it is in`,
		"HEAD's history and the newest v* tag merged into HEAD does not hold it, otherwise that tag —",
		`so a --recover is not undone by a later plain run. A '${CHANGELOG_BASELINE_NAME}' ref off HEAD's history is never`,
		"the baseline. Git reads each tag as refs/tags/<name>, never by its bare name; when a v* tag",
		"merged into HEAD cannot be read that way, there is no baseline. A changelog whose late notes",
		"were not read (no baseline, no file at the baseline, a diff git could not give, or a diff whose",
		"lines are not the file's) is named on an UNKNOWN line, never as clean, and the run exits 2",
		"(--check exits 1 first if any would change).",
		"",
		"Every diff is between two trees, never against the working tree, so no clean or smudge",
		"filter changes it, and no GIT_* variable but those that locate the repository reaches git.",
		"Git reads no replacement object (git replace). A changelog whose bytes are not UTF-8 text (a",
		"working-tree-encoding such as UTF-16) is named on an UNKNOWN line, and never rewritten. So is",
		"one whose diff since the baseline adds a note under a release heading, when its copy at the",
		"baseline is not UTF-8 text: only that copy tells a late note from a note of a release cut",
		"since then. A CRLF or a lone CR is a line break, as LF is: each diff compares the changelogs",
		"with LF line breaks, and a write keeps a file's CRLF line breaks when each of its line breaks",
		"is one. The size ceiling is that of the file as written, in its line break.",
		"",
		"With --recover, the fixer scans every tagged changelog snapshot in HEAD's history from the",
		"baseline forward and treats every historically released bullet as authoritative, so stale",
		"[Unreleased] items copied forward by past bad releases are pruned even if the current file no",
		"longer contains a matching released copy. A release missing from the file comes back, except",
		"one behind its archive footer, which stays collapsed. A changelog whose snapshot at a tag is",
		"not UTF-8 text, or one the tag's tree holds that git cannot read, is named, with the tag, on",
		"an UNKNOWN line, and never rewritten; a tag whose tree does not hold it has no snapshot. Each",
		"tag is read as refs/tags/<name>, and every changelog is UNKNOWN when a tag cannot be read that",
		"way. After committing a recovery, run --pin to mark it. While a changelog is UNKNOWN, recover",
		"it by hand first: after --pin, --recover reads no tag that does not contain the pinned commit.",
		"",
		`With --pin, move the '${CHANGELOG_BASELINE_NAME}' baseline ref to HEAD and exit without fixing.`,
		"",
		"Options:",
		"  --dry-run          Print what would change without writing files.",
		"  --check            Read the changelogs committed at HEAD (when one on disk differs from HEAD,",
		"                     the files on disk, and HEAD's copy of one missing on disk) and write",
		"                     nothing; exit 1 if any would change, 2 if one could not be read.",
		"  --since <tag>      Compare changelog additions against this tag/commit instead of the baseline.",
		"  --recover          Rebuild against historically released bullets from the baseline forward.",
		`  --pin              Move the '${CHANGELOG_BASELINE_NAME}' baseline ref to HEAD, then exit.`,
		"  --repo-root <dir>  Run against an explicit repository root.",
	].join("\n");
}

function printSummary(result: RunChangelogFixerResult, mode: CliOptions["mode"], readAtHead: boolean): void {
	const suffix = mode === "write" ? "" : ` (${mode}, not written)`;
	const since = result.since ?? "no late-note baseline";
	for (const unread of result.unreadChangelogs) {
		console.log(`UNKNOWN: ${unread.path}: late notes not read: ${unread.reason}.`);
	}
	if (result.paths.length === 0) {
		console.log(`UNKNOWN: no changelog matches ${CHANGELOG_GLOB}${readAtHead ? " at HEAD" : ""}.`);
	}
	if (result.changedFiles.length === 0) {
		// Clean only when every changelog was read: an unread one is no clean one.
		if (result.unreadChangelogs.length === 0 && result.paths.length > 0) {
			console.log(`Changelogs already clean since ${since}.`);
		}
		return;
	}

	console.log(`Fixed ${result.changedFiles.length} changelog(s) since ${since}${suffix}:`);
	for (const file of result.changedFiles) {
		const parts = [
			`${file.promotedItems} promoted item(s)`,
			`${file.mergedDuplicateHeadings} merged duplicate heading(s)`,
			`${file.droppedReleasedDuplicates} dropped released duplicate(s)`,
			`${file.removedEmptyHeadings} removed empty heading(s)`,
		];
		if (file.collapsedReleases > 0) {
			parts.push(`${file.collapsedReleases} collapsed release(s)`);
		}
		console.log(`  ${file.path}: ${parts.join(", ")}`);
	}
}

async function main(): Promise<void> {
	try {
		const cliOptions = parseCliArgs(process.argv.slice(2));
		if (cliOptions.help) {
			console.log(usage());
			return;
		}

		if (cliOptions.pin) {
			const repoRoot = await resolveRepoRoot(cliOptions.repoRoot);
			const dirty = await dirtyChangelogs(repoRoot);
			if (dirty.length > 0) {
				console.warn(
					`Warning: ${dirty.length} changelog file(s) have uncommitted changes; the pinned commit ` +
						"will not include them. Commit first, then re-run --pin.",
				);
			}
			const head = await pinChangelogBaseline(repoRoot);
			console.log(
				`Pinned changelog baseline '${CHANGELOG_BASELINE_NAME}' (${CHANGELOG_BASELINE_REF}) to ${head.slice(0, 12)}.`,
			);
			return;
		}

		const runOptions: RunChangelogFixerOptions = {
			repoRoot: cliOptions.repoRoot,
			since: cliOptions.since,
			write: cliOptions.mode === "write",
			recover: cliOptions.recover,
		};
		// --check reads the changelogs as HEAD holds them (a fresh checkout, as in CI, holds the same
		// bytes). When a changelog on disk differs from HEAD (an edit not committed yet), the check
		// reads the changelogs on disk instead, as write mode would edit them: through a tree of their
		// bytes, never through git's view of the working tree, which a clean filter can change. A
		// changelog missing on disk is still read, from HEAD's blob: the working copy only adds what
		// differs.
		let result = await runChangelogFixer({ ...runOptions, committed: cliOptions.mode === "check" });
		const differOnDisk = result.differOnDisk;
		if (differOnDisk.length > 0) {
			result = await runChangelogFixer({ ...runOptions, write: false, missingFromHead: true });
		}
		if (!cliOptions.recover) {
			console.log(`Late-note baseline: ${result.since ?? "none"} (${result.baselineReason}).`);
		}
		// A verdict about text not committed says so, naming each changelog it read that way.
		for (const changelogPath of differOnDisk) {
			console.log(
				result.readFromHead.includes(changelogPath)
					? `Read from HEAD (missing in the working copy): ${changelogPath}`
					: `Read from the working copy (differs from HEAD): ${changelogPath}`,
			);
		}
		printSummary(result, cliOptions.mode, cliOptions.mode === "check" && differOnDisk.length === 0);
		if (cliOptions.recover && cliOptions.mode === "write") {
			const unreadCount = result.unreadChangelogs.length;
			if (unreadCount > 0) {
				// --pin now would bound every later --recover to the tags that contain HEAD, so the
				// older tags of an UNKNOWN changelog would never be read again.
				console.log(
					`\nDo not run --pin yet: ${unreadCount} changelog(s) are UNKNOWN (named above), so --recover ` +
						`did not rewrite them. --pin moves the '${CHANGELOG_BASELINE_NAME}' baseline ref to HEAD, and ` +
						"--recover then reads only the tags that contain it, so their older tags would not be read " +
						"again. Recover them by hand, commit the changelog changes, then run " +
						"'bun scripts/fix-changelogs.ts --pin'.",
				);
			} else if (result.changedFiles.length > 0) {
				console.log(
					`\nAuthoritative rewrite written. Commit the changelog changes, then run ` +
						`'bun scripts/fix-changelogs.ts --pin' to move the '${CHANGELOG_BASELINE_NAME}' baseline ref.`,
				);
			}
		}
		if (cliOptions.mode === "check" && result.changedFiles.length > 0) process.exit(1);
		// A changelog whose late notes were not read is never a clean end, in any mode.
		if (result.unreadChangelogs.length > 0 || result.paths.length === 0) process.exit(2);
	} catch (error) {
		// A run that stops with an error (no HEAD to read, a git call that fails outside the
		// per-changelog reads) read nothing it can vouch for: exit 2, as for an unread changelog.
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(2);
	}
}

if (import.meta.main) {
	await main();
}
