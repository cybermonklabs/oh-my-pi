#!/usr/bin/env bun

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
	/** Edits the release owner pairs by hand (`--edit`): a released bullet's whole text and the tree bullet that replaced it. */
	edits?: GivenEdit[];
}

/** `--edit '<from>' '<to>'`: the released bullet whose whole text is `from` was edited into the bullet whose whole text is `to`. */
export interface GivenEdit {
	from: string;
	to: string;
}

/** A released bullet a later member edited: `from` is the released commit's text, `to` the tree's, which moved. */
export interface EditedItem {
	from: string;
	to: string;
	fromCategory: string;
	toCategory: string;
	/** Paired by an `--edit` the release owner gave, not by the diff. */
	given: boolean;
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

/**
 * The least {@link bulletSimilarity} at which `--release` reads a hunk's one removed released bullet and one added
 * bullet as an edit. ea8ec0653dc's real edit (a sentence added to a 180-word bullet) scores 0.93; a deletion beside
 * an unrelated addition ("Published documentation fix." / "Unrelated new parser fix.") scores 0.29. Of the 302,536
 * pairs of distinct bullets in one file's `[Unreleased]` at 917b9ddd, 3 score 0.8 or more (sibling bullets about one
 * fix) and 431 score 0.5 or more. A real edit below the floor is refused, and `--edit` pairs it.
 */
const EDIT_MIN_SIMILARITY = 0.8;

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

/** What `git diff <commit> -- <file>` says became of the released commit's `[Unreleased]` bullets. */
export interface ReleasedItemEdits {
	/** Released bullet's {@link categorizedKey} -> the tree bullet the diff establishes as its edit, one per hunk. */
	candidates: Map<string, CategorizedText[]>;
	/** Released bullet's {@link categorizedKey} -> each hunk that changes a bullet of that category and text. */
	hunks: Map<string, string[]>;
}

/**
 * Pair the released commit's `[Unreleased]` bullets with the tree's by the hunks of `git diff --unified=0 <commit>
 * -- <file>` (`diffText`). A bullet of the same category and text on both sides of a hunk is moved, not edited.
 * The diff establishes an edit only when, past those, the hunk changes exactly one released bullet and exactly
 * one tree bullet, and the two share words ({@link EDIT_MIN_SIMILARITY}); the tree bullet may sit under another
 * category. Any other hunk pairs nothing: its released bullets read as deleted unless `--edit` pairs them.
 */
export function pairReleasedItemEdits(
	diffText: string,
	releasedContent: string,
	treeContent: string,
): ReleasedItemEdits {
	const releasedItems = unreleasedItems(releasedContent);
	const treeItems = unreleasedItems(treeContent);
	const edits: ReleasedItemEdits = { candidates: new Map(), hunks: new Map() };
	for (const hunk of parseDiffHunks(diffText)) {
		const removed = hunkItems(releasedItems, hunk.oldStart, hunk.oldEnd, hunk.firstAdded);
		const added = hunkItems(treeItems, hunk.newStart, hunk.newEnd, hunk.firstRemoved);
		for (const entry of removed) {
			const key = categorizedKey(entry);
			edits.hunks.set(key, [...(edits.hunks.get(key) ?? []), hunk.text]);
		}
		const unpairedRemoved = removed.filter(entry => {
			const index = added.findIndex(candidate => categorizedKey(candidate) === categorizedKey(entry));
			if (index !== -1) added.splice(index, 1);
			return index === -1;
		});
		const [from] = unpairedRemoved;
		const [to] = added;
		if (unpairedRemoved.length !== 1 || added.length !== 1 || !from || !to) continue;
		if (bulletSimilarity(from.text, to.text) < EDIT_MIN_SIMILARITY) continue;
		const key = categorizedKey(from);
		edits.candidates.set(key, [...(edits.candidates.get(key) ?? []), { category: to.category, text: to.text }]);
	}
	return edits;
}

export interface ReleasedChangelogContent {
	content: string;
	movedItems: number;
	/** The released bullets no `[Unreleased]` bullet matched, and whose edit moved in their place. */
	editedItems: EditedItem[];
	/** One entry for each released bullet no `[Unreleased]` bullet matched and no edit stood for. */
	missingItems: CategorizedText[];
	/** Indexes of the `givenEdits` that paired a bullet. */
	usedEdits: Set<number>;
}

/**
 * Move the `[Unreleased]` bullets that match `releasedItems` (category and whole text, as a multiset) into a new
 * `## [title] - date` section: each released bullet takes one matching bullet, in file order, to the same place
 * (above the first category heading, or under the same category). A released bullet nothing matched takes instead
 * the tree bullet a `givenEdits` entry names for its text, else the first of its `editCandidates` (from
 * {@link pairReleasedItemEdits}) still in `[Unreleased]`: the newer phrasing moves, under its own category. Bullets
 * nothing takes stay in `[Unreleased]`. `missingItems` holds each released bullet that took nothing; the content is
 * unchanged when nothing moved. Throws when the changelog already has a `[title]` section: that release's bullets
 * left `[Unreleased]` before.
 */
export function releaseChangelogContent(
	content: string,
	releasedItems: readonly CategorizedText[],
	title: string,
	date: string,
	editCandidates: ReadonlyMap<string, readonly CategorizedText[]> = new Map(),
	givenEdits: readonly GivenEdit[] = [],
): ReleasedChangelogContent {
	const document = parseChangelog(content);
	if (document.sections.some(section => section.title === title)) {
		throw new Error(`a [${title}] section already exists`);
	}
	const unreleased = document.sections.find(section => section.title === "Unreleased");
	const items = sectionItems(unreleased);
	const chosen = new Set<SectionItem>();
	const take = (wanted: (entry: SectionItem) => boolean): SectionItem | undefined => {
		const entry = items.find(candidate => !chosen.has(candidate) && wanted(candidate));
		if (entry) chosen.add(entry);
		return entry;
	};
	const unmatched = releasedItems.filter(
		released => !take(entry => entry.category === released.category && entry.text === released.text),
	);
	const editedItems: EditedItem[] = [];
	const missingItems: CategorizedText[] = [];
	const usedEdits = new Set<number>();
	for (const from of unmatched) {
		const givenIndex = givenEdits.findIndex(
			edit => edit.from === from.text && items.some(entry => !chosen.has(entry) && entry.text === edit.to),
		);
		const given = givenEdits[givenIndex];
		let to: SectionItem | undefined;
		if (given) {
			to = take(entry => entry.text === given.to);
			usedEdits.add(givenIndex);
		} else {
			for (const candidate of editCandidates.get(categorizedKey(from)) ?? []) {
				to = take(entry => entry.category === candidate.category && entry.text === candidate.text);
				if (to) break;
			}
		}
		if (!to) {
			missingItems.push(from);
			continue;
		}
		editedItems.push({
			from: from.text,
			to: to.text,
			fromCategory: from.category,
			toCategory: to.category,
			given: given !== undefined,
		});
	}

	const moved = items.filter(entry => chosen.has(entry));
	if (!unreleased || moved.length === 0) {
		return { content, movedItems: 0, editedItems, missingItems, usedEdits };
	}
	const release: ReleaseSection = { heading: `## [${title}] - ${date}`, title, leadingLines: [], subsections: [] };
	moveSectionItems(unreleased, release, moved);
	normalizeSection(unreleased);
	normalizeSection(release);
	document.sections.splice(document.sections.indexOf(unreleased) + 1, 0, release);
	sortReleaseSections(document);
	return { content: renderChangelog(document), movedItems: moved.length, editedItems, missingItems, usedEdits };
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

/** The release's section date: the given one, else the version's sami stamp, else the commit's UTC commit date. */
async function releaseDate(repoRoot: string, release: ReleaseOptions): Promise<string> {
	if (release.date) return release.date;
	const stamp = release.version.match(/-sami\.(\d{4})(\d{2})(\d{2})-\d{6}$/);
	if (stamp) return `${stamp[1]}-${stamp[2]}-${stamp[3]}`;
	const committed = (await git(["show", "-s", "--format=%cI", release.commit], repoRoot)).trim();
	return new Date(committed).toISOString().slice(0, 10);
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
	const usedEdits = new Set<number>();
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
	}

	for (const changelogPath of paths) {
		const absolutePath = path.join(repoRoot, changelogPath);
		const rawContent = await Bun.file(absolutePath).text();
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
			// The file as the published release left it; a file it did not have released nothing.
			const releasedContent = await gitMaybe(["show", `${commit}:${changelogPath}`], repoRoot);
			const edits =
				releasedContent === undefined
					? undefined
					: pairReleasedItemEdits(
							(await gitMaybe(
								["diff", "--unified=0", "--no-color", "--no-ext-diff", commit, "--", changelogPath],
								repoRoot,
							)) ?? "",
							releasedContent,
							rawContent,
						);
			let released: ReleasedChangelogContent;
			try {
				released = releaseChangelogContent(
					body,
					releasedContent === undefined
						? []
						: unreleasedItems(releasedContent).map(({ category, text }) => ({ category, text })),
					title,
					releaseSummary.date,
					edits?.candidates,
					options.release?.edits,
				);
			} catch (error) {
				throw new Error(`${changelogPath}: ${error instanceof Error ? error.message : String(error)}`);
			}
			for (const index of released.usedEdits) usedEdits.add(index);
			for (const item of released.missingItems) {
				const hunks = edits?.hunks.get(categorizedKey(item)) ?? [];
				missingReleasedItems.push(
					[
						`${changelogPath}: ${item.text.replaceAll("\n", "\n    ")}`,
						`    (${item.category === "" ? "above the first category heading" : `under ### ${item.category}`})`,
						hunks.length === 0
							? `    (no hunk of git diff ${commit.slice(0, 12)} -- ${changelogPath} changes it)`
							: `    git diff ${commit.slice(0, 12)} -- ${changelogPath}:`,
						...hunks.flatMap(hunk => hunk.split("\n").map(line => `      ${line}`)),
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
				const candidateLink = archiveLinkLine(changelogPath, archiveCommit);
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

	const unusedEdits = (options.release?.edits ?? []).filter((_, index) => !usedEdits.has(index));
	if (releaseSummary && (missingReleasedItems.length > 0 || unusedEdits.length > 0)) {
		const { title, commit } = releaseSummary;
		throw new Error(
			[
				...(missingReleasedItems.length === 0
					? []
					: [
							`--release ${title}: ${missingReleasedItems.length} bullet(s) of ${commit.slice(0, 12)}'s [Unreleased] are not in this tree's [Unreleased] under the same category, and the diff does not establish an edit of them (a hunk whose only removed and only added bullet they are, sharing most words). A bullet a later member edited: give --edit '<released text>' '<tree text>'. A deleted one stops the compose:`,
							...missingReleasedItems.map(item => `  ${item}`),
						]),
				...unusedEdits.map(
					({ from, to }) =>
						`--edit '${from}' '${to}': no changelog has a released bullet of the first text left unmatched and an [Unreleased] bullet of the second text left to take`,
				),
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

/** A changelog body's text above its first release heading and each release section's text, heading to last non-blank line. */
function rawSections(body: string): { prefix: string; sections: { title: string; text: string }[] } {
	const lines = splitContentLines(body);
	const starts = lines.flatMap((line, index) => (isReleaseHeading(line) ? [index] : []));
	const text = (from: number, to: number) => trimBlankLines(lines.slice(from, to)).join("\n");
	return {
		prefix: text(0, starts[0] ?? lines.length),
		sections: starts.map((start, index) => ({
			title: parseReleaseTitle(lines[start] ?? ""),
			text: text(start, starts[index + 1] ?? lines.length),
		})),
	};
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

/**
 * Compare the tree (the working tree, committed or not) with `merge`, the release merge before the CHANGELOG step
 * (`--backfill-sami-sections` and its collapse, or `--release` and its collapse). It passes only when: no file but
 * a package `CHANGELOG.md` changed; each changelog keeps its text above the first release heading; each section of
 * the merge other than `[Unreleased]` is in the tree byte for byte, or, when the footer changed, byte for byte in
 * the new footer's target and not in the tree; that target ends in the merge's footer (the chain of archives holds);
 * the merge's `[Unreleased]` bullets equal, as a multiset of (category, whole text), the bullets of the tree's
 * `[Unreleased]` and of every new section, kept or archived; each file is at most {@link MAX_CHANGELOG_BYTES}; and,
 * with `release`, the release's new section holds as many bullets as its commit's `[Unreleased]` did.
 */
export async function verifyCompose(options: {
	repoRoot?: string;
	merge: string;
	release?: ReleaseOptions;
}): Promise<ComposeVerification> {
	const repoRoot = await resolveRepoRoot(options.repoRoot);
	const merge = (await gitMaybe(["rev-parse", "--verify", "--quiet", `${options.merge}^{commit}`], repoRoot))?.trim();
	if (!merge) throw new Error(`--verify-compose ${options.merge}: not a commit in ${repoRoot}`);
	const releasedAt = options.release
		? (await gitMaybe(["rev-parse", "--verify", "--quiet", `${options.release.commit}^{commit}`], repoRoot))?.trim()
		: undefined;
	if (options.release && !releasedAt) {
		throw new Error(`--released-at ${options.release.commit}: not a commit in ${repoRoot}`);
	}
	const releaseTitle = options.release?.version.replace(/^v/, "");
	const problems: string[] = [];
	const changelogPattern = /^packages\/[^/]+\/CHANGELOG\.md$/;
	for (const changed of (await git(["diff", "--name-only", "--no-renames", merge], repoRoot)).split("\n")) {
		if (changed !== "" && !changelogPattern.test(changed)) {
			problems.push(`${changed}: changed, and is not a package CHANGELOG.md`);
		}
	}
	const mergePaths = (await git(["ls-tree", "-r", "--name-only", merge, "--", "packages"], repoRoot))
		.split("\n")
		.filter(changelogPath => changelogPattern.test(changelogPath));
	const treePaths = await changelogPaths(repoRoot);
	for (const changelogPath of mergePaths.filter(candidate => !treePaths.includes(candidate))) {
		problems.push(`${changelogPath}: in the merge, not in the tree`);
	}
	for (const changelogPath of treePaths.filter(candidate => !mergePaths.includes(candidate))) {
		problems.push(`${changelogPath}: in the tree, not in the merge`);
	}

	const files: ComposeFileSummary[] = [];
	for (const changelogPath of treePaths.filter(candidate => mergePaths.includes(candidate))) {
		const problem = (text: string) => problems.push(`${changelogPath}: ${text}`);
		const mergeFile = splitArchiveFooter(await git(["show", `${merge}:${changelogPath}`], repoRoot));
		const treeRaw = await Bun.file(path.join(repoRoot, changelogPath)).text();
		const treeFile = splitArchiveFooter(treeRaw);
		const mergeDocument = rawSections(mergeFile.body);
		const treeDocument = rawSections(treeFile.body);
		if (treeDocument.prefix !== mergeDocument.prefix) {
			problem("the text above the first release heading differs from the merge's");
		}
		const treeTitles = new Set(treeDocument.sections.map(section => section.title));

		// The sections the new footer replaces: its target's sections the tree no longer has.
		let archived: { title: string; text: string }[] = [];
		const footer = treeFile.archiveLink === mergeFile.archiveLink ? "unchanged" : "added";
		if (footer === "added") {
			const link = treeFile.archiveLink?.match(
				/^Older entries are archived in \[([^\]]+)@[0-9a-f]+\]\(https:\/\/[^)]*\/blob\/([0-9a-f]{40})\/([^)]+)\)\.$/,
			);
			const target = link?.[2];
			if (!treeFile.archiveLink) problem("the merge's archive footer is gone");
			else if (!link || !target || link[1] !== changelogPath || link[3] !== changelogPath) {
				problem(`the archive footer does not link a commit's ${changelogPath}: ${treeFile.archiveLink}`);
			} else {
				const targetRaw = await gitMaybe(["show", `${target}:${changelogPath}`], repoRoot);
				if (targetRaw === undefined) problem(`the archive footer's commit ${target.slice(0, 12)} is not here`);
				else {
					const targetFile = splitArchiveFooter(targetRaw);
					if (targetFile.archiveLink !== mergeFile.archiveLink) {
						problem(
							`the archive footer's commit ${target.slice(0, 12)} does not end in the merge's archive footer, so the chain of archived releases breaks`,
						);
					}
					archived = rawSections(targetFile.body).sections.filter(section => !treeTitles.has(section.title));
				}
			}
		}

		// Each earlier section of the merge, kept or archived byte for byte; what is left over is new.
		const treeLeft = treeDocument.sections.filter(section => section.title !== "Unreleased");
		const archivedLeft = [...archived];
		const earlier = mergeDocument.sections.filter(section => section.title !== "Unreleased");
		let earlierKept = 0;
		let earlierArchived = 0;
		const takeFrom = (
			sections: { title: string; text: string }[],
			wanted: (title: string, text: string) => boolean,
		) => {
			const index = sections.findIndex(section => wanted(section.title, section.text));
			if (index !== -1) sections.splice(index, 1);
			return index !== -1;
		};
		for (const { title, text } of earlier) {
			if (takeFrom(treeLeft, (_, candidate) => candidate === text)) earlierKept++;
			else if (takeFrom(archivedLeft, (_, candidate) => candidate === text)) earlierArchived++;
			else if (takeFrom(treeLeft, candidate => candidate === title)) problem(`[${title}] differs from the merge's`);
			else if (takeFrom(archivedLeft, candidate => candidate === title)) {
				problem(`[${title}] is archived with other bytes than the merge's`);
			} else problem(`[${title}] is in the merge, but neither in the tree nor in its archive footer's commit`);
		}

		const mergeUnreleased = sectionTextCounts(
			mergeDocument.sections.filter(section => section.title === "Unreleased").map(section => section.text),
		);
		const unreleased = sectionTextCounts(
			treeDocument.sections.filter(section => section.title === "Unreleased").map(section => section.text),
		);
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

		if (options.release && releasedAt && releaseTitle !== undefined) {
			const releasedRaw = await gitMaybe(["show", `${releasedAt}:${changelogPath}`], repoRoot);
			const carried = releasedRaw === undefined ? 0 : unreleasedItems(releasedRaw).length;
			const section = [...treeLeft, ...archivedLeft].find(candidate => candidate.title === releaseTitle);
			const held = section ? countTotal(sectionTextCounts([section.text])) : 0;
			if (held !== carried) {
				problem(
					`[${releaseTitle}] holds ${held} bullet(s); ${releasedAt.slice(0, 12)}'s [Unreleased] held ${carried}`,
				);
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
			earlierKept,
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

/**
 * Split each changelog's `[Unreleased]` into sami sections, once, before `--release` takes over: each bullet
 * moves into `## [<version>-sami.<stamp>] - <date>`, named for the earliest `v<version>-sami.<YYYYMMDD-HHMMSS>`
 * tag (by its stamp) whose own `[Unreleased]` held its text (above the first category heading or under any
 * category heading) at least as many times as this copy's place among the copies: the n-th copy goes to the first
 * release that carried n. The category does not take part: a bullet a later member moved to another category
 * keeps the release that first carried it (its first appearance), under its category now. A bullet no tag carried
 * (a newer one, or an edit no release carried) stays in `[Unreleased]`. Text, not blame, places a
 * bullet, so a line a merge or a squash rewrote takes the release that first carried its text. Refuses a
 * changelog that already has a sami section, a repository with no sami tag and, with `tagsRemote`, a clone whose
 * sami tags are not exactly that remote's; before anything is written it checks that each file keeps every bullet
 * ({@link bulletMultisetChanges}) and its archive footer. It does not collapse: commit its output, then a plain
 * run collapses behind a link to that commit.
 */
export async function runSamiSectionBackfill(
	options: { repoRoot?: string; write?: boolean; tagsRemote?: string } = {},
): Promise<SamiBackfillResult> {
	const repoRoot = await resolveRepoRoot(options.repoRoot);
	const paths = await changelogPaths(repoRoot);
	const tags = (await git(["tag", "-l", "v*-sami.*"], repoRoot))
		.split("\n")
		.flatMap(line => {
			const tag = line.trim();
			const match = tag.match(SAMI_TAG_PATTERN);
			if (!match) return [];
			const [, title = "", year, month, day, time] = match;
			return [{ tag, title, date: `${year}-${month}-${day}`, stamp: `${year}${month}${day}${time}` }];
		})
		.sort((left, right) => left.stamp.localeCompare(right.stamp) || left.tag.localeCompare(right.tag));
	if (options.tagsRemote !== undefined) {
		const remoteTags = new Set(
			(await git(["ls-remote", "--tags", "--refs", options.tagsRemote], repoRoot))
				.split("\n")
				.map(line => line.split("\t")[1]?.replace(/^refs\/tags\//, "") ?? "")
				.filter(tag => SAMI_TAG_PATTERN.test(tag)),
		);
		const localTags = new Set(tags.map(({ tag }) => tag));
		const missing = [...remoteTags].filter(tag => !localTags.has(tag)).sort();
		const extra = [...localTags].filter(tag => !remoteTags.has(tag)).sort();
		if (missing.length > 0 || extra.length > 0) {
			throw new Error(
				[
					`${options.tagsRemote} has ${remoteTags.size} sami tag(s), this clone ${localTags.size}; nothing was written.`,
					...missing.map(tag => `  only on ${options.tagsRemote}: ${tag}`),
					...extra.map(tag => `  only in this clone: ${tag}`),
					`Fetch them (git fetch --tags ${options.tagsRemote}); delete a tag ${options.tagsRemote} does not have.`,
				].join("\n"),
			);
		}
	}
	if (tags.length === 0)
		throw new Error(`no v<version>-sami.<YYYYMMDD-HHMMSS> tag in ${repoRoot}: fetch the tags first`);
	if (paths.length === 0) throw new Error(`no ${CHANGELOG_GLOB} in ${repoRoot}`);
	// Each tag's blob of each changelog, then each distinct blob's [Unreleased] text counts.
	const blobsByTag: Map<string, string>[] = [];
	for (const { tag } of tags) {
		const blobs = new Map<string, string>();
		for (const line of (await git(["ls-tree", tag, "--", ...paths], repoRoot)).split("\n")) {
			const match = line.match(/^\d+ blob ([0-9a-f]+)\t(.+)$/);
			if (match?.[1] && match[2]) blobs.set(match[2], match[1]);
		}
		blobsByTag.push(blobs);
	}
	const countsByBlob = new Map<string, Map<string, number>>();
	for (const [blob, content] of await readBlobs(repoRoot, [
		...new Set(blobsByTag.flatMap(blobs => [...blobs.values()])),
	])) {
		const counts = new Map<string, number>();
		for (const entry of unreleasedItems(content)) {
			const key = entry.text;
			counts.set(key, (counts.get(key) ?? 0) + 1);
		}
		countsByBlob.set(blob, counts);
	}

	const files: SamiBackfillFile[] = [];
	const writes: { absolutePath: string; content: string }[] = [];
	for (const changelogPath of paths) {
		const absolutePath = path.join(repoRoot, changelogPath);
		const rawContent = await Bun.file(absolutePath).text();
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
		const copiesSeen = new Map<string, number>();
		for (const entry of sectionItems(unreleased)) {
			const key = entry.text;
			const copy = (copiesSeen.get(key) ?? 0) + 1;
			copiesSeen.set(key, copy);
			const tagIndex = blobsByTag.findIndex(blobs => {
				const blob = blobs.get(changelogPath);
				return blob !== undefined && (countsByBlob.get(blob)?.get(key) ?? 0) >= copy;
			});
			if (tagIndex !== -1) placedByTag.set(tagIndex, [...(placedByTag.get(tagIndex) ?? []), entry]);
		}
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
	const options: CliOptions = { mode: "write", recover: false, pin: false, help: false, backfill: false, edits: [] };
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
				const from = args[index + 1];
				const to = args[index + 2];
				if (!from || !to) throw new Error("--edit requires the released bullet's text and the tree bullet's text");
				options.edits.push({ from, to });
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
	if (options.edits.length > 0 && (options.release === undefined || options.verifyCompose !== undefined)) {
		throw new Error("--edit needs --release (and not --verify-compose)");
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
		throw new Error("--verify-compose combines only with --release, --released-at and --repo-root");
	}
	return options;
}

function usage(): string {
	return [
		"Usage: bun scripts/fix-changelogs.ts [--dry-run|--check] [--since <tag>] [--recover] [--pin]",
		"       bun scripts/fix-changelogs.ts --release <version> --released-at <commit> [--released-on <date>]",
		"                                     [--edit <released text> <tree text>]... [--dry-run|--check]",
		"       bun scripts/fix-changelogs.ts --backfill-sami-sections [--tags-remote <remote>] [--dry-run]",
		"       bun scripts/fix-changelogs.ts --verify-compose <merge> [--release <version> --released-at <commit>]",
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
		`With --pin, move the '${CHANGELOG_BASELINE_NAME}' baseline ref to HEAD and exit without fixing.`,
		"",
		"With --release, after the fixes above and before the collapse, each changelog's [Unreleased]",
		"bullets that <commit>'s own [Unreleased] holds (same category, whole item text, counted as a",
		"multiset; bullets above the first category heading included) move into a new",
		"'## [<version>] - <date>' section; the other bullets stay in [Unreleased]. A bullet of <commit>",
		"that a later member edited moves with its newer text when the hunk of `git diff <commit> --",
		"<file>` that changes it removes only that bullet and adds only one, sharing most of its words;",
		"it is printed as edited. Any other released bullet missing from [Unreleased] (deleted, or an",
		"edit the diff does not establish) is refused, with its hunk, and nothing is written; --edit",
		"pairs such an edit by hand. A changelog that already has a [<version>] section is refused.",
		"The collapse keeps the new section, and refuses to archive a section the last commit touching",
		"the file does not hold with exactly the same bullets.",
		"",
		"With --backfill-sami-sections (once, before the first --release), each [Unreleased] bullet",
		"moves into a section named for the earliest v<version>-sami.<YYYYMMDD-HHMMSS> tag whose own",
		"[Unreleased] carried its text, in any category (the n-th copy: the first tag that carried",
		"n); the others stay. It refuses a changelog that has a sami section, checks that every file",
		"keeps the same bullets before writing, and does not collapse: commit its output, then run",
		"without flags.",
		"",
		"With --verify-compose <merge>, compare the tree with the release merge before the CHANGELOG",
		"step and exit 1 on any difference: a changed file other than a package CHANGELOG.md; a section",
		"of the merge neither kept byte for byte nor archived byte for byte by a new footer whose commit",
		"carries the merge's footer; a changed text above the first release heading; [Unreleased] at the",
		"merge not equal to [Unreleased] plus every new section, kept or archived (category and text, as",
		"a multiset); a file over the ceiling; with --release, a new section whose bullet count is not",
		"that of <commit>'s [Unreleased].",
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
		"  --edit <from> <to>      The released bullet whose whole text is <from> became the [Unreleased]",
		"                          bullet whose whole text is <to> (repeatable; each must pair a bullet).",
		"  --tags-remote <remote>  Refuse the backfill unless this clone's sami tags are exactly <remote>'s.",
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
			for (const { from, to, fromCategory, toCategory, given } of file.editedItems) {
				console.log(`    was: ${from.replaceAll("\n", "\n         ")}`);
				console.log(`    now: ${to.replaceAll("\n", "\n         ")}`);
				if (fromCategory !== toCategory) {
					console.log(`    category: ${fromCategory || "(none)"} -> ${toCategory || "(none)"}`);
				}
				if (given) console.log("    (paired by --edit)");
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
