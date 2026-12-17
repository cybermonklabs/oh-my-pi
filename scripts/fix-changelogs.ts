#!/usr/bin/env bun

import * as crypto from "node:crypto";
import { existsSync, rmdirSync, rmSync, utimesSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Glob } from "bun";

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

/** A bullet a changelog's diff adds, at `lineNumber` of the tree's file, in hunk `hunk` (counted from 0). */
interface AddedItemCandidate {
	lineNumber: number;
	text: string;
	hunk: number;
	pairedWithRemoval: boolean;
}

/** A bullet a changelog's diff removes, in hunk `hunk`. */
interface RemovedItemOccurrence {
	text: string;
	hunk: number;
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

/** A line of [Unreleased] that belongs to no bullet (a paragraph, a note), which `--release` and the backfill leave there. */
export interface LeftParagraph {
	/** The `###` category it stands under; `""` above the first. */
	category: string;
	text: string;
	/** Its category holds no bullet after the step: every bullet beside it moved. */
	bulletless: boolean;
}

export interface ReleaseSummary {
	title: string;
	date: string;
	commit: string;
	/**
	 * Every changelog with the number of bullets moved into the release's section (0 included), edited ones among them,
	 * and, where bullets moved, each paragraph left in [Unreleased].
	 */
	files: { path: string; movedItems: number; editedItems: EditedItem[]; leftParagraphs: LeftParagraph[] }[];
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
	/** `--plain`: the step `--verify-compose` reruns is the plain run. */
	plain: boolean;
	/** `--layout-only` (with `--plain`): the layout commit, which may leave a file it cannot shrink over the ceiling. */
	layoutOnly: boolean;
	/** `--commit`: the commit `--verify-compose` checks; default HEAD. */
	commit?: string;
	/** The collapse ceiling (`--max-bytes`): the fixer's, and the one `--verify-compose` reruns the step with. */
	maxBytes?: number;
}

export interface SamiBackfillFile {
	path: string;
	/** Bullets moved out of `[Unreleased]` into sami sections. */
	placedItems: number;
	/** The sami sections created, newest first, with the bullets each received. */
	sections: { title: string; items: number }[];
	/** Every bullet `[Unreleased]` still holds, one entry each: no sami release carried its text (that copy of it). */
	leftItems: string[];
	/** Where bullets moved, each paragraph left in [Unreleased]. */
	leftParagraphs: LeftParagraph[];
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

/**
 * The bullets of a block of lines, each with the lines under it: the lines below it up to the next bullet, but not a
 * standalone paragraph. A non-blank line at column 0 after a blank line starts a paragraph of its own (a note, a
 * comment), which is no bullet's text; an indented line, or one directly below the bullet's last line, continues it.
 * An item ends at its last non-blank line.
 */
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
		let end = index + 1;
		index++;
		while (index < lines.length) {
			const text = lines[index]?.text ?? "";
			if (isListItemLine(text)) break;
			if (text.trim() !== "") {
				if (!/^\s/.test(text) && lines[index - 1]?.text.trim() === "") break;
				end = index + 1;
			}
			index++;
		}

		const itemLines = lines.slice(start, end);
		const firstLine = itemLines[0];
		const lastLine = itemLines[itemLines.length - 1];
		if (firstLine && lastLine) {
			items.push({
				startLine: firstLine.lineNumber,
				endLine: lastLine.lineNumber,
				lines: numberedText(itemLines),
			});
		}
	}

	return items;
}

/**
 * `lines` without the lines numbered in `removed`, and without a blank line a removal left beside another, so that a
 * paragraph between two bullets keeps one blank line on each side when either bullet goes.
 */
