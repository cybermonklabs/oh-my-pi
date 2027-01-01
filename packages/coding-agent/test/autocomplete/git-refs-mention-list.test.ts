/**
 * Contract: in the `@` list, a key whose Git refs match by fuzzy search draws those rows in its own frame once the list's
 * snapshot is there, also when it comes in one burst with the `@` (a paste) in a repository of ordinary size: the rows
 * do not move after the frame, and Enter inserts the row that Down selected. That holds in the Git scope, in the mixed
 * list under Files, and in the fallback of weak categories. While a stale snapshot is read again, its rows still
 * include the fuzzy matches.
 */
import { afterEach, describe, expect, it, setSystemTime, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { createRoot, effect, type UiNode } from "@oh-my-pi/pi-tui";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import {
	MATCH_TIER,
	type MatchTier,
	type MentionItem,
	type MentionSource,
	UnifiedMentionEngine,
} from "../../src/autocomplete/mentions";
import { GithubMentionPart } from "../../src/autocomplete/mentions/sources/forge";
import { GitMentionSource } from "../../src/autocomplete/mentions/sources/git";
import { GitRefsMentionPart } from "../../src/autocomplete/mentions/sources/vcs";
import { createPromptActionAutocompleteProvider } from "../../src/autocomplete/prompt-actions";
import { KeybindingsManager } from "../../src/config/keybindings/keybindings";
import { Composer } from "../../src/ui/composer/composer";
import { key, sendKey } from "../ui/composer/harness";

const temps: TempDir[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const temp of temps.splice(0)) temp.removeSync();
});

