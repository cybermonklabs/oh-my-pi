/**
 * Contract: the session tree (`/tree`) builds its Branches view only when it shows it (or its Tern graph), and then
 * reads a prompt's or reply's text only where it shows it. Opened on the Branches tab, it reads the text of the entries
 * at or near its rows, whatever the length of the branches between them. Opened on the entry list, it reads no entry's
 * parent link, which only the Branches view's conversation tree reads (the list follows the node tree). The
 * conversation tree built from text read on demand equals the one the eager builder made before. A row's text is read
 * when the row is first built, so an in-place rewrite after the picker opened shows in a row built after it.
 */
import { afterAll, describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import {
	buildConversationTree,
	type ConversationPath,
	type SessionTreeLike,
	sessionConversationPaths,
} from "@oh-my-pi/pi-coding-agent/session/conversation-tree";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TreeSelectorNode } from "../../../src/ui/overlays/pickers/tree-selector";
import { ZERO_USAGE } from "../../helpers/agent-session-9";
import { eagerConversationStep, eagerConversationTree } from "../../helpers/conversation-tree-oracle";
import { mountTreeSelector } from "../../helpers/tree-selector";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

/** The entries whose text a test's picker read, by id. */
let textRead = new Set<string>();
/** The entries whose parent link a test's picker read, by id. */
let parentRead = new Set<string>();
let nextId = 0;

/** A text block whose `text` notes its entry as read. */
function countedText(entryId: string, text: string): { type: "text"; text: string } {
	return {
		type: "text",
		get text(): string {
			textRead.add(entryId);
			return text;
		},
	};
}

function node(role: "user" | "assistant", text: string, parent?: TreeSelectorNode): TreeSelectorNode {
	const id = `n${nextId++}`;
	const content = [countedText(id, text)];
	const message =
		role === "user"
			? { role, content, timestamp: nextId }
			: { role, content, timestamp: nextId, stopReason: "stop" as const };
	const parentId = parent?.entry.id ?? null;
	const entry = {
		type: "message",
		id,
		message,
		get parentId(): string | null {
			parentRead.add(id);
			return parentId;
		},
	};
	const created: TreeSelectorNode = { entry: entry as TreeSelectorNode["entry"], children: [] };
	parent?.children.push(created);
	return created;
}

interface Session {
	readonly root: TreeSelectorNode;
	readonly leaf: TreeSelectorNode;
}

/**
 * `rounds` prompts and replies on the current branch, which two side branches leave early on: after the second reply
 * and after the fourth. Only the length of the current branch differs between sizes.
 */
function session(rounds: number): Session {
	nextId = 0;
	let root: TreeSelectorNode | undefined;
	let tail: TreeSelectorNode | undefined;
	for (let round = 0; round < rounds; round++) {
		const prompt = node("user", `request ${round}`, tail);
		root ??= prompt;
		tail = node("assistant", `answer ${round}`, prompt);
		if (round === 1) node("assistant", "side answer", node("user", "side request", tail));
		if (round === 3) node("assistant", "other answer", node("user", "other request", tail));
	}
	return { root: root!, leaf: tail! };
}

/** The entries whose text and whose parent link the picker reads as it opens over `opened` on `filter`. */
function readsOnOpen(opened: Session, filter: "branches" | "default"): { text: Set<string>; parents: Set<string> } {
	textRead = new Set();
	parentRead = new Set();
	const term = mountTreeSelector(
		{ roots: [opened.root], currentLeafId: opened.leaf.entry.id, initialFilterMode: filter },
		{ columns: 120, rows: 40 },
	);
	try {
		term.screen();
		return { text: textRead, parents: parentRead };
	} finally {
		term.dispose();
	}
}

