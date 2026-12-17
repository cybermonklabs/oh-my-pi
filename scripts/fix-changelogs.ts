#!/usr/bin/env bun

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $, Glob } from "bun";

const CHANGELOG_GLOB = "packages/*/CHANGELOG.md";
/** {@link CHANGELOG_GLOB} as a pattern for the paths git lists. */
const CHANGELOG_PATH_PATTERN = /^packages\/[^/]+\/CHANGELOG\.md$/;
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

interface HunkRef {
	path: string;
	index: number;
}

interface AddedItemCandidate {
	path: string;
	lineNumber: number;
	text: string;
	hunk: HunkRef;
	pairedWithRemoval: boolean;
}

interface RemovedItemOccurrence {
	path: string;
	text: string;
	hunk: HunkRef;
	pairedWithAddition: boolean;
}

export interface ChangedChangelogSummary extends FixCounters {
	path: string;
	collapsedReleases: number;
}

/** A published release whose bullets `--release` moves out of `[Unreleased]` into a section of its own. */
export interface ReleaseOptions {
	/** The release's version; a leading `v` is dropped from the section title. */
	version: string;
	/** The published release's commit: its own `[Unreleased]` lists the bullets the release carried. */
	commit: string;
	/** Section date, `YYYY-MM-DD`; defaults to the version's `-sami.YYYYMMDD-HHMMSS` stamp, else the commit's UTC commit date. */
	date?: string;
	/** The edits the release owner gives (`--edit`), the only way a changed released bullet moves. */
	edits?: GivenEdit[];
	/** The changelogs moved since the release (`--renamed`): each published path with the tree's path that releases it. */
	renames?: GivenRename[];
}

/**
 * `--edit <changelog> <released category> <released text> <tree category> <tree text>`: in that one changelog, the
 * released bullet of that category and whole text became the `[Unreleased]` bullet of the other category and whole
 * text. The tree side must name exactly one occurrence; identical released copies are one bullet to it, so it pairs
 * the first left unmatched. A category is a `### ` heading's title, `""` above the first.
 */
export interface GivenEdit {
	path: string;
	fromCategory: string;
	from: string;
	toCategory: string;
	to: string;
}

/**
 * `--renamed <released changelog> <tree changelog>`: the published commit's changelog at `from` is the tree's at `to`,
 * so `--release` reads the bullets it released at `from` and moves them in `to`.
 */
export interface GivenRename {
	from: string;
	to: string;
}

/** A released bullet a later member edited, paired by an `--edit`: `from` is the released commit's text, `to` the tree's, which moved. */
export interface EditedItem {
	from: string;
	to: string;
	fromCategory: string;
	toCategory: string;
}

export interface ReleaseSummary {
	title: string;
	date: string;
	commit: string;
	/** Every changelog with the number of bullets moved into the release's section (0 included), edited ones among them. */
	files: { path: string; movedItems: number; editedItems: EditedItem[] }[];
}

export interface RunChangelogFixerOptions {
	repoRoot?: string;
	since?: string;
	write?: boolean;
	recover?: boolean;
	/** Size ceiling override in bytes; defaults to {@link MAX_CHANGELOG_BYTES}. */
	maxBytes?: number;
	release?: ReleaseOptions;
	/** The `owner/repo` a new archive footer links; defaults to `OMP_REPO`, else `GITHUB_REPOSITORY`, else upstream's. */
	archiveRepo?: string;
}

export interface RunChangelogFixerResult {
	since: string;
	changedFiles: ChangedChangelogSummary[];
	release?: ReleaseSummary;
}

interface CliOptions {
	mode: "write" | "dry-run" | "check";
	repoRoot?: string;
	since?: string;
	recover: boolean;
	pin: boolean;
	help: boolean;
	backfill: boolean;
	tagsRemote?: string;
	release?: string;
	releasedAt?: string;
	releasedOn?: string;
	edits: GivenEdit[];
	renames: GivenRename[];
	verifyCompose?: string;
}

export interface SamiBackfillFile {
	path: string;
	/** Bullets moved out of `[Unreleased]` into sami sections. */
	placedItems: number;
	/** The sami sections created, newest first, with the bullets each received. */
	sections: { title: string; items: number }[];
	/** Every bullet `[Unreleased]` still holds, one entry each: no sami release carried its text (that copy of it). */
	leftItems: string[];
}

export interface SamiBackfillResult {
	tags: number;
	/** The remote whose sami tags were checked to be exactly the clone's (`--tags-remote`). */
	tagsRemote?: string;
	files: SamiBackfillFile[];
}

interface HistoricalReleaseRecovery {
	itemKeys: Set<string>;
	sectionsByTitle: Map<string, ReleaseSection>;
}

function isReleaseHeading(line: string): boolean {
	return /^## \[[^\]]+\]/.test(line);
}

function isSubsectionHeading(line: string): boolean {
	return /^###\s+\S/.test(line);
}

