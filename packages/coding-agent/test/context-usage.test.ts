/**
 * Contract: tool schema token estimation reflects the wire JSON Schema.
 *
 * Tools authored with arktype must be counted by the JSON Schema providers
 * actually receive — not by stringifying the arktype instance's enumerable
 * internals, which massively overcounts.
 */
import { describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Model, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import { normalizeTools } from "@oh-my-pi/pi-agent-core/agent-loop";
import {
	compactionContextTokens,
	DEFAULT_COMPACTION_SETTINGS,
	shouldCompact,
} from "@oh-my-pi/pi-agent-core/compaction";
import { arkToWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import type { Tool } from "@oh-my-pi/pi-ai";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { buildSystemPrompt } from "@oh-my-pi/pi-coding-agent/system-prompt";
import {
	type NonMessageTokenSource,
	computeNonMessageBreakdown,
	computeNonMessageTokens,
	estimateToolSchemaTokens,
	getToolSchemaMetadataRevision,
	invalidateToolSchemaMetadata,
	promptSourcesForBlocks,
} from "../src/session/context-usage";

const tokenizer = new Tokenizer();

describe("estimateToolSchemaTokens", () => {
	it("counts arktype tool schemas by their wire JSON Schema, not arktype internals", () => {
		const parameters = type({
			"query /** search query */": "string",
			"limit?": "number",
		});
		const arktypeEstimate = estimateToolSchemaTokens(
			[{ name: "web_search", description: "Searches the web.", parameters } as never],
			tokenizer,
		);
		const wireEstimate = estimateToolSchemaTokens(
			[{ name: "web_search", description: "Searches the web.", parameters: arkToWireSchema(parameters) } as never],
			tokenizer,
		);
		expect(arktypeEstimate).toBe(wireEstimate);
	});

	it("skips a parameters value that stringifies to undefined, counting exactly name + description", () => {
		// A plain function is neither an arktype schema nor JSON-serializable:
		// the independent unserializable-schema fallback must skip it while the
		// tool's own strings still contribute their exact token share.
		const estimate = estimateToolSchemaTokens(
			[{ name: "odd", description: "odd tool", parameters: function bareSchema() {} } as never],
			tokenizer,
		);
		expect(estimate).toBe(estimateToolSchemaTokens([{ name: "odd", description: "odd tool" } as never], tokenizer));
	});

	it("counts rendered examples, which the agent loop appends to the wire description", () => {
		const tool = { name: "grep", description: "Search files.", parameters: { type: "object" } };
		const examples = [{ caption: "Find TODOs", call: { pattern: "TODO", path: "src" } }];
		const without = estimateToolSchemaTokens([tool as never], tokenizer);
		const withExamples = estimateToolSchemaTokens([{ ...tool, examples } as never], tokenizer);
		expect(withExamples).toBeGreaterThan(without);
	});

	it("skips non-string name/description fragments", () => {
		const estimate = estimateToolSchemaTokens(
			[{ name: "odd", description: undefined, parameters: { type: "object" } } as never],
			tokenizer,
		);
		expect(estimate).toBeGreaterThan(0);
	});

	it("does not reread dynamic metadata until its explicit revision changes", () => {
		let description = "short";
		let reads = 0;
		const tool = {
			name: "dynamic",
			get description() {
				reads++;
				return description;
			},
			parameters: {},
		};
		const tools = [tool];
		const first = estimateToolSchemaTokens(tools, tokenizer);
		expect(reads).toBe(1);
		expect(estimateToolSchemaTokens(tools, tokenizer)).toBe(first);
		expect(reads).toBe(1);

		description = "a substantially longer dynamic description after a live policy update";
		invalidateToolSchemaMetadata(tools);
		expect(getToolSchemaMetadataRevision(tools)).toBe(1);
		expect(estimateToolSchemaTokens(tools, tokenizer)).toBeGreaterThan(first);
		expect(reads).toBe(2);
	});

	it("separates array, tokenizer, source-revision, and prune-mode cache keys", () => {
		let reads = 0;
		const tool = {
			name: "dynamic",
			get description() {
				reads++;
				return "metadata";
			},
			parameters: {},
		};
		const tools = [tool];
		estimateToolSchemaTokens(tools, tokenizer, { sourceRevision: 1 });
		estimateToolSchemaTokens(tools, tokenizer, { sourceRevision: 1 });
		expect(reads).toBe(1);

		estimateToolSchemaTokens(tools, tokenizer, { sourceRevision: 2 });
		expect(reads).toBe(2);
		estimateToolSchemaTokens([...tools], tokenizer, { sourceRevision: 2 });
		expect(reads).toBe(3);
		estimateToolSchemaTokens(tools, new Tokenizer(), { sourceRevision: 2 });
		expect(reads).toBe(4);
		const full = estimateToolSchemaTokens(tools, tokenizer, { sourceRevision: 2 });
		expect(estimateToolSchemaTokens(tools, tokenizer, { sourceRevision: 2, pruneDescriptions: true })).toBeLessThan(
			full,
		);
	});
});

describe("pruned tool description accounting", () => {
	// With the catalog inlined into the system prompt, normalizeTools ships each
	// tool as its name plus the description-stripped schema. Counting the full
	// specs again double-counts every description (issue #17329).
	const tools = [
		{
			name: "grep",
			description: `Search files by regex. ${"Supports globs, context lines, and multiline patterns. ".repeat(20)}`,
			parameters: type({
				"pattern /** regular expression to search for */": "string",
				"path? /** file or directory to search */": "string",
			}),
			examples: [{ caption: "Find TODOs", call: { pattern: "TODO", path: "src" } }],
		},
	];
	const prunedWireTokens = tokenizer.countTokens(
		(normalizeTools(tools as never, { injectIntent: false, pruneDescriptions: true }) ?? []).flatMap(tool =>
			[tool.name, tool.description, JSON.stringify(tool.parameters)].filter(part => part !== ""),
		),
	);

	it("counts the pruned wire specs while the agent prunes, and the full specs otherwise", () => {
		const systemPrompt = ["You are an assistant."];
		let prune = true;
		const agent = { state: { tools }, prunesToolDescriptions: () => prune };
		const session: NonMessageTokenSource = { systemPrompt, agent };
		const pruned = computeNonMessageBreakdown(session, tokenizer).toolsTokens;
		expect(pruned).toBe(prunedWireTokens);
		expect(computeNonMessageTokens(session, tokenizer)).toBe(tokenizer.countTokens(systemPrompt) + pruned);

		// A model or dialect switch flips pruning on the live agent without replacing the roster.
		prune = false;
		const full = computeNonMessageBreakdown(session, tokenizer).toolsTokens;
		expect(full).toBe(estimateToolSchemaTokens(tools as never, tokenizer));
		expect(full).toBeGreaterThan(pruned);
		expect(computeNonMessageTokens(session, tokenizer)).toBe(tokenizer.countTokens(systemPrompt) + full);
	});
});

describe("deferred tool schema accounting", () => {
	it("does not let Cursor's server-side MCP catalog force compaction below provider usage", () => {
		const spec: ModelSpec<"anthropic-messages"> = {
			id: "claude-opus-5-5",
			name: "Claude Opus",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 100_000,
			maxTokens: 8192,
		};
		const directModel = buildModel(spec);
		const cursorModel = buildModel({ ...spec, api: "cursor-agent", provider: "cursor" });
		const tools = Array.from({ length: 200 }, (_, index) => ({
			name: `mcp__service__tool_${index}`,
			description: `Search records ${"search account records with detailed query filters and output metadata ".repeat(110)}`,
			parameters: type({ query: "string" }),
		}));
		const systemPrompt = ["You are an assistant."];
		const session: NonMessageTokenSource & { model: Model } = {
			model: directModel,
			systemPrompt,
			agent: { state: { tools } },
		};
		const direct = computeNonMessageTokens(session, tokenizer);
		expect(shouldCompact(compactionContextTokens(9000, direct), 100_000, DEFAULT_COMPACTION_SETTINGS)).toBe(true);

		session.model = cursorModel;
		const cursor = computeNonMessageTokens(session, tokenizer);
		expect(cursor).toBe(tokenizer.countTokens(systemPrompt));
		expect(computeNonMessageBreakdown(session, tokenizer).toolsTokens).toBe(0);
		expect(shouldCompact(compactionContextTokens(9000, cursor), 100_000, DEFAULT_COMPACTION_SETTINGS)).toBe(false);

		session.model = directModel;
		expect(computeNonMessageTokens(session, tokenizer)).toBe(direct);
	});
});

/**
 * Contract: the non-message token totals reflect the CURRENT system prompt,
 * tools, and skills — including after they change via reference replacement
 * (the setSystemPrompt/setTools pattern), and stay stable while those inputs
 * hold the same identity. The memo must never serve a stale value for changed
 * inputs.
 */
describe("computeNonMessageTokens / computeNonMessageBreakdown memoization", () => {
	function makeSession(systemPrompt: string[], tools: unknown[] = []) {
		return { systemPrompt, agent: { state: { tools } } };
	}

	it("recomputes when the system prompt reference changes and caches otherwise", () => {
		const session = makeSession(["system prompt alpha"]);
		const first = computeNonMessageTokens(session as never, tokenizer);
		// Same inputs (identical refs) → cached, identical value.
		expect(computeNonMessageTokens(session as never, tokenizer)).toBe(first);
		// Replace the system prompt reference (mirrors setSystemPrompt).
		session.systemPrompt = ["system prompt beta with more tokens than alpha"];
		const afterChange = computeNonMessageTokens(session as never, tokenizer);
		expect(afterChange).toBeGreaterThan(first);
		// Cached on the new inputs.
		expect(computeNonMessageTokens(session as never, tokenizer)).toBe(afterChange);
	});

	it("recomputes the breakdown when the tools reference changes", () => {
		const session = makeSession(["base"], []);
		const before = computeNonMessageBreakdown(session as never, tokenizer);
		expect(before.toolsTokens).toBe(0);
		// New tools array reference (mirrors setTools).
		session.agent.state.tools = [{ name: "search", description: "search the web", parameters: {} }];
		const after = computeNonMessageBreakdown(session as never, tokenizer);
		expect(after.toolsTokens).toBeGreaterThan(0);
		// Cached on the new tools.
		expect(computeNonMessageBreakdown(session as never, tokenizer).toolsTokens).toBe(after.toolsTokens);
	});

	it("shares one cache entry so tokens and breakdown invalidate together", () => {
		const session = makeSession(["shared prompt"]);
		const tokens = computeNonMessageTokens(session as never, tokenizer);
		const breakdown = computeNonMessageBreakdown(session as never, tokenizer);
		// Changing the system prompt ref must invalidate BOTH fields, not just
		// the one most recently touched.
		session.systemPrompt = ["shared prompt but longer now to shift the count"];
		expect(computeNonMessageTokens(session as never, tokenizer)).not.toBe(tokens);
		expect(computeNonMessageBreakdown(session as never, tokenizer).systemPromptTokens).not.toBe(
			breakdown.systemPromptTokens,
		);
	});

	it("invalidates settings-backed dynamic descriptions on the settings revision", () => {
		let description = "short";
		const tool = {
			name: "dynamic",
			get description() {
				return description;
			},
			parameters: {},
		};
		const session = {
			...makeSession(["base"], [tool]),
			settings: { revision: 1, get: () => true },
		};
		const first = computeNonMessageBreakdown(session as never, tokenizer, session.settings.revision).toolsTokens;
		description = "a longer settings-backed description after a live update";
		session.settings.revision++;
		expect(
			computeNonMessageBreakdown(session as never, tokenizer, session.settings.revision).toolsTokens,
		).toBeGreaterThan(first);
	});
});

/**
 * Contract: on a model that keeps its tool declaration across a conversation,
 * the next request still declares a tool taken off the roster, and the
 * non-message totals count it from its sent definition. `Agent.declaredTools`
 * builds a new list each time the agent's tools, its declaration or its sent
 * definitions change (a deferred tool as a copy), so the count is kept while
 * the withdrawn definitions are the same: a rebuilt total or a replaced roster
 * does not count them again, a new declaration does.
 */
describe("withdrawn declared tool accounting", () => {
	it("counts a withdrawn tool's sent definition again only when that definition changes", () => {
		const readTool = { name: "read", description: "Read a file.", parameters: { type: "object" } };
		const parameters = { type: "object", properties: { command: { type: "string" } }, required: ["command"] };
		let withdrawn = { name: "bash", description: "Run a shell command and return its output.", parameters };
		const agent = {
			state: { tools: [readTool] },
			// A new list on each call, the withdrawn tool as a copy, as a new build of the agent's list gives it.
			declaredTools: () => [readTool, { ...withdrawn }],
		};
		const session = { systemPrompt: ["base"], agent };
		const expected =
			estimateToolSchemaTokens([readTool as never], tokenizer) +
			tokenizer.countTokens(["bash", withdrawn.description, JSON.stringify(parameters)]);
		const countTokens = vi.spyOn(tokenizer, "countTokens");
		const bashCounts = () =>
			countTokens.mock.calls.filter(([text]) => Array.isArray(text) && text.includes("bash")).length;
		try {
			expect(computeNonMessageBreakdown(session as never, tokenizer).toolsTokens).toBe(expected);
			expect(bashCounts()).toBe(1);

			// A new system prompt rebuilds the totals, and setTools replaces the roster with the same tools: the
			// withdrawn definition is the same, so it is not counted again.
			session.systemPrompt = ["base with more words in it"];
			agent.state.tools = [readTool];
			computeNonMessageTokens(session as never, tokenizer);
			expect(bashCounts()).toBe(1);

			// A later declaration sends it with another definition.
			withdrawn = { ...withdrawn, description: "Run a command." };
			computeNonMessageTokens(session as never, tokenizer);
			expect(bashCounts()).toBe(2);
		} finally {
			countTokens.mockRestore();
		}
	});
});

/**
 * Contract: the Skills category counts only skills actually rendered into the
 * system prompt (mirroring `buildSystemPrompt`'s filter) — hidden/explicit-only
 * skills, and every skill when the `read` tool is absent, contribute zero. The
 * System-prompt subtraction must not be inflated by unrendered skill metadata
 * and clamped to 0 (issue #6498).
 */
describe("computeNonMessageBreakdown skills filtering", () => {
	const readTool: Tool = { name: "read", description: "read files", parameters: {} };
	const hidden: Skill = {
		name: "hidden-skill",
		description: "X".repeat(4000),
		filePath: "/s/h.md",
		baseDir: "/s",
		source: "test",
		hide: true,
	};
	const visible: Skill = {
		name: "vis",
		description: "small visible skill",
		filePath: "/s/v.md",
		baseDir: "/s",
		source: "test",
	};
	const template =
		"You are an agent.\nSkills:\n{% for skill in skills %}\n- {{ skill.name }}: {{ skill.description }}\n{% endfor %}";

	async function session(tools: Tool[], skills: Skill[]) {
		const built = await buildSystemPrompt({
			cwd: import.meta.dir,
			personality: "none",
			activeRepoContext: null,
			systemPromptTemplate: template,
			contextFiles: [],
			noContextFiles: true,
			rules: [],
			skills,
			toolNames: tools.map(tool => tool.name),
			workspaceTree: {
				rootPath: import.meta.dir,
				rendered: "",
				truncated: false,
				totalLines: 0,
				agentsMdFiles: [],
			},
		});
		return {
			systemPrompt: built.systemPrompt,
			systemPromptSources: built.sources,
			agent: { state: { tools } },
		};
	}

	it("excludes hidden skills and does not clamp System prompt to 0", async () => {
		const b = computeNonMessageBreakdown(await session([readTool], [hidden, visible]), tokenizer);
		// Only the visible skill is counted, not the large hidden one.
		expect(b.skillsTokens).toBe(
			computeNonMessageBreakdown(await session([readTool], [visible]), tokenizer).skillsTokens,
		);
		expect(b.skillsTokens).toBeGreaterThan(0);
		expect(b.skillsTokens).toBeLessThan(100);
		expect(b.systemPromptTokens).toBeGreaterThan(0);
	});

	it("counts zero Skills tokens when the read tool is unavailable", async () => {
		const b = computeNonMessageBreakdown(await session([], [hidden, visible]), tokenizer);
		expect(b.skillsTokens).toBe(0);
		expect(b.systemPromptTokens).toBe(
			computeNonMessageBreakdown(await session([], []), tokenizer).systemPromptTokens,
		);
	});

	it("counts frozen rendered descriptions, not full source descriptions", async () => {
		const full = { ...visible, description: "Use this skill for browser tasks. ".repeat(50) };
		const rendered = { ...visible, description: "Use for interactive browser tasks." };
		// Legacy metadata disagrees with the rendered prompt; only its tracked ranges count.
		const source = { ...(await session([readTool], [rendered])), skills: [full] };
		const range = source.systemPromptSources?.sources.find(item => item.kind === "skills");
		if (!range) throw new Error("Expected the real prompt builder to track the rendered skill");
		const renderedText = source.systemPrompt[range.block]?.slice(range.start, range.end);
		if (renderedText === undefined) throw new Error("Expected the tracked skill's prompt block");
		const b = computeNonMessageBreakdown(source, tokenizer);
		expect(renderedText).toContain(rendered.description);
		expect(b.skillsTokens).toBe(tokenizer.countTokens(renderedText));
		expect(b.skillsTokens).toBeLessThan(tokenizer.countTokens([full.name, full.description]));
		const remainingBlocks = source.systemPrompt.map((block, index) =>
			index === range.block ? block.slice(0, range.start) + block.slice(range.end) : block,
		);
		// Categories tokenize their own fragments, whose estimates can round differently from an unsplit block.
		expect(b.systemPromptTokens + b.systemContextTokens).toBe(tokenizer.countTokens(remainingBlocks));
		expect(computeNonMessageTokens(source, tokenizer)).toBe(
			tokenizer.countTokens(source.systemPrompt) + b.toolsTokens,
		);
	});

	it("keeps only source ranges whose own built blocks still match, without copying an unchanged list", async () => {
		const built = await session([readTool], [visible]);
		const range = built.systemPromptSources?.sources.find(source => source.kind === "skills");
		if (!range) throw new Error("Expected the real prompt builder's skill range");
		const block = built.systemPrompt[range.block]!;
		const sources = [
			{ ...range, id: "first", block: 0 },
			{ ...range, id: "changed", block: 1 },
			{ ...range, id: "last", block: 2 },
		];
		const metadata = { blocks: [block, block, block], sources };
		expect(promptSourcesForBlocks([...metadata.blocks], metadata)).toBe(sources);
		expect(promptSourcesForBlocks([block, "different middle block", block], metadata)).toEqual([
			sources[0],
			sources[2],
		]);
		expect(promptSourcesForBlocks(["changed", "changed", "changed"], metadata)).toEqual([]);
		expect(promptSourcesForBlocks(metadata.blocks, undefined)).toBeUndefined();
	});
});

/**
 * Contract: a tool, skill, or system-prompt section with a missing
 * (`undefined`) description/text must not crash the token estimate. Extensions
 * can contribute tools whose `description` is absent at runtime (the field is
 * typed `string` but the extension API does not enforce it); before the guard,
 * the `undefined` fragment reached the tokenizer and threw, killing every
 * subagent before its first turn (issue #9331). Each path must instead yield a
 * finite, non-negative estimate.
 */
describe("non-message estimates tolerate a missing description", () => {
	const readTool = { name: "read", description: "read files", parameters: {} };

	it("counts the rendered skill range despite an undefined description in legacy metadata", async () => {
		const skill: Skill = {
			name: "lens",
			description: "Read fixture rows through the lens.",
			filePath: "/s/l.md",
			baseDir: "/s",
			source: "test",
		};
		const built = await buildSystemPrompt({
			cwd: import.meta.dir,
			personality: "none",
			activeRepoContext: null,
			systemPromptTemplate:
				"You are an agent.\nSkills:\n{% for skill in skills %}\n- {{ skill.name }}: {{ skill.description }}\n{% endfor %}",
			contextFiles: [],
			noContextFiles: true,
			rules: [],
			skills: [skill],
			toolNames: ["read"],
		});
		const session = {
			systemPrompt: built.systemPrompt,
			systemPromptSources: built.sources,
			agent: { state: { tools: [readTool] } },
			// A resumed caller may still expose legacy metadata; the paired prompt is authoritative.
			skills: [{ ...skill, description: undefined }],
		};
		const range = built.sources?.sources.find(item => item.kind === "skills");
		if (!range) throw new Error("Expected the real prompt builder to track the rendered skill");
		const renderedText = built.systemPrompt[range.block]?.slice(range.start, range.end);
		if (renderedText === undefined) throw new Error("Expected the tracked skill's prompt block");
		const b = computeNonMessageBreakdown(session, tokenizer);
		expect(Number.isFinite(b.skillsTokens)).toBe(true);
		expect(b.skillsTokens).toBeGreaterThanOrEqual(0);
		expect(renderedText).toContain(skill.description);
		expect(b.skillsTokens).toBeGreaterThan(0);
		expect(b.skillsTokens).toBe(tokenizer.countTokens(renderedText));
		const remainingBlocks = built.systemPrompt.map((block, index) =>
			index === range.block ? block.slice(0, range.start) + block.slice(range.end) : block,
		);
		expect(b.systemPromptTokens + b.systemContextTokens).toBe(tokenizer.countTokens(remainingBlocks));
		expect(computeNonMessageTokens(session, tokenizer)).toBe(
			tokenizer.countTokens(built.systemPrompt) + b.toolsTokens,
		);
	});

	it("computeNonMessageBreakdown does not throw on an undefined system-context section", () => {
		const session = {
			systemPrompt: ["primary prompt", undefined, "trailing context"],
			agent: { state: { tools: [readTool] } },
		} as never;
		const b = computeNonMessageBreakdown(session, tokenizer);
		expect(Number.isFinite(b.systemContextTokens)).toBe(true);
		expect(b.systemContextTokens).toBeGreaterThanOrEqual(0);
	});
});
