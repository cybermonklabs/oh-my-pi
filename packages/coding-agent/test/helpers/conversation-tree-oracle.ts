/**
 * The conversation tree as `session/conversation-tree.ts` built it before it read step text on demand: every step's
 * prompt and reply read up front (`eagerConversationStep`) and copied into its node, each branch's newest reply found
 * by reading every reply on the way down. Tests compare the on-demand builder against it.
 */
import {
	CONVERSATION_EXCERPT_CHARS,
	type ConversationEntry,
	type ConversationLeaf,
	type ConversationNode,
	type ConversationPath,
	type ConversationStep,
	recordText,
} from "@oh-my-pi/pi-coding-agent/session/conversation-tree";
import { isUserRequestEntry } from "@oh-my-pi/pi-coding-agent/session/transcript/transcript-entry";
import { singleLine, stripControl } from "@oh-my-pi/pi-tui/text/sanitize";

function excerpt(text: string): string | undefined {
	return singleLine(stripControl(text)).trim().slice(0, CONVERSATION_EXCERPT_CHARS) || undefined;
}

export function eagerConversationStep(entry: ConversationEntry): ConversationStep {
	const message = entry.type === "message" && "message" in entry ? entry.message : undefined;
	const content = (holder: object): unknown => ("content" in holder ? holder.content : undefined);
	const prompt = isUserRequestEntry(entry) ? excerpt(recordText(content(message ?? entry))) : undefined;
	const reply = message?.role === "assistant" ? excerpt(recordText(content(message))) : undefined;
	return {
		id: entry.id,
		parentId: entry.parentId,
		...(prompt !== undefined ? { prompt } : {}),
		...(reply !== undefined ? { reply } : {}),
		midTurn: message?.role === "toolResult" || (message?.role === "assistant" && message.stopReason === "toolUse"),
	};
}

interface TreeNode extends ConversationStep {
	readonly children: string[];
	readonly ends: string[];
}

export function eagerConversationTree(paths: readonly ConversationPath[]): ConversationNode | undefined {
	const nodes = new Map<string, TreeNode>();
	const roots: string[] = [];
	const empty: string[] = [];
	for (const path of paths) {
		if (path.steps.length === 0) {
			empty.push(path.key);
			continue;
		}
		let parent: TreeNode | undefined;
		for (const step of path.steps) {
			let node = nodes.get(step.id);
			if (!node) {
				node = { ...step, children: [], ends: [] };
				nodes.set(step.id, node);
				if (!parent) roots.push(step.id);
			}
			if (parent && !parent.children.includes(step.id)) parent.children.push(step.id);
			parent = node;
		}
		parent?.ends.push(path.key);
	}

	const exchangeAt = (id: string): { prompt?: string; reply?: string } => {
		let reply: string | undefined;
		for (let at: string | null = id; at !== null;) {
			const node = nodes.get(at);
			if (!node) break;
			if (node.prompt !== undefined) return { prompt: node.prompt, ...(reply !== undefined ? { reply } : {}) };
			reply ??= node.reply;
			at = node.parentId;
		}
		return reply !== undefined ? { reply } : {};
	};
	const follow = (start: string): { end: string; first?: string; ownReply?: string } => {
		let first: string | undefined;
		let ownReply: string | undefined;
		for (let id = start; ;) {
			const node = nodes.get(id)!;
			first ??= node.prompt;
			if (node.reply !== undefined) ownReply = node.reply;
			if (node.children.length !== 1 || node.ends.length > 0) return { end: id, first, ownReply };
			id = node.children[0]!;
		}
	};
	const leafAt = (id: string, branch: { first?: string; ownReply?: string }, midTurn: boolean): ConversationLeaf => {
		const last = exchangeAt(id);
		return {
			kind: "leaf",
			at: id,
			keys: nodes.get(id)!.ends,
			...(branch.first !== undefined ? { first: branch.first } : {}),
			...(branch.ownReply !== undefined ? { ownReply: branch.ownReply } : {}),
			...(last.prompt !== undefined ? { lastPrompt: last.prompt } : {}),
			...(last.reply !== undefined ? { reply: last.reply } : {}),
			midTurn,
		};
	};
	const branches = (id: string): ConversationNode[] => {
		const node = nodes.get(id)!;
		const out: ConversationNode[] = [];
		for (const child of node.children) {
			const branch = follow(child);
			const end = nodes.get(branch.end)!;
			if (end.children.length === 0) out.push(leafAt(branch.end, branch, node.midTurn));
			else if (branch.first === undefined) out.push(...branches(branch.end));
			else {
				const prompt = exchangeAt(branch.end).prompt;
				out.push({
					kind: "split",
					at: branch.end,
					...(prompt !== undefined ? { prompt } : {}),
					...(branch.first !== prompt ? { from: branch.first } : {}),
					children: branches(branch.end),
				});
			}
		}
		if (node.ends.length > 0) out.push(leafAt(id, {}, node.midTurn));
		return out;
	};
	const top = (root: string): ConversationNode => {
		const branch = follow(root);
		if (nodes.get(branch.end)!.children.length === 0) return leafAt(branch.end, branch, false);
		const prompt = exchangeAt(branch.end).prompt;
		return {
			kind: "split",
			at: branch.end,
			...(prompt !== undefined ? { prompt } : {}),
			children: branches(branch.end),
		};
	};
	const [main, ...others] = [
		...roots.map(top),
		...(empty.length > 0 ? [{ kind: "leaf", keys: empty, midTurn: false } satisfies ConversationLeaf] : []),
	];
	if (!main) return undefined;
	return others.length === 0 ? main : { kind: "split", children: [main, ...others] };
}