function withoutLines(lines: readonly NumberedLine[], removed: ReadonlySet<number>): NumberedLine[] {
	const kept: NumberedLine[] = [];
	let removedSinceText = false;
	for (const line of lines) {
		if (removed.has(line.lineNumber)) {
			removedSinceText = true;
			continue;
		}
		const blank = line.text.trim() === "";
		if (blank && removedSinceText && (kept.at(-1)?.text.trim() ?? "") === "") continue;
		kept.push(line);
		if (!blank) removedSinceText = false;
	}
	return kept;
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

/** A section's bullet blocks in file order: the lines above its first category heading (category `""`), then each category's. */
function sectionBlocks(section: ReleaseSection): [category: string, lines: readonly NumberedLine[]][] {
	return [
		["", section.leadingLines],
		...section.subsections.map((subsection): [string, NumberedLine[]] => [subsection.title, subsection.lines]),
	];
}

/** Every bullet of `section` in file order: those above its first category heading, then each category's. */
function sectionItems(section: ReleaseSection | undefined): SectionItem[] {
	if (!section) return [];
	return sectionBlocks(section).flatMap(([category, lines]) =>
		parseItems(lines).map(item => ({ category, item, text: itemTextKey(item.lines) })),
	);
}

/**
 * One map key per (category, whole text): a JSON array, so that no category and text join into another pair's key
 * (`Fixed` with `- A) - B.` and `Fixed) - A` with `- B.` print alike as `(Fixed) - A) - B.`).
 */
function categorizedKey({ category, text }: CategorizedText): string {
	return JSON.stringify([category, text]);
}

/** The (category, text) a {@link categorizedKey} names. */
function keyedText(key: string): CategorizedText {
	const [category, text] = JSON.parse(key) as [string, string];
	return { category, text };
}

/** A {@link categorizedKey} as a message prints it: `(category) text`, `()` above any category heading. */
function describeKey(key: string): string {
	const { category, text } = keyedText(key);
	return `(${category}) ${text}`;
}

/**
 * Remove `moved` (items of `from`, from one parse) from `from` and append each, in order, to the same place of
 * `to`: above its first category heading, or under the same category heading.
 */
function moveSectionItems(from: ReleaseSection, to: ReleaseSection, moved: readonly SectionItem[]): void {
	const lines = lineRangeSet(moved.map(entry => entry.item));
	from.leadingLines = withoutLines(from.leadingLines, lines);
	for (const subsection of from.subsections) subsection.lines = withoutLines(subsection.lines, lines);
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
		subsection.lines = withoutLines(subsection.lines, lineRangeSet(duplicates));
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

			subsection.lines = withoutLines(subsection.lines, lineRangeSet(items));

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

function isAddedReleaseHeadingLine(line: string): boolean {
	return line.startsWith("+## [");
}

/**
 * The line numbers, in the tree's file, of the bullets one changelog's `git diff --unified=0` (`diffText`) adds and
 * the fix moves to `[Unreleased]`: an added bullet whose text the diff also removes moved, and one in a hunk that
 * adds a release heading belongs to a new release, so neither counts; nor does an added bullet a removed bullet of
 * its hunk pairs with (an edit). The diff is of one file, run for its path: no path is read back from git's output,
 * which quotes a path that is not ASCII.
 */
export function collectPromotableAddedItemLines(diffText: string): Set<number> {
	const candidates: AddedItemCandidate[] = [];
	const removals: RemovedItemOccurrence[] = [];
	const addedReleaseHeadingHunks = new Set<number>();
	let newLine = 0;
	let hunk = -1;
	for (const rawLine of diffText.replace(/\r\n/g, "\n").split("\n")) {
		const hunkMatch = rawLine.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
		if (hunkMatch) {
			newLine = Number(hunkMatch[2]);
			hunk++;
			continue;
		}
		// The `---`/`+++` header lines come before the first hunk.
		if (hunk < 0 || rawLine.length === 0) continue;

		const marker = rawLine[0];
		const text = rawLine.slice(1);
		if (marker === "+") {
			if (isAddedReleaseHeadingLine(rawLine)) addedReleaseHeadingHunks.add(hunk);
			if (isListItemLine(text)) candidates.push({ lineNumber: newLine, text, hunk, pairedWithRemoval: false });
			newLine++;
		} else if (marker === "-") {
			if (isListItemLine(text)) removals.push({ text, hunk, pairedWithAddition: false });
		} else if (marker === " ") {
			newLine++;
		}
	}

	const removalsByText = new Map<string, RemovedItemOccurrence[]>();
	for (const removal of removals) {
		const key = normalizeItemText(removal.text);
		removalsByText.set(key, [...(removalsByText.get(key) ?? []), removal]);
	}
	for (const candidate of candidates) {
		const matchingRemoval = removalsByText
			.get(normalizeItemText(candidate.text))
			?.find(removal => !removal.pairedWithAddition);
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
		if (candidate.pairedWithRemoval || addedReleaseHeadingHunks.has(candidate.hunk)) continue;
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
 * The options of every git call but the network call (`ls-remote`, see {@link hardenedGitEnv}): no fsmonitor,
 * untracked cache or tag pruning, each pathspec a literal path (so that a package directory named with a glob
 * character names only itself), no replacement objects (`refs/replace` would show one commit's tree for another's),
 * and each repository setting that changes what status, ls-files, a diff or a checkout shows set to git's default:
 * a submodule never hidden, every untracked file listed, modes and case read as they are, no line-ending conversion,
 * no rename detection, paths from the top, symlinks as symlinks, and no attributes or ignore rules from a file the
 * configuration names (the one untracked listing of {@link checkoutProblems} names the caller's own ignore file).
 * The diffs do not rest on these settings: each passes {@link DIFF_OPTIONS}. The environment
 * ({@link hardenedGitEnv}) drops the user's and the system's configuration and any given in the environment, so
 * these and the repository's own are all a call reads.
 */
const GIT_OPTIONS = [
	"-c",
	"core.fsmonitor=false",
	"-c",
	"core.untrackedCache=false",
	"-c",
	"fetch.pruneTags=false",
	"-c",
	"diff.ignoreSubmodules=none",
	"-c",
	"status.showUntrackedFiles=all",
	"-c",
	"core.fileMode=true",
	"-c",
	"core.ignoreCase=false",
	"-c",
	"core.autocrlf=false",
	"-c",
	"core.eol=lf",
	"-c",
	"core.safecrlf=false",
	"-c",
	"diff.renames=false",
	"-c",
	"diff.relative=false",
	"-c",
	"core.symlinks=true",
	"-c",
	"core.precomposeUnicode=false",
	"-c",
	"core.attributesFile=/dev/null",
	"-c",
	"core.excludesFile=/dev/null",
	"--no-replace-objects",
	"--literal-pathspecs",
];

/**
 * The options of every diff the fixer reads, each naming what git would otherwise take from the repository's
 * configuration or attributes: no colour (`color.ui`), external diff (`diff.external`, a driver's `command`) or
 * textconv (a driver's `textconv`); text, also for a file git would take as binary (`core.bigFileThreshold`, the
 * `binary` or `-diff` attribute); no rename detection (`diff.renames`); no order file (`diff.orderFile`, which can
 * name a file of the checkout that a rerun's worktree does not have); submodules shown (`diff.ignoreSubmodules`,
 * `submodule.<name>.ignore`); paths from the top (`diff.relative`); git's default algorithm (`diff.algorithm`, a
 * driver's `algorithm`) and indent heuristic (`diff.indentHeuristic`); hunks kept apart (`diff.interHunkContext`).
 * Each diff of two trees, or of a tree and the working tree or the index, is plumbing (`diff-tree`, `diff-index`),
 * which reads none of the porcelain diff settings at all; only two diffs have no plumbing form and stay porcelain
 * with these options: two files outside the index (`--no-index`), and the checkout's working tree against a commit
 * ({@link checkoutProblems}), which needs porcelain's refresh so that a file only touched is not listed.
 */
const DIFF_OPTIONS = [
	"--no-color",
	"--no-ext-diff",
	"--no-textconv",
	"--text",
	"--no-renames",
	"-O/dev/null",
	"--ignore-submodules=none",
	"--no-relative",
	"--diff-algorithm=myers",
	"--indent-heuristic",
	"--inter-hunk-context=0",
];

/** An environment for a git call: the variables it sees, all of them. */
type GitEnv = Record<string, string | undefined>;

/**
 * The environment of each git call in a rerun's worktree ({@link reproductionProblems}), by the worktree's path: the
 * caller's without the variables that point git at a repository, an index or an object store, so that the rerun
 * reads and writes its own worktree only.
 */
const rerunGitEnvs = new Map<string, GitEnv>();

/** The caller's environment of a git call in `cwd`: inside a rerun's worktree its own ({@link rerunGitEnvs}), else this process's. */
function callerGitEnv(cwd: string): GitEnv {
	for (const [worktree, env] of rerunGitEnvs) {
		if (cwd === worktree || cwd.startsWith(`${worktree}${path.sep}`)) return env;
	}
	return process.env;
}

/**
 * `base` without configuration from the user (an empty global file), the system (GIT_CONFIG_NOSYSTEM) or the
 * environment (GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT and its keys), with no system attributes and no replacement
 * objects, so that what git shows depends on the repository and {@link GIT_OPTIONS} only. Every git call of the fixer
 * runs with it (the plain run, `--check`, `--release`, the backfill and `--verify-compose` alike) but two: the network
 * call (`ls-remote` of `--tags-remote`), which keeps the caller's configuration, since it may hold what reaching the
 * remote needs; and the read of the caller's own ignore file for the untracked listing ({@link callerExcludesFile}).
 */
function hardenedGitEnv(base: GitEnv): GitEnv {
	const env: GitEnv = {};
	for (const [name, value] of Object.entries(base)) {
		if (!/^GIT_CONFIG(_PARAMETERS|_COUNT|_KEY_\d+|_VALUE_\d+)?$/.test(name)) env[name] = value;
	}
	return {
		...env,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_SYSTEM: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_ATTR_NOSYSTEM: "1",
		GIT_NO_REPLACE_OBJECTS: "1",
	};
}

/** What a git call gave: its exit code, its output as bytes, its error output. */
interface GitRun {
	exitCode: number;
	stdout: Buffer;
	stderr: string;
}

/**
 * While a rerun runs ({@link reproductionProblems}), the process group of each git call the verify started since,
 * until the group is empty: {@link runGit} starts each such call as the leader of a group of its own, and a signal's
 * handler stops every group here ({@link stopRerunGroups}). Undefined when no rerun runs.
 */
let rerunGroups: Set<number> | undefined;

/** Set once a signal stops the rerun: every git call, and the rerun's end, then waits on it for ever, so that only the signal's handler goes on. */
let rerunStopped: Promise<never> | undefined;

/** Whether process group `group` has a process (a zombie counts): signal 0 finds one, or finds one this process may not signal. */
function groupHasProcess(group: number): boolean {
	try {
		process.kill(-group, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Forget each group of `groups` that has no process left. An empty group's id can be a new process's soon (the pid
 * numbers wrap), so a group stays in the set only while it has a process, which keeps its id from being reused.
 * Called at each git call's end and before each signal a stop sends ({@link stopRerunGroups}).
 */
export function pruneEmptyGroups(groups: Set<number>): void {
	for (const group of groups) if (!groupHasProcess(group)) groups.delete(group);
}

/**
 * git `args` in `cwd` with `env` as it is, `stdin` its input. While a rerun runs, git starts as the leader of a
 * process group (and session) of its own ({@link rerunGroups}), which every process it starts joins, unless that
 * process leaves on purpose: a signal's handler then stops the call and all it started, also a process started after
 * the signal. Such a git has no controlling terminal, so it can prompt for nothing.
 */
async function runGit(args: readonly string[], cwd: string, env: GitEnv, stdin?: Uint8Array): Promise<GitRun> {
	if (rerunStopped) await rerunStopped;
	const groups = rerunGroups;
	const child = Bun.spawn(["git", ...args], {
		cwd,
		env,
		stdin: stdin ?? "ignore",
		stdout: "pipe",
		stderr: "pipe",
		detached: groups !== undefined,
	});
	groups?.add(child.pid);
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).arrayBuffer(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (rerunStopped) await rerunStopped;
	if (groups) pruneEmptyGroups(groups);
	return { exitCode, stdout: Buffer.from(stdout), stderr };
}

/** git `args` in `cwd` with {@link GIT_OPTIONS} and `base` hardened ({@link hardenedGitEnv}), as bytes; throws, with git's error output, when git fails. */
async function gitBytes(
	args: readonly string[],
	cwd: string,
	base: GitEnv = callerGitEnv(cwd),
	stdin?: Uint8Array,
): Promise<Buffer> {
	const run = await runGit([...GIT_OPTIONS, ...args], cwd, hardenedGitEnv(base), stdin);
	if (run.exitCode !== 0) {
		const shown = args.length > 8 ? [...args.slice(0, 8), "…"] : args;
		throw new Error(`git ${shown.join(" ")} exited ${run.exitCode}: ${run.stderr.trim()}`);
	}
	return run.stdout;
}

/** {@link gitBytes} as text. */
async function git(args: readonly string[], cwd: string, base: GitEnv = callerGitEnv(cwd)): Promise<string> {
	return (await gitBytes(args, cwd, base)).toString("utf8");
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
	// Plumbing (`for-each-ref`), one tag a line whatever `column.ui` or `column.tag` say; `versionsort.suffix` still
	// orders `v:refname`.
	const contains = baseline ? ["--contains", baseline] : [];
	return (await git(["for-each-ref", ...contains, "--sort=v:refname", "--format=%(refname)", "refs/tags"], repoRoot))
		.split("\n")
		.map(ref => ref.trim().replace(/^refs\/tags\//, ""))
		.filter(tag => tag.length > 0);
}

async function pinChangelogBaseline(repoRoot: string): Promise<string> {
	const head = (await git(["rev-parse", "HEAD"], repoRoot)).trim();
	await git(["update-ref", CHANGELOG_BASELINE_REF, head], repoRoot);
	return head;
}

/** {@link git}'s output, or undefined when git fails. */
async function gitMaybe(
	args: readonly string[],
	cwd: string,
	base: GitEnv = callerGitEnv(cwd),
): Promise<string | undefined> {
	const run = await runGit([...GIT_OPTIONS, ...args], cwd, hardenedGitEnv(base));
	return run.exitCode === 0 ? run.stdout.toString("utf8") : undefined;
}

async function collectHistoricalReleaseRecovery(
	repoRoot: string,
	paths: readonly string[],
): Promise<Map<string, HistoricalReleaseRecovery>> {
	const tags = await recoveryTags(repoRoot);
	const recoveryByPath = new Map<string, HistoricalReleaseRecovery>();

	for (const tag of tags) {
		for (const changelogPath of paths) {
			const content = await gitMaybe(["cat-file", "blob", `${tag}:${changelogPath}`], repoRoot);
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
	// Dot directories too (`dot`): CHANGELOG_PATH_PATTERN, which the paths git lists go through, matches them.
	const glob = new Glob(CHANGELOG_GLOB);
	const paths: string[] = [];
	for await (const changelogPath of glob.scan({ cwd: repoRoot, dot: true })) {
		const relative = path.isAbsolute(changelogPath) ? path.relative(repoRoot, changelogPath) : changelogPath;
		// Repo-relative paths feed git pathspecs and GitHub archive URLs, so they
		// must use `/` even when the glob reports Windows separators.
		paths.push(relative.split(path.sep).join("/"));
	}
	paths.sort();
	return paths;
}

/** The package changelogs of `commit`, listed NUL-delimited (`-z`), so that git quotes no path. */
async function changelogPathsAt(repoRoot: string, commit: string): Promise<string[]> {
	return (await git(["ls-tree", "-r", "-z", "--name-only", commit, "--", "packages"], repoRoot))
		.split("\0")
		.filter(changelogPath => CHANGELOG_PATH_PATTERN.test(changelogPath));
}

/**
 * Each changelog's promotable added bullets ({@link collectPromotableAddedItemLines}) in the diff of `since` and the
 * working tree (`git diff-index -p --unified=0 <since>`, as `git diff <since>` shows it, with {@link DIFF_OPTIONS}),
 * one diff per path, so that each diff's path is the one asked for, not one read back from git's output.
 */
async function promotableAddedItemLines(
	repoRoot: string,
	since: string,
	paths: readonly string[],
): Promise<Map<string, Set<number>>> {
	const lines = new Map<string, Set<number>>();
	for (const changelogPath of paths) {
		const diff = await git(
			["diff-index", "-p", "--unified=0", ...DIFF_OPTIONS, since, "--", changelogPath],
			repoRoot,
		);
		lines.set(changelogPath, collectPromotableAddedItemLines(diff));
	}
	return lines;
}

/** The date of a version's `-sami.YYYYMMDD-HHMMSS` stamp, `YYYY-MM-DD`; undefined for a version without one. */
function stampDate(version: string): string | undefined {
	const stamp = version.match(/-sami\.(\d{4})(\d{2})(\d{2})-\d{6}$/);
	return stamp ? `${stamp[1]}-${stamp[2]}-${stamp[3]}` : undefined;
}

/** A commit's commit date in UTC, `YYYY-MM-DD`, read by plumbing (`rev-list`), which shows no signature (`log.showSignature`). */
async function commitUtcDate(repoRoot: string, commit: string): Promise<string> {
	const committed = (
		await git(["rev-list", "--no-commit-header", "--format=%cI", "-n", "1", commit], repoRoot)
	).trim();
	return new Date(committed).toISOString().slice(0, 10);
}

/** The release's section date: the given one, else the version's sami stamp, else the commit's UTC commit date. */
async function releaseDate(repoRoot: string, release: ReleaseOptions): Promise<string> {
	return release.date ?? stampDate(release.version) ?? (await commitUtcDate(repoRoot, release.commit));
}

/**
 * Why `commit` is not the published release `title` in this clone: no `v<title>` tag, or one on another commit.
 * Undefined when the tag is there, on `commit`. The release step needs it: the plain run's baseline is the latest
 * version tag, and with an older one it reads the release's own bullets as new and puts them back in `[Unreleased]`.
 */
async function releaseTagProblem(repoRoot: string, title: string, commit: string): Promise<string | undefined> {
	const tag = `v${title}`;
	const tagged = (await gitMaybe(["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`], repoRoot))?.trim();
	if (tagged === commit) return undefined;
	return tagged === undefined
		? `no tag ${tag} in this clone; fetch the published release's tags first (git fetch --tags https://github.com/${FORK_ARCHIVE_REPO}.git)`
		: `tag ${tag} is on ${tagged.slice(0, 12)}, not on --released-at ${commit.slice(0, 12)}`;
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
	const releasedPaths = await changelogPathsAt(repoRoot, commit);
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
		byTreePath.set(treePath, {
			path: source,
			content: await git(["cat-file", "blob", `${commit}:${source}`], repoRoot),
		});
	}
	const accounted = new Set([...byTreePath.values()].map(released => released.path));
	for (const releasedPath of releasedPaths.filter(candidate => !accounted.has(candidate))) {
		const pending = unreleasedItems(await git(["cat-file", "blob", `${commit}:${releasedPath}`], repoRoot)).length;
		if (pending === 0) continue;
		problems.push(
			`${releasedPath}: ${short}'s [Unreleased] holds ${pending} bullet(s), and this tree has no such changelog. A ` +
				`deleted changelog stops the compose; for a moved one, give --renamed ${releasedPath} <its path in this tree>.`,
		);
	}
	return { byTreePath, problems };
}

/**
 * The `--unified=0` diff, with {@link DIFF_OPTIONS}, from `released` (the published commit's changelog) to the tree's
 * at `treePath`, and how to name that diff: `git diff <commit> -- <path>` for one path (read as plumbing,
 * `diff-index -p`), a `--no-index` diff of the two files for a moved one.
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
				(await gitMaybe(["diff-index", "-p", "--unified=0", ...DIFF_OPTIONS, commit, "--", treePath], repoRoot)) ??
				"",
			name: `git diff ${short} -- ${treePath}`,
		};
	}
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "fix-changelogs-"));
	try {
		const releasedFile = path.join(directory, "released.md");
		await Bun.write(releasedFile, released.content);
		const run = await runGit(
			[
				...GIT_OPTIONS,
				"diff",
				"--no-index",
				"--unified=0",
				...DIFF_OPTIONS,
				"--",
				releasedFile,
				path.join(repoRoot, treePath),
			],
			repoRoot,
			hardenedGitEnv(callerGitEnv(repoRoot)),
		);
		// --no-index exits 1 when the two files differ.
		return {
			text: run.exitCode <= 1 ? run.stdout.toString("utf8") : "",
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
		: await promotableAddedItemLines(repoRoot, since, paths);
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
		const title = options.release.version.replace(/^v/, "");
		const tagProblem = await releaseTagProblem(repoRoot, title, commit);
		if (tagProblem) throw new Error(`--release ${options.release.version}: ${tagProblem}. Nothing was written.`);
		releaseSummary = {
			title,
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
				leftParagraphs: released.movedItems > 0 ? unreleasedParagraphs(released.content) : [],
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
					const archived =
						(await gitMaybe(["cat-file", "blob", `${archiveCommit}:${changelogPath}`], repoRoot)) ?? "";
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

/** Add each item of `section` to `counts` by its {@link categorizedKey}; an item above any category heading has category `""`. */
function addSectionItemCounts(section: ReleaseSection, counts: Map<string, number>): Map<string, number> {
	for (const entry of sectionItems(section)) {
		const key = categorizedKey(entry);
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return counts;
}

/** Whether two (category, text) multisets are equal. */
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
 * archive footer aside): one line per (category, text) whose count changed, printed `(category) text`, sorted.
 * Empty when bullets only moved between sections.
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
		.map(key => `${describeKey(key)}: ${beforeCounts.get(key) ?? 0} before, ${afterCounts.get(key) ?? 0} after`)
		.sort();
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

/** (category, text) counts, by {@link categorizedKey}, over every bullet of the given section texts. */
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

/** (category, text) counts by {@link categorizedKey}, grouped: text -> category -> count. */
function countsByText(counts: ReadonlyMap<string, number>): Map<string, Map<string, number>> {
	const byText = new Map<string, Map<string, number>>();
	for (const [key, count] of counts) {
		const { category, text } = keyedText(key);
		const categories = byText.get(text) ?? new Map<string, number>();
		byText.set(text, categories.set(category, (categories.get(category) ?? 0) + count));
	}
	return byText;
}

/** The non-blank lines of a bullet block that belong to no bullet: a paragraph, a comment, a member's note. */
function linesOfNoBullet(lines: readonly NumberedLine[]): NumberedLine[] {
	const inBullets = lineRangeSet(parseItems(lines));
	return lines.filter(line => line.text.trim() !== "" && !inBullets.has(line.lineNumber));
}

/** Each line of `body`'s [Unreleased] that belongs to no bullet ({@link linesOfNoBullet}), where it stands. */
function unreleasedParagraphs(body: string): LeftParagraph[] {
	const unreleased = parseChangelog(body).sections.find(section => section.title === "Unreleased");
	if (!unreleased) return [];
	return sectionBlocks(unreleased).flatMap(([category, lines]) => {
		const bulletless = parseItems(lines).length === 0;
		return linesOfNoBullet(lines).map(line => ({ category, text: line.text, bulletless }));
	});
}

/**
 * The lines of the given section texts that belong to no bullet ({@link linesOfNoBullet}: above a block's first
 * bullet, between bullets or after the last), counted by category and text ({@link categorizedKey}).
 */
function nonBulletLineCounts(texts: readonly string[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const text of texts) {
		for (const section of parseChangelog(text).sections) {
			for (const [category, lines] of sectionBlocks(section)) {
				for (const line of linesOfNoBullet(lines)) {
					const key = categorizedKey({ category, text: line.text });
					counts.set(key, (counts.get(key) ?? 0) + 1);
				}
			}
		}
	}
	return counts;
}

/**
 * What a section the step made holds beside its heading, `###` headings that each hold a bullet, and bullets (each
 * with the lines under it): one problem per other line ({@link linesOfNoBullet}), and one per `###` heading without a
 * bullet.
 */
function sectionShapeProblems(text: string): string[] {
	const problems: string[] = [];
	for (const section of parseChangelog(text).sections) {
		for (const [category, lines] of sectionBlocks(section)) {
			for (const line of linesOfNoBullet(lines)) {
				problems.push(`holds ${JSON.stringify(line.text)}, which is not a bullet or a ### heading`);
			}
			if (category !== "" && parseItems(lines).length === 0) problems.push(`### ${category} holds no bullet`);
		}
	}
	return problems;
}

/** Where the merge's `[Unreleased]` bullets went in {@link verifyCompose}, and what became of its other sections. */
export interface ComposeSectionCounts {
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
}

/** One changelog's numbers in {@link verifyCompose}. */
export interface ComposeFileSummary {
	path: string;
	/** Absent for the plain run, which rewrites any section and is checked by rerunning it. */
	sections?: ComposeSectionCounts;
	footer: "unchanged" | "added";
	bytes: number;
}

export interface ComposeVerification {
	merge: string;
	/** The commit checked: the compose as it ships. */
	commit: string;
	/** Every difference from what a compose's CHANGELOG step may do; empty when the tree passes. */
	problems: string[];
	/** What the release owner should see and that is no difference: a killed run's worktree a lock keeps. */
	notes: string[];
	files: ComposeFileSummary[];
}

/**
 * The CHANGELOG step of a compose, which {@link verifyCompose} reruns on the merge: the plain run (a layout commit,
 * or a collapse alone; `layoutOnly`, the layout commit, may leave a file it cannot shrink over the ceiling),
 * `--backfill-sami-sections` (then its commit and the plain run's collapse), or `--release` (with its collapse).
 * The arguments are the release owner's own.
 */
export type ComposeStep =
	| { kind: "plain"; layoutOnly: boolean }
	| { kind: "backfill"; tagsRemote?: string }
	| { kind: "release"; release: ReleaseOptions };

function stepLabel(step: ComposeStep): string {
	switch (step.kind) {
		case "backfill":
			return "--backfill-sami-sections, its commit, then the collapse";
		case "release":
			return "--release and its collapse";
		case "plain":
			return "the plain run and its collapse";
	}
}

/** The repository a new archive footer must link for `--verify-compose`: the fork's compose publishes there. */
const FORK_ARCHIVE_REPO = "cybermonklabs/oh-my-pi";

/** The newest commit from `merge` (excluded) to `commit` whose tree is `tree`, else `merge` when its own tree is. */
async function commitOfTree(
	repoRoot: string,
	merge: string,
	commit: string,
	tree: string,
): Promise<string | undefined> {
	const commits = [
		...(await git(["rev-list", `${merge}..${commit}`], repoRoot)).split("\n").filter(line => line !== ""),
		merge,
	];
	const trees = (await git(["rev-parse", ...commits.map(line => `${line}^{tree}`)], repoRoot)).trim().split("\n");
	return commits.find((_, index) => trees[index] === tree);
}

/** Where `actual` first departs from `expected`, by line: its number, then up to three lines of each from there. */
function firstDifference(expected: string, actual: string): string {
	const [want, have] = [expected.split("\n"), actual.split("\n")] as const;
	let index = 0;
	while (index < want.length && index < have.length && want[index] === have[index]) index++;
	const from = (lines: readonly string[]) =>
		index >= lines.length ? ["(end of file)"] : lines.slice(index, index + 3).map(line => JSON.stringify(line));
	return [
		`the first difference, at line ${index + 1}:`,
		...from(want).map(line => `      fixer: ${line}`),
		...from(have).map(line => `      tree:  ${line}`),
	].join("\n");
}

/**
 * Each rerun's worktree is `<os.tmpdir()>/RERUN_ROOT_NAME/<token>/worktree`, `<token>` 16 random bytes in hex
 * ({@link RERUN_TOKEN_PATTERN}), and beside it the marker `<token>/RERUN_MARKER`, `{"pid", "token", "started"}`
 * ({@link isRerunMarker}), which the run writes before it adds the worktree and touches every
 * {@link RERUN_MARKER_REFRESH_MS} while it runs ({@link keepMarkerFresh}). A run owns `<token>` only once its own
 * `mkdir` of it succeeded; then it removes its own worktree and marker, also on each of {@link RERUN_SIGNALS}. It
 * never removes anything else there ({@link leftRerunNotes} reports each entry).
 */
const RERUN_ROOT_NAME = "fix-changelogs-verify";
const RERUN_MARKER = "fix-changelogs-verify.json";
const RERUN_MARKER_REFRESH_MS = 10_000;
const RERUN_TOKEN_PATTERN = /^[0-9a-f]{32}$/;

/** Whether `text` is the marker a verify writes for the rerun `token`: `{"pid", "token", "started"}`, its token `token`. */
function isRerunMarker(text: string, token: string): boolean {
	try {
		const marker: unknown = JSON.parse(text);
		return (
			typeof marker === "object" &&
			marker !== null &&
			"pid" in marker &&
			Number.isInteger(marker.pid) &&
			"token" in marker &&
			marker.token === token &&
			"started" in marker &&
			typeof marker.started === "string" &&
			!Number.isNaN(Date.parse(marker.started))
		);
	} catch {
		return false;
	}
}

/** Run `tick` every `everyMs` until the returned function is called, on a timer that keeps no process alive. */
function everyInterval(tick: () => void, everyMs: number): () => void {
	const timer = setInterval(tick, everyMs);
	timer.unref();
	return () => clearInterval(timer);
}

/**
 * Touch `marker` at each tick of `every` (by default a timer of `everyMs`) until the returned function is called; a
 * marker gone meanwhile stays gone. The touch is synchronous, so a tick has touched the marker when it returns.
 */
export function keepMarkerFresh(marker: string, everyMs: number, every = everyInterval): () => void {
	return every(() => {
		const now = new Date();
		try {
			utimesSync(marker, now, now);
		} catch {}
	}, everyMs);
}

/** How long {@link stopRerunGroups} sends each signal while a process of the rerun is left: first the one that came, then SIGKILL. */
const RERUN_STOP_BOUND_MS = 2_000;

/** The signals a verify takes while its rerun runs ({@link reproductionProblems}): it stops the rerun, then exits 128 plus the signal's number. */
const RERUN_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const;

/**
 * Stop every process group the rerun started ({@link rerunGroups}): forget the empty ones ({@link pruneEmptyGroups}),
 * then send `signal` to each group that has a process, again every 20 ms (a process started meanwhile, or one whose
 * handler started another, gets it too), until no group has a process or {@link RERUN_STOP_BOUND_MS} passes; then
 * the same with SIGKILL. The groups are signalled and tested as groups (`kill(-group)`), on Linux and macOS alike:
 * no list of children is read, so none can come back empty. Async, so that bun reaps each git it started meanwhile
 * (a zombie stays in its group). A note when a group still has a process after both bounds, or a process this one
 * may not signal (EPERM): its worktree may still be written. A process that left its group on purpose (`setsid` or
 * `setpgid`, as a daemonising ssh ControlPersist master does) is in none of these groups, and nothing here stops it.
 */
async function stopRerunGroups(groups: Set<number>, signal: NodeJS.Signals): Promise<string | undefined> {
	for (const how of [signal, "SIGKILL"] as const) {
		const deadline = Date.now() + RERUN_STOP_BOUND_MS;
		pruneEmptyGroups(groups);
		for (let live = [...groups]; live.length > 0; live = live.filter(groupHasProcess)) {
			if (Date.now() >= deadline) break;
			for (const group of live) {
				try {
					process.kill(-group, how);
				} catch {}
			}
			await Bun.sleep(20);
		}
	}
	pruneEmptyGroups(groups);
	const left = [...groups];
	if (left.length === 0) return undefined;
	return `This verify could not stop every process its rerun started: process group(s) ${left.join(", ")} still have a process after ${signal} and SIGKILL, or one this verify may not signal; its worktree may still be written to.`;
}

/**
 * A note for each entry under `root` (`root` resolved, as git lists paths) that another verify, or anyone, left
 * there. An entry proven a rerun of this verifier for this repository (its name a token, {@link RERUN_TOKEN_PATTERN};
 * beside its worktree the marker a verify writes for that token, {@link isRerunMarker}; that worktree registered in
 * this repository) gets its worktree's path, the marker's text and age, its lock and whether it is on disk, and the
 * two commands that remove it, each path one shell word. Any other entry, and a worktree of this repository
 * registered under `root` with no entry left, gets its path and why it is not proven, and no command: it may be
 * another repository's, or no verify's at all. A person runs those commands: the verifier removes only its own
 * worktree.
 */
async function leftRerunNotes(
	commonDir: string,
	repository: readonly string[],
	env: GitEnv,
	root: string,
): Promise<string[]> {
	const registered = new Map<string, string[]>();
	// `--porcelain -z`: each field ends in NUL, each worktree's fields in a second NUL.
	const listing = await git([...repository, "worktree", "list", "--porcelain", "-z"], commonDir, env);
	for (const record of listing.split("\0\0")) {
		const fields = record.split("\0");
		const worktree = fields.find(field => field.startsWith("worktree "))?.slice("worktree ".length);
		if (worktree !== undefined && path.dirname(path.dirname(worktree)) === root) registered.set(worktree, fields);
	}
	const notes: string[] = [];
	const entries = (await fs.readdir(root)).sort();
	for (const entry of entries) {
		const run = path.join(root, entry);
		const worktree = path.join(run, "worktree");
		const marker = path.join(run, RERUN_MARKER);
		const stat = await fs.lstat(marker).catch(() => undefined);
		const text = stat?.isFile() ? await fs.readFile(marker, "utf8").catch(() => "") : undefined;
		const fields = registered.get(worktree);
		const unproven = !RERUN_TOKEN_PATTERN.test(entry)
			? "its name is not a verify's token"
			: text === undefined
				? "no marker beside it"
				: !isRerunMarker(text, entry)
					? "its marker is not one a verify writes for it"
					: fields === undefined
						? "no worktree there that this repository registers"
						: undefined;
		if (unproven !== undefined || stat === undefined || text === undefined || fields === undefined) {
			notes.push(
				`An entry under the verifier's root that this verify cannot show is its rerun of this repository (${unproven}): ${shellWord(run)}. The verifier leaves it as it is.`,
			);
			continue;
		}
		const state = [
			fields.find(field => field === "locked" || field.startsWith("locked ")) ?? "not locked",
			(await fs.exists(worktree)) ? "on disk" : "missing on disk",
		];
		const age = Math.max(0, Math.floor((Date.now() - stat.mtimeMs) / 1000));
		notes.push(
			`Another verify's rerun worktree (a killed run's, or a running one's): ${shellWord(worktree)}; marker ${text.slice(0, 200).replace(/\s+/g, " ").trim()}, last touched ${age} s ago (a running verify touches it every ${RERUN_MARKER_REFRESH_MS / 1000} s); ${state.join(", ")}. The verifier removes only its own worktree. If no verify runs, remove this one with: git worktree remove --force --force -- ${shellWord(worktree)}; then: rm -r -- ${shellWord(run)}`,
		);
	}
	for (const worktree of registered.keys()) {
		if (entries.includes(path.basename(path.dirname(worktree)))) continue;
		notes.push(
			`A worktree of this repository registered under the verifier's root, its directory gone, so no marker shows it is a verify's: ${shellWord(worktree)}. The verifier leaves it as it is; git worktree list shows it.`,
		);
	}
	return notes;
}

/**
 * Rerun `step` on `merge` with the fixer's own code, in a temporary worktree of `repoRoot` (`git worktree add` at the
 * merge with only its package changelogs checked out; removed after), and compare each package changelog of
 * `commit` with what the step writes there, byte for byte. Every git call of the rerun sees the caller's environment
 * without the variables that point git elsewhere (`git rev-parse --local-env-vars`: GIT_DIR, GIT_WORK_TREE,
 * GIT_INDEX_FILE, GIT_OBJECT_DIRECTORY, GIT_ALTERNATE_OBJECT_DIRECTORIES and the rest), so it reads the repository
 * and writes its own worktree and index only; `step`'s inputs come resolved ({@link resolvedStep}). The backfill's
 * collapse runs at the commit of its output, as the release owner makes it: the newest commit from the merge to
 * `commit` whose tree is the merge's with the backfill's changelogs, so that the collapse links that commit, as it
 * did. One problem per changelog that differs, with its first differing lines; or the step's refusal; or no commit
 * of the backfill's output; or a run directory this run did not make. The worktree goes in a directory of its own
 * under the verifier's root, with a marker ({@link RERUN_ROOT_NAME}), named by a new token (`options.rerunToken`, for
 * a test, names one); the run owns that directory only once its `mkdir` made it, and a directory there already is a
 * refusal that changes nothing in it. From then on, each git call starts in a process group of its own
 * ({@link runGit}); the run removes its worktree and marker when it ends, and when one of {@link RERUN_SIGNALS}
 * stops it, after it has stopped every one of those groups ({@link stopRerunGroups}); then it exits 128 plus the
 * signal's number.
 * Each entry another run, or anyone, left under the root goes in `notes` ({@link leftRerunNotes}), and so does this
 * run's worktree if git would not remove it.
 */
async function reproductionProblems(
	repoRoot: string,
	merge: string,
	commit: string,
	step: ComposeStep,
	treePaths: readonly string[],
	options: { maxBytes?: number; archiveRepo?: string; rerunToken?: string },
	notes: string[],
): Promise<string[]> {
	const where = `${stepLabel(step)}, on the merge in a temporary worktree`;
	const commonDir = (await git(["rev-parse", "--path-format=absolute", "--git-common-dir"], repoRoot)).trim();
	const local = new Set((await git(["rev-parse", "--local-env-vars"], repoRoot)).split("\n").filter(Boolean));
	const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !local.has(name)));
	const repository = ["--git-dir", commonDir];
	await fs.mkdir(path.join(os.tmpdir(), RERUN_ROOT_NAME), { recursive: true });
	const root = await fs.realpath(path.join(os.tmpdir(), RERUN_ROOT_NAME));
	notes.push(...(await leftRerunNotes(commonDir, repository, env, root)));
	const token = options.rerunToken ?? crypto.randomBytes(16).toString("hex");
	const run = path.join(root, token);
	const marker = path.join(run, RERUN_MARKER);
	const worktree = path.join(run, "worktree");
	try {
		await fs.mkdir(run);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		return [
			`the rerun's directory ${run} is there already, so another run made it (its token taken); this verify changes nothing in it: run the verify again`,
		];
	}
	// The directory is this run's own from here: only now does anything remove what is in it.
	const groups = new Set<number>();
	rerunGroups = groups;
	let stopRefresh = () => {};
	/** Remove this run's worktree, then its marker and directory; a note when git would not remove the worktree. */
	const removeOwnRerun = (): string | undefined => {
		stopRefresh();
		rerunGitEnvs.delete(worktree);
		const removal = Bun.spawnSync(["git", ...GIT_OPTIONS, ...repository, "worktree", "remove", "--force", worktree], {
			cwd: commonDir,
			env: hardenedGitEnv(env),
			stdout: "ignore",
			stderr: "pipe",
		});
		if (removal.exitCode !== 0 && existsSync(worktree)) {
			return `This verify's own rerun worktree stays, since git would not remove it (${removal.stderr.toString().trim()}): ${shellWord(worktree)}. Remove it with: git worktree remove --force --force -- ${shellWord(worktree)}; then: rm -r -- ${shellWord(run)}`;
		}
		rmSync(marker, { force: true });
		try {
			rmdirSync(run);
		} catch {}
		return undefined;
	};
	const onSignal = (signal: NodeJS.Signals) => {
		if (rerunStopped) return;
		// Every git call, and this run's end, now waits for ever: only this handler goes on, and it exits.
		rerunStopped = new Promise<never>(() => {});
		void (async () => {
			// A git child (a checkout, an ssh) may still be writing into the worktree: stop every process the rerun
			// started first, or git cannot remove a directory that keeps filling.
			const unstopped = await stopRerunGroups(groups, signal);
			if (unstopped !== undefined) console.error(unstopped);
			const note = removeOwnRerun();
			if (note !== undefined) console.error(note);
			process.exit(128 + (os.constants.signals[signal] ?? 0));
		})();
	};
	// Every signal that ends a process by default and that a handler can take: SIGINT (Ctrl-C), SIGTERM, SIGHUP (a
	// closed terminal, a dropped ssh) and SIGQUIT (Ctrl-\). Each rerun git leads a group of its own, so none of these
	// reaches it unless this handler passes it on. A SIGKILL, also one sent to the verify's whole job group, ends the
	// verify at once: no handler runs, the rerun's git calls keep running in their own groups, and the worktree and
	// marker stay for the next verify to report.
	for (const signal of RERUN_SIGNALS) process.on(signal, onSignal);
	try {
		await fs.writeFile(marker, JSON.stringify({ pid: process.pid, token, started: new Date().toISOString() }), {
			flag: "wx",
		});
		stopRefresh = keepMarkerFresh(marker, RERUN_MARKER_REFRESH_MS);
		rerunGitEnvs.set(worktree, env);
		await git(
			[...repository, "worktree", "add", "--quiet", "--no-checkout", "--detach", worktree, merge],
			commonDir,
			env,
		);
		const mergePaths = await changelogPathsAt(repoRoot, merge);
		await git(["read-tree", merge], worktree);
		if (mergePaths.length > 0) await git(["checkout-index", "--force", "--", ...mergePaths], worktree);
		try {
			if (step.kind === "backfill") {
				await runSamiSectionBackfill({ repoRoot: worktree, tagsRemote: step.tagsRemote });
				if (mergePaths.length > 0) await git(["update-index", "--", ...mergePaths], worktree);
				const tree = (await git(["write-tree"], worktree)).trim();
				const committed = await commitOfTree(repoRoot, merge, commit, tree);
				if (committed === undefined) {
					return [
						`the backfill's output on the merge (tree ${tree.slice(0, 12)}) is the tree of no commit from the merge to ${commit.slice(0, 12)}: commit exactly the backfill's output, then collapse`,
					];
				}
				await git(["update-ref", "--no-deref", "HEAD", committed], worktree);
			}
			await runChangelogFixer({
				repoRoot: worktree,
				release: step.kind === "release" ? step.release : undefined,
				maxBytes: options.maxBytes,
				archiveRepo: options.archiveRepo,
			});
		} catch (error) {
			return [
				`${stepLabel(step)}, rerun on the merge, refuses, so the compose stops: ${error instanceof Error ? error.message : String(error)}`,
			];
		}
		const fixerPaths = await changelogPaths(worktree);
		const problems: string[] = [];
		for (const changelogPath of [...new Set([...fixerPaths, ...treePaths])].sort()) {
			if (!treePaths.includes(changelogPath)) {
				problems.push(`${changelogPath}: in the fixer's output (${where}), not in the tree`);
			} else if (!fixerPaths.includes(changelogPath)) {
				problems.push(`${changelogPath}: in the tree, not in the fixer's output (${where})`);
			} else {
				const expected = Buffer.from(await Bun.file(path.join(worktree, changelogPath)).arrayBuffer());
				const actual = await gitBytes(["cat-file", "blob", `${commit}:${changelogPath}`], repoRoot);
				if (!expected.equals(actual)) {
					problems.push(
						`${changelogPath}: is not the fixer's output (${where}); ${firstDifference(expected.toString("utf8"), actual.toString("utf8"))}`,
					);
				}
			}
		}
		return problems;
	} finally {
		// A signal's handler removes the worktree itself, after it has stopped the rerun's processes, and exits.
		if (rerunStopped) await rerunStopped;
		const note = removeOwnRerun();
		if (note !== undefined) notes.push(note);
		rerunGroups = undefined;
		for (const signal of RERUN_SIGNALS) process.off(signal, onSignal);
	}
}

/**
 * The commit a collapse in this compose links: the newest commit reachable from `commit` that changed
 * `changelogPath` and still ends in the merge's archive footer (`mergeFooter`), so before the collapse.
 */
async function lastCommitBeforeCollapse(
	repoRoot: string,
	commit: string,
	changelogPath: string,
	mergeFooter: string | undefined,
): Promise<string | undefined> {
	for (const candidate of (await git(["rev-list", "-n", "16", commit, "--", changelogPath], repoRoot)).split("\n")) {
		if (candidate === "") continue;
		const content = await gitMaybe(["cat-file", "blob", `${candidate}:${changelogPath}`], repoRoot);
		if (content !== undefined && splitArchiveFooter(content).archiveLink === mergeFooter) return candidate;
	}
	return undefined;
}

/**
 * What is wrong with the sections a compose added to `changelogPath` (`added`, kept or archived): each holds only its
 * heading, `###` headings that each hold a bullet, and bullets ({@link sectionShapeProblems}); with `release`
 * (`--release`), the only new section allowed is `## [<title>] - <date>`, the date one of `release.dates`; without it
 * (the backfill), each must be `## [<version>-sami.<stamp>] - <the stamp's date>` for a `v<title>` tag of this clone;
 * {@link placementProblems} checks what each holds.
 */
async function newSectionProblems(
	repoRoot: string,
	changelogPath: string,
	added: readonly RawSection[],
	release: { title: string; dates: readonly string[] } | undefined,
): Promise<string[]> {
	const problems: string[] = [];
	const seen = new Set<string>();
	for (const { title, heading, text } of added) {
		const name = `new section [${title}]`;
		if (seen.has(title)) problems.push(`${name}: there is more than one`);
		seen.add(title);
		for (const shape of sectionShapeProblems(text)) problems.push(`${name}: ${shape}`);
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

/** Counts by {@link categorizedKey} summed over categories: text -> count. */
function textTotals(counts: ReadonlyMap<string, number>): Map<string, number> {
	const totals = new Map<string, number>();
	for (const [key, count] of counts) {
		const { text } = keyedText(key);
		totals.set(text, (totals.get(text) ?? 0) + count);
	}
	return totals;
}

/**
 * The backfill's placement, checked, from counts by {@link categorizedKey}. By text: for each text of the merge's
 * `[Unreleased]` (`atMerge`, c copies) and each sami tag in stamp order, that tag's section holds min(c, the most
 * copies any tag up to it carried) minus what the tags before it hold, and `[Unreleased]` keeps c minus min(c, the
 * most any tag carried). By category: of the p copies a tag's section takes, as many as there are go under the
 * categories the tag carried that text under, up to as many as it carried under each, of the copies of that category
 * the earlier sections left. `carried(index)` is tag `index`'s `[Unreleased]` counts; `held` maps each new section's
 * title (kept or archived) to its counts, and `unreleased` is the tree's `[Unreleased]`. One line per difference.
 */
function placementProblems(
	atMerge: ReadonlyMap<string, number>,
	tags: readonly SamiTag[],
	carried: (index: number) => ReadonlyMap<string, number> | undefined,
	held: ReadonlyMap<string, ReadonlyMap<string, number>>,
	unreleased: ReadonlyMap<string, number>,
): string[] {
	const carriedByText = tags.map((_, index) => countsByText(carried(index) ?? new Map()));
	const heldByText = new Map([...held].map(([title, counts]) => [title, countsByText(counts)]));
	const total = (categories: ReadonlyMap<string, number> | undefined) =>
		[...(categories?.values() ?? [])].reduce((sum, count) => sum + count, 0);
	const problems: string[] = [];
	const expected = new Map<string, Map<string, number>>();
	const left = new Map<string, number>();
	for (const [text, mergeCategories] of countsByText(atMerge)) {
		const copies = total(mergeCategories);
		const available = new Map(mergeCategories);
		let most = 0;
		let placed = 0;
		for (const [index, { title }] of tags.entries()) {
			const carriedCategories = carriedByText[index]?.get(text) ?? new Map<string, number>();
			const heldCategories = heldByText.get(title)?.get(text) ?? new Map<string, number>();
			most = Math.max(most, total(carriedCategories));
			const upTo = Math.min(copies, most);
			if (upTo > placed) {
				const places = upTo - placed;
				const counts = expected.get(title) ?? new Map<string, number>();
				expected.set(title, counts.set(text, places));
				placed = upTo;
				let open = 0;
				let openHeld = 0;
				const names: string[] = [];
				for (const [category, count] of carriedCategories) {
					const opening = Math.min(available.get(category) ?? 0, count);
					if (opening <= 0) continue;
					open += opening;
					openHeld += Math.min(heldCategories.get(category) ?? 0, opening);
					names.push(category === "" ? "above the first category heading" : category);
				}
				if (openHeld !== Math.min(places, open)) {
					problems.push(
						`[${title}] holds ${openHeld} copy(ies) of ${text} under a category its tag carried that text under (${names.join(", ")}); the backfill puts ${Math.min(places, open)} there first`,
					);
				}
			}
			for (const [category, count] of heldCategories) {
				available.set(category, Math.max(0, (available.get(category) ?? 0) - count));
			}
		}
		if (copies > placed) left.set(text, copies - placed);
	}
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
		compare(title, textTotals(held.get(title) ?? new Map()), expected.get(title) ?? new Map(), "puts");
	}
	compare("Unreleased", textTotals(unreleased), left, "leaves");
	return problems;
}

/**
 * The ignore file the caller's own git reads beside the repository's rules (its `.gitignore` files and
 * `.git/info/exclude`), by git's own rule: `core.excludesFile` as the caller's configuration gives it (user, system,
 * environment or repository), read with that configuration, where an empty value means no ignore file at all
 * (`/dev/null`); unset, git's default place, `$XDG_CONFIG_HOME/git/ignore` (or `~/.config/git/ignore`); `/dev/null`
 * when that cannot be named. A repository's own `core.excludesFile` counts, as it does for the caller's git: it can
 * hide nothing that `.git/info/exclude`, which is as local and always read, could not. Only the untracked listing of
 * {@link checkoutProblems} reads it: an untracked file outside the package changelogs cannot change what the fixer
 * writes, and every package changelog on disk is compared byte for byte, ignored or not.
 */
async function callerExcludesFile(repoRoot: string): Promise<string> {
	const env = callerGitEnv(repoRoot);
	const configured = await runGit(["config", "--path", "--get", "core.excludesFile"], repoRoot, env);
	if (configured.exitCode === 0) {
		const named = configured.stdout.toString("utf8").replace(/\n$/, "");
		return named === "" ? "/dev/null" : path.resolve(repoRoot, named);
	}
	const configHome = env.XDG_CONFIG_HOME || (env.HOME ? path.join(env.HOME, ".config") : undefined);
	return configHome ? path.join(configHome, "git", "ignore") : "/dev/null";
}

/**
 * Each `packages/<name>/CHANGELOG.md` on disk, whatever it is: in a dot directory too, and a symlink, a broken one
 * included, or a directory (`lstat`, not a glob, which skips broken symlinks). The checkout check names each that is
 * not the commit's regular file.
 */
async function changelogPathsOnDisk(repoRoot: string): Promise<string[]> {
	const names = await fs.readdir(path.join(repoRoot, "packages")).catch(() => [] as string[]);
	const paths: string[] = [];
	for (const name of names.sort()) {
		const changelogPath = `packages/${name}/CHANGELOG.md`;
		if (await fs.lstat(path.join(repoRoot, changelogPath)).catch(() => undefined)) paths.push(changelogPath);
	}
	return paths;
}

/**
 * Each path where the checkout differs from `commit`: the index (`diff-index --cached`), the working tree (porcelain
 * `git diff`, whose refresh in memory keeps a file only touched off the list), an untracked file that neither the
 * repository's ignore rules nor the caller's own ignore file ({@link callerExcludesFile}) hide, and an index entry
 * flagged assume-unchanged or skip-worktree (git compares neither with the working tree, so a dirty one would show
 * clean), each read with the caller's environment (its index, also an alternate one) and no optional lock, so that
 * nothing is written. Then each package changelog on disk ({@link changelogPathsOnDisk}: ignored files, dot
 * directories and broken symlinks too) or in `commit`, read and compared with `commit` byte for byte: on disk and not
 * in `commit`, in `commit` and not on disk, not a regular file, or other bytes.
 */
async function checkoutProblems(repoRoot: string, commit: string): Promise<string[]> {
	const env = { ...callerGitEnv(repoRoot), GIT_OPTIONAL_LOCKS: "0" };
	const list = async (args: readonly string[]) =>
		(await git(args, repoRoot, env)).split("\0").filter(entry => entry !== "");
	const checked = `the commit checked (${commit.slice(0, 12)}); commit the step's output, then check that commit`;
	const index = await list(["diff-index", "--cached", "--name-only", "-z", ...DIFF_OPTIONS, commit, "--"]);
	const working = await list(["diff", "--name-only", "-z", ...DIFF_OPTIONS, commit, "--"]);
	const excludes = await callerExcludesFile(repoRoot);
	const untracked = await list([
		"-c",
		`core.excludesFile=${excludes}`,
		"ls-files",
		"-z",
		"--others",
		"--exclude-standard",
	]);
	// `ls-files -v`: each entry's tag, then a space and its path; `S` skip-worktree, a lower-case tag assume-unchanged.
	const flagged = (await list(["ls-files", "-v", "-z"])).flatMap(entry => {
		const [tag = "", file] = [entry.slice(0, 1), entry.slice(2)];
		return [
			...(tag.toUpperCase() === "S" ? [{ file, flag: "skip-worktree" }] : []),
			...(tag !== tag.toUpperCase() ? [{ file, flag: "assume-unchanged" }] : []),
		];
	});
	const problems = [
		...index.map(file => `${file}: the index differs from ${checked}`),
		...working.map(file => `${file}: the working tree differs from ${checked}`),
		...untracked.map(file => `${file}: untracked, and not in ${checked}`),
		...flagged.map(
			({ file, flag }) =>
				`${file}: flagged ${flag} in the index, so git does not compare it with the working tree; clear the flag (git update-index --no-${flag} -- ${shellWord(file)}), then check again`,
		),
	];
	const named = new Set([...index, ...working, ...untracked]);
	const inCommit = new Set(await changelogPathsAt(repoRoot, commit));
	for (const changelogPath of [...new Set([...(await changelogPathsOnDisk(repoRoot)), ...inCommit])].sort()) {
		if (named.has(changelogPath)) continue;
		const file = path.join(repoRoot, changelogPath);
		const stat = await fs.lstat(file).catch(() => undefined);
		if (stat === undefined) {
			problems.push(`${changelogPath}: not on disk, and in ${checked}`);
		} else if (!inCommit.has(changelogPath)) {
			problems.push(`${changelogPath}: on disk, and not in ${checked}`);
		} else if (!stat.isFile()) {
			problems.push(`${changelogPath}: on disk, not a regular file; the fixer reads and writes regular files`);
		} else if (
			!(await fs.readFile(file)).equals(await gitBytes(["cat-file", "blob", `${commit}:${changelogPath}`], repoRoot))
		) {
			problems.push(`${changelogPath}: on disk, its bytes differ from ${checked}`);
		}
	}
	return problems;
}

/**
 * `step` with its inputs as the step read them in `repoRoot`, so that a rerun elsewhere reads the same: a
 * `--tags-remote` remote name as its URL, a local path made absolute (git reads a relative one from where it runs);
 * `--released-at` as the full id of its commit (`releasedAt`).
 */
async function resolvedStep(repoRoot: string, step: ComposeStep, releasedAt: string | undefined): Promise<ComposeStep> {
	if (step.kind === "release" && releasedAt) return { ...step, release: { ...step.release, commit: releasedAt } };
	if (step.kind !== "backfill" || step.tagsRemote === undefined) return step;
	const url = (await gitMaybe(["remote", "get-url", step.tagsRemote], repoRoot))?.trim() || step.tagsRemote;
	// A URL (scheme://), or scp-like ([user@]host:path, a colon before any slash); anything else is a local path.
	const remote = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(url) || /^[^/]*:/.test(url) ? url : path.resolve(repoRoot, url);
	return { ...step, tagsRemote: remote };
}

/**
 * Check `commit` (default HEAD), the compose as it ships, read from git's objects, against `merge`, the release merge
 * before the CHANGELOG step, and the step (`step`, with the release owner's own arguments). The checkout must be
 * `commit`: an index or a working tree that differs, an untracked file no ignore rule hides (the repository's, or
 * the caller's own ignore file), and an index entry flagged assume-unchanged or skip-worktree are each a problem, and
 * so is a package changelog on disk whose bytes are not `commit`'s ({@link checkoutProblems}). First, by rerunning:
 * the step runs on the merge in a temporary worktree ({@link reproductionProblems}), and each package changelog of
 * `commit` must be its output byte for byte. Then, so that a wrong fixer is caught too, by independent checks: no
 * file but a package `CHANGELOG.md` changed (paths read NUL-delimited, submodules shown), and no file's mode; each
 * changelog a 100644 blob (the rerun compares bytes only; one the merge has as another mode is named as the merge's);
 * with `--release`, the release's `v<title>` tag is on the released commit; no changelog holds a CR byte, and each
 * changed one is laid out as the fixer writes it; exactly one `[Unreleased]`, and the fixer's section order; a new
 * footer links {@link FORK_ARCHIVE_REPO} at the last commit to change the file before the collapse, archives at least
 * one section, only sections older than every one the tree keeps, and its target ends in the merge's footer; each
 * file is at most {@link MAX_CHANGELOG_BYTES} (with `--plain --layout-only` only, a file over it no larger than at the
 * merge passes: the plain run keeps a file's newest releases, which can be over, and a layout commit is not a
 * finished compose). For the backfill and `--release` (not the plain run, which rewrites any section): the merge laid
 * out as the fixer writes it; the text above the first release heading kept; each section of the merge other than
 * `[Unreleased]` in the tree byte for byte, in the merge's order, or archived byte for byte by the new footer; each
 * new section with a heading the step may write, holding only that heading, `###` headings with a bullet each, and
 * bullets ({@link newSectionProblems}); the merge's `[Unreleased]` lines that belong to no bullet kept, each as many
 * times; the merge's `[Unreleased]` bullets equal, as a multiset of (category, whole text), the bullets of the
 * tree's `[Unreleased]` and of every new section, kept or archived. The backfill: each new section and `[Unreleased]`
 * hold what the earliest sami tag rule gives them, by text and by category ({@link placementProblems}).
 * `--release`: every changelog of the released commit whose `[Unreleased]` holds bullets is in the tree
 * ({@link releasedChangelogs}); `--release` on the merge's file, with the same `--edit`s, refuses nothing; its section
 * holds exactly the bullets that moves there.
 */
export async function verifyCompose(options: {
	repoRoot?: string;
	merge: string;
	/** The commit to check, the compose as it ships; default HEAD. */
	commit?: string;
	step: ComposeStep;
	/** The step's collapse ceiling, as the step ran; defaults to {@link MAX_CHANGELOG_BYTES}. */
	maxBytes?: number;
	/** The `owner/repo` the step's collapse links; defaults as the fixer's (`OMP_REPO`, `GITHUB_REPOSITORY`). */
	archiveRepo?: string;
	/**
	 * For a test only: the name of the rerun's directory under the verifier's root, by default 16 new random bytes in
	 * hex; a test names one that is there already, as a taken token would be.
	 */
	rerunToken?: string;
}): Promise<ComposeVerification> {
	const repoRoot = await resolveRepoRoot(options.repoRoot);
	const commitOf = async (revision: string, option: string) => {
		const commit = (await gitMaybe(["rev-parse", "--verify", "--quiet", `${revision}^{commit}`], repoRoot))?.trim();
		if (!commit) throw new Error(`${option} ${revision}: not a commit in ${repoRoot}`);
		return commit;
	};
	const merge = await commitOf(options.merge, "--verify-compose");
	const commit = await commitOf(options.commit ?? "HEAD", "--commit");
	const release = options.step.kind === "release" ? options.step.release : undefined;
	const releasedAt = release ? await commitOf(release.commit, "--released-at") : undefined;
	const step = await resolvedStep(repoRoot, options.step, releasedAt);
	const releaseTitle = release?.version.replace(/^v/, "");
	const problems: string[] = await checkoutProblems(repoRoot, commit);
	if (release && releasedAt && releaseTitle !== undefined) {
		const tagProblem = await releaseTagProblem(repoRoot, releaseTitle, releasedAt);
		if (tagProblem) problems.push(`--release ${release.version}: ${tagProblem}`);
	}
	// `--raw -z`: per change, ":<merge mode> <commit mode> <object> <object> <status>" and the path, each NUL-ended.
	const changes = (
		await git(["diff-tree", "-r", "--raw", "-z", "--no-abbrev", ...DIFF_OPTIONS, merge, commit, "--"], repoRoot)
	).split("\0");
	for (let index = 0; index + 1 < changes.length; index += 2) {
		const [mergeMode = "", commitMode = ""] = (changes[index] ?? "").slice(1).split(" ");
		const changed = changes[index + 1] ?? "";
		if (!CHANGELOG_PATH_PATTERN.test(changed)) {
			problems.push(`${changed}: changed, and is not a package CHANGELOG.md`);
		}
		if (mergeMode !== "000000" && commitMode !== "000000" && mergeMode !== commitMode) {
			problems.push(
				`${changed}: mode ${mergeMode} at the merge, ${commitMode} in the commit checked; the step changes no file's mode`,
			);
		}
	}
	// The rerun compares bytes only, so every changelog must be a 100644 blob. The fixer writes a file in place, which
	// keeps its mode: a changelog the merge has as another mode is the merge's to fix, not the fixer's.
	const changelogEntries = async (revision: string) => {
		const entries = new Map<string, string>();
		for (const entry of (await git(["ls-tree", "-r", "-z", revision, "--", "packages"], repoRoot)).split("\0")) {
			const changelogPath = entry.slice(entry.indexOf("\t") + 1);
			if (CHANGELOG_PATH_PATTERN.test(changelogPath)) {
				const [mode = "", type = ""] = entry.slice(0, entry.indexOf("\t")).split(" ");
				entries.set(changelogPath, `${mode} ${type}`);
			}
		}
		return entries;
	};
	const mergeEntries = await changelogEntries(merge);
	for (const [changelogPath, entry] of await changelogEntries(commit)) {
		if (entry === "100644 blob") continue;
		const atMerge = mergeEntries.get(changelogPath);
		problems.push(
			atMerge === undefined || atMerge === "100644 blob"
				? `${changelogPath}: a ${entry} in the commit checked, not the regular file (100644 blob) the fixer writes`
				: `${changelogPath}: a ${atMerge} at the merge and ${atMerge === entry ? "in" : `a ${entry} in`} the commit checked; the compose takes a package CHANGELOG.md only as a 100644 regular file: make it one in a commit of its own (for 100755: git update-index --chmod=-x -- ${changelogPath}), and take that commit as the merge`,
		);
	}
	const mergePaths = await changelogPathsAt(repoRoot, merge);
	const treePaths = await changelogPathsAt(repoRoot, commit);
	for (const changelogPath of mergePaths.filter(candidate => !treePaths.includes(candidate))) {
		problems.push(`${changelogPath}: in the merge, not in the tree`);
	}
	for (const changelogPath of treePaths.filter(candidate => !mergePaths.includes(candidate))) {
		problems.push(`${changelogPath}: in the tree, not in the merge`);
	}
	const notes: string[] = [];
	problems.push(...(await reproductionProblems(repoRoot, merge, commit, step, treePaths, options, notes)));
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
	const tags = step.kind === "backfill" ? await samiTags(repoRoot) : [];
	const countsAt = await samiTagCounts(repoRoot, tags, treePaths);

	const files: ComposeFileSummary[] = [];
	for (const changelogPath of treePaths.filter(candidate => mergePaths.includes(candidate))) {
		const problem = (text: string) => problems.push(`${changelogPath}: ${text}`);
		const mergeRaw = await git(["cat-file", "blob", `${merge}:${changelogPath}`], repoRoot);
		const treeBytes = await gitBytes(["cat-file", "blob", `${commit}:${changelogPath}`], repoRoot);
		const treeRaw = treeBytes.toString("utf8");
		const mergeFile = splitArchiveFooter(mergeRaw);
		const treeFile = splitArchiveFooter(treeRaw);
		const mergeDocument = rawSections(mergeFile.body);
		const treeDocument = rawSections(treeFile.body);
		const bytes = treeBytes.length;
		// The plain run keeps a file's newest releases, so it can leave a merge's file over the ceiling (917b9ddd's
		// coding-agent before the backfill). Only the layout commit (--plain --layout-only) may: it is not a finished
		// compose, and it must not grow the file. --plain alone, the backfill and --release end the compose.
		const layoutKeeps = step.kind === "plain" && step.layoutOnly && bytes <= Buffer.byteLength(mergeRaw, "utf8");
		if (bytes > MAX_CHANGELOG_BYTES && !layoutKeeps) {
			problem(`${bytes} bytes, over the ${MAX_CHANGELOG_BYTES}-byte ceiling`);
		}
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
				const expected = await lastCommitBeforeCollapse(repoRoot, commit, changelogPath, mergeFile.archiveLink);
				if (target !== expected) {
					problem(
						`the archive footer links ${target.slice(0, 12)}, not ${expected?.slice(0, 12) ?? "(no commit)"} (the last commit to change the file before the collapse)`,
					);
				}
				const targetRaw = await gitMaybe(["cat-file", "blob", `${target}:${changelogPath}`], repoRoot);
				if (targetRaw === undefined) problem(`the archive footer's commit ${target.slice(0, 12)} is not here`);
				else {
					const targetFile = splitArchiveFooter(targetRaw);
					if (targetFile.archiveLink !== mergeFile.archiveLink) {
						problem(
							`the archive footer's commit ${target.slice(0, 12)} does not end in the merge's archive footer, so the chain of archived releases breaks`,
						);
					}
					archived = rawSections(targetFile.body).sections.filter(
						section => section.title !== "Unreleased" && !treeTitles.has(section.title),
					);
					if (archived.length === 0) problem("the archive footer is new, but archives no section");
					// A collapse removes the oldest sections: none it archives is newer than one the tree keeps.
					const oldestKept = treeDocument.sections.filter(section => section.title !== "Unreleased").at(-1);
					const [newestArchived] = archived.map(section => section.title).sort(compareVersionTitlesDesc);
					if (oldestKept && newestArchived && compareVersionTitlesDesc(oldestKept.title, newestArchived) > 0) {
						problem(
							`the archive footer archives [${newestArchived}], newer than [${oldestKept.title}], which the tree keeps: a collapse archives only the oldest sections`,
						);
					}
				}
			}
		}
		if (step.kind === "plain") {
			files.push({ path: changelogPath, footer, bytes });
			continue;
		}

		if (
			treeRaw !== mergeRaw &&
			(!mergeDocument.canonical ||
				mergeRaw !==
					(mergeFile.archiveLink ? appendArchiveFooter(mergeFile.body, mergeFile.archiveLink) : mergeFile.body))
		) {
			problem(
				"the merge's file is not laid out as the fixer writes a changelog, so the step rewrote bytes between its sections or around its footer; first commit exactly `bun scripts/fix-changelogs.ts`'s output on the merge (--verify-compose <merge> --plain --layout-only checks that commit; --check then exits 0), then compose on that commit",
			);
		}
		if (treeDocument.prefix !== mergeDocument.prefix) {
			problem("the text above the first release heading differs from the merge's");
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
		const mergeNotes = nonBulletLineCounts(unreleasedTexts(mergeDocument));
		const treeNotes = nonBulletLineCounts(unreleasedTexts(treeDocument));
		for (const key of [...new Set([...mergeNotes.keys(), ...treeNotes.keys()])].sort()) {
			if (mergeNotes.get(key) === treeNotes.get(key)) continue;
			const { category, text } = keyedText(key);
			problem(
				`[Unreleased] holds ${JSON.stringify(text)} ${category === "" ? "above the first category heading" : `under ### ${category}`}, a line that is not a bullet, ${treeNotes.get(key) ?? 0} time(s); the merge's [Unreleased] holds it ${mergeNotes.get(key) ?? 0} time(s)`,
			);
		}

		const mergeUnreleased = sectionTextCounts(unreleasedTexts(mergeDocument));
		const unreleased = sectionTextCounts(unreleasedTexts(treeDocument));
		if (step.kind === "backfill") {
			const held = new Map<string, Map<string, number>>();
			for (const section of [...treeLeft, ...archivedLeft])
				held.set(section.title, sectionTextCounts([section.text]));
			for (const text of placementProblems(
				mergeUnreleased,
				tags,
				index => countsAt(index, changelogPath)?.byCategory,
				held,
				unreleased,
			)) {
				problem(text);
			}
		}

		const keptNew = sectionTextCounts(treeLeft.map(section => section.text));
		const archivedNew = sectionTextCounts(archivedLeft.map(section => section.text));
		const after = new Map(unreleased);
		for (const counts of [keptNew, archivedNew]) {
			for (const [key, count] of counts) after.set(key, (after.get(key) ?? 0) + count);
		}
		for (const key of [...new Set([...mergeUnreleased.keys(), ...after.keys()])].sort()) {
			if (mergeUnreleased.get(key) !== after.get(key)) {
				problem(`${describeKey(key)}: ${mergeUnreleased.get(key) ?? 0} at the merge, ${after.get(key) ?? 0} after`);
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
						`[${releaseTitle}] holds ${describeKey(key)} ${held.get(key) ?? 0} time(s), expected ${expected.get(key) ?? 0}`,
					);
				}
			}
		}

		files.push({
			path: changelogPath,
			sections: {
				mergeUnreleased: countTotal(mergeUnreleased),
				keptNew: countTotal(keptNew),
				unreleased: countTotal(unreleased),
				archivedNew: countTotal(archivedNew),
				earlier: earlier.length,
				earlierKept: keptTitles.length,
				earlierArchived,
				newSections: treeLeft.length + archivedLeft.length,
			},
			footer,
			bytes,
		});
	}
	return { merge, commit, problems, notes, files };
}

const SAMI_TAG_PATTERN = /^v(\d+\.\d+\.\d+-sami\.(\d{4})(\d{2})(\d{2})-(\d{6}))$/;

/** The contents of `blobs`, by id, from one `git cat-file --batch`. */
async function readBlobs(repoRoot: string, blobs: readonly string[]): Promise<Map<string, string>> {
	const contents = new Map<string, string>();
	if (blobs.length === 0) return contents;
	const request = Buffer.from(blobs.map(blob => `${blob}\n`).join(""));
	const output = await gitBytes(["cat-file", "--batch"], repoRoot, callerGitEnv(repoRoot), request);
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

/**
 * The clone's sami tags, oldest stamp first (two of one stamp by name): the order the backfill gives out copies in.
 * Read by plumbing (`for-each-ref`), one tag a line whatever `column.ui` or `column.tag` say (porcelain `git tag -l`
 * printed several a line under them, and the backfill lost those).
 */
async function samiTags(repoRoot: string): Promise<SamiTag[]> {
	return (await git(["for-each-ref", "--format=%(refname)", "refs/tags/v*-sami.*"], repoRoot))
		.split("\n")
		.flatMap(line => {
			const tag = line.trim().replace(/^refs\/tags\//, "");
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
		for (const entry of (await git(["ls-tree", "-z", tag, "--", ...paths], repoRoot)).split("\0")) {
			const match = entry.match(/^\d+ blob ([0-9a-f]+)\t([\s\S]+)$/);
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
		// The network call keeps the caller's git configuration (a proxy, a credential helper): see hardenedGitEnv.
		const listing = await runGit(
			[...GIT_OPTIONS, "ls-remote", "--tags", options.tagsRemote],
			repoRoot,
			callerGitEnv(repoRoot),
		);
		if (listing.exitCode !== 0) {
			throw new Error(
				`git ls-remote --tags ${options.tagsRemote} exited ${listing.exitCode}: ${listing.stderr.trim()}`,
			);
		}
		for (const line of listing.stdout.toString("utf8").split("\n")) {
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
			leftParagraphs: placedItems > 0 ? unreleasedParagraphs(renderChangelog(document)) : [],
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
	return (
		await git(
			[
				"status",
				"--porcelain",
				"-z",
				"--no-renames",
				"--untracked-files=all",
				"--ignore-submodules=none",
				"--",
				...paths,
			],
			repoRoot,
		)
	)
		.split("\0")
		.filter(entry => entry.length > 0);
}

function parseCliArgs(args: readonly string[]): CliOptions {
	/**
	 * `args[index]`, an option's value; `message` when it is missing: absent, empty (unless `mayBeEmpty`), `-h`, or
	 * anything that starts with `--`, which is never a commit, path, remote, version, date or `--edit` value (a bullet's
	 * text starts with `- `), so `--commit --layout-only` and `--commit --bogus` have no commit.
	 */
	const value = (index: number, message: string, mayBeEmpty = false): string => {
		const given = args[index];
		if (given === undefined || (given === "" && !mayBeEmpty) || given === "-h" || given.startsWith("--")) {
			throw new Error(message);
		}
		return given;
	};
	const options: CliOptions = {
		mode: "write",
		recover: false,
		pin: false,
		help: false,
		backfill: false,
		plain: false,
		layoutOnly: false,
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
			case "--plain":
				options.plain = true;
				break;
			case "--layout-only":
				options.layoutOnly = true;
				break;
			case "--since":
				options.since = value(++index, "--since requires a tag or commit");
				break;
			case "--repo-root":
				options.repoRoot = value(++index, "--repo-root requires a path");
				break;
			case "--tags-remote":
				options.tagsRemote = value(++index, "--tags-remote requires a remote");
				break;
			case "--verify-compose":
				options.verifyCompose = value(++index, "--verify-compose requires a commit");
				break;
			case "--commit":
				options.commit = value(++index, "--commit requires a commit");
				break;
			case "--max-bytes": {
				const bytes = value(++index, "--max-bytes requires a positive whole number");
				if (!/^[1-9]\d*$/.test(bytes)) throw new Error("--max-bytes requires a positive whole number");
				options.maxBytes = Number(bytes);
				break;
			}
			case "--edit": {
				const message =
					"--edit requires five values: <changelog> <released category> <released text> <tree category> <tree text> (a category is '' above the first ### heading)";
				options.edits.push({
					path: value(index + 1, message),
					fromCategory: value(index + 2, message, true),
					from: value(index + 3, message),
					toCategory: value(index + 4, message, true),
					to: value(index + 5, message),
				});
				index += 5;
				break;
			}
			case "--renamed": {
				const message = "--renamed requires two values: <released changelog> <tree changelog>";
				options.renames.push({ from: value(index + 1, message), to: value(index + 2, message) });
				index += 2;
				break;
			}
			case "--release":
				options.release = value(++index, "--release requires a version");
				break;
			case "--released-at":
				options.releasedAt = value(++index, "--released-at requires a commit");
				break;
			case "--released-on":
				options.releasedOn = value(++index, "--released-on requires a date");
				break;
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
			options.mode === "check" ||
			(options.maxBytes !== undefined && options.verifyCompose === undefined))
	) {
		throw new Error(
			"--backfill-sami-sections combines only with --dry-run, --tags-remote and --repo-root, or with --verify-compose (and its --max-bytes)",
		);
	}
	if (options.maxBytes !== undefined && options.pin) {
		throw new Error("--max-bytes does not combine with --pin");
	}
	if (options.verifyCompose === undefined && (options.plain || options.layoutOnly || options.commit !== undefined)) {
		throw new Error(`--plain, --layout-only and --commit go with --verify-compose.\n${VERIFY_COMPOSE_FORMS}`);
	}
	if (options.verifyCompose !== undefined) {
		const steps = [options.plain, options.backfill, options.release !== undefined].filter(Boolean).length;
		if (steps !== 1) {
			throw new Error(
				`--verify-compose ${options.verifyCompose}: ${steps === 0 ? "no step given" : "more than one step given"}; it checks one step, named as the release owner ran it.\n${VERIFY_COMPOSE_FORMS}`,
			);
		}
		if (options.layoutOnly && !options.plain) {
			throw new Error(`--layout-only goes with --plain only.\n${VERIFY_COMPOSE_FORMS}`);
		}
		if (options.releasedOn !== undefined) {
			throw new Error(
				`--verify-compose replays only the release owner's documented compose steps: --released-on is outside the release owner's documented compose (the verifier takes the release heading's date from the version's stamp or the released commit), so it checks no compose made with it.\n${VERIFY_COMPOSE_FORMS}`,
			);
		}
		if (options.recover || options.pin || options.since !== undefined) {
			throw new Error(
				`--verify-compose does not combine with --recover, --pin or --since.\n${VERIFY_COMPOSE_FORMS}`,
			);
		}
		if (options.mode !== "write") {
			throw new Error(`--verify-compose does not combine with --dry-run or --check.\n${VERIFY_COMPOSE_FORMS}`);
		}
	}
	return options;
}

/** The forms `--verify-compose` takes, printed with each refusal of its arguments. */
const VERIFY_COMPOSE_FORMS = [
	"--verify-compose <merge> takes its step:",
	"  --plain [--layout-only]                            the plain run: a collapse alone; with --layout-only, the",
	"                                                     layout commit before a compose (a file it cannot shrink may",
	"                                                     stay over the ceiling: not a finished compose)",
	"  --backfill-sami-sections [--tags-remote <remote>]  the backfill, its commit, then the collapse",
	"  --release <version> --released-at <commit> [--edit ...]... [--renamed ...]...   --release and its collapse",
	"and checks [--commit <commit>] (default HEAD), the compose as it ships, with the step's [--max-bytes <n>].",
].join("\n");

/** The command lines the fixer takes: the head of {@link usage}, printed after each refusal of its arguments too. */
const USAGE_SYNOPSIS = [
	"Usage: bun scripts/fix-changelogs.ts [--dry-run|--check] [--since <tag>] [--recover] [--pin] [--max-bytes <n>]",
	"       bun scripts/fix-changelogs.ts --release <version> --released-at <commit> [--released-on <date>]",
	"                                     [--edit <changelog> <released category> <released text>",
	"                                             <tree category> <tree text>]...",
	"                                     [--renamed <released changelog> <tree changelog>]... [--dry-run|--check]",
	"       bun scripts/fix-changelogs.ts --backfill-sami-sections [--tags-remote <remote>] [--dry-run]",
	"       bun scripts/fix-changelogs.ts --verify-compose <merge> <the step> [--commit <commit>] [--max-bytes <n>]",
	"                                     (the step: --plain [--layout-only], --backfill-sami-sections",
	"                                     [--tags-remote <remote>], or --release <version> --released-at <commit>",
	"                                     [--edit ...]... [--renamed ...]...)",
].join("\n");

function usage(): string {
	return [
		USAGE_SYNOPSIS,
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
		"a [<version>] section is refused, and so is a clone without the published release's tag",
		"(v<version>, on <commit>): fetch the tags first. The collapse keeps the new section, and refuses",
		"to archive a section the last commit touching the file does not hold with exactly the same bullets.",
		"A line of [Unreleased] that is no bullet's text (a paragraph after a blank line, unindented) stays",
		"there; --release and the backfill print each one left in a file whose bullets moved.",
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
		"With --verify-compose <merge>, check <commit> (--commit, default HEAD: the compose as it ships,",
		"read from git's objects) against the release merge before the CHANGELOG step, and exit 1 on any",
		"difference; a checkout that differs from <commit> is one: an index or a working tree that differs,",
		"an untracked file that no ignore rule hides (the repository's, or the caller's own ignore file:",
		"core.excludesFile, else $XDG_CONFIG_HOME/git/ignore; an empty core.excludesFile names none), an",
		"index entry flagged assume-unchanged or skip-worktree on any path, and each package CHANGELOG.md",
		"on disk (ignored ones, dot directories and broken symlinks too) or in <commit> that is not",
		"<commit>'s regular file, byte for byte.",
		"It replays only the release owner's documented steps, as the release owner ran them, with the",
		"same OMP_REPO and --max-bytes: --plain (the plain run: a collapse alone), --plain --layout-only",
		"(the layout commit before a compose), --backfill-sami-sections [--tags-remote <remote>] (then",
		"the backfill's commit and the plain run's collapse), or --release ... (with its collapse); with",
		"no step, or two, or --released-on, it exits 2. Every git call but ls-remote reads no user, system",
		"or environment configuration and no replacement objects; the diffs and the tag lists are",
		"plumbing, with every option that changes their output named, so no repository setting changes",
		"them. A remote name and --released-at are read here, before the rerun. First it reruns the",
		"step: a temporary worktree at <merge> whose git sees none of the caller's GIT_DIR,",
		"GIT_INDEX_FILE and the like, the fixer's own code, and each package CHANGELOG.md of <commit>",
		"must equal its output byte for byte (the backfill's collapse runs at the commit from <merge> to",
		"<commit> that holds exactly the backfill's output); it prints the first differing lines of each",
		"file that differs. The worktree is $TMPDIR/fix-changelogs-verify/<token>/worktree, beside a",
		"marker the run writes and touches every 10 s; a <token> directory there already is a refusal",
		"that changes nothing in it. Each git call of the rerun leads a process group of its own; the",
		"run removes its worktree and marker when it ends, and on SIGINT, SIGTERM, SIGHUP or SIGQUIT it",
		"first stops each of those groups (the signal for up to 2 s, then SIGKILL for up to 2 s), then",
		"exits 130, 143, 129 or 131. A SIGKILL ends it at once: its git calls and worktree stay. It",
		"removes nothing else under that root: it prints each entry, and only for an entry proven to be a",
		"verify's rerun of this repository (its token, its marker, its worktree registered here) the",
		"commands a person runs to remove it, each path quoted (git worktree remove --force --force --",
		"<path>, then rm -r -- <its directory>). Then, to catch a",
		"wrong fixer, independent checks: a changed file other than a package CHANGELOG.md; a file whose",
		"mode changed, or a changelog that is not a 100644 blob (one the merge has as another mode: fix it",
		"in a commit of its own and take that as the merge); a CR",
		"byte, or a changed changelog not laid out as the fixer writes one; not exactly one [Unreleased],",
		"first; sections not in the fixer's order; a new footer that does not link",
		`${FORK_ARCHIVE_REPO} at the last commit before the collapse to change the file, archives nothing or`,
		"a section newer than one the tree keeps, or whose commit does not carry the merge's footer; a",
		"file over the ceiling (with --plain --layout-only: and larger than at the merge, as the plain run",
		"cannot shrink a file below the releases it keeps); with --release, no v<version> tag on <commit>.",
		"For the backfill and --release: a merge not laid out as the fixer writes it (first commit exactly",
		"the plain run's output on it, and check that commit with --verify-compose <merge> --plain",
		"--layout-only); a changed text above the",
		"first release heading; a section of the merge neither kept nor archived byte for byte; a new",
		"section holding anything but its heading, ### headings that each hold a bullet, and bullets (a",
		"paragraph after a blank line, unindented, is no bullet's text); [Unreleased] not keeping the",
		"merge's lines that are no bullet's; [Unreleased] at the merge not",
		"equal to [Unreleased] plus every new section, kept or archived (category and text, as a",
		"multiset). The backfill: a new section no local sami tag of that name placed, or with another",
		"date than its stamp's; a section or [Unreleased] holding another count of a text than the",
		"earliest-tag rule gives (copies at the merge c: each tag in stamp order gets min(c, the most any",
		"tag up to it carried) minus what earlier tags got, [Unreleased] the rest), or giving a tag's",
		"copies to other categories than those it carried the text under first. --release: a new section",
		"other than '## [<version>] - <date>', <date> the version's stamp date or <commit>'s UTC commit",
		"date; a changelog of <commit> with [Unreleased] bullets the tree lacks; anything --release",
		"refuses on the merge's file; a release section that does not hold exactly what it moves there.",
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
		"  --max-bytes <n>         The collapse's ceiling in bytes (default 262144); --verify-compose reruns",
		"                          the step with the same one.",
		"  --verify-compose <merge>  Check <commit> against <merge> and the step as above; exit 1 on any",
		"                          difference, 2 on arguments it does not take.",
		"  --plain [--layout-only] The step --verify-compose reruns: the plain run (--layout-only: the layout",
		"                          commit, which may keep a file it cannot shrink over the ceiling).",
		"  --commit <commit>       The commit --verify-compose checks (default HEAD).",
	].join("\n");
}

/** A line `--release` or the backfill left in a file's [Unreleased] that belongs to no bullet, with where it stands. */
function printLeftParagraphs(paragraphs: readonly LeftParagraph[]): void {
	for (const { category, text, bulletless } of paragraphs) {
		const where = category === "" ? "above the first category heading" : `under ### ${category}`;
		const alone = !bulletless ? "" : category === "" ? ", with no bullet left there" : ", which holds no bullet now";
		console.log(`    left in [Unreleased], no bullet's text, ${where}${alone}: ${JSON.stringify(text)}`);
	}
}

function printSummary(result: RunChangelogFixerResult, mode: CliOptions["mode"]): void {
	const suffix = mode === "write" ? "" : ` (${mode}, not written)`;
	if (result.release) {
		const { title, date, commit, files } = result.release;
		console.log(`Released ${title} (${date}): the bullets of ${commit.slice(0, 12)}'s [Unreleased]${suffix}:`);
		for (const file of files) {
			if (file.editedItems.length === 0) {
				console.log(`  ${file.path}: ${file.movedItems} bullet(s) moved`);
				printLeftParagraphs(file.leftParagraphs);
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
			printLeftParagraphs(file.leftParagraphs);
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
		printLeftParagraphs(file.leftParagraphs);
	}
}

function printComposeVerification(result: ComposeVerification): void {
	console.log(`Compared each changelog of ${result.commit.slice(0, 12)} with the merge ${result.merge.slice(0, 12)}:`);
	for (const { path: changelogPath, sections: counts, footer, bytes } of result.files) {
		const size =
			bytes > MAX_CHANGELOG_BYTES
				? `${bytes} bytes, over the ${MAX_CHANGELOG_BYTES}-byte ceiling: not a finished compose`
				: `${bytes} bytes`;
		console.log(
			counts === undefined
				? `  ${changelogPath}: footer ${footer}; ${size}`
				: `  ${changelogPath}: [Unreleased] ${counts.mergeUnreleased} at the merge = ${counts.keptNew} in kept new sections + ${counts.unreleased} in [Unreleased] + ${counts.archivedNew} archived; ` +
						`${counts.earlierKept} of ${counts.earlier} earlier section(s) kept, ${counts.earlierArchived} archived exactly; ` +
						`${counts.newSections} new section(s); footer ${footer}; ${size}`,
		);
	}
	for (const note of result.notes) console.log(note);
	if (result.problems.length === 0) {
		console.log("No difference from what the CHANGELOG step may change.");
		return;
	}
	for (const problem of result.problems) console.error(`  ${problem}`);
	console.error(`${result.problems.length} difference(s) from the merge: the compose stops.`);
}

async function main(): Promise<void> {
	let cliOptions: CliOptions;
	try {
		cliOptions = parseCliArgs(process.argv.slice(2));
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		console.error(`\n${USAGE_SYNOPSIS}\nRun with --help for every option.`);
		process.exit(2);
	}
	try {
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
				commit: cliOptions.commit,
				step: cliOptions.backfill
					? { kind: "backfill", tagsRemote: cliOptions.tagsRemote }
					: release
						? { kind: "release", release }
						: { kind: "plain", layoutOnly: cliOptions.layoutOnly },
				maxBytes: cliOptions.maxBytes,
			});
			printComposeVerification(verification);
			if (verification.problems.length > 0) process.exit(1);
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

		const result = await runChangelogFixer({
			repoRoot: cliOptions.repoRoot,
			since: cliOptions.since,
			write: cliOptions.mode === "write",
			recover: cliOptions.recover,
			release,
			maxBytes: cliOptions.maxBytes,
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