function parseReleaseTitle(heading: string): string {
	const match = heading.match(/^## \[([^\]]+)\]/);
	return match?.[1] ?? heading.replace(/^##\s+/, "").trim();
}

function parseSubsectionTitle(heading: string): string {
	return heading.replace(/^###\s+/, "").trim();
}

/** A bullet starts at column 0; an indented `- ` line is a sub-bullet, part of the bullet above it. */
function isListItemLine(line: string): boolean {
	return line.startsWith("- ");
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

	while (index < numberedLines.length && !isReleaseHeading(numberedLines[index]?.text ?? "")) {
		const line = numberedLines[index];
		if (line) prefixLines.push(line);
		index++;
	}

	while (index < numberedLines.length) {
		const headingLine = numberedLines[index];
		if (!headingLine) break;
		index++;

		const bodyLines: NumberedLine[] = [];
		while (index < numberedLines.length && !isReleaseHeading(numberedLines[index]?.text ?? "")) {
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

/** A bullet of a section: the category heading it sits under (`""` above any), its parse and its whole text. */
interface SectionItem {
	category: string;
	item: ParsedItem;
	text: string;
}

/** A bullet's category (`""` above any category heading) and whole text: what `--release` and the backfill match. */
export interface CategorizedText {
	category: string;
	text: string;
}

/** Every bullet of `section` in file order: those above its first category heading, then each category's. */
function sectionItems(section: ReleaseSection | undefined): SectionItem[] {
	if (!section) return [];
	const blocks: [category: string, lines: readonly NumberedLine[]][] = [
		["", section.leadingLines],
		...section.subsections.map((subsection): [string, NumberedLine[]] => [subsection.title, subsection.lines]),
	];
	return blocks.flatMap(([category, lines]) =>
		parseItems(lines).map(item => ({ category, item, text: itemTextKey(item.lines) })),
	);
}

/** One map key per (category, whole text). */
function categorizedKey({ category, text }: CategorizedText): string {
	return `${category}\0${text}`;
}

/**
 * Remove `moved` (items of `from`, from one parse) from `from` and append each, in order, to the same place of
 * `to`: above its first category heading, or under the same category heading.
 */
function moveSectionItems(from: ReleaseSection, to: ReleaseSection, moved: readonly SectionItem[]): void {
	const lines = lineRangeSet(moved.map(entry => entry.item));
	from.leadingLines = from.leadingLines.filter(line => !lines.has(line.lineNumber));
	for (const subsection of from.subsections) {
		subsection.lines = subsection.lines.filter(line => !lines.has(line.lineNumber));
	}
	for (const { category, item } of moved) {
		if (category !== "") {
			appendSubsectionLines(getOrCreateSubsection(to, category), item.lines);
			continue;
		}
		const leading: Subsection = { title: "", lines: to.leadingLines };
		appendSubsectionLines(leading, item.lines);
		to.leadingLines = leading.lines;
	}
}

/** A fork release's title, `<version>-sami.<YYYYMMDD>-<HHMMSS>`, as `--release` and `--backfill-sami-sections` name it. */
function isSamiReleaseTitle(title: string): boolean {
	return /^\d+\.\d+\.\d+-sami\.\d{8}-\d{6}$/.test(title);
}

/**
 * Item texts of the released sections a stale `[Unreleased]` copy can come from: every released section but a
 * sami one. A sami section only ever receives bullets moved out of `[Unreleased]` (`--release` and
 * `--backfill-sami-sections` move a multiset and check it), never copied, so for each text the copies
 * `[Unreleased]` still holds are exactly the copies newer text added: the released commit had c copies, the
 * section holds the c that moved, and `[Unreleased]` + section - c is `[Unreleased]`'s own count. Each stays.
 */
function collectReleasedItemKeys(document: ChangelogDocument): Set<string> {
	const keys = new Set<string>();
	for (const section of document.sections) {
		if (section.title === "Unreleased" || isSamiReleaseTitle(section.title)) continue;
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
 * Drop items from [Unreleased] that already appear verbatim in a released
 * section other than a sami one — the residue of a release that copied
 * [Unreleased] into the new version section without clearing it. The released
 * copy is authoritative, so the Unreleased duplicate is removed. Runs before
 * promotion (while parse line numbers are still real) and only ever mutates the
 * Unreleased section.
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

/**
 * Newest first by every run of digits in the title, so a fork build such as `18.18.6-sami.20261216-034156`
 * sorts above the `18.18.6` it builds on and below `18.18.7`, and two builds of one day sort by their time.
 */
function compareVersionTitlesDesc(left: string, right: string): number {
	const leftParts = (left.match(/\d+/g) ?? []).map(Number);
	const rightParts = (right.match(/\d+/g) ?? []).map(Number);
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

function rebuildReleasedSectionsFromHistory(
	content: string,
	historicalSectionsByTitle: ReadonlyMap<string, ReleaseSection>,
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

	for (const [title, section] of historicalSectionsByTitle) {
		if (seenTitles.has(title)) continue;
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
/** Markdown line pointing at the last commit whose blob still contains the collapsed sections, on GitHub's `repo`. */
function archiveLinkLine(changelogPath: string, commit: string, repo: string): string {
	return `Older entries are archived in [${changelogPath}@${commit.slice(0, 12)}](https://github.com/${repo}/blob/${commit}/${changelogPath}).`;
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

/**
 * Collapse the oldest release sections of a rendered changelog until the file
 * (including the `archiveLink` footer) fits in `maxBytes`. The first section
 * (`[Unreleased]`) and the `minKeptReleases` sections after it are always kept,
 * so the result may exceed `maxBytes` when those alone are over budget. Returns
 * the body without the footer appended.
 */
export function collapseChangelogTail(
	content: string,
	archiveLink: string,
	maxBytes: number = MAX_CHANGELOG_BYTES,
	minKeptReleases = 1,
): { content: string; collapsedReleases: number } {
	const footerBytes = Buffer.byteLength(`\n${archiveLink}\n`, "utf8");
	if (Buffer.byteLength(content, "utf8") + footerBytes <= maxBytes) {
		return { content, collapsedReleases: 0 };
	}

	const lines = splitContentLines(content);
	const headingLines: number[] = [];
	for (let index = 0; index < lines.length; index++) {
		if (isReleaseHeading(lines[index] ?? "")) headingLines.push(index);
	}
	const minKeptSections = 1 + minKeptReleases;
	if (headingLines.length <= minKeptSections) return { content, collapsedReleases: 0 };

	// cumulativeBytes[i] = byte length of lines[0..i) with a trailing newline per line.
	// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
	const cumulativeBytes = new Array<number>(lines.length + 1);
	cumulativeBytes[0] = 0;
	for (let index = 0; index < lines.length; index++) {
		cumulativeBytes[index + 1] = (cumulativeBytes[index] ?? 0) + Buffer.byteLength(lines[index] ?? "", "utf8") + 1;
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

export function fixChangelogContent(
	content: string,
	promotableAddedItemStartLines: ReadonlySet<number>,
	historicalReleasedItemKeys: ReadonlySet<string> = new Set<string>(),
): FixChangelogContentResult {
	const document = parseChangelog(content);
	let unreleased = document.sections.find(section => section.title === "Unreleased");
	let promotedItems = 0;

	const droppedReleasedDuplicates = dropUnreleasedDuplicatesOfReleased(document, historicalReleasedItemKeys);

	for (const section of document.sections) {
		if (section.title === "Unreleased") continue;

		for (const subsection of section.subsections) {
			// Promotion merges an item into an [Unreleased] copy of its text. In a sami section that copy is a
			// newer one, not this item (see collectReleasedItemKeys): a diff can show the released copy as the
			// added line when [Unreleased] keeps the same count, and merging it would drop one copy. It stays.
			const unreleasedTwin = unreleased?.subsections.find(candidate => candidate.title === subsection.title);
			const items = parseItems(subsection.lines).filter(
				item =>
					promotableAddedItemStartLines.has(item.startLine) &&
					!(isSamiReleaseTitle(section.title) && unreleasedTwin && subsectionHasItem(unreleasedTwin, item.lines)),
			);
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

/** `content`'s `[Unreleased]` bullets, each with its category (`""` above any heading), numbered by their lines in `content`. */
function unreleasedItems(content: string): SectionItem[] {
	return sectionItems(
		parseChangelog(splitArchiveFooter(content).body).sections.find(section => section.title === "Unreleased"),
	);
}

/**
 * One hunk of a single file's `git diff --unified=0`: inclusive line ranges (`end < start` for an empty side), the
 * first removed and first added line (without the marker), and its text.
 */
interface DiffHunk {
	oldStart: number;
	oldEnd: number;
	newStart: number;
	newEnd: number;
	firstRemoved: string | undefined;
	firstAdded: string | undefined;
	text: string;
}

function parseDiffHunks(diffText: string): DiffHunk[] {
	const hunks: { range: Omit<DiffHunk, "text" | "firstRemoved" | "firstAdded">; lines: string[] }[] = [];
	for (const line of diffText.replace(/\r\n/g, "\n").split("\n")) {
		const match = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
		if (match) {
			const oldStart = Number(match[1]);
			const newStart = Number(match[3]);
			hunks.push({
				range: {
					oldStart,
					oldEnd: oldStart + Number(match[2] ?? 1) - 1,
					newStart,
					newEnd: newStart + Number(match[4] ?? 1) - 1,
				},
				lines: [line],
			});
		} else if (/^[-+ \\]/.test(line)) {
			hunks.at(-1)?.lines.push(line);
		}
	}
	return hunks.map(({ range, lines }) => ({
		...range,
		firstRemoved: lines.find(line => line.startsWith("-"))?.slice(1),
		firstAdded: lines.find(line => line.startsWith("+"))?.slice(1),
		text: lines.join("\n"),
	}));
}

/** Dice coefficient of two bullets' lower-case word multisets: 1 for the same words, 0 for none in common. */
function bulletSimilarity(left: string, right: string): number {
	const [leftWords, rightWords] = [left, right].map(text => {
		const counts = new Map<string, number>();
		for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) counts.set(word, (counts.get(word) ?? 0) + 1);
		return counts;
	}) as [Map<string, number>, Map<string, number>];
	let shared = 0;
	let total = 0;
	for (const [word, count] of leftWords) {
		shared += Math.min(count, rightWords.get(word) ?? 0);
		total += count;
	}
	for (const count of rightWords.values()) total += count;
	return total === 0 ? 0 : (2 * shared) / total;
}

/**
 * The bullets one side of a hunk changes: those overlapping its lines `start..end`. For an empty side (`end <
 * start`: lines only removed or only added on the other side, after line `start` of this one), the bullet holding
 * line `start`, when the other side's first line (`otherFirstLine`) continues a bullet rather than starting one.
 */
function hunkItems(
	items: readonly SectionItem[],
	start: number,
	end: number,
	otherFirstLine: string | undefined,
): SectionItem[] {
	const last = (entry: SectionItem) => entry.item.startLine + entry.item.lines.length - 1;
	if (end >= start) return items.filter(entry => entry.item.startLine <= end && start <= last(entry));
	if (
		otherFirstLine === undefined ||
		otherFirstLine.trim() === "" ||
		isListItemLine(otherFirstLine) ||
		isReleaseHeading(otherFirstLine) ||
		isSubsectionHeading(otherFirstLine)
	) {
		return [];
	}
	return items.filter(entry => entry.item.startLine <= start && start <= last(entry));
}

/** A tree bullet the diff suggests as a released bullet's edit, and how many of its words they share. */
export interface SuggestedEdit extends CategorizedText {
	score: number;
}

/** What `git diff <commit> -- <file>` says became of the released commit's `[Unreleased]` bullets: hints, never a move. */
export interface ReleasedItemDiff {
	/** Released bullet's {@link categorizedKey} -> each hunk that changes a bullet of that category and text. */
	hunks: Map<string, string[]>;
	/** Released bullet's {@link categorizedKey} -> for each such hunk that adds a bullet, the added bullet sharing most words. */
	suggestions: Map<string, SuggestedEdit[]>;
}

/**
 * Read the hunks of `git diff --unified=0 <commit> -- <file>` (`diffText`) against the released commit's and the
 * tree's `[Unreleased]` bullets. A bullet of the same category and text on both sides of a hunk moved. For each other
 * released bullet a hunk changes, the hunk is kept, and the bullet the hunk adds that shares most of its words
 * ({@link bulletSimilarity}) is suggested as its edit. A suggestion moves nothing: a deletion and an unrelated
 * near-copy added in its place make the same hunk as an edit, so only an `--edit` the release owner gives, after
 * reading the member's own diff, moves a changed bullet.
 */
export function readReleasedItemDiff(diffText: string, releasedContent: string, treeContent: string): ReleasedItemDiff {
	const releasedItems = unreleasedItems(releasedContent);
	const treeItems = unreleasedItems(treeContent);
	const diff: ReleasedItemDiff = { hunks: new Map(), suggestions: new Map() };
	for (const hunk of parseDiffHunks(diffText)) {
		const removed = hunkItems(releasedItems, hunk.oldStart, hunk.oldEnd, hunk.firstAdded);
		const added = hunkItems(treeItems, hunk.newStart, hunk.newEnd, hunk.firstRemoved);
		for (const entry of removed) {
			const key = categorizedKey(entry);
			diff.hunks.set(key, [...(diff.hunks.get(key) ?? []), hunk.text]);
		}
		const unpairedRemoved = removed.filter(entry => {
			const index = added.findIndex(candidate => categorizedKey(candidate) === categorizedKey(entry));
			if (index !== -1) added.splice(index, 1);
			return index === -1;
		});
		for (const from of unpairedRemoved) {
			const [best] = added
				.map(to => ({ category: to.category, text: to.text, score: bulletSimilarity(from.text, to.text) }))
				.sort((left, right) => right.score - left.score);
			if (!best) continue;
			const key = categorizedKey(from);
			diff.suggestions.set(key, [...(diff.suggestions.get(key) ?? []), best]);
		}
	}
	return diff;
}

export interface ReleasedChangelogContent {
	content: string;
	movedItems: number;
	/** The released bullets no `[Unreleased]` bullet matched, each moved in by the `--edit` that paired it. */
	editedItems: EditedItem[];
	/** One entry for each released bullet no `[Unreleased]` bullet matched and no `--edit` paired. */
	missingItems: CategorizedText[];
	/** Each given edit that pairs nothing, with the reason: no released bullet left, or not exactly one tree bullet. */
	refusedEdits: { edit: GivenEdit; reason: string }[];
}

/**
 * Move the `[Unreleased]` bullets that match `releasedItems` (category and whole text, as a multiset) into a new
 * `## [title] - date` section: each released bullet takes one matching bullet, in file order, to the same place
 * (above the first category heading, or under the same category). Then each of `givenEdits` (this changelog's
 * `--edit`s, in order) pairs the first released bullet still unmatched of its released category and text (identical
 * copies, so which one is no choice) with the one `[Unreleased]` bullet still untaken of its tree category and text,
 * which moves, under its own category; an edit that finds no released bullet, or zero or more than one tree bullet,
 * pairs nothing and is refused. A released copy no edit pairs stays missing. Bullets nothing takes stay in
 * `[Unreleased]`. `missingItems` holds each released bullet that took nothing; the content is unchanged when nothing
 * moved. Throws when the changelog already has a `[title]` section: that release's bullets left `[Unreleased]` before.
 */
export function releaseChangelogContent(
	content: string,
	releasedItems: readonly CategorizedText[],
	title: string,
	date: string,
	givenEdits: readonly GivenEdit[] = [],
): ReleasedChangelogContent {
	const document = parseChangelog(content);
	if (document.sections.some(section => section.title === title)) {
		throw new Error(`a [${title}] section already exists`);
	}
	const unreleased = document.sections.find(section => section.title === "Unreleased");
	const items = sectionItems(unreleased);
	const chosen = new Set<SectionItem>();
	const missingItems: CategorizedText[] = [];
	for (const released of releasedItems) {
		const entry = items.find(
			candidate =>
				!chosen.has(candidate) && candidate.category === released.category && candidate.text === released.text,
		);
		if (entry) chosen.add(entry);
		else missingItems.push(released);
	}
	const editedItems: EditedItem[] = [];
	const refusedEdits: { edit: GivenEdit; reason: string }[] = [];
	for (const edit of givenEdits) {
		const from = missingItems.find(
			released => released.category === edit.fromCategory && released.text === edit.from,
		);
		const tos = items.filter(
			entry => !chosen.has(entry) && entry.category === edit.toCategory && entry.text === edit.to,
		);
		const [to] = tos;
		if (!from || tos.length !== 1 || !to) {
			const reason = !from
				? `no released bullet of that category and text is left unmatched in ${edit.path}`
				: tos.length === 0
					? `no [Unreleased] bullet of that category and text is left to take in ${edit.path}`
					: `${tos.length} [Unreleased] bullets of that category and text are left to take in ${edit.path}; it must name exactly one`;
			refusedEdits.push({ edit, reason });
			continue;
		}
		chosen.add(to);
		missingItems.splice(missingItems.indexOf(from), 1);
		editedItems.push({ from: from.text, to: to.text, fromCategory: from.category, toCategory: to.category });
	}

	const moved = items.filter(entry => chosen.has(entry));
	if (!unreleased || moved.length === 0) {
		return { content, movedItems: 0, editedItems, missingItems, refusedEdits };
	}
	const release: ReleaseSection = { heading: `## [${title}] - ${date}`, title, leadingLines: [], subsections: [] };
	moveSectionItems(unreleased, release, moved);
	normalizeSection(unreleased);
	normalizeSection(release);
	document.sections.splice(document.sections.indexOf(unreleased) + 1, 0, release);
	sortReleaseSections(document);
	return { content: renderChangelog(document), movedItems: moved.length, editedItems, missingItems, refusedEdits };
}

/** `text` as one POSIX shell word: as it is when only letters, digits and `_./-` make it, else single-quoted with each `'` written `'\''`. Newlines stay as they are. */
function shellWord(text: string): string {
	return /^[\w./-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;
}

/** An `--edit` as the release owner types it. */
function editArguments({ path: changelogPath, fromCategory, from, toCategory, to }: GivenEdit): string {
	return ["--edit", ...[changelogPath, fromCategory, from, toCategory, to].map(shellWord)].join(" ");
}

function hunkKey(hunk: HunkRef): string {
	return `${hunk.path}\0${hunk.index}`;
}
function isAddedReleaseHeadingLine(line: string): boolean {
	return line.startsWith("+## [");
}

function itemKey(pathName: string, text: string): string {
	return `${pathName}\0${normalizeItemText(text)}`;
}

export function collectPromotableAddedItemLines(diffText: string): Map<string, Set<number>> {
	const candidates: AddedItemCandidate[] = [];
	const removals: RemovedItemOccurrence[] = [];
	const addedReleaseHeadingHunks = new Set<string>();
	let currentPath = "";
	let newLine = 0;
	let hunkIndex = -1;
	for (const rawLine of diffText.replace(/\r\n/g, "\n").split("\n")) {
		if (rawLine.startsWith("+++ b/")) {
			currentPath = rawLine.slice("+++ b/".length);
			continue;
		}

		if (rawLine.startsWith("diff --git ")) {
			currentPath = "";
			hunkIndex = -1;
			continue;
		}

		const hunkMatch = rawLine.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
		if (hunkMatch) {
			newLine = Number(hunkMatch[2]);
			hunkIndex++;
			continue;
		}

		if (!currentPath || hunkIndex < 0 || rawLine.length === 0) continue;

		const marker = rawLine[0];
		const text = rawLine.slice(1);
		const hunk = { path: currentPath, index: hunkIndex };
		if (marker === "+") {
			const hunkKeyValue = hunkKey(hunk);
			if (isAddedReleaseHeadingLine(rawLine)) {
				addedReleaseHeadingHunks.add(hunkKeyValue);
			}
			if (isListItemLine(text)) {
				candidates.push({
					path: currentPath,
					lineNumber: newLine,
					text,
					hunk,
					pairedWithRemoval: false,
				});
			}
			newLine++;
			continue;
		}

		if (marker === "-") {
			if (isListItemLine(text)) {
				removals.push({
					path: currentPath,
					text,
					hunk,
					pairedWithAddition: false,
				});
			}
			continue;
		}

		if (marker === " ") {
			newLine++;
		}
	}

	const removalsByItem = new Map<string, RemovedItemOccurrence[]>();
	for (const removal of removals) {
		const key = itemKey(removal.path, removal.text);
		const existing = removalsByItem.get(key);
		if (existing) {
			existing.push(removal);
		} else {
			removalsByItem.set(key, [removal]);
		}
	}

	for (const candidate of candidates) {
		const sameItemRemovals = removalsByItem.get(itemKey(candidate.path, candidate.text));
		const matchingRemoval = sameItemRemovals?.find(removal => !removal.pairedWithAddition);
		if (matchingRemoval) {
			matchingRemoval.pairedWithAddition = true;
			candidate.pairedWithRemoval = true;
		}
	}

	const unpairedRemovalCountByHunk = new Map<string, number>();
	for (const removal of removals) {
		if (removal.pairedWithAddition) continue;
		const key = hunkKey(removal.hunk);
		unpairedRemovalCountByHunk.set(key, (unpairedRemovalCountByHunk.get(key) ?? 0) + 1);
	}

	const linesByPath = new Map<string, Set<number>>();
	for (const candidate of candidates) {
		const key = hunkKey(candidate.hunk);
		if (candidate.pairedWithRemoval || addedReleaseHeadingHunks.has(key)) continue;
		const unpairedRemovalCount = unpairedRemovalCountByHunk.get(key) ?? 0;
		if (unpairedRemovalCount > 0) {
			unpairedRemovalCountByHunk.set(key, unpairedRemovalCount - 1);
			continue;
		}

		const existing = linesByPath.get(candidate.path);
		if (existing) {
			existing.add(candidate.lineNumber);
		} else {
			linesByPath.set(candidate.path, new Set([candidate.lineNumber]));
		}
	}

	return linesByPath;
}

async function git(args: readonly string[], cwd: string): Promise<string> {
	const result = await $`git -c core.fsmonitor=false -c core.untrackedCache=false -c fetch.pruneTags=false ${args}`
		.cwd(cwd)
		.quiet();
	return result.text();
}

export async function resolveRepoRoot(repoRoot: string | undefined): Promise<string> {
	if (repoRoot) return path.resolve(repoRoot);
	return (await git(["rev-parse", "--show-toplevel"], process.cwd())).trim();
}

async function latestTag(repoRoot: string): Promise<string> {
	return ((await gitMaybe(["describe", "--tags", "--abbrev=0", "--match", "v*"], repoRoot)) ?? "").trim();
}

async function changelogBaselineCommit(repoRoot: string): Promise<string | undefined> {
	return (await gitMaybe(["rev-parse", "--verify", "--quiet", CHANGELOG_BASELINE_REF], repoRoot))?.trim() || undefined;
}

/**
 * The diff/scan floor for both operations. Prefer the `clog` baseline (the last
 * authoritative changelog rewrite) over the latest version tag whenever the
 * baseline is newer — i.e. a `--recover` landed after the last release. Once the
 * next release tags a commit that descends from the baseline, the version tag
 * wins again, so the pin self-expires without manual cleanup.
 *
 * The baseline lives in a custom ref outside `refs/tags/`, not a tag: this repo
 * runs background `git maintenance` with `fetch.pruneTags=true`, which deletes
 * any local tag not on the remote — a lightweight `clog` tag would vanish. A
 * non-tag ref is never touched by tag pruning and stays invisible to
 * `git describe --tags`.
 */
async function resolveSince(repoRoot: string, since: string | undefined): Promise<string> {
	if (since) return since;
	const versionTag = await latestTag(repoRoot);
	const baseline = await changelogBaselineCommit(repoRoot);
	if (!baseline) return versionTag;
	if (!versionTag) return CHANGELOG_BASELINE_REF;
	const versionTagIsNewer =
		(await gitMaybe(["merge-base", "--is-ancestor", baseline, versionTag], repoRoot)) !== undefined;
	return versionTagIsNewer ? versionTag : CHANGELOG_BASELINE_REF;
}

/**
 * Tags whose released bullets `--recover` treats as authoritative. Bounded to
 * the commits at or after the `clog` baseline so a recovery never resurrects a
 * bullet that was intentionally dropped before the last authoritative rewrite;
 * without a baseline it falls back to every tag (legacy behavior).
 */
async function recoveryTags(repoRoot: string): Promise<string[]> {
	const baseline = await changelogBaselineCommit(repoRoot);
	const listArgs = baseline ? ["tag", "--contains", baseline, "--sort=v:refname"] : ["tag", "--sort=v:refname"];
	return (await git(listArgs, repoRoot))
		.split("\n")
		.map(tag => tag.trim())
		.filter(tag => tag.length > 0);
}

async function pinChangelogBaseline(repoRoot: string): Promise<string> {
	const head = (await git(["rev-parse", "HEAD"], repoRoot)).trim();
	await git(["update-ref", CHANGELOG_BASELINE_REF, head], repoRoot);
	return head;
}

async function gitMaybe(args: readonly string[], cwd: string): Promise<string | undefined> {
	const result = await $`git -c core.fsmonitor=false -c core.untrackedCache=false -c fetch.pruneTags=false ${args}`
		.cwd(cwd)
		.quiet()
		.nothrow();
	if (result.exitCode !== 0) return undefined;
	return result.text();
}

async function collectHistoricalReleaseRecovery(
	repoRoot: string,
	paths: readonly string[],
): Promise<Map<string, HistoricalReleaseRecovery>> {
	const tags = await recoveryTags(repoRoot);
	const recoveryByPath = new Map<string, HistoricalReleaseRecovery>();

	for (const tag of tags) {
		for (const changelogPath of paths) {
			const content = await gitMaybe(["show", `${tag}:${changelogPath}`], repoRoot);
			if (content === undefined) continue;

			const document = parseChangelog(content);
			let recovery = recoveryByPath.get(changelogPath);
			for (const section of document.sections) {
				if (section.title === "Unreleased" || !sectionHasContent(section)) continue;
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

	return recoveryByPath;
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

async function changelogDiff(repoRoot: string, since: string, paths: readonly string[]): Promise<string> {
	if (paths.length === 0) return "";
	return git(["diff", "--unified=0", "--no-color", "--no-ext-diff", since, "--", ...paths], repoRoot);
}

/** The date of a version's `-sami.YYYYMMDD-HHMMSS` stamp, `YYYY-MM-DD`; undefined for a version without one. */
function stampDate(version: string): string | undefined {
	const stamp = version.match(/-sami\.(\d{4})(\d{2})(\d{2})-\d{6}$/);
	return stamp ? `${stamp[1]}-${stamp[2]}-${stamp[3]}` : undefined;
}

/** A commit's commit date in UTC, `YYYY-MM-DD`. */
async function commitUtcDate(repoRoot: string, commit: string): Promise<string> {
	const committed = (await git(["show", "-s", "--format=%cI", commit], repoRoot)).trim();
	return new Date(committed).toISOString().slice(0, 10);
}

/** The release's section date: the given one, else the version's sami stamp, else the commit's UTC commit date. */
async function releaseDate(repoRoot: string, release: ReleaseOptions): Promise<string> {
	return release.date ?? stampDate(release.version) ?? (await commitUtcDate(repoRoot, release.commit));
}

/**
 * Refuse a changelog that holds a CR byte. The fixer reads and writes LF-only files, so it would rewrite every line
 * of one; no package changelog has a CR byte, so one is a fault to fix in a commit of its own, not to normalize.
 */
function refuseCarriageReturn(changelogPath: string, content: string): void {
	if (!content.includes("\r")) return;
	throw new Error(
		`${changelogPath}: holds a CR byte (CRLF line endings?). The fixer reads and writes LF-only changelogs and does ` +
			"not rewrite this one: convert it to LF in a commit of its own, then run again. Nothing was written.",
	);
}

/** The published commit's changelog a tree changelog releases: its path there (its own, or a `--renamed` source) and content. */
interface ReleasedChangelog {
	path: string;
	content: string;
}

/**
 * Match the published commit's package changelogs with the tree's (`treePaths`): each by its own path, or by a
 * `--renamed` from its published path to its path in the tree. `problems` names each `--renamed` that names no moved
 * changelog, and each published changelog whose `[Unreleased]` holds bullets and that the tree has under neither: a
 * deleted changelog would lose those published bullets, and a moved one needs its `--renamed`.
 */
async function releasedChangelogs(
	repoRoot: string,
	commit: string,
	treePaths: readonly string[],
	renames: readonly GivenRename[],
): Promise<{ byTreePath: Map<string, ReleasedChangelog>; problems: string[] }> {
	const short = commit.slice(0, 12);
	const releasedPaths = (await git(["ls-tree", "-r", "--name-only", commit, "--", "packages"], repoRoot))
		.split("\n")
		.filter(candidate => CHANGELOG_PATH_PATTERN.test(candidate));
	const problems: string[] = [];
	const sourceByTreePath = new Map<string, string>();
	for (const { from, to } of renames) {
		const problem = !releasedPaths.includes(from)
			? `${from} is not a changelog of ${short}`
			: treePaths.includes(from)
				? `${from} is still a changelog of this tree`
				: !treePaths.includes(to)
					? `${to} is not a changelog of this tree`
					: releasedPaths.includes(to)
						? `${to} is a changelog of ${short} too`
						: sourceByTreePath.has(to) || [...sourceByTreePath.values()].includes(from)
							? "another --renamed names one of its changelogs"
							: undefined;
		if (problem === undefined) sourceByTreePath.set(to, from);
		else problems.push(`--renamed ${from} ${to}: ${problem}`);
	}
	const byTreePath = new Map<string, ReleasedChangelog>();
	for (const treePath of treePaths) {
		const source = sourceByTreePath.get(treePath) ?? (releasedPaths.includes(treePath) ? treePath : undefined);
		if (source === undefined) continue;
		byTreePath.set(treePath, { path: source, content: await git(["show", `${commit}:${source}`], repoRoot) });
	}
	const accounted = new Set([...byTreePath.values()].map(released => released.path));
	for (const releasedPath of releasedPaths.filter(candidate => !accounted.has(candidate))) {
		const pending = unreleasedItems(await git(["show", `${commit}:${releasedPath}`], repoRoot)).length;
		if (pending === 0) continue;
		problems.push(
			`${releasedPath}: ${short}'s [Unreleased] holds ${pending} bullet(s), and this tree has no such changelog. A ` +
				`deleted changelog stops the compose; for a moved one, give --renamed ${releasedPath} <its path in this tree>.`,
		);
	}
	return { byTreePath, problems };
}

/**
 * `git diff --unified=0` from `released` (the published commit's changelog) to the tree's at `treePath`, and how to
 * name that diff: `git diff <commit> -- <path>` for one path, a `--no-index` diff of the two files for a moved one.
 */
async function releasedFileDiff(
	repoRoot: string,
	commit: string,
	released: ReleasedChangelog,
	treePath: string,
): Promise<{ text: string; name: string }> {
	const short = commit.slice(0, 12);
	if (released.path === treePath) {
		return {
			text:
				(await gitMaybe(
					["diff", "--unified=0", "--no-color", "--no-ext-diff", commit, "--", treePath],
					repoRoot,
				)) ?? "",
			name: `git diff ${short} -- ${treePath}`,
		};
	}
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "fix-changelogs-"));
	try {
		const releasedFile = path.join(directory, "released.md");
		await Bun.write(releasedFile, released.content);
		const result =
			await $`git -c core.fsmonitor=false diff --no-index --unified=0 --no-color --no-ext-diff -- ${releasedFile} ${path.join(repoRoot, treePath)}`
				.cwd(repoRoot)
				.quiet()
				.nothrow();
		// --no-index exits 1 when the two files differ.
		return {
			text: result.exitCode <= 1 ? result.text() : "",
			name: `the diff of ${short}:${released.path} and ${treePath}`,
		};
	} finally {
		await fs.rm(directory, { recursive: true, force: true });
	}
}

export async function runChangelogFixer(options: RunChangelogFixerOptions = {}): Promise<RunChangelogFixerResult> {
	const repoRoot = await resolveRepoRoot(options.repoRoot);
	const since = await resolveSince(repoRoot, options.since);
	const paths = await changelogPaths(repoRoot);
	const addedItemLines = options.recover
		? new Map<string, Set<number>>()
		: collectPromotableAddedItemLines(await changelogDiff(repoRoot, since, paths));
	const historicalRecoveryByPath = options.recover
		? await collectHistoricalReleaseRecovery(repoRoot, paths)
		: new Map<string, HistoricalReleaseRecovery>();
	const changedFiles: ChangedChangelogSummary[] = [];
	const writes: { absolutePath: string; content: string }[] = [];
	let releaseSummary: ReleaseSummary | undefined;
	const missingReleasedItems: string[] = [];
	const refusedEdits: string[] = [];
	let releasedFiles: { byTreePath: Map<string, ReleasedChangelog>; problems: string[] } | undefined;
	if (options.release) {
		const commit = (
			await gitMaybe(["rev-parse", "--verify", "--quiet", `${options.release.commit}^{commit}`], repoRoot)
		)?.trim();
		if (!commit) throw new Error(`--released-at ${options.release.commit}: not a commit in ${repoRoot}`);
		releaseSummary = {
			title: options.release.version.replace(/^v/, ""),
			date: await releaseDate(repoRoot, options.release),
			commit,
			files: [],
		};
		releasedFiles = await releasedChangelogs(repoRoot, commit, paths, options.release.renames ?? []);
	}
	for (const edit of options.release?.edits ?? []) {
		if (!paths.includes(edit.path)) {
			refusedEdits.push(`${editArguments(edit)}: not a changelog (${CHANGELOG_GLOB}) of ${repoRoot}`);
		}
	}
	const archiveRepo = options.archiveRepo ?? ARCHIVE_REPO;

	for (const changelogPath of paths) {
		const absolutePath = path.join(repoRoot, changelogPath);
		const rawContent = await Bun.file(absolutePath).text();
		refuseCarriageReturn(changelogPath, rawContent);
		const { body: currentContent, archiveLink: existingArchiveLink } = splitArchiveFooter(rawContent);
		const historicalRecovery = historicalRecoveryByPath.get(changelogPath);
		const recoveredContent =
			historicalRecovery === undefined
				? currentContent
				: rebuildReleasedSectionsFromHistory(currentContent, historicalRecovery.sectionsByTitle);
		const result = fixChangelogContent(
			recoveredContent,
			addedItemLines.get(changelogPath) ?? new Set<number>(),
			historicalRecovery?.itemKeys ?? new Set<string>(),
		);

		let body = result.content;
		/** The section --release made in this file: the collapse keeps it, as it keeps [Unreleased]. */
		let newSectionTitle: string | undefined;
		if (releaseSummary) {
			const { commit, title } = releaseSummary;
			// The file as the published release left it, at its path then; a file it did not have released nothing.
			const releasedFile = releasedFiles?.byTreePath.get(changelogPath);
			const releasedContent = releasedFile?.content;
			const diff = releasedFile && (await releasedFileDiff(repoRoot, commit, releasedFile, changelogPath));
			const hints =
				releasedFile && diff ? readReleasedItemDiff(diff.text, releasedFile.content, rawContent) : undefined;
			let released: ReleasedChangelogContent;
			try {
				released = releaseChangelogContent(
					body,
					releasedContent === undefined
						? []
						: unreleasedItems(releasedContent).map(({ category, text }) => ({ category, text })),
					title,
					releaseSummary.date,
					(options.release?.edits ?? []).filter(edit => edit.path === changelogPath),
				);
			} catch (error) {
				throw new Error(`${changelogPath}: ${error instanceof Error ? error.message : String(error)}`);
			}
			for (const { edit, reason } of released.refusedEdits) refusedEdits.push(`${editArguments(edit)}: ${reason}`);
			for (const item of released.missingItems) {
				const key = categorizedKey(item);
				const hunks = hints?.hunks.get(key) ?? [];
				missingReleasedItems.push(
					[
						`${changelogPath}: ${item.text.replaceAll("\n", "\n    ")}`,
						`    (${item.category === "" ? "above the first category heading" : `under ### ${item.category}`})`,
						hunks.length === 0 ? `    (no hunk of ${diff?.name} changes it)` : `    ${diff?.name}:`,
						...hunks.flatMap(hunk => hunk.split("\n").map(line => `      ${line}`)),
						...(hints?.suggestions.get(key) ?? []).flatMap(suggestion => [
							`    suggested, word overlap ${suggestion.score.toFixed(2)} (check the member's own diff first):`,
							`      ${editArguments({ path: changelogPath, fromCategory: item.category, from: item.text, toCategory: suggestion.category, to: suggestion.text })}`,
						]),
					].join("\n"),
				);
			}
			releaseSummary.files.push({
				path: changelogPath,
				movedItems: released.movedItems,
				editedItems: released.editedItems,
			});
			if (released.movedItems > 0) newSectionTitle = title;
			body = released.content;
		}
		let archiveLink = existingArchiveLink;
		let collapsedReleases = 0;
		const maxBytes = options.maxBytes ?? MAX_CHANGELOG_BYTES;
		const projectedBytes =
			Buffer.byteLength(body, "utf8") + (archiveLink ? Buffer.byteLength(`\n${archiveLink}\n`, "utf8") : 0);
		if (projectedBytes > maxBytes) {
			// The last commit touching this file must hold every section being collapsed
			// (plus any earlier footer, chaining further back); it is checked below.
			const archiveCommit = (await gitMaybe(["rev-list", "-1", "HEAD", "--", changelogPath], repoRoot))?.trim();
			if (archiveCommit) {
				const candidateLink = archiveLinkLine(changelogPath, archiveCommit, archiveRepo);
				const newSectionIndex =
					newSectionTitle === undefined
						? -1
						: parseChangelog(body).sections.findIndex(section => section.title === newSectionTitle);
				const collapsed = collapseChangelogTail(
					body,
					candidateLink,
					maxBytes,
					Math.max(MIN_KEPT_RELEASES_BY_PATH[changelogPath] ?? 1, newSectionIndex),
				);
				if (collapsed.collapsedReleases > 0) {
					const archived = (await gitMaybe(["show", `${archiveCommit}:${changelogPath}`], repoRoot)) ?? "";
					const unheld = sectionsNotArchivedExactly(body, collapsed.content, archived);
					if (unheld.length > 0) {
						throw new Error(
							`${changelogPath}: the collapse would archive ${unheld.map(title => `[${title}]`).join(", ")}, which ` +
								`${archiveCommit.slice(0, 12)} (the last commit to touch the file, the archive link's target) ` +
								"does not hold with exactly the same bullets; commit the changelog, then run again. Nothing was written.",
						);
					}
					body = collapsed.content;
					collapsedReleases = collapsed.collapsedReleases;
					archiveLink = candidateLink;
				}
			}
		}

		const finalContent = archiveLink ? appendArchiveFooter(body, archiveLink) : body;
		if (finalContent === rawContent) continue;

		changedFiles.push({
			path: changelogPath,
			promotedItems: result.promotedItems,
			mergedDuplicateHeadings: result.mergedDuplicateHeadings,
			droppedReleasedDuplicates: result.droppedReleasedDuplicates,
			removedEmptyHeadings: result.removedEmptyHeadings,
			collapsedReleases,
		});

		writes.push({ absolutePath, content: finalContent });
	}

	const missingChangelogs = releasedFiles?.problems ?? [];
	if (releaseSummary && (missingReleasedItems.length > 0 || refusedEdits.length > 0 || missingChangelogs.length > 0)) {
		const { title, commit } = releaseSummary;
		throw new Error(
			[
				...(missingReleasedItems.length === 0
					? []
					: [
							`--release ${title}: ${missingReleasedItems.length} bullet(s) of ${commit.slice(0, 12)}'s [Unreleased] are not in this tree's [Unreleased] with the same category and text, and no --edit pairs them. --release moves a changed bullet only under an --edit; the diff below only suggests pairs. For a bullet a later member edited, check the member's own diff of the file, then give --edit <changelog> <released category> <released text> <tree category> <tree text>. A deleted bullet stops the compose:`,
							...missingReleasedItems.map(item => `  ${item}`),
						]),
				...refusedEdits,
				...missingChangelogs,
				"Nothing was written.",
			].join("\n"),
		);
	}
	if (options.write !== false) {
		for (const { absolutePath, content } of writes) await Bun.write(absolutePath, content);
	}

	return { since, changedFiles, release: releaseSummary };
}

/** Add each item of `section` to `counts` as `(category) text`; an item above any category heading counts under `()`. */
function addSectionItemCounts(section: ReleaseSection, counts: Map<string, number>): Map<string, number> {
	for (const { category, text } of sectionItems(section)) {
		const key = `(${category}) ${text}`;
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return counts;
}

/** Whether two `(category) text` multisets are equal. */
function sameCounts(left: ReadonlyMap<string, number>, right: ReadonlyMap<string, number>): boolean {
	return left.size === right.size && [...left].every(([key, count]) => right.get(key) === count);
}

/**
 * Titles of the sections `body` holds and `collapsedBody` does not (what a collapse archives) for which
 * `archived`, the archive link's target, has no same-titled section holding exactly their bullets, each as many
 * times: the footer replaces those sections, so the target must hold them as they are, no bullet more or fewer.
 */
function sectionsNotArchivedExactly(body: string, collapsedBody: string, archived: string): string[] {
	const kept = new Set(parseChangelog(collapsedBody).sections.map(section => section.title));
	const archivedSections = parseChangelog(splitArchiveFooter(archived).body).sections;
	return parseChangelog(body)
		.sections.filter(section => {
			if (kept.has(section.title)) return false;
			const target = archivedSections.find(candidate => candidate.title === section.title);
			return (
				!target || !sameCounts(addSectionItemCounts(target, new Map()), addSectionItemCounts(section, new Map()))
			);
		})
		.map(section => section.title);
}

/**
 * How the bullets of `after` differ from `before`'s, each file counted as one multiset over all its sections (the
 * archive footer aside): one line per `(category) text` whose count changed, sorted. Empty when bullets only
 * moved between sections.
 */
export function bulletMultisetChanges(before: string, after: string): string[] {
	const [beforeCounts, afterCounts] = [before, after].map(content => {
		const counts = new Map<string, number>();
		for (const section of parseChangelog(splitArchiveFooter(content).body).sections) {
			addSectionItemCounts(section, counts);
		}
		return counts;
	}) as [Map<string, number>, Map<string, number>];
	return [...new Set([...beforeCounts.keys(), ...afterCounts.keys()])]
		.filter(key => beforeCounts.get(key) !== afterCounts.get(key))
		.sort()
		.map(key => `${key}: ${beforeCounts.get(key) ?? 0} before, ${afterCounts.get(key) ?? 0} after`);
}

/** One release section of a changelog body, byte for byte: its heading line and its text from the heading to its last non-empty line. */
interface RawSection {
	title: string;
	heading: string;
	text: string;
}

/**
 * A changelog body split at its release headings, byte for byte (no line ending is normalized, no line trimmed): the
 * text above the first heading and each section, both up to their last non-empty line. `canonical` says whether the
 * body is exactly those parts joined by one empty line and ended by one newline, as {@link renderChangelog} writes
 * it, so that no byte of the body lies outside them.
 */
function rawSections(body: string): { prefix: string; sections: RawSection[]; canonical: boolean } {
	const lines = body.split("\n");
	const starts = lines.flatMap((line, index) => (isReleaseHeading(line) ? [index] : []));
	const text = (from: number, to: number) => {
		let end = to;
		while (end > from && lines[end - 1] === "") end--;
		return lines.slice(from, end).join("\n");
	};
	const prefix = text(0, starts[0] ?? lines.length);
	const sections = starts.map((start, index) => ({
		title: parseReleaseTitle(lines[start] ?? ""),
		heading: lines[start] ?? "",
		text: text(start, starts[index + 1] ?? lines.length),
	}));
	const parts = [...(prefix === "" ? [] : [prefix]), ...sections.map(section => section.text)];
	return { prefix, sections, canonical: body === `${parts.join("\n\n")}\n` };
}

/** `(category) text` counts over every bullet of the given section texts. */
function sectionTextCounts(texts: readonly string[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const text of texts) {
		for (const section of parseChangelog(text).sections) addSectionItemCounts(section, counts);
	}
	return counts;
}

function countTotal(counts: ReadonlyMap<string, number>): number {
	return [...counts.values()].reduce((total, count) => total + count, 0);
}

/** One changelog's numbers in {@link verifyCompose}: where the merge's `[Unreleased]` bullets went, and the rest. */
export interface ComposeFileSummary {
	path: string;
	/** Bullets in the merge's `[Unreleased]`. */
	mergeUnreleased: number;
	/** Bullets of the new sections the tree still holds. */
	keptNew: number;
	/** Bullets in the tree's `[Unreleased]`. */
	unreleased: number;
	/** Bullets of the new sections the collapse archived (held by the new footer's target). */
	archivedNew: number;
	/** The merge's sections other than `[Unreleased]`, how many the tree holds as they were, how many the target does. */
	earlier: number;
	earlierKept: number;
	earlierArchived: number;
	newSections: number;
	footer: "unchanged" | "added";
	bytes: number;
}

export interface ComposeVerification {
	merge: string;
	/** Every difference from what a compose's CHANGELOG step may do; empty when the tree passes. */
	problems: string[];
	files: ComposeFileSummary[];
}

/** The repository a new archive footer must link for `--verify-compose`: the fork's compose publishes there. */
const FORK_ARCHIVE_REPO = "cybermonklabs/oh-my-pi";

/**
 * The commit a collapse in this compose links: the newest commit reachable from HEAD that changed `changelogPath`
 * and still ends in the merge's archive footer (`mergeFooter`), so before the collapse, committed or not.
 */
async function lastCommitBeforeCollapse(
	repoRoot: string,
	changelogPath: string,
	mergeFooter: string | undefined,
): Promise<string | undefined> {
	for (const commit of (await git(["rev-list", "-n", "16", "HEAD", "--", changelogPath], repoRoot)).split("\n")) {
		if (commit === "") continue;
		const content = await gitMaybe(["show", `${commit}:${changelogPath}`], repoRoot);
		if (content !== undefined && splitArchiveFooter(content).archiveLink === mergeFooter) return commit;
	}
	return undefined;
}

/**
 * What is wrong with the headings of the sections a compose added to `changelogPath` (`added`, kept or archived).
 * With `release` (`--release`), the only new section allowed is `## [<title>] - <date>`, the date one of
 * `release.dates`. Without it (the backfill), each must be `## [<version>-sami.<stamp>] - <the stamp's date>` for a
 * `v<title>` tag of this clone; {@link placementProblems} checks what each holds.
 */
async function newSectionProblems(
	repoRoot: string,
	changelogPath: string,
	added: readonly RawSection[],
	release: { title: string; dates: readonly string[] } | undefined,
): Promise<string[]> {
	const problems: string[] = [];
	const seen = new Set<string>();
	for (const { title, heading } of added) {
		const name = `new section [${title}]`;
		if (seen.has(title)) problems.push(`${name}: there is more than one`);
		seen.add(title);
		if (release !== undefined) {
			if (title !== release.title) {
				problems.push(
					`${name}: with --release, the only new section is "## [${release.title}] - <date>", not "${heading}"`,
				);
			} else if (!release.dates.some(date => heading === `## [${title}] - ${date}`)) {
				problems.push(
					`${name}: heading "${heading}", not "## [${title}] - <date>" with <date> ${release.dates.join(" or ")} (the version's stamp date or the released commit's UTC commit date)`,
				);
			}
			continue;
		}
		const stamp = title.match(/^\d+\.\d+\.\d+-sami\.(\d{4})(\d{2})(\d{2})-\d{6}$/);
		if (!stamp) {
			problems.push(`${name}: not a <version>-sami.<YYYYMMDD-HHMMSS> title, so no sami tag placed it`);
			continue;
		}
		if ((await gitMaybe(["cat-file", "-e", `refs/tags/v${title}:${changelogPath}`], repoRoot)) === undefined) {
			problems.push(`${name}: no tag v${title} here (with ${changelogPath}), so the backfill did not place it`);
			continue;
		}
		const expectedHeading = `## [${title}] - ${stamp[1]}-${stamp[2]}-${stamp[3]}`;
		if (heading !== expectedHeading) problems.push(`${name}: heading "${heading}", not "${expectedHeading}"`);
	}
	return problems;
}

/** How many bullets of each whole text (any category) the given section texts hold. */
function textCounts(texts: readonly string[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const text of texts) {
		for (const section of parseChangelog(text).sections) {
			for (const entry of sectionItems(section)) counts.set(entry.text, (counts.get(entry.text) ?? 0) + 1);
		}
	}
	return counts;
}

/**
 * The backfill's placement, checked: for each text of the merge's `[Unreleased]` (`atMerge`, c copies) and each sami
 * tag in stamp order, that tag's section holds min(c, the most copies any tag up to it carried) minus what the tags
 * before it hold, and `[Unreleased]` keeps c minus min(c, the most any tag carried). `carried(index)` is tag
 * `index`'s `[Unreleased]` counts by text; `held` maps each new section's title (kept or archived) to its counts by
 * text, and `unreleased` is the tree's `[Unreleased]`. One line per section and text that differs.
 */
function placementProblems(
	atMerge: ReadonlyMap<string, number>,
	tags: readonly SamiTag[],
	carried: (index: number) => ReadonlyMap<string, number> | undefined,
	held: ReadonlyMap<string, ReadonlyMap<string, number>>,
	unreleased: ReadonlyMap<string, number>,
): string[] {
	const expected = new Map<string, Map<string, number>>();
	const left = new Map<string, number>();
	for (const [text, copies] of atMerge) {
		let most = 0;
		let placed = 0;
		for (const [index, { title }] of tags.entries()) {
			most = Math.max(most, carried(index)?.get(text) ?? 0);
			const upTo = Math.min(copies, most);
			if (upTo > placed) {
				const counts = expected.get(title) ?? new Map<string, number>();
				expected.set(title, counts.set(text, upTo - placed));
				placed = upTo;
			}
		}
		if (copies > placed) left.set(text, copies - placed);
	}
	const problems: string[] = [];
	const compare = (
		title: string,
		have: ReadonlyMap<string, number>,
		want: ReadonlyMap<string, number>,
		verb: string,
	) => {
		for (const text of [...new Set([...have.keys(), ...want.keys()])].sort()) {
			if ((have.get(text) ?? 0) === (want.get(text) ?? 0)) continue;
			problems.push(
				`[${title}] holds ${text} ${have.get(text) ?? 0} time(s); the earliest sami tag that carried each copy ${verb} ${want.get(text) ?? 0} there`,
			);
		}
	};
	for (const title of new Set([...expected.keys(), ...held.keys()])) {
		compare(title, held.get(title) ?? new Map(), expected.get(title) ?? new Map(), "puts");
	}
	compare("Unreleased", unreleased, left, "leaves");
	return problems;
}

/**
 * Compare the tree (the working tree, committed or not) with `merge`, the release merge before the CHANGELOG step
 * (`--backfill-sami-sections` and its collapse, or `--release` and its collapse). It passes only when: no file but
 * a package `CHANGELOG.md` changed; no changelog holds a CR byte, and each changed one is laid out exactly as the
 * fixer writes it, in the tree and at the merge, so that the bytes between sections are the same too; each keeps its
 * text above the first release heading byte for byte; exactly one `[Unreleased]` stays; the sections are in the
 * fixer's order (`[Unreleased]`, then newest first); each section of the merge other than `[Unreleased]` is in the
 * tree byte for byte, in the merge's order, or, when the footer changed, byte for byte in the new footer's target and
 * not in the tree; a new footer links {@link FORK_ARCHIVE_REPO} at the last commit to change the file before the
 * collapse, archives at least one section, and its target ends in the merge's footer (the chain of archives holds);
 * each new section has a heading the step may write ({@link newSectionProblems}); the merge's `[Unreleased]` bullets
 * equal, as a multiset of (category, whole text), the bullets of the tree's `[Unreleased]` and of every new section,
 * kept or archived; each file is at most {@link MAX_CHANGELOG_BYTES}. Without `release` (the backfill), each new
 * section and `[Unreleased]` hold what the earliest sami tag rule gives them ({@link placementProblems}). With
 * `release`, every changelog of the released commit whose `[Unreleased]` holds bullets is in the tree, at its path or
 * a `--renamed` one ({@link releasedChangelogs}); `--release` on the merge's file, with the same `--edit`s, refuses
 * nothing ({@link releaseChangelogContent}: a released bullet no match or edit pairs, an edit that pairs nothing); and
 * the release's section holds exactly the bullets it moves there, as a multiset of (category, whole text).
 */
export async function verifyCompose(options: {
	repoRoot?: string;
	merge: string;
	release?: ReleaseOptions;
}): Promise<ComposeVerification> {
	const repoRoot = await resolveRepoRoot(options.repoRoot);
	const merge = (await gitMaybe(["rev-parse", "--verify", "--quiet", `${options.merge}^{commit}`], repoRoot))?.trim();
	if (!merge) throw new Error(`--verify-compose ${options.merge}: not a commit in ${repoRoot}`);
	const release = options.release;
	const releasedAt = release
		? (await gitMaybe(["rev-parse", "--verify", "--quiet", `${release.commit}^{commit}`], repoRoot))?.trim()
		: undefined;
	if (release && !releasedAt) {
		throw new Error(`--released-at ${release.commit}: not a commit in ${repoRoot}`);
	}
	const releaseTitle = release?.version.replace(/^v/, "");
	const problems: string[] = [];
	for (const changed of (await git(["diff", "--name-only", "--no-renames", merge], repoRoot)).split("\n")) {
		if (changed !== "" && !CHANGELOG_PATH_PATTERN.test(changed)) {
			problems.push(`${changed}: changed, and is not a package CHANGELOG.md`);
		}
	}
	const mergePaths = (await git(["ls-tree", "-r", "--name-only", merge, "--", "packages"], repoRoot))
		.split("\n")
		.filter(changelogPath => CHANGELOG_PATH_PATTERN.test(changelogPath));
	const treePaths = await changelogPaths(repoRoot);
	for (const changelogPath of mergePaths.filter(candidate => !treePaths.includes(candidate))) {
		problems.push(`${changelogPath}: in the merge, not in the tree`);
	}
	for (const changelogPath of treePaths.filter(candidate => !mergePaths.includes(candidate))) {
		problems.push(`${changelogPath}: in the tree, not in the merge`);
	}
	for (const edit of release?.edits ?? []) {
		if (!treePaths.includes(edit.path)) problems.push(`${editArguments(edit)}: not a changelog of the tree`);
	}
	const releasedFiles =
		release && releasedAt
			? await releasedChangelogs(repoRoot, releasedAt, treePaths, release.renames ?? [])
			: undefined;
	problems.push(...(releasedFiles?.problems ?? []));
	// --released-on is not taken here: the heading is the version's stamp date or the released commit's date.
	const releaseHeading =
		release && releasedAt && releaseTitle !== undefined
			? {
					title: releaseTitle,
					dates: [
						...new Set(
							[stampDate(release.version), await commitUtcDate(repoRoot, releasedAt)].filter(
								(date): date is string => date !== undefined,
							),
						),
					],
				}
			: undefined;
	// The backfill's rule needs each sami tag's [Unreleased]; --release adds one section it checks bullet by bullet.
	const tags = release ? [] : await samiTags(repoRoot);
	const countsAt = await samiTagCounts(repoRoot, tags, treePaths);

	const files: ComposeFileSummary[] = [];
	for (const changelogPath of treePaths.filter(candidate => mergePaths.includes(candidate))) {
		const problem = (text: string) => problems.push(`${changelogPath}: ${text}`);
		const mergeRaw = await git(["show", `${merge}:${changelogPath}`], repoRoot);
		const treeRaw = await Bun.file(path.join(repoRoot, changelogPath)).text();
		const mergeFile = splitArchiveFooter(mergeRaw);
		const treeFile = splitArchiveFooter(treeRaw);
		const mergeDocument = rawSections(mergeFile.body);
		const treeDocument = rawSections(treeFile.body);
		if (treeRaw.includes("\r")) problem("holds a CR byte; no changelog the fixer writes has one");
		else if (
			treeRaw !== mergeRaw &&
			(!treeDocument.canonical ||
				treeRaw !==
					(treeFile.archiveLink ? appendArchiveFooter(treeFile.body, treeFile.archiveLink) : treeFile.body))
		) {
			problem(
				"not laid out as the fixer writes a changelog: the text above the first heading, each section and the archive footer, joined by one empty line, ending in one newline",
			);
		}
		if (
			treeRaw !== mergeRaw &&
			(!mergeDocument.canonical ||
				mergeRaw !==
					(mergeFile.archiveLink ? appendArchiveFooter(mergeFile.body, mergeFile.archiveLink) : mergeFile.body))
		) {
			problem(
				"the merge's file is not laid out as the fixer writes a changelog, so the step rewrote bytes between its sections or around its footer; lay it out in a commit of its own before the compose",
			);
		}
		if (treeDocument.prefix !== mergeDocument.prefix) {
			problem("the text above the first release heading differs from the merge's");
		}
		const titles = treeDocument.sections.map(section => section.title);
		const unreleasedSections = titles.filter(title => title === "Unreleased").length;
		if (unreleasedSections === 0 && mergeDocument.sections.some(section => section.title === "Unreleased")) {
			problem("[Unreleased] is in the merge, not in the tree");
		} else if (unreleasedSections > 1) problem(`${unreleasedSections} [Unreleased] sections, not one`);
		const fixerOrder = [
			...titles.filter(title => title === "Unreleased"),
			...titles.filter(title => title !== "Unreleased").sort(compareVersionTitlesDesc),
		];
		if (fixerOrder.join("\0") !== titles.join("\0")) {
			problem(
				`the sections are not in the fixer's order ([Unreleased], then newest first): ${titles.map(title => `[${title}]`).join(", ")}`,
			);
		}
		const treeTitles = new Set(titles);

		// The sections the new footer replaces: its target's released sections the tree no longer has.
		let archived: RawSection[] = [];
		let footerRead = false;
		const footer = treeFile.archiveLink === mergeFile.archiveLink ? "unchanged" : "added";
		if (footer === "added") {
			const link = treeFile.archiveLink?.match(
				/^Older entries are archived in \[([^\]]+)@([0-9a-f]+)\]\((https:\/\/github\.com\/[^/]+\/[^/]+)\/blob\/([0-9a-f]{40})\/([^)]+)\)\.$/,
			);
			const target = link?.[4];
			if (!treeFile.archiveLink) problem("the merge's archive footer is gone");
			else if (
				!link ||
				!target ||
				link[1] !== changelogPath ||
				link[5] !== changelogPath ||
				!target.startsWith(link[2] ?? "-")
			) {
				problem(`the archive footer does not link a commit's ${changelogPath}: ${treeFile.archiveLink}`);
			} else {
				const forkUrl = `https://github.com/${FORK_ARCHIVE_REPO}`;
				if (link[3] !== forkUrl) problem(`the archive footer links ${link[3]}, not ${forkUrl}`);
				const expected = await lastCommitBeforeCollapse(repoRoot, changelogPath, mergeFile.archiveLink);
				if (target !== expected) {
					problem(
						`the archive footer links ${target.slice(0, 12)}, not ${expected?.slice(0, 12) ?? "(no commit)"} (the last commit to change the file before the collapse)`,
					);
				}
				const targetRaw = await gitMaybe(["show", `${target}:${changelogPath}`], repoRoot);
				if (targetRaw === undefined) problem(`the archive footer's commit ${target.slice(0, 12)} is not here`);
				else {
					const targetFile = splitArchiveFooter(targetRaw);
					if (targetFile.archiveLink !== mergeFile.archiveLink) {
						problem(
							`the archive footer's commit ${target.slice(0, 12)} does not end in the merge's archive footer, so the chain of archived releases breaks`,
						);
					}
					footerRead = true;
					archived = rawSections(targetFile.body).sections.filter(
						section => section.title !== "Unreleased" && !treeTitles.has(section.title),
					);
				}
			}
		}

		// Each earlier section of the merge, kept or archived byte for byte; what is left over is new.
		const treeLeft = treeDocument.sections.filter(section => section.title !== "Unreleased");
		const archivedLeft = [...archived];
		const earlier = mergeDocument.sections.filter(section => section.title !== "Unreleased");
		const keptTitles: string[] = [];
		let earlierArchived = 0;
		const takeFrom = (sections: RawSection[], wanted: (section: RawSection) => boolean) => {
			const index = sections.findIndex(wanted);
			if (index !== -1) sections.splice(index, 1);
			return index !== -1;
		};
		for (const { title, text } of earlier) {
			if (takeFrom(treeLeft, candidate => candidate.text === text)) keptTitles.push(title);
			else if (takeFrom(archivedLeft, candidate => candidate.text === text)) earlierArchived++;
			else if (takeFrom(treeLeft, candidate => candidate.title === title))
				problem(`[${title}] differs from the merge's`);
			else if (takeFrom(archivedLeft, candidate => candidate.title === title)) {
				problem(`[${title}] is archived with other bytes than the merge's`);
			} else problem(`[${title}] is in the merge, but neither in the tree nor in its archive footer's commit`);
		}
		const kept = new Set(keptTitles);
		const treeOrder = treeDocument.sections.map(section => section.title).filter(title => kept.has(title));
		if (treeOrder.join("\0") !== keptTitles.join("\0")) {
			problem(
				`the sections kept from the merge are in another order: ${treeOrder.map(title => `[${title}]`).join(", ")}`,
			);
		}
		if (footerRead && earlierArchived === 0 && archivedLeft.length === 0) {
			problem("the archive footer is new, but archives no section");
		}
		for (const text of await newSectionProblems(
			repoRoot,
			changelogPath,
			[...treeLeft, ...archivedLeft],
			releaseHeading,
		)) {
			problem(text);
		}
		const unreleasedTexts = (document: { sections: readonly RawSection[] }) =>
			document.sections.filter(section => section.title === "Unreleased").map(section => section.text);
		if (!release) {
			const held = new Map<string, Map<string, number>>();
			for (const section of [...treeLeft, ...archivedLeft]) held.set(section.title, textCounts([section.text]));
			for (const text of placementProblems(
				textCounts(unreleasedTexts(mergeDocument)),
				tags,
				index => countsAt(index, changelogPath)?.byText,
				held,
				textCounts(unreleasedTexts(treeDocument)),
			)) {
				problem(text);
			}
		}

		const mergeUnreleased = sectionTextCounts(unreleasedTexts(mergeDocument));
		const unreleased = sectionTextCounts(unreleasedTexts(treeDocument));
		const keptNew = sectionTextCounts(treeLeft.map(section => section.text));
		const archivedNew = sectionTextCounts(archivedLeft.map(section => section.text));
		const after = new Map(unreleased);
		for (const counts of [keptNew, archivedNew]) {
			for (const [key, count] of counts) after.set(key, (after.get(key) ?? 0) + count);
		}
		for (const key of [...new Set([...mergeUnreleased.keys(), ...after.keys()])].sort()) {
			if (mergeUnreleased.get(key) !== after.get(key)) {
				problem(`${key}: ${mergeUnreleased.get(key) ?? 0} at the merge, ${after.get(key) ?? 0} after`);
			}
		}

		if (release && releasedAt && releaseTitle !== undefined) {
			// --release on the merge's file with the same --edits: what it refuses, and the section it makes.
			const releasedFile = releasedFiles?.byTreePath.get(changelogPath);
			const releasedItems = releasedFile
				? unreleasedItems(releasedFile.content).map(({ category, text }) => ({ category, text }))
				: [];
			let expected = new Map<string, number>();
			try {
				const simulated = releaseChangelogContent(
					mergeFile.body,
					releasedItems,
					releaseTitle,
					releaseHeading?.dates[0] ?? "",
					(release.edits ?? []).filter(edit => edit.path === changelogPath),
				);
				for (const { edit, reason } of simulated.refusedEdits) problem(`${editArguments(edit)}: ${reason}`);
				for (const { category, text } of simulated.missingItems) {
					problem(
						`${releasedAt.slice(0, 12)}'s [Unreleased] bullet (${category}) ${text} is not in the merge's [Unreleased] with that category and text, and no --edit pairs it: --release refuses it`,
					);
				}
				const section = parseChangelog(simulated.content).sections.find(
					candidate => candidate.title === releaseTitle,
				);
				if (section) expected = addSectionItemCounts(section, expected);
			} catch (error) {
				problem(`--release on the merge's file: ${error instanceof Error ? error.message : String(error)}`);
			}
			const section = [...treeLeft, ...archivedLeft].find(candidate => candidate.title === releaseTitle);
			const held = section ? sectionTextCounts([section.text]) : new Map<string, number>();
			for (const key of [...new Set([...expected.keys(), ...held.keys()])].sort()) {
				if ((expected.get(key) ?? 0) !== (held.get(key) ?? 0)) {
					problem(
						`[${releaseTitle}] holds ${key} ${held.get(key) ?? 0} time(s), expected ${expected.get(key) ?? 0}`,
					);
				}
			}
		}

		const bytes = Buffer.byteLength(treeRaw, "utf8");
		if (bytes > MAX_CHANGELOG_BYTES) problem(`${bytes} bytes, over the ${MAX_CHANGELOG_BYTES}-byte ceiling`);
		files.push({
			path: changelogPath,
			mergeUnreleased: countTotal(mergeUnreleased),
			keptNew: countTotal(keptNew),
			unreleased: countTotal(unreleased),
			archivedNew: countTotal(archivedNew),
			earlier: earlier.length,
			earlierKept: keptTitles.length,
			earlierArchived,
			newSections: treeLeft.length + archivedLeft.length,
			footer,
			bytes,
		});
	}
	return { merge, problems, files };
}

const SAMI_TAG_PATTERN = /^v(\d+\.\d+\.\d+-sami\.(\d{4})(\d{2})(\d{2})-(\d{6}))$/;

/** The contents of `blobs`, by id, from one `git cat-file --batch`. */
async function readBlobs(repoRoot: string, blobs: readonly string[]): Promise<Map<string, string>> {
	const contents = new Map<string, string>();
	if (blobs.length === 0) return contents;
	const request = Buffer.from(blobs.map(blob => `${blob}\n`).join(""));
	const output = Buffer.from(
		await $`git -c core.fsmonitor=false cat-file --batch < ${request}`.cwd(repoRoot).quiet().arrayBuffer(),
	);
	let offset = 0;
	for (const blob of blobs) {
		const headerEnd = output.indexOf(10, offset);
		const [, type, size] = output.toString("utf8", offset, headerEnd).split(" ");
		if (type !== "blob") throw new Error(`git cat-file --batch: ${blob} is not a blob`);
		const start = headerEnd + 1;
		contents.set(blob, output.toString("utf8", start, start + Number(size)));
		offset = start + Number(size) + 1;
	}
	return contents;
}

/** A `v<title>` sami tag: `title` is `<version>-sami.<YYYYMMDD-HHMMSS>`, `date` its stamp's day, `stamp` its digits. */
interface SamiTag {
	tag: string;
	title: string;
	date: string;
	stamp: string;
}

/** The clone's sami tags, oldest stamp first (two of one stamp by name): the order the backfill gives out copies in. */
async function samiTags(repoRoot: string): Promise<SamiTag[]> {
	return (await git(["tag", "-l", "v*-sami.*"], repoRoot))
		.split("\n")
		.flatMap(line => {
			const tag = line.trim();
			const match = tag.match(SAMI_TAG_PATTERN);
			if (!match) return [];
			const [, title = "", year, month, day, time] = match;
			return [{ tag, title, date: `${year}-${month}-${day}`, stamp: `${year}${month}${day}${time}` }];
		})
		.sort((left, right) => left.stamp.localeCompare(right.stamp) || left.tag.localeCompare(right.tag));
}

/** A changelog's `[Unreleased]` bullets, counted by whole text and by (category, whole text). */
interface UnreleasedCounts {
	byText: Map<string, number>;
	byCategory: Map<string, number>;
}

/**
 * Each tag's `[Unreleased]` counts of each changelog of `paths`, read with one `git ls-tree` per tag and one
 * `git cat-file --batch`: `(index, path)` gives tag `index`'s, undefined when that tag has no such file.
 */
async function samiTagCounts(
	repoRoot: string,
	tags: readonly SamiTag[],
	paths: readonly string[],
): Promise<(index: number, changelogPath: string) => UnreleasedCounts | undefined> {
	const blobsByTag: Map<string, string>[] = [];
	for (const { tag } of paths.length === 0 ? [] : tags) {
		const blobs = new Map<string, string>();
		for (const line of (await git(["ls-tree", tag, "--", ...paths], repoRoot)).split("\n")) {
			const match = line.match(/^\d+ blob ([0-9a-f]+)\t(.+)$/);
			if (match?.[1] && match[2]) blobs.set(match[2], match[1]);
		}
		blobsByTag.push(blobs);
	}
	const countsByBlob = new Map<string, UnreleasedCounts>();
	for (const [blob, content] of await readBlobs(repoRoot, [
		...new Set(blobsByTag.flatMap(blobs => [...blobs.values()])),
	])) {
		const byText = new Map<string, number>();
		const byCategory = new Map<string, number>();
		for (const entry of unreleasedItems(content)) {
			byText.set(entry.text, (byText.get(entry.text) ?? 0) + 1);
			byCategory.set(categorizedKey(entry), (byCategory.get(categorizedKey(entry)) ?? 0) + 1);
		}
		countsByBlob.set(blob, { byText, byCategory });
	}
	return (index, changelogPath) => {
		const blob = blobsByTag[index]?.get(changelogPath);
		return blob === undefined ? undefined : countsByBlob.get(blob);
	};
}

/**
 * Split each changelog's `[Unreleased]` into sami sections, once, before `--release` takes over: each bullet
 * moves into `## [<version>-sami.<stamp>] - <date>`, named for the earliest `v<version>-sami.<YYYYMMDD-HHMMSS>`
 * tag (by its stamp) whose own `[Unreleased]` held its text (above the first category heading or under any
 * category heading) at least as many times as this copy's place among the copies: the n-th copy of a text goes to
 * the first release that carried n. Which copy takes a release's place goes by category: the copies under a
 * category the release carried that text under come first, then the others in file order. So a newer identical
 * bullet in another category stays in `[Unreleased]` while the copy the release carried takes its section, and a
 * bullet a later member moved to another category still keeps the release that first carried it (its first
 * appearance), under its category now. A bullet no tag carried (a newer one, or an edit no release carried) stays
 * in `[Unreleased]`. Text, not blame, places a bullet, so a line a merge or a squash rewrote takes the release that
 * first carried its text. Refuses a changelog with a CR byte or a sami section, a repository with no sami tag and,
 * with `tagsRemote`, a clone whose sami tags are not exactly that remote's by name and commit; before anything is
 * written it checks that each file keeps every bullet ({@link bulletMultisetChanges}) and its archive footer. It
 * does not collapse: commit its output, then a plain run collapses behind a link to that commit.
 */
export async function runSamiSectionBackfill(
	options: { repoRoot?: string; write?: boolean; tagsRemote?: string } = {},
): Promise<SamiBackfillResult> {
	const repoRoot = await resolveRepoRoot(options.repoRoot);
	const paths = await changelogPaths(repoRoot);
	const tags = await samiTags(repoRoot);
	if (options.tagsRemote !== undefined) {
		// A tag's commit, peeled through every annotated tag between (`^{commit}`), as ls-remote's `^{}` line is.
		const peeled =
			tags.length === 0
				? []
				: (await git(["rev-parse", ...tags.map(({ tag }) => `refs/tags/${tag}^{commit}`)], repoRoot))
						.trim()
						.split("\n");
		const localTargets = new Map(tags.map(({ tag }, index) => [tag, peeled[index] ?? ""]));
		const remoteTargets = new Map<string, string>();
		for (const line of (await git(["ls-remote", "--tags", options.tagsRemote], repoRoot)).split("\n")) {
			const [object = "", ref = ""] = line.split("\t");
			const name = ref.replace(/^refs\/tags\//, "").replace(/\^\{\}$/, "");
			if (!SAMI_TAG_PATTERN.test(name)) continue;
			if (ref.endsWith("^{}") || !remoteTargets.has(name)) remoteTargets.set(name, object);
		}
		const missing = [...remoteTargets.keys()].filter(tag => !localTargets.has(tag)).sort();
		const extra = [...localTargets.keys()].filter(tag => !remoteTargets.has(tag)).sort();
		const moved = [...localTargets]
			.filter(([tag, target]) => remoteTargets.has(tag) && remoteTargets.get(tag) !== target)
			.map(([tag]) => tag)
			.sort();
		if (missing.length > 0 || extra.length > 0 || moved.length > 0) {
			throw new Error(
				[
					`${options.tagsRemote} has ${remoteTargets.size} sami tag(s), this clone ${localTargets.size}, ${moved.length} of the same name on another commit; nothing was written.`,
					...missing.map(tag => `  only on ${options.tagsRemote}: ${tag}`),
					...extra.map(tag => `  only in this clone: ${tag}`),
					...moved.map(
						tag =>
							`  ${tag}: ${localTargets.get(tag)?.slice(0, 12)} in this clone, ${remoteTargets.get(tag)?.slice(0, 12)} on ${options.tagsRemote}`,
					),
					`Fetch them (git fetch --tags --force ${options.tagsRemote}); delete a tag ${options.tagsRemote} does not have.`,
				].join("\n"),
			);
		}
	}
	if (tags.length === 0)
		throw new Error(`no v<version>-sami.<YYYYMMDD-HHMMSS> tag in ${repoRoot}: fetch the tags first`);
	if (paths.length === 0) throw new Error(`no ${CHANGELOG_GLOB} in ${repoRoot}`);
	const countsAt = await samiTagCounts(repoRoot, tags, paths);

	const files: SamiBackfillFile[] = [];
	const writes: { absolutePath: string; content: string }[] = [];
	for (const changelogPath of paths) {
		const absolutePath = path.join(repoRoot, changelogPath);
		const rawContent = await Bun.file(absolutePath).text();
		refuseCarriageReturn(changelogPath, rawContent);
		const { body, archiveLink } = splitArchiveFooter(rawContent);
		const document = parseChangelog(body);
		const existing = document.sections.find(section => isSamiReleaseTitle(section.title));
		if (existing) {
			throw new Error(
				`${changelogPath}: already has the sami section [${existing.title}]; the backfill runs once, then --release ` +
					"makes each release's section. Nothing was written.",
			);
		}
		const unreleased = document.sections.find(section => section.title === "Unreleased");
		const placedByTag = new Map<number, SectionItem[]>();
		const copiesByText = new Map<string, SectionItem[]>();
		for (const entry of sectionItems(unreleased)) {
			copiesByText.set(entry.text, [...(copiesByText.get(entry.text) ?? []), entry]);
		}
		for (const [text, copies] of copiesByText) {
			const unplaced = [...copies];
			for (let tagIndex = 0; tagIndex < tags.length && unplaced.length > 0; tagIndex++) {
				const counts = countsAt(tagIndex, changelogPath);
				// The copies up to the n-th this tag carried go to it, past those an earlier tag took.
				const places = Math.min(counts?.byText.get(text) ?? 0, copies.length) - (copies.length - unplaced.length);
				if (!counts || places <= 0) continue;
				const taken: SectionItem[] = [];
				const carried = new Map<string, number>();
				for (const entry of unplaced) {
					const left = carried.get(entry.category) ?? counts.byCategory.get(categorizedKey(entry)) ?? 0;
					carried.set(entry.category, left - 1);
					if (left > 0 && taken.length < places) taken.push(entry);
				}
				for (const entry of unplaced) {
					if (taken.length < places && !taken.includes(entry)) taken.push(entry);
				}
				for (const entry of taken) unplaced.splice(unplaced.indexOf(entry), 1);
				placedByTag.set(tagIndex, [...(placedByTag.get(tagIndex) ?? []), ...taken]);
			}
		}
		for (const entries of placedByTag.values())
			entries.sort((left, right) => left.item.startLine - right.item.startLine);
		const sectionsByTag = new Map<number, ReleaseSection>();
		let placedItems = 0;
		for (const [tagIndex, entries] of placedByTag) {
			const tag = tags[tagIndex];
			if (!tag || !unreleased) continue;
			const section: ReleaseSection = {
				heading: `## [${tag.title}] - ${tag.date}`,
				title: tag.title,
				leadingLines: [],
				subsections: [],
			};
			moveSectionItems(unreleased, section, entries);
			sectionsByTag.set(tagIndex, section);
			placedItems += entries.length;
		}

		if (unreleased && placedItems > 0) {
			normalizeSection(unreleased);
			for (const section of sectionsByTag.values()) normalizeSection(section);
			document.sections.splice(document.sections.indexOf(unreleased) + 1, 0, ...sectionsByTag.values());
			sortReleaseSections(document);
			const rendered = archiveLink
				? appendArchiveFooter(renderChangelog(document), archiveLink)
				: renderChangelog(document);
			const changes = bulletMultisetChanges(rawContent, rendered);
			if (changes.length > 0 || splitArchiveFooter(rendered).archiveLink !== archiveLink) {
				throw new Error(
					[
						`${changelogPath}: the backfill would change the file's bullets or archive footer, not only their sections; nothing was written:`,
						...changes.map(change => `  ${change}`),
					].join("\n"),
				);
			}
			writes.push({ absolutePath, content: rendered });
		}
		files.push({
			path: changelogPath,
			placedItems,
			sections: [...sectionsByTag]
				.sort(([left], [right]) => right - left)
				.map(([, section]) => ({ title: section.title, items: sectionItems(section).length })),
			leftItems: sectionItems(unreleased).map(entry => entry.text),
		});
	}

	if (options.write !== false) {
		for (const { absolutePath, content } of writes) await Bun.write(absolutePath, content);
	}
	return { tags: tags.length, tagsRemote: options.tagsRemote, files };
}

async function dirtyChangelogs(repoRoot: string): Promise<string[]> {
	const paths = await changelogPaths(repoRoot);
	if (paths.length === 0) return [];
	return (await git(["status", "--porcelain", "--", ...paths], repoRoot))
		.split("\n")
		.map(line => line.trim())
		.filter(line => line.length > 0);
}

function parseCliArgs(args: readonly string[]): CliOptions {
	const options: CliOptions = {
		mode: "write",
		recover: false,
		pin: false,
		help: false,
		backfill: false,
		edits: [],
		renames: [],
	};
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
			case "--backfill-sami-sections":
				options.backfill = true;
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
			case "--tags-remote":
			case "--verify-compose": {
				const value = args[index + 1];
				if (!value) throw new Error(`${arg} requires a ${arg === "--tags-remote" ? "remote" : "commit"}`);
				if (arg === "--tags-remote") options.tagsRemote = value;
				else options.verifyCompose = value;
				index++;
				break;
			}
			case "--edit": {
				const [changelogPath, fromCategory, from, toCategory, to] = args.slice(index + 1, index + 6);
				if (!changelogPath || fromCategory === undefined || !from || toCategory === undefined || !to) {
					throw new Error(
						"--edit requires five values: <changelog> <released category> <released text> <tree category> <tree text> (a category is '' above the first ### heading)",
					);
				}
				options.edits.push({ path: changelogPath, fromCategory, from, toCategory, to });
				index += 5;
				break;
			}
			case "--renamed": {
				const [from, to] = args.slice(index + 1, index + 3);
				if (!from || !to) throw new Error("--renamed requires two values: <released changelog> <tree changelog>");
				options.renames.push({ from, to });
				index += 2;
				break;
			}
			case "--release":
			case "--released-at":
			case "--released-on": {
				const value = args[index + 1];
				if (!value) throw new Error(`${arg} requires a value`);
				if (arg === "--release") options.release = value;
				else if (arg === "--released-at") options.releasedAt = value;
				else options.releasedOn = value;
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
	if ((options.release === undefined) !== (options.releasedAt === undefined)) {
		throw new Error("--release and --released-at go together");
	}
	if (options.releasedOn !== undefined && options.release === undefined) {
		throw new Error("--released-on needs --release");
	}
	if (options.releasedOn !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(options.releasedOn)) {
		throw new Error(`--released-on ${options.releasedOn}: expected YYYY-MM-DD`);
	}
	if (options.release !== undefined && (options.recover || options.pin)) {
		throw new Error("--release does not combine with --recover or --pin");
	}
	if (options.edits.length > 0 && options.release === undefined) {
		throw new Error("--edit needs --release");
	}
	if (options.renames.length > 0 && options.release === undefined) {
		throw new Error("--renamed needs --release");
	}
	if (options.tagsRemote !== undefined && !options.backfill) {
		throw new Error("--tags-remote needs --backfill-sami-sections");
	}
	if (
		options.backfill &&
		(options.release !== undefined ||
			options.recover ||
			options.pin ||
			options.since !== undefined ||
			options.verifyCompose !== undefined ||
			options.mode === "check")
	) {
		throw new Error("--backfill-sami-sections combines only with --dry-run, --tags-remote and --repo-root");
	}
	if (
		options.verifyCompose !== undefined &&
		(options.recover ||
			options.pin ||
			options.since !== undefined ||
			options.releasedOn !== undefined ||
			options.mode !== "write")
	) {
		throw new Error(
			"--verify-compose combines only with --release, --released-at, --edit, --renamed and --repo-root",
		);
	}
	return options;
}

function usage(): string {
	return [
		"Usage: bun scripts/fix-changelogs.ts [--dry-run|--check] [--since <tag>] [--recover] [--pin]",
		"       bun scripts/fix-changelogs.ts --release <version> --released-at <commit> [--released-on <date>]",
		"                                     [--edit <changelog> <released category> <released text>",
		"                                             <tree category> <tree text>]...",
		"                                     [--renamed <released changelog> <tree changelog>]... [--dry-run|--check]",
		"       bun scripts/fix-changelogs.ts --backfill-sami-sections [--tags-remote <remote>] [--dry-run]",
		"       bun scripts/fix-changelogs.ts --verify-compose <merge> [--release <version> --released-at <commit>",
		"                                     [--edit ...]... [--renamed ...]...]",
		"",
		"Moves changelog items added since the baseline from released sections into [Unreleased],",
		"drops [Unreleased] items that already appear verbatim in a released section, removes",
		"blank separators between adjacent bullet items, then removes duplicate or empty",
		"### category headings.",
		"",
		`Changelogs over ${MAX_CHANGELOG_BYTES / 1024} KiB are collapsed: the oldest release sections are removed`,
		"and replaced with a footer linking the last commit that still contains them. Repeated",
		"collapses chain — each footer's commit carries the previous footer.",
		"",
		`The baseline defaults to the '${CHANGELOG_BASELINE_NAME}' ref (the last authoritative rewrite)`,
		"when it is newer than the latest version tag, otherwise the latest version tag — so a",
		"--recover is not undone by a later plain run.",
		"",
		"With --recover, the fixer scans every tagged changelog snapshot from the baseline forward",
		"and treats every historically released bullet as authoritative, so stale [Unreleased]",
		"items copied forward by past bad releases are pruned even if the current file no longer",
		"contains a matching released copy. After committing a recovery, run --pin to mark it.",
		"",
		`With --pin, move the '${CHANGELOG_BASELINE_NAME}' baseline ref to HEAD and exit without fixing; it reads`,
		"no changelog.",
		"",
		"With --release, after the fixes above and before the collapse, each changelog's [Unreleased]",
		"bullets that <commit>'s own [Unreleased] holds (same category, whole item text, counted as a",
		"multiset; bullets above the first category heading included) move into a new",
		"'## [<version>] - <date>' section; the other bullets stay in [Unreleased]. A released bullet",
		"missing from [Unreleased] (deleted, or changed by a later member) is refused with the hunk of",
		"`git diff <commit> -- <file>` that changes it, and nothing is written. Where that hunk adds a",
		"bullet, the one sharing most words is printed with its score as a suggested --edit: only a",
		"suggestion, as a deletion beside a near-copy addition makes the same hunk as an edit. A changed",
		"bullet moves only under an --edit the release owner gives after checking the member's own diff;",
		"each --edit names one changelog, and must match a released bullet left unmatched (of identical",
		"copies, the first) and exactly one [Unreleased] bullet left untaken there, else it is refused.",
		"Every changelog of <commit> whose [Unreleased] holds bullets must be in the tree: at its own",
		"path, or at the path a --renamed gives; a deleted one is refused. A changelog that already has",
		"a [<version>] section is refused. The collapse keeps the new section, and refuses to archive a",
		"section the last commit touching the file does not hold with exactly the same bullets.",
		"",
		"With --backfill-sami-sections (once, before the first --release), each [Unreleased] bullet",
		"moves into a section named for the earliest v<version>-sami.<YYYYMMDD-HHMMSS> tag whose own",
		"[Unreleased] carried its text, in any category (the n-th copy: the first tag that carried",
		"n; of identical copies, those under a category the tag carried the text under go first); the",
		"others stay. It refuses a changelog that has a sami section, checks that every file keeps the",
		"same bullets before writing, and does not collapse: commit its output, then run without flags.",
		"",
		"Every mode that reads changelogs refuses one with a CR byte rather than rewrite its line endings.",
		"",
		"With --verify-compose <merge>, compare the tree with the release merge before the CHANGELOG",
		"step and exit 1 on any difference: a changed file other than a package CHANGELOG.md; a CR byte,",
		"or a changed changelog not laid out as the fixer writes one, in the tree or at the merge (so",
		"the bytes between sections are the merge's too); a changed text above the first release",
		"heading; not exactly one [Unreleased]; sections not in the fixer's order ([Unreleased], then",
		"newest first); a section of the merge neither kept byte for byte, in the merge's order, nor",
		"archived byte for byte by a new footer; a new footer that does not link",
		`${FORK_ARCHIVE_REPO} at the last commit before the tree to change the file, archives nothing,`,
		"or whose commit does not carry the merge's footer; [Unreleased] at the merge not equal to",
		"[Unreleased] plus every new section, kept or archived (category and text, as a multiset); a",
		"file over the ceiling. Without --release (the backfill): a new section no local sami tag of",
		"that name placed, or with another date than its stamp's; for each text, a section or",
		"[Unreleased] holding another count than the earliest-tag rule gives (copies at the merge c:",
		"each tag in stamp order gets min(c, the most any tag up to it carried) minus what earlier tags",
		"got, [Unreleased] the rest). With --release: a new section other than '## [<version>] - <date>',",
		"<date> the version's stamp date or <commit>'s UTC commit date; a changelog of <commit> with",
		"[Unreleased] bullets the tree lacks (--renamed as for --release); anything --release refuses on",
		"the merge's file with the same --edits; a release section that does not hold exactly what",
		"--release moves there (category and text, as a multiset).",
		"",
		"Options:",
		"  --dry-run          Print what would change without writing files.",
		"  --check            Exit 1 if any changelog would change.",
		"  --since <tag>      Compare changelog additions against this tag/commit instead of the baseline.",
		"  --recover          Rebuild against historically released bullets from the baseline forward.",
		`  --pin              Move the '${CHANGELOG_BASELINE_NAME}' baseline ref to HEAD, then exit.`,
		"  --repo-root <dir>  Run against an explicit repository root.",
		"  --release <version>     Version of the published release (a leading 'v' is dropped).",
		"  --released-at <commit>  The published release's commit.",
		"  --released-on <date>    Section date, YYYY-MM-DD. Default: the version's -sami.YYYYMMDD-HHMMSS",
		"                          stamp, else the commit's commit date in UTC.",
		"  --edit <changelog> <released category> <released text> <tree category> <tree text>",
		"                          In <changelog> only, the released bullet of that ### category and whole",
		"                          text became the [Unreleased] bullet of the other category and text; '' is",
		"                          the category above the first heading (repeatable; the tree side must be",
		"                          one bullet; of identical released copies the first left is paired).",
		"  --renamed <released changelog> <tree changelog>",
		"                          <commit>'s changelog at the first path is the tree's at the second: its",
		"                          released bullets move there (repeatable).",
		"  --tags-remote <remote>  Refuse the backfill unless this clone's sami tags are exactly <remote>'s,",
		"                          by name and commit (a tag's commit, peeled through every annotated tag).",
		"  --verify-compose <merge>  Compare the tree with <merge> as above; exit 1 on any difference.",
	].join("\n");
}

function printSummary(result: RunChangelogFixerResult, mode: CliOptions["mode"]): void {
	const suffix = mode === "write" ? "" : ` (${mode}, not written)`;
	if (result.release) {
		const { title, date, commit, files } = result.release;
		console.log(`Released ${title} (${date}): the bullets of ${commit.slice(0, 12)}'s [Unreleased]${suffix}:`);
		for (const file of files) {
			if (file.editedItems.length === 0) {
				console.log(`  ${file.path}: ${file.movedItems} bullet(s) moved`);
				continue;
			}
			console.log(
				`  ${file.path}: ${file.movedItems} bullet(s) moved, ${file.editedItems.length} of them edited since ${commit.slice(0, 12)}:`,
			);
			for (const { from, to, fromCategory, toCategory } of file.editedItems) {
				console.log(`    was: ${from.replaceAll("\n", "\n         ")}`);
				console.log(`    now: ${to.replaceAll("\n", "\n         ")}`);
				if (fromCategory !== toCategory) {
					console.log(`    category: ${fromCategory || "(none)"} -> ${toCategory || "(none)"}`);
				}
				console.log("    (paired by --edit)");
			}
		}
	}
	if (result.changedFiles.length === 0) {
		console.log(`Changelogs already clean since ${result.since}.`);
		return;
	}

	console.log(`Fixed ${result.changedFiles.length} changelog(s) since ${result.since}${suffix}:`);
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

function printBackfillSummary(result: SamiBackfillResult, mode: CliOptions["mode"]): void {
	const suffix = mode === "write" ? "" : ` (${mode}, not written)`;
	const tagsCheck = result.tagsRemote === undefined ? "" : `, the same ${result.tags} as ${result.tagsRemote}`;
	console.log(`Backfilled sami sections from ${result.tags} sami tag(s)${tagsCheck}${suffix}:`);
	for (const file of result.files) {
		const left = file.leftItems.length;
		console.log(
			`  ${file.path}: ${file.placedItems} bullet(s) into ${file.sections.length} section(s), ${left} left in [Unreleased]${left > 0 ? ":" : ""}`,
		);
		for (const item of file.leftItems) console.log(`    ${item.split("\n")[0]}`);
	}
}

function printComposeVerification(result: ComposeVerification): void {
	console.log(`Compared each changelog with the merge ${result.merge.slice(0, 12)}:`);
	for (const file of result.files) {
		console.log(
			`  ${file.path}: [Unreleased] ${file.mergeUnreleased} at the merge = ${file.keptNew} in kept new sections + ${file.unreleased} in [Unreleased] + ${file.archivedNew} archived; ` +
				`${file.earlierKept} of ${file.earlier} earlier section(s) kept, ${file.earlierArchived} archived exactly; ` +
				`${file.newSections} new section(s); footer ${file.footer}; ${file.bytes} bytes`,
		);
	}
	if (result.problems.length === 0) {
		console.log("No difference from what the CHANGELOG step may change.");
		return;
	}
	for (const problem of result.problems) console.error(`  ${problem}`);
	console.error(`${result.problems.length} difference(s) from the merge: the compose stops.`);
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

		if (cliOptions.backfill) {
			const backfill = await runSamiSectionBackfill({
				repoRoot: cliOptions.repoRoot,
				write: cliOptions.mode === "write",
				tagsRemote: cliOptions.tagsRemote,
			});
			printBackfillSummary(backfill, cliOptions.mode);
			return;
		}

		const release =
			cliOptions.release !== undefined && cliOptions.releasedAt !== undefined
				? {
						version: cliOptions.release,
						commit: cliOptions.releasedAt,
						date: cliOptions.releasedOn,
						edits: cliOptions.edits,
						renames: cliOptions.renames,
					}
				: undefined;
		if (cliOptions.verifyCompose !== undefined) {
			const verification = await verifyCompose({
				repoRoot: cliOptions.repoRoot,
				merge: cliOptions.verifyCompose,
				release,
			});
			printComposeVerification(verification);
			if (verification.problems.length > 0) process.exit(1);
			return;
		}

		const result = await runChangelogFixer({
			repoRoot: cliOptions.repoRoot,
			since: cliOptions.since,
			write: cliOptions.mode === "write",
			recover: cliOptions.recover,
			release,
		});
		printSummary(result, cliOptions.mode);
		if (cliOptions.recover && cliOptions.mode === "write" && result.changedFiles.length > 0) {
			console.log(
				`\nAuthoritative rewrite written. Commit the changelog changes, then run ` +
					`'bun scripts/fix-changelogs.ts --pin' to move the '${CHANGELOG_BASELINE_NAME}' baseline ref.`,
			);
		}
		if (cliOptions.mode === "check" && result.changedFiles.length > 0) {
			process.exit(1);
		}
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}
}

if (import.meta.main) {
	await main();
}
