/**
 * The sections of a system prompt's instruction texts, and what changed in them between two builds of the prompt.
 *
 * A process that sends a system prompt in place of its own build (a resumed transcript's stored prompt, or a bound
 * prompt a rebuild in the middle of the session keeps) tells the model of each instruction section its own build
 * changed, at the tail of the request (`SessionTools`), so the cached prefix keeps its bytes. Only the instruction
 * texts are compared:
 * - the appended text (the operator's role prompt and instructions, after the project prompt's `<critical>` block),
 *   split at each Markdown heading outside a code fence;
 * - each context file under `<repo-rules>`, whole;
 * - the `<skills>` list, whole;
 * - each rules block, whole: the template's `<generic-rules>` (the rule files every request carries) and
 *   `<domain-rules>` (the rulebook), and the project prompt's `<dir-context>` (the context files of subdirectories).
 *
 * The rest of the prompt (the workspace tree, `<workstation>`, the environment lines, the template's own text) is no
 * instruction text: it stays as stored until the stored prompt is released.
 */

/** What part of the instruction texts a {@link PromptSection} is. */
export type PromptSectionKind = "heading" | "file" | "skills" | "preamble" | "tag";

/** Whether `value` names a {@link PromptSectionKind}. */
export function isPromptSectionKind(value: unknown): value is PromptSectionKind {
	return value === "heading" || value === "file" || value === "skills" || value === "preamble" || value === "tag";
}

/** Which section of the instruction texts: its kind, its name, and which of the sections of that name it is. */
export interface PromptSectionRef {
	readonly kind: PromptSectionKind;
	/**
	 * A heading section's heading path, the headings above it and its own joined by {@link HEADING_PATH_SEPARATOR}; a
	 * context file's path; `<skills>` for the skills list; a tag section's opening tag, such as `<generic-rules>`; empty
	 * for the appended text before its first heading.
	 */
	readonly name: string;
	/** 1 for the first section of this kind and name in the prompt, 2 for the second, and so on. */
	readonly ordinal: number;
}

/** A section of a system prompt's instruction texts, with its text as the prompt holds it. */
export interface PromptSection extends PromptSectionRef {
	/** The section's lines, its heading or opening tag included, without trailing whitespace. */
	readonly text: string;
}

/** The section's half-open text span, in UTF-16 offsets into its original block. */
export interface PromptSectionSpan extends PromptSection {
	readonly blockIndex: number;
	readonly start: number;
	readonly end: number;
}

/** A section one build of a prompt adds, changes or removes from another ({@link changedSections}). */
export interface PromptSectionChange extends PromptSectionRef {
	readonly change: "added" | "changed" | "removed";
	/** The section's text in the later build; absent for a removed section. */
	readonly text?: string;
}

/** Joins the headings of a heading path. */
export const HEADING_PATH_SEPARATOR = " › ";

/** How the project prompt's block opens: the block that holds the context files and the appended text. */
const PROJECT_BLOCK_START = "<project-context>\n";
const PROJECT_CONTEXT_CLOSE = "</project-context>";
const CRITICAL_OPEN = "<critical>";
const CRITICAL_CLOSE = "</critical>";
const REPO_RULES_OPEN = "<repo-rules>";
const REPO_RULES_CLOSE = "</repo-rules>";
const SKILLS_OPEN = "<skills>";
/** The opening lines of the template block's tag sections: the skills list and the rules blocks. */
const TEMPLATE_TAG_OPENS: readonly string[] = [SKILLS_OPEN, "<generic-rules>", "<domain-rules>"];
/** The opening lines of the project prompt's tag sections, after its context files. */
const PROJECT_TAG_OPENS: readonly string[] = ["<dir-context>"];

/** The skills list's section: a prompt holds one at most. */
export const SKILLS_SECTION: PromptSectionRef = { kind: "skills", name: SKILLS_OPEN, ordinal: 1 };

