/**
 * A resumed process that keeps its transcript's stored system prompt tells the model of each instruction section its
 * own build changed, one notice per section, naming the section the notice's text replaces. These cases hold how a
 * prompt splits into those sections: a wrong split names a section the prompt does not have, merges two sections, or
 * reports a change outside the instruction texts (which stay as stored until the release).
 */
import { describe, expect, it } from "bun:test";
import { changedSections, promptSections } from "@oh-my-pi/pi-coding-agent/session/prompt-sections";

interface PromptParts {
	skills?: string[];
	/** The bodies of the rule files every request carries, under `<generic-rules>`. */
	genericRules?: string[];
	/** The rulebook's entries, under `<domain-rules>`. */
	domainRules?: string[];
	files?: Array<[path: string, content: string]>;
	/** The subdirectories' context files, under `<dir-context>`. */
	dirContext?: string[];
	appended?: string;
	os?: string;
}

/** `lines` inside `tag`'s opening and closing lines, or nothing without lines. */
function tagged(tag: string, lines: readonly string[]): string[] {
	return lines.length > 0 ? [`<${tag}>`, ...lines, `</${tag}>`, ""] : [];
}

/**
 * The blocks of a system prompt laid out as the bundled templates lay them out: the template's block with its
 * `<skills>` list, its rules blocks and headings of its own, then the project prompt's block with `<workstation>`, the
 * context files under `<repo-rules>`, the `<dir-context>` list, the project prompt's `<critical>` block and the
 * appended text.
 */
function promptBlocks({
	skills = [],
	genericRules = [],
	domainRules = [],
	files = [],
	dirContext = [],
	appended = "",
	os = "linux",
}: PromptParts): string[] {
	const template = [
		"⁂ Role",
		"You are omp's trusted coding assistant.",
		"",
		"# Skills & Rules",
		...(skills.length > 0 ? ["Matching skill → MUST read `skill://<name>` first.", "<skills>"] : []),
		...skills.map(skill => `- ${skill}`),
		...(skills.length > 0 ? ["</skills>"] : []),
		"",
		...tagged("generic-rules", genericRules),
		...tagged(
			"domain-rules",
			domainRules.map(rule => `- ${rule}`),
		),
		"# Internal URLs",
		"- skill://<name>: instructions",
	].join("\n");
	const project = [
		"<project-context>",
		"<workstation>",
		`- OS: ${os}`,
		"</workstation>",
		"",
		...(files.length > 0 ? ["<repo-rules>", "MUST follow these context files for all tasks:"] : []),
		...files.flatMap(([path, content]) => [`<file path="${path}">`, content, "</file>"]),
		...(files.length > 0 ? ["</repo-rules>", ""] : []),
		...tagged(
			"dir-context",
			dirContext.length > 0
				? ["Before changes in these directories, MUST read:", ...dirContext.map(file => `- ${file}`)]
				: [],
		),
		"</project-context>",
		"",
		"<critical>",
		"- Each response MUST advance the task; completion only stopping condition.",
		"</critical>",
		"",
		appended,
	].join("\n");
	return [template, project.trim()];
}

const names = (blocks: string[]) => promptSections(blocks).map(({ kind, name, ordinal }) => ({ kind, name, ordinal }));