function git(cwd: string, ...args: string[]): void {
	const result = Bun.spawnSync(["git", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args], {
		cwd,
		env: {
			...Bun.env,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
	});
	if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
}

/**
 * A repository with one commit and `branches` besides main. Its untracked file shows when the list's snapshot is
 * there, without a query.
 */
function repository(branches: readonly string[]): string {
	const temp = TempDir.createSync("pi-git-refs-list-");
	temps.push(temp);
	const dir = temp.path();
	git(dir, "init", "-q");
	fs.writeFileSync(path.join(dir, "file.txt"), "0\n");
	git(dir, "add", "file.txt");
	git(dir, "commit", "-q", "-m", "first");
	for (const branch of branches) git(dir, "branch", branch);
	fs.writeFileSync(path.join(dir, "untracked.txt"), "");
	return dir;
}

function item(category: MentionItem["category"], id: string, tier: MatchTier): MentionItem {
	return {
		category,
		tier,
		value: id,
		insertText: id,
		appendSpace: true,
		label: id,
		pickerItem: { id: `${category}:${id}`, label: id },
	};
}

/** A source that answers `count` rows of `tier` to every query. */
function staticSource(category: MentionItem["category"], count: number, tier: MatchTier): MentionSource {
	const items = Array.from({ length: count }, (_, i) => item(category, `${category}-${i}`, tier));
	return {
		id: category,
		label: category,
		querySync: () => ({ category, items, bestTier: tier, total: items.length, available: true }),
	};
}

function findPicker(node: UiNode): UiNode<"picker"> | undefined {
	if (node.kind === "picker") return node as UiNode<"picker">;
	for (const child of node.children()) {
		const hit = findPicker(child);
		if (hit) return hit;
	}
	return undefined;
}

/** A composer whose `@` list has `others` and the Git category of `dir`, and what a test reads and does there. */
interface MentionList {
	readonly composer: Composer;
	readonly refs: GitRefsMentionPart;
	type(text: string): void;
	down(): void;
	enter(): void;
	/** The picker's row ids, in order. */
	rows(): string[];
	selected(): string | null | undefined;
	/** Resolves once the picker is drawn and not loading. */
	settled(): Promise<void>;
}

function mentionList(dir: string, others: readonly MentionSource[]): MentionList {
	// The GitHub half would ask the network; these repositories have no GitHub remote.
	spyOn(GithubMentionPart.prototype, "querySync").mockReturnValue({
		category: "vcs",
		items: [],
		bestTier: MATCH_TIER.None,
		total: 0,
		available: false,
	});
	spyOn(GithubMentionPart.prototype, "queryAsync").mockResolvedValue(null);
	const noop = () => {};
	const refs = new GitRefsMentionPart(() => dir);
	const sources = [...others, new GitMentionSource(() => dir, refs)];
	const provider = createPromptActionAutocompleteProvider({
		commands: [],
		basePath: dir,
		unifiedMentions: new UnifiedMentionEngine({ getBasePath: () => dir, sources }),
		keybindings: KeybindingsManager.inMemory(),
		copyCurrentLine: noop,
		copyPrompt: noop,
		undo: noop,
		moveCursorToMessageEnd: noop,
		moveCursorToMessageStart: noop,
		moveCursorToLineStart: noop,
		moveCursorToLineEnd: noop,
	});
	const composer = new Composer({ autocomplete: provider });
	paintNode(corpusEnvironment("dark"), composer.node, 80);
	const picker = (): TspPickerProps | undefined => findPicker(composer.node)?.props();
	return {
		composer,
		refs,
		type: text => {
			for (const char of text) sendKey(composer.node, composer.field, key(char));
		},
		down: () => composer.handleDraftKey({ id: "down", kind: "press", raw: "\x1b[B" }),
		enter: () => composer.handleDraftKey({ id: "enter", kind: "press", raw: "\r" }),
		rows: () => picker()?.items?.map(row => row.id) ?? [],
		selected: () => picker()?.selected,
		settled: async () => {
			const done = Promise.withResolvers<void>();
			const stop = createRoot(dispose => {
				effect(() => {
					const props = picker();
					if (props?.items?.length && props.state !== "loading") done.resolve();
				});
				return dispose;
			});
			await done.promise.finally(stop);
			// A late partial of the same key would land within a frame.
			await Bun.sleep(50);
		},
	};
}

async function until(ready: () => boolean): Promise<void> {
	for (const deadline = Date.now() + 3_000; !ready(); await Bun.sleep(10)) {
		if (Date.now() > deadline) throw new Error("timed out");
	}
}

interface Case {
	readonly others: () => MentionSource[];
	readonly branches: readonly string[];
	readonly typed: string;
	readonly downs: number;
	/** The rows of the key's frame, which stay. */
	readonly rows: readonly string[];
	/** What Enter inserts after the Downs. */
	readonly inserted: string;
}

const CASES: Record<string, Case> = {
	// Git alone: the substring match, then the fuzzy one, which Down selects.
	"the Git scope": {
		others: () => [],
		branches: ["parse-one", "feature-p-a-r-s"],
		typed: "pars",
		downs: 1,
		rows: ["vcs:branch:parse-one", "vcs:branch:feature-p-a-r-s"],
		inserted: "feature-p-a-r-s",
	},
	// Under six files, the fuzzy branch takes Git's second place, and the last row keeps its place under the cap of 10.
	"the mixed list under Files": {
		others: () => [
			staticSource("files", 6, MATCH_TIER.Strong),
			staticSource("integrations", 2, MATCH_TIER.Strong),
			staticSource("ssh", 2, MATCH_TIER.Strong),
		],
		branches: ["parse-one", "feature-p-a-r-s"],
		typed: "pars",
		downs: 9,
		rows: [
			...Array.from({ length: 6 }, (_, i) => `files:files-${i}`),
			"vcs:branch:parse-one",
			"vcs:branch:feature-p-a-r-s",
			"integrations:integrations-0",
			"integrations:integrations-1",
		],
		inserted: "integrations-1",
	},
	// No strong category: Git's fuzzy match is one of the two weak categories shown, from the first frame on.
	"the fallback of weak categories": {
		others: () => [staticSource("integrations", 2, MATCH_TIER.Weak), staticSource("ssh", 2, MATCH_TIER.Weak)],
		branches: ["z-q-x"],
		typed: "zq",
		downs: 2,
		rows: ["vcs:branch:z-q-x", "integrations:integrations-0", "integrations:integrations-1"],
		inserted: "integrations-1",
	},
};

/** Types the case's key, checks that its frame's rows stay, presses Down and Enter, and checks what was inserted. */
async function typeAndPick(list: MentionList, c: Case): Promise<void> {
	list.type(c.typed);
	expect(list.rows()).toEqual([...c.rows]);
	for (let i = 0; i < c.downs; i++) list.down();
	const selected = list.selected();
	await list.settled();
	expect(list.rows()).toEqual([...c.rows]);
	expect(list.selected()).toBe(selected);
	list.enter();
	expect(list.composer.text()).toContain(`${c.inserted} `);
}

describe("Git fuzzy rows in the @ list", () => {
	it.each(Object.keys(CASES))(
		"draw in the key's own frame in %s, for a key after the list's snapshot came",
		async name => {
			const c = CASES[name]!;
			const list = mentionList(repository(c.branches), c.others());
			list.type("@");
			await until(() => list.refs.dirtyFiles().size > 0);
			await typeAndPick(list, c);
		},
	);

	it.each(Object.keys(CASES))(
		"draw in the key's own frame in %s, for a key 50 ms after the @ on a snapshot read at startup",
		async name => {
			const c = CASES[name]!;
			const list = mentionList(repository(c.branches), c.others());
			list.refs.warm();
			await until(() => list.refs.dirtyFiles().size > 0);
			list.type("@");
			await Bun.sleep(50);
			await typeAndPick(list, c);
		},
	);

	it.each(Object.keys(CASES))(
		"draw in the key's own frame in %s, for keys that come in one burst with the @ on a snapshot read at startup",
		async name => {
			const c = CASES[name]!;
			const list = mentionList(repository(c.branches), c.others());
			list.refs.warm();
			await until(() => list.refs.dirtyFiles().size > 0);
			list.type("@");
			await typeAndPick(list, c);
		},
	);

	it("keep the fuzzy matches in the rows of a stale snapshot while it is read again", async () => {
		const c = CASES["the Git scope"]!;
		const dir = repository(c.branches);
		const list = mentionList(dir, c.others());
		list.type("@");
		await until(() => list.refs.dirtyFiles().size > 0);
		list.type(c.typed[0]!);
		await list.settled();

		// The next read of the branches waits, as `git status` does in a big clone.
		const native = Object.getPrototypeOf(vcs.git(dir)!);
		const read = native.listBranches;
		const held = Promise.withResolvers<void>();
		spyOn(native, "listBranches").mockImplementation(function (this: unknown, ...args: unknown[]) {
			return held.promise.then(() => read.apply(this, args));
		});
		setSystemTime(new Date(Date.now() + 16_000));
		try {
			list.type(c.typed.slice(1));
			expect(list.rows()).toContain("vcs:branch:feature-p-a-r-s");
			list.down();
			const selected = list.selected();
			held.resolve();
			await list.settled();
			expect(list.rows()).toEqual([...c.rows]);
			expect(list.selected()).toBe(selected);
			list.enter();
			expect(list.composer.text()).toContain(`${selected?.replace("vcs:branch:", "")} `);
		} finally {
			setSystemTime();
		}
	});
});