/** A context file's opening line, `<file path="…">`, with the path. */
const FILE_OPEN = /^<file path="(.*)">$/;
/** An ATX heading: up to three spaces, one to six `#`, then a space or the end of the line. */
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
/** A heading's closing sequence of `#`, after a space. */
const HEADING_CLOSE = /(?:^|[ \t]+)#+$/;
/** A code fence: up to three spaces, then three or more backticks or tildes. */
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
/** The blank lines a section's text starts with. */
const LEADING_BLANK_LINES = /^(?:[ \t]*\n)+/;

/** The key under which a section is compared: its kind, name and ordinal. */
export function promptSectionKey(section: PromptSectionRef): string {
	return `${section.kind}\u0000${section.name}\u0000${section.ordinal}`;
}

/** Collects sections, numbering each kind and name in the order they come. */
class SectionList {
	readonly sections: PromptSection[] = [];
	readonly #counts = new Map<string, number>();
	#blockIndex = 0;
	#lineStarts: number[] = [];

	constructor(private readonly withSpans: boolean) {}

	enterBlock(blockIndex: number, lines: readonly string[]): void {
		if (!this.withSpans) return;
		this.#blockIndex = blockIndex;
		let start = 0;
		this.#lineStarts = lines.map(line => {
			const at = start;
			start += line.length + 1;
			return at;
		});
	}

	add(kind: PromptSectionKind, name: string, lines: readonly string[], startLine: number, endLine: number): void {
		// The blank lines around a section part it from its neighbours; they are not its text.
		const trimmedEnd = lines.slice(startLine, endLine).join("\n").trimEnd();
		const text = trimmedEnd.replace(LEADING_BLANK_LINES, "");
		if (text.length === 0) return;
		const counted = `${kind}\u0000${name}`;
		const ordinal = (this.#counts.get(counted) ?? 0) + 1;
		this.#counts.set(counted, ordinal);
		const section: PromptSection = { kind, name, ordinal, text };
		if (this.withSpans) {
			const end = this.#lineStarts[startLine] + trimmedEnd.length;
			const span: PromptSectionSpan = { ...section, blockIndex: this.#blockIndex, start: end - text.length, end };
			this.sections.push(span);
		} else {
			this.sections.push(section);
		}
	}
}

/** Index of the first line at or after `from` that is `line`, before `end`; -1 when there is none. */
function lineIndex(lines: readonly string[], line: string, from: number, end = lines.length): number {
	for (let index = from; index < end; index++) if (lines[index] === line) return index;
	return -1;
}

/**
 * Where the project prompt's own `<critical>` block ends in `lines`: the `</critical>` line of the first
 * `</project-context>` line followed, past blank lines, by a `<critical>` line. Also gives where the project context
 * closes. Undefined when the block holds no such lines.
 */
function projectPromptFrame(lines: readonly string[]): { contextEnd: number; criticalEnd: number } | undefined {
	for (let index = lineIndex(lines, PROJECT_CONTEXT_CLOSE, 0); index >= 0;) {
		let next = index + 1;
		while (next < lines.length && lines[next].trim().length === 0) next++;
		if (lines[next] === CRITICAL_OPEN) {
			const criticalEnd = lineIndex(lines, CRITICAL_CLOSE, next + 1);
			return criticalEnd < 0 ? undefined : { contextEnd: index, criticalEnd };
		}
		index = lineIndex(lines, PROJECT_CONTEXT_CLOSE, index + 1);
	}
	return undefined;
}

/** Adds the context files under `<repo-rules>` in `lines[0, end)`, each one section named by its path. */
function addContextFiles(list: SectionList, lines: readonly string[], end: number): void {
	const open = lineIndex(lines, REPO_RULES_OPEN, 0, end);
	if (open < 0) return;
	const close = lines.lastIndexOf(REPO_RULES_CLOSE, end - 1);
	if (close < open) return;
	let path: string | undefined;
	let start = 0;
	for (let index = open + 1; index <= close; index++) {
		const match = index < close ? FILE_OPEN.exec(lines[index]) : null;
		if (index < close && !match) continue;
		if (path !== undefined) list.add("file", path, lines, start, index);
		if (match) {
			path = match[1];
			start = index;
		}
	}
}

/**
 * Adds each tag section in `lines[from, end)` whose opening line is one of `opens`, through its closing line, in the
 * order they come: the skills list as its own kind, any other as a tag section named by its opening tag.
 */
function addTagSections(
	list: SectionList,
	lines: readonly string[],
	opens: readonly string[],
	from: number,
	end: number,
): void {
	for (let index = from; index < end; index++) {
		const open = lines[index];
		if (!opens.includes(open)) continue;
		const close = lineIndex(lines, `</${open.slice(1)}`, index + 1, end);
		if (close < 0) continue;
		list.add(open === SKILLS_OPEN ? "skills" : "tag", open, lines, index, close + 1);
		index = close;
	}
}

/**
 * Adds the sections of the appended text in `lines[appendedStart, end)`: the text before its first heading, then one
 * per Markdown heading outside a code fence, each up to the next such heading of any level, named by its heading path.
 */
function addAppendedText(list: SectionList, lines: readonly string[], appendedStart: number, end = lines.length): void {
	const path: Array<{ level: number; title: string }> = [];
	let fence: { marker: string; length: number } | undefined;
	let kind: PromptSectionKind = "preamble";
	let name = "";
	let start = appendedStart;
	for (let index = appendedStart; index < end; index++) {
		const line = lines[index];
		const fenced = FENCE.exec(line);
		if (fence) {
			if (fenced && fenced[1][0] === fence.marker && fenced[1].length >= fence.length && !fenced[2].trim()) {
				fence = undefined;
			}
			continue;
		}
		if (fenced) {
			fence = { marker: fenced[1][0], length: fenced[1].length };
			continue;
		}
		const heading = HEADING.exec(line);
		if (!heading) continue;
		list.add(kind, name, lines, start, index);
		const level = heading[1].length;
		while (path.length > 0 && path[path.length - 1].level >= level) path.pop();
		path.push({ level, title: (heading[2] ?? "").replace(HEADING_CLOSE, "").trim() });
		kind = "heading";
		name = path.map(entry => entry.title).join(HEADING_PATH_SEPARATOR);
		start = index;
	}
	list.add(kind, name, lines, start, end);
}

const TAG_OPEN = /^<([a-z][\w-]*)(?:\s+[^<>]*)?>/;

/** Split the frame `lines[from, to)` into top-level tags and Markdown sections, without interpreting text inside a tag. */
function addFrame(list: SectionList, lines: readonly string[], from = 0, to = lines.length): void {
	let start = from;
	let fence: string | undefined;
	for (let index = from; index < to; index++) {
		const line = lines[index];
		const fenced = FENCE.exec(line);
		if (fenced) {
			if (!fence) fence = fenced[1];
			else if (fenced[1].startsWith(fence) && !fenced[2].trim()) fence = undefined;
			continue;
		}
		const tag = !fence && TAG_OPEN.exec(line)?.[1];
		if (!tag) continue;
		const closing = `</${tag}>`;
		let end = index;
		while (end < to && !lines[end].trimEnd().endsWith(closing)) end++;
		if (end === to) continue;
		addAppendedText(list, lines, start, index);
		list.add(tag === "skills" ? "skills" : "tag", `<${tag}>`, lines, index, end + 1);
		start = end + 1;
		index = end;
	}
	addAppendedText(list, lines, start, to);
}

/**
 * The sections of the instruction texts `blocks`, a system prompt's blocks, hold, in prompt order: the `<skills>` list
 * and the rules blocks (`<generic-rules>`, `<domain-rules>`) of the first block, the template's; then, in the project
 * prompt's block (the first that opens with `<project-context>`), each context file under `<repo-rules>`, the
 * `<dir-context>` block after them and the sections of the appended text after the project prompt's `<critical>`
 * block. A prompt without those parts has none of their sections.
 */
/** `options.includeFrame` also splits the text outside those sections into top-level tags and Markdown sections. */
export function promptSections(blocks: readonly string[], options?: { includeFrame?: boolean }): PromptSection[];
/** Includes each section's location without changing the text or ordering. */
export function promptSections(
	blocks: readonly string[],
	options: { withSpans: true; includeFrame?: boolean },
): PromptSectionSpan[];
export function promptSections(
	blocks: readonly string[],
	options?: { withSpans?: true; includeFrame?: boolean },
): PromptSection[] {
	const list = new SectionList(options?.withSpans === true);
	const template = blocks[0];
	if (options?.includeFrame) {
		for (const [blockIndex, block] of blocks.entries()) {
			const lines = block.split("\n");
			list.enterBlock(blockIndex, lines);
			const frame = block.startsWith(PROJECT_BLOCK_START) ? projectPromptFrame(lines) : undefined;
			if (!frame) {
				addFrame(list, lines);
				continue;
			}
			const rulesStart = lineIndex(lines, REPO_RULES_OPEN, 1, frame.contextEnd);
			const rulesEnd = lines.lastIndexOf(REPO_RULES_CLOSE, frame.contextEnd - 1);
			if (rulesStart >= 0 && rulesEnd > rulesStart) {
				addFrame(list, lines, 1, rulesStart);
				addContextFiles(list, lines, frame.contextEnd);
				addFrame(list, lines, rulesEnd + 1, frame.contextEnd);
			} else {
				addFrame(list, lines, 1, frame.contextEnd);
			}
			addFrame(list, lines, frame.contextEnd + 1, frame.criticalEnd + 1);
			addAppendedText(list, lines, frame.criticalEnd + 1);
		}
		return list.sections;
	}
	if (template !== undefined && !template.startsWith(PROJECT_BLOCK_START)) {
		const lines = template.split("\n");
		list.enterBlock(0, lines);
		addTagSections(list, lines, TEMPLATE_TAG_OPENS, 0, lines.length);
	}
	const projectIndex = blocks.findIndex(block => block.startsWith(PROJECT_BLOCK_START));
	if (projectIndex >= 0) {
		const lines = blocks[projectIndex].split("\n");
		const frame = projectPromptFrame(lines);
		if (frame) {
			list.enterBlock(projectIndex, lines);
			addContextFiles(list, lines, frame.contextEnd);
			const afterContextFiles = lines.lastIndexOf(REPO_RULES_CLOSE, frame.contextEnd - 1) + 1;
			addTagSections(list, lines, PROJECT_TAG_OPENS, afterContextFiles, frame.contextEnd);
			addAppendedText(list, lines, frame.criticalEnd + 1);
		}
	}
	return list.sections;
}

/**
 * The sections of the instruction texts that `built` adds to, changes in or removes from `stored`
 * ({@link promptSections}), each with its text in `built`: first those `built` holds, in its order, then those only
 * `stored` holds, in its order.
 */
export function changedSections(stored: readonly string[], built: readonly string[]): PromptSectionChange[] {
	return diffPromptSections(promptSections(stored), promptSections(built));
}

/** Compares parsed sections, including those reconstructed from prompt-change messages. */
export function diffPromptSections(
	stored: Iterable<PromptSection>,
	built: readonly PromptSection[],
): PromptSectionChange[] {
	const before = new Map(Array.from(stored, section => [promptSectionKey(section), section]));
	const changes: PromptSectionChange[] = [];
	for (const section of built) {
		const key = promptSectionKey(section);
		const was = before.get(key);
		before.delete(key);
		if (was?.text === section.text) continue;
		changes.push({ ...section, change: was ? "changed" : "added" });
	}
	for (const { kind, name, ordinal } of before.values()) changes.push({ kind, name, ordinal, change: "removed" });
	return changes;
}
