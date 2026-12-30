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
	/** Size ceiling override in bytes; defaults to {@link MAX_CHANGELOG_BYTES}. */
	maxBytes?: number;
}

export interface RunChangelogFixerResult {
	since: string;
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

/**
 * Collapse the oldest sections of a rendered changelog until the file
 * (including the `archiveLink` footer) fits in `maxBytes`. The first section
 * (`[Unreleased]`) and every section through the `minKeptReleases`-th release
 * heading after it are always kept, so the result may exceed `maxBytes` when
 * those alone are over budget. Only a release heading counts toward that floor:
 * a section such as `## [Upgrade notes]` is kept with its neighbours but is no
 * release, so the application still shows `minKeptReleases` releases. Returns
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
		if (isSectionHeading(lines[index] ?? "")) headingLines.push(index);
	}
	let minKeptSections = 1;
	for (let kept = 0; kept < minKeptReleases && minKeptSections < headingLines.length; minKeptSections++) {
		if (isReleaseHeading(lines[headingLines[minKeptSections] ?? 0] ?? "")) kept++;
	}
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
 */
export function collectPromotableAddedItemLines(diffText: string, oldPath: string, newPath: string): Set<number> {
	const candidates: AddedItemCandidate[] = [];
	const ownHeader = changelogDiffHeader(oldPath, newPath);
	const removals: RemovedItemOccurrence[] = [];
	let ownParts = 0;
	let inOwnFile = false;
	let newLine = 0;
	let hunk = -1;
	for (const rawLine of diffText.replace(/\r\n/g, "\n").split("\n")) {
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
 * ({@link compareTagNames}): only tags in HEAD's history (`--merged=HEAD`), so a release from
 * another line of history (another branch's tag, an `evidence/*` tag) never enters these
 * changelogs. Bounded to the commits at or after the `clog` baseline so a recovery never
 * resurrects a bullet that was intentionally dropped before the last authoritative rewrite; without
 * a baseline it reads every tag HEAD holds. Listed by `for-each-ref` with a fixed format, which no
 * git config changes (`column.ui` can put `git tag`'s list in columns).
 */
async function recoveryTags(repoRoot: string): Promise<string[]> {
	const baseline = await changelogBaselineCommit(repoRoot);
	const listArgs = [
		"for-each-ref",
		"--merged=HEAD",
		...(baseline ? [`--contains=${baseline}`] : []),
		"--format=%(refname:strip=2)",
		"refs/tags/",
	];
	return (await git(listArgs, repoRoot))
		.split("\n")
		.map(tag => tag.trim())
		.filter(tag => tag.length > 0)
		.sort(compareTagNames);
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
			const content = await gitMaybe(["cat-file", "blob", `${tag}:${changelogPath}`], repoRoot);
			if (content === undefined) continue;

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

/**
 * The changelogs Git sees as changed since `since`, each current path with the path it had there:
 * the path it was renamed from, else its own. A changelog that is not listed has no diff. Read from
 * `-z` output, whose paths Git never quotes, so a path with a space or a non-ASCII byte is the path
 * on disk.
 */
async function changedChangelogs(repoRoot: string, since: string): Promise<Map<string, string>> {
	const formerPaths = new Map<string, string>();
	const output = await git(
		["diff", "--name-status", "-z", ...RENAME_FLAGS, "--no-color", "--no-relative", since, "--", CHANGELOG_GLOB],
		repoRoot,
	);
	const fields = output.split("\0");
	for (let index = 0; index < fields.length; index++) {
		const status = fields[index] ?? "";
		if (status.startsWith("R")) {
			formerPaths.set(fields[index + 2] ?? "", fields[index + 1] ?? "");
			index += 2;
		} else if (status.startsWith("C")) {
			index += 2;
		} else if (status) {
			formerPaths.set(fields[index + 1] ?? "", fields[index + 1] ?? "");
			index += 1;
		}
	}
	return formerPaths;
}

/**
 * The diff since `since` of one changelog only: the changelog at `oldPath` when `since` was cut, now
 * at `newPath` (the same path unless Git sees it as renamed). The pathspecs name those two paths
 * literally, from the top of the repository, and leave out the files below a directory at either
 * path, so no other file has a part in this diff. Its hunks are those {@link CHANGELOG_HUNK_FLAGS}
 * decide, and its prefixes and path quoting are set on the command line, whatever `diff.noprefix`,
 * `diff.mnemonicPrefix`, `diff.srcPrefix`, `diff.dstPrefix` or `core.quotePath` say, so the
 * changelog's part opens with the line {@link changelogDiffHeader} builds for it.
 */
async function changelogOwnDiff(repoRoot: string, since: string, oldPath: string, newPath: string): Promise<string> {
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
			"--",
			...pathspecs,
		],
		repoRoot,
	);
}

/**
 * The identities ({@link releaseIdentity}) of the releases the changelog held at `since`, read from
 * `baselinePath`, its path there; none when it did not exist there (or git cannot read it), so then
 * no item of it is promoted.
 */
async function baselineReleaseIdentities(repoRoot: string, since: string, baselinePath: string): Promise<Set<string>> {
	const identities = new Set<string>();
	const content = await gitMaybe(["cat-file", "blob", `${since}:${baselinePath}`], repoRoot);
	if (content === undefined) return identities;
	for (const section of parseChangelog(splitArchiveFooter(content).body).sections) {
		if (isReleaseHeading(section.heading)) identities.add(releaseIdentity(section.heading));
	}
	return identities;
}

export async function runChangelogFixer(options: RunChangelogFixerOptions = {}): Promise<RunChangelogFixerResult> {
	const repoRoot = await resolveRepoRoot(options.repoRoot);
	const since = await resolveSince(repoRoot, options.since);
	const paths = await changelogPaths(repoRoot);
	const formerPaths = options.recover ? new Map<string, string>() : await changedChangelogs(repoRoot, since);
	const historicalRecoveryByPath = options.recover
		? await collectHistoricalReleaseRecovery(repoRoot, paths)
		: new Map<string, HistoricalReleaseRecovery>();
	const changedFiles: ChangedChangelogSummary[] = [];

	for (const changelogPath of paths) {
		const absolutePath = path.join(repoRoot, changelogPath);
		const rawContent = await Bun.file(absolutePath).text();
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
		const formerPath = formerPaths.get(changelogPath);
		const promotable =
			formerPath === undefined
				? new Set<number>()
				: collectPromotableAddedItemLines(
						await changelogOwnDiff(repoRoot, since, formerPath, changelogPath),
						formerPath,
						changelogPath,
					);
		const result = fixChangelogContent(
			recoveredContent,
			promotable,
			historicalRecovery?.itemKeys ?? new Set<string>(),
			promotable.size > 0
				? await baselineReleaseIdentities(repoRoot, since, formerPath ?? changelogPath)
				: undefined,
		);

		let body = result.content;
		let archiveLink = existingArchiveLink;
		let collapsedReleases = 0;
		const maxBytes = options.maxBytes ?? MAX_CHANGELOG_BYTES;
		const projectedBytes =
			Buffer.byteLength(body, "utf8") + (archiveLink ? Buffer.byteLength(`\n${archiveLink}\n`, "utf8") : 0);
		if (projectedBytes > maxBytes) {
			// The last commit touching this file still holds every section being
			// collapsed (plus any earlier footer, chaining further back).
			const archiveCommit = (await gitMaybe(["rev-list", "-1", "HEAD", "--", changelogPath], repoRoot))?.trim();
			if (archiveCommit) {
				const candidateLink = archiveLinkLine(changelogPath, archiveCommit);
				const collapsed = collapseChangelogTail(
					body,
					candidateLink,
					maxBytes,
					MIN_KEPT_RELEASES_BY_PATH[changelogPath],
				);
				if (collapsed.collapsedReleases > 0) {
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

		if (options.write !== false) {
			await Bun.write(absolutePath, finalContent);
		}
	}

	return { since, changedFiles };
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
		"and replaced with a footer linking the last commit that still contains them. Repeated",
		"collapses chain — each footer's commit carries the previous footer.",
		"",
		`The baseline defaults to the '${CHANGELOG_BASELINE_NAME}' ref (the last authoritative rewrite)`,
		"when it is newer than the latest version tag, otherwise the latest version tag — so a",
		"--recover is not undone by a later plain run.",
		"",
		"With --recover, the fixer scans every tagged changelog snapshot in HEAD's history from the",
		"baseline forward and treats every historically released bullet as authoritative, so stale",
		"[Unreleased] items copied forward by past bad releases are pruned even if the current file no",
		"longer contains a matching released copy. A release missing from the file comes back, except",
		"one behind its archive footer, which stays collapsed. After committing a recovery, run --pin",
		"to mark it.",
		"",
		`With --pin, move the '${CHANGELOG_BASELINE_NAME}' baseline ref to HEAD and exit without fixing.`,
		"",
		"Options:",
		"  --dry-run          Print what would change without writing files.",
		"  --check            Exit 1 if any changelog would change.",
		"  --since <tag>      Compare changelog additions against this tag/commit instead of the baseline.",
		"  --recover          Rebuild against historically released bullets from the baseline forward.",
		`  --pin              Move the '${CHANGELOG_BASELINE_NAME}' baseline ref to HEAD, then exit.`,
		"  --repo-root <dir>  Run against an explicit repository root.",
	].join("\n");
}

function printSummary(result: RunChangelogFixerResult, mode: CliOptions["mode"]): void {
	const suffix = mode === "write" ? "" : ` (${mode}, not written)`;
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

		const result = await runChangelogFixer({
			repoRoot: cliOptions.repoRoot,
			since: cliOptions.since,
			write: cliOptions.mode === "write",
			recover: cliOptions.recover,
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