describe("/tree builds its Branches view when it shows it", () => {
	it("opened on the Branches tab, reads as much text at 600 rounds as at 60", () => {
		const small = readsOnOpen(session(60), "branches").text.size;
		const large = readsOnOpen(session(600), "branches").text.size;
		// A regression reads every prompt and reply on every branch: about 1,200 entries at 600 rounds.
		expect(large).toBeLessThanOrEqual(small + 4);
	});

	it("opened on the entry list, builds nothing for its Branches tab", () => {
		// A regression builds the conversation tree at open, reading parent links (every one, with every step's text).
		expect([...readsOnOpen(session(600), "default").parents]).toEqual([]);
	});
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

interface PlainNode {
	readonly entry: Record<string, unknown> & { id: string; parentId: string | null; type: string };
	readonly children: PlainNode[];
}

/**
 * A random tree of prompts (plain and `/skill:` custom messages), replies (some mid-turn), tool results, compactions,
 * usage records and extension state.
 */
function randomTree(seed: number): { roots: PlainNode[]; leafId: string | null; byId: Map<string, PlainNode> } {
	const random = rng(seed);
	const byId = new Map<string, PlainNode>();
	const all: PlainNode[] = [];
	const roots: PlainNode[] = [];
	const count = 5 + Math.floor(random() * 60);
	for (let index = 0; index < count; index++) {
		const parent = all.length === 0 || random() < 0.05 ? undefined : all[Math.floor(random() * all.length)]!;
		const kind = random();
		const id = `s${seed}-${index}`;
		const base = { id, parentId: parent?.entry.id ?? null, timestamp: "2026-01-01T00:00:00.000Z" };
		const text = random() < 0.15 ? "" : `text ${index} \u0007 with\ncontrol`;
		const entry =
			kind < 0.25
				? { ...base, type: "message", message: { role: "user", content: [{ type: "text", text }] } }
				: kind < 0.32
					? {
							...base,
							type: "custom_message",
							customType: "skill-prompt",
							attribution: random() < 0.7 ? "user" : "agent",
							content: text,
							display: true,
						}
					: kind < 0.58
						? {
								...base,
								type: "message",
								message: {
									role: "assistant",
									content: [{ type: "text", text }],
									stopReason: random() < 0.4 ? "toolUse" : "stop",
								},
							}
						: kind < 0.7
							? {
									...base,
									type: "message",
									message: { role: "toolResult", content: [], toolCallId: `c${index}` },
								}
							: kind < 0.78
								? {
										...base,
										type: "compaction",
										summary: `summary ${index}`,
										firstKeptEntryId: id,
										tokensBefore: 1000,
									}
								: kind < 0.86
									? { ...base, type: "model_usage", purpose: "task" }
									: kind < 0.95
										? { ...base, type: "custom", customType: "ext-state" }
										: {
												...base,
												type: "custom",
												customType: "ext-state",
												activeLeafId: parent?.entry.id ?? null,
											};
		const created: PlainNode = { entry, children: [] };
		byId.set(id, created);
		all.push(created);
		if (parent) parent.children.push(created);
		else roots.push(created);
	}
	const leaf = random() < 0.1 ? null : all[Math.floor(random() * all.length)]!.entry.id;
	return { roots, leafId: leaf, byId };
}

describe("the conversation tree from text read on demand", () => {
	it("equals the tree the eager builder made before, every step's text read up front", () => {
		for (let seed = 1; seed <= 300; seed++) {
			const { roots, leafId, byId } = randomTree(seed);
			const onDemand = sessionConversationPaths(roots as unknown as SessionTreeLike[], leafId);
			const eager: ConversationPath[] = onDemand.map(path => ({
				key: path.key,
				steps: path.steps.map(step => eagerConversationStep(byId.get(step.id)!.entry as never)),
			}));
			expect({ seed, tree: buildConversationTree(onDemand) }).toEqual({ seed, tree: eagerConversationTree(eager) });
		}
	});
});

describe("/tree text read on demand", () => {
	it("shows a prompt rewritten in place after the picker opened, when its row is first built", () => {
		const manager = SessionManager.inMemory(process.cwd());
		const fork = manager.appendMessage({ role: "user", content: "refactor the lexer", timestamp: 1 });
		manager.appendMessage(assistantReply("ok", 2));
		const side = manager.appendMessage({ role: "user", content: "try the batch lexer", timestamp: 3 });
		manager.appendMessage(assistantReply("tried it", 4));
		manager.branch(manager.getEntry(fork)!.id);
		manager.appendMessage(assistantReply("ok again", 5));
		manager.appendMessage({ role: "user", content: "keep spans as offsets", timestamp: 6 });
		manager.appendMessage(assistantReply("kept", 7));
		const term = mountTreeSelector(
			{
				roots: manager.getTree() as unknown as TreeSelectorNode[],
				currentLeafId: manager.getLeafId(),
				initialFilterMode: "default",
			},
			{ columns: 120, rows: 40 },
		);
		try {
			term.screen();
			// An in-place rewrite (a shake, an edit through the API) of a prompt the entry list did not draw.
			manager.updateEntryBody(side, entry => {
				if (entry.type === "message" && entry.message.role === "user") entry.message.content = "try a table lexer";
			});
			term.press("alt+b");
			const screen = term.screen().join("\n");
			expect(screen).toContain("try a table lexer");
			expect(screen).not.toContain("try the batch lexer");
		} finally {
			term.dispose();
		}
	});
});

function assistantReply(text: string, timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet",
		usage: ZERO_USAGE,
		stopReason: "stop",
		timestamp,
	};
}