describe("promptSections", () => {
	it("names each section of the appended text by its heading path, at every heading level", () => {
		const appended = [
			"Opening line.",
			"",
			"# Goal",
			"Ship it.",
			"",
			"## Rules",
			"Test first.",
			"",
			"### Edge cases",
			"None.",
			"",
			"## Scope",
			"One file.",
			"",
			"# Notes #",
			"Nothing.",
		].join("\n");

		const sections = promptSections(promptBlocks({ appended }));

		// The template's own headings and the workstation lines are no instruction text.
		expect(sections.map(({ kind, name }) => ({ kind, name }))).toEqual([
			{ kind: "preamble", name: "" },
			{ kind: "heading", name: "Goal" },
			{ kind: "heading", name: "Goal › Rules" },
			{ kind: "heading", name: "Goal › Rules › Edge cases" },
			{ kind: "heading", name: "Goal › Scope" },
			{ kind: "heading", name: "Notes" },
		]);
		// A section runs to the next heading of any level, so a parent holds none of its subsections' text.
		expect(sections[1]?.text).toBe("# Goal\nShip it.");
		expect(sections[0]?.text).toBe("Opening line.");
	});

	it("keeps a heading line inside a code fence in the section around it", () => {
		const appended = ["# Setup", "```sh", "# not a heading", "```", "After the fence.", "", "# Next", "Done."].join(
			"\n",
		);

		const sections = promptSections(promptBlocks({ appended }));

		expect(sections.map(section => section.name)).toEqual(["Setup", "Next"]);
		expect(sections[0]?.text).toBe("# Setup\n```sh\n# not a heading\n```\nAfter the fence.");
	});

	it("numbers a repeated heading path, so a change to one of them names that one", () => {
		const blocks = (second: string) => promptBlocks({ appended: `# Notes\nFirst.\n\n# Notes\n${second}` });

		expect(names(blocks("Second."))).toEqual([
			{ kind: "heading", name: "Notes", ordinal: 1 },
			{ kind: "heading", name: "Notes", ordinal: 2 },
		]);
		expect(changedSections(blocks("Second."), blocks("Changed."))).toEqual([
			{ kind: "heading", name: "Notes", ordinal: 2, change: "changed", text: "# Notes\nChanged." },
		]);
	});

	it("gives each context file one section named by its path, headings in it included", () => {
		const sections = promptSections(
			promptBlocks({
				files: [
					["/repo/AGENTS.md", "# Build\nRun make."],
					["/repo/pkg/AGENTS.md", "Use bun."],
				],
			}),
		);

		expect(sections).toEqual([
			{
				kind: "file",
				name: "/repo/AGENTS.md",
				ordinal: 1,
				text: '<file path="/repo/AGENTS.md">\n# Build\nRun make.\n</file>',
			},
			{
				kind: "file",
				name: "/repo/pkg/AGENTS.md",
				ordinal: 1,
				text: '<file path="/repo/pkg/AGENTS.md">\nUse bun.\n</file>',
			},
		]);
	});

	it("gives the skills list one section, tags included", () => {
		const sections = promptSections(promptBlocks({ skills: ["deploy: Deploy it", "review: Review it"] }));

		expect(sections).toEqual([
			{
				kind: "skills",
				name: "<skills>",
				ordinal: 1,
				text: "<skills>\n- deploy: Deploy it\n- review: Review it\n</skills>",
			},
		]);
	});

	it("gives each rules block one section named by its tag, tags included", () => {
		const blocks = promptBlocks({
			skills: ["review: Review it"],
			genericRules: ["Run the parser tests before each commit."],
			domainRules: ["parser (src/parser/**): Parser conventions"],
			files: [["/repo/AGENTS.md", "Run make."]],
			dirContext: ["/repo/pkg/AGENTS.md"],
		});

		expect(names(blocks)).toEqual([
			{ kind: "skills", name: "<skills>", ordinal: 1 },
			{ kind: "tag", name: "<generic-rules>", ordinal: 1 },
			{ kind: "tag", name: "<domain-rules>", ordinal: 1 },
			{ kind: "file", name: "/repo/AGENTS.md", ordinal: 1 },
			{ kind: "tag", name: "<dir-context>", ordinal: 1 },
		]);
		expect(promptSections(blocks).find(section => section.name === "<generic-rules>")?.text).toBe(
			"<generic-rules>\nRun the parser tests before each commit.\n</generic-rules>",
		);
		// Each span is the section's own text in its block, so a frame that marks them keeps everything between them.
		expect(
			promptSections(blocks, { withSpans: true }).map(({ blockIndex, start, end }) =>
				blocks[blockIndex].slice(start, end),
			),
		).toEqual(promptSections(blocks).map(section => section.text));
	});

	it("locates sections in their original blocks, not at earlier copies of their text", () => {
		const repeated = "A repeated sentence.";
		const [template, project] = promptBlocks({
			skills: ["review: Review it"],
			files: [["/repo/AGENTS.md", "Run make."]],
			appended: `\n \t\n${repeated} \t\n\n# Next\nDo this.`,
		});
		const blocks = [`${template}\n${repeated}`, "An intervening block.", project];
		const sections = promptSections(blocks, { withSpans: true });
		expect(sections.map(({ blockIndex, start, end }) => blocks[blockIndex].slice(start, end))).toEqual(
			promptSections(blocks).map(section => section.text),
		);
		expect(sections.map(section => section.blockIndex)).toEqual([0, 2, 2, 2]);
		expect(sections[2]).toMatchObject({
			kind: "preamble",
			text: repeated,
			start: project.indexOf(repeated),
			end: project.indexOf(repeated) + repeated.length,
		});
		const framed = promptSections(blocks, { withSpans: true, includeFrame: true });
		expect(framed.map(({ blockIndex, start, end }) => blocks[blockIndex].slice(start, end))).toEqual(
			promptSections(blocks, { includeFrame: true }).map(section => section.text),
		);
		expect(framed.find(section => section.kind === "heading" && section.name === "Next")).toMatchObject({
			blockIndex: 2,
			start: project.indexOf("# Next"),
		});
	});
});

describe("changedSections", () => {
	it("lists each instruction section added, changed or removed, and nothing outside the instruction texts", () => {
		const stored = promptBlocks({
			skills: ["deploy: Deploy it"],
			files: [["/repo/AGENTS.md", "Run make."]],
			appended: "# Role\nReview the parser.\n\n# Rules\nTest first.\n\n# Notes\nNone.",
		});
		const built = promptBlocks({
			skills: ["deploy: Deploy it", "review: Review it"],
			files: [["/repo/AGENTS.md", "Run ninja."]],
			appended: "# Role\nReview the parser.\n\n# Rules\nTest last.\n\n# Scope\nOne file.",
			// The workstation lines change too: they stay as stored, told by nothing.
			os: "darwin",
		});

		expect(changedSections(stored, built)).toEqual([
			{
				kind: "skills",
				name: "<skills>",
				ordinal: 1,
				change: "changed",
				text: "<skills>\n- deploy: Deploy it\n- review: Review it\n</skills>",
			},
			{
				kind: "file",
				name: "/repo/AGENTS.md",
				ordinal: 1,
				change: "changed",
				text: '<file path="/repo/AGENTS.md">\nRun ninja.\n</file>',
			},
			{ kind: "heading", name: "Rules", ordinal: 1, change: "changed", text: "# Rules\nTest last." },
			{ kind: "heading", name: "Scope", ordinal: 1, change: "added", text: "# Scope\nOne file." },
			{ kind: "heading", name: "Notes", ordinal: 1, change: "removed" },
		]);
	});

	it("reports a skills list the later build no longer has as removed", () => {
		expect(changedSections(promptBlocks({ skills: ["deploy: Deploy it"] }), promptBlocks({}))).toEqual([
			{ kind: "skills", name: "<skills>", ordinal: 1, change: "removed" },
		]);
	});
});
