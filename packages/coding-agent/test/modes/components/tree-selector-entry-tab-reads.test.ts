/**
 * Contract: on each entry tab (default, no tools, user only, labeled, all) the session tree (`/tree`) reads a row's text
 * when it draws the row: the terminal draws a window of the rows around the selection, so the picker reads as many
 * prompts at 600 rounds as at 60. (Each reply's text is read for every row, to hide replies with no text, as the
 * published picker's row filter does.) What it draws, and the items a native terminal gets, equal those built with every
 * row's text read up front.
 */
import { afterAll, describe, expect, it } from "bun:test";
import type { UiNode } from "@oh-my-pi/pi-tui";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TreeSelectorNode } from "../../../src/ui/overlays/pickers/tree-selector";
import { TREE_FILTER_MODES, type TreeFilterMode } from "../../../src/modes/view-model/overlays/tree-selector";
import { findKind } from "../../helpers/overlay-terminal";
import { mountTreeSelector } from "../../helpers/tree-selector";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const ENTRY_TABS = TREE_FILTER_MODES.filter(mode => mode !== "branches");

/** The prompts whose text a test's picker read, by entry id. */
let promptsRead = new Set<string>();
let nextId = 0;

function node(role: "user" | "assistant", text: string, parent?: TreeSelectorNode, label?: string): TreeSelectorNode {
	const id = `n${nextId++}`;
	const block =
		role === "user"
			? {
					type: "text" as const,
					get text(): string {
						promptsRead.add(id);
						return text;
					},
				}
			: { type: "text" as const, text };
	const message =
		role === "user"
			? { role, content: [block], timestamp: nextId }
			: { role, content: [block], timestamp: nextId, stopReason: "stop" as const };
	const created: TreeSelectorNode = {
		entry: { type: "message", id, parentId: parent?.entry.id ?? null, message } as TreeSelectorNode["entry"],
		children: [],
		...(label ? { label } : {}),
	};
	parent?.children.push(created);
	return created;
}

/** `rounds` prompts and replies, a side branch after the second reply, and three labeled prompts. */
function session(rounds: number): { root: TreeSelectorNode; leaf: TreeSelectorNode } {
	nextId = 0;
	let root: TreeSelectorNode | undefined;
	let tail: TreeSelectorNode | undefined;
	for (let round = 0; round < rounds; round++) {
		const label = round === 0 || round === 5 || round === rounds - 1 ? `mark ${round}` : undefined;
		const prompt = node("user", `request ${round}`, tail, label);
		root ??= prompt;
		tail = node("assistant", `answer ${round}`, prompt);
		if (round === 1) node("assistant", "side answer", node("user", "side request", tail));
	}
	return { root: root!, leaf: tail! };
}

function promptsReadOnOpen(rounds: number, filter: TreeFilterMode): number {
	const opened = session(rounds);
	promptsRead = new Set();
	const term = mountTreeSelector(
		{ roots: [opened.root], currentLeafId: opened.leaf.entry.id, initialFilterMode: filter },
		{ columns: 120, rows: 40 },
	);
	try {
		term.screen();
		return promptsRead.size;
	} finally {
		term.dispose();
	}
}

describe("/tree on an entry tab reads the prompts of the rows it draws", () => {
	for (const tab of ENTRY_TABS) {
		it(`${tab}: as many at 600 rounds as at 60`, () => {
			// A regression reads every prompt: about 600 at 600 rounds.
			expect(promptsReadOnOpen(600, tab)).toBeLessThanOrEqual(promptsReadOnOpen(60, tab) + 4);
		});
	}
});

/** A small PRNG, so a failing tree can be rebuilt from its seed. */
function rng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** A random tree of prompts, replies, tool results, usage records and extension state, some of them labeled. */
function randomTree(seed: number): { roots: TreeSelectorNode[]; leafId: string | null } {
	const random = rng(seed);
	const all: TreeSelectorNode[] = [];
	const roots: TreeSelectorNode[] = [];
	const count = 5 + Math.floor(random() * 80);
	for (let index = 0; index < count; index++) {
		const parent = all.length === 0 || random() < 0.05 ? undefined : all[Math.floor(random() * all.length)]!;
		const kind = random();
		const base = { id: `s${seed}-${index}`, parentId: parent?.entry.id ?? null };
		const text = random() < 0.15 ? "" : `text ${index}\twith\ncontrol \u0007 and more words`;
		const entry =
			kind < 0.3
				? { ...base, type: "message", message: { role: "user", content: [{ type: "text", text }] } }
				: kind < 0.6
					? {
							...base,
							type: "message",
							message: {
								role: "assistant",
								content: [{ type: "text", text }],
								stopReason: random() < 0.3 ? "toolUse" : "stop",
							},
						}
					: kind < 0.75
						? {
								...base,
								type: "message",
								message: { role: "toolResult", toolName: "bash", toolCallId: `c${index}`, content: [] },
							}
						: kind < 0.85
							? { ...base, type: "model_usage", purpose: "task" }
							: { ...base, type: "custom", customType: "ext-state" };
		const created: TreeSelectorNode = {
			entry: entry as TreeSelectorNode["entry"],
			children: [],
			...(random() < 0.1 ? { label: `label ${index}` } : {}),
		};
		all.push(created);
		if (parent) parent.children.push(created);
		else roots.push(created);
	}
	return { roots, leafId: random() < 0.1 ? null : all[Math.floor(random() * all.length)]!.entry.id };
}

interface Drawn {
	readonly screen: string;
	readonly items: string;
}

/** The picker's screen and native items over `tree` on `tab`; with `upFront`, every row's text read before it draws. */
function drawn(
	tree: { roots: TreeSelectorNode[]; leafId: string | null },
	tab: TreeFilterMode,
	upFront: boolean,
): Drawn {
	const term = mountTreeSelector(
		{ roots: tree.roots, currentLeafId: tree.leafId, initialFilterMode: tab },
		{ columns: 100, rows: 30 },
	);
	try {
		const root = term.surface.layer()[0];
		const picker = root && findKind(root as UiNode, "picker");
		if (!picker) throw new Error("The tree picker drew no picker");
		const props = () =>
			picker.props() as unknown as { items?: { label: unknown }[]; term?: { entries?: { parts: unknown }[] } };
		if (upFront) {
			for (const item of props().items ?? []) void item.label;
			for (const row of props().term?.entries ?? []) void row.parts;
		}
		const screen = term.screen().join("\n");
		return { screen, items: JSON.stringify(props().items) };
	} finally {
		term.dispose();
	}
}

describe("/tree rows drawn on demand", () => {
	it("equal the rows and native items built with every row's text read up front, on every tab", () => {
		for (let seed = 1; seed <= 60; seed++) {
			const tree = randomTree(seed);
			for (const tab of TREE_FILTER_MODES) {
				expect({ seed, tab, ...drawn(tree, tab, false) }).toEqual({ seed, tab, ...drawn(tree, tab, true) });
			}
		}
	});
});
