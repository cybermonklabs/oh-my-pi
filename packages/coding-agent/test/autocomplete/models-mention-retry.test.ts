/**
 * Contract: the `@` list's Models part starts a due discovery retry only once typing has stopped for 1 s with the list
 * open, never inside a key's handler or the next key's (its first pass reads the model cache on this thread), and never
 * for a key, Escape or send that came within that second. The retry never holds a key's final answer: a list whose
 * rows no longer match closes at once, Enter sends the text, and other sources' rows come with the final. When the
 * retry, or an earlier key's pass that ended during the second, brings a provider back, the open list gets that
 * provider's models as one more answer.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import type { UiNode } from "@oh-my-pi/pi-tui";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import {
	MATCH_TIER,
	type MentionItem,
	type MentionSource,
	type MentionSourceResult,
	ModelsMentionSource,
	UnifiedMentionEngine,
	type UnifiedMentionSnapshot,
} from "../../src/autocomplete/mentions";
import { parseMentionQuery } from "../../src/autocomplete/mentions/parse";
import { createPromptActionAutocompleteProvider } from "../../src/autocomplete/prompt-actions";
import { KeybindingsManager } from "../../src/config/keybindings/keybindings";
import { Settings } from "../../src/config/settings";
import { createModelBrowserSource } from "../../src/modes/model-browser-source";
import { Composer } from "../../src/ui/composer/composer";
import { getTestModel } from "../helpers/model-fixtures";
import { KEYS, key, sendKey } from "../ui/composer/harness";

const model = getTestModel("anthropic");
/** A provider whose models are in, as some usually are while another provider's discovery fails. */
const other = getTestModel("openai");
const selector = `${model.provider}/${model.id}`;
const q = parseMentionQuery(`@m:${model.id}`)!;

afterEach(() => {
	vi.useRealTimers();
});

/** The registry's side of a Models source: whether a retry is due, the retry, and what discovery found so far. */
interface FakeDiscovery {
	due: () => boolean;
	retry: () => Promise<void> | undefined;
	available: () => Model[];
}

function modelsSource(discovery: FakeDiscovery): ModelsMentionSource {
	return new ModelsMentionSource({
		source: createModelBrowserSource(Settings.isolated()),
		registry: {
			getError: () => undefined,
			getAvailable: () => [...discovery.available()],
			getAll: () => [other, model],
			retryUnavailableDiscovery: discovery.retry,
			discoveryRetryDue: discovery.due,
		},
		scopedModels: () => [],
	});
}

/**
 * Discovery as the registry runs it: `other` is in, one pass of `passMs` brings `model` back, and a retry joins a pass
 * that runs.
 */
interface DiscoveryPass {
	readonly discovery: FakeDiscovery;
	retries(): number;
}

function discoveryPass(passMs: number): DiscoveryPass {
	let back = false;
	let retries = 0;
	let pass: Promise<void> | undefined;
	return {
		retries: () => retries,
		discovery: {
			due: () => pass !== undefined || retries === 0,
			retry: () => {
				if (pass || retries > 0) return pass;
				retries++;
				const done = Promise.withResolvers<void>();
				setTimeout(() => {
					back = true;
					pass = undefined;
					done.resolve();
				}, passMs);
				pass = done.promise;
				return pass;
			},
			available: () => (back ? [other, model] : [other]),
		},
	};
}

/** Lets the promise callbacks that fired timers queued run. */
async function drainMicrotasks(): Promise<void> {
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

/** Fake time moved in steps, each followed by the promise callbacks it released. */
async function advance(ms: number): Promise<void> {
	for (let left = ms; left > 0; left -= 50) {
		vi.advanceTimersByTime(Math.min(50, left));
		await drainMicrotasks();
	}
}

function item(category: MentionItem["category"], id: string): MentionItem {
	return {
		category,
		tier: MATCH_TIER.Strong,
		value: id,
		insertText: id,
		appendSpace: true,
		label: id,
		pickerItem: { id: `${category}:${id}`, label: id },
	};
}

/**
 * A Files source whose search finds the file `name` 5 ms after the key, for the query `found` alone. Its sync frame
 * only says it is searching, so the engine keeps the last rows that still match until the search answers.
 */
function searchedFile(name: string, found: string): MentionSource {
	const file = item("files", name);
	return {
		id: "files",
		label: "Files",
		querySync: () => ({
			category: "files",
			items: [],
			bestTier: MATCH_TIER.None,
			total: 0,
			available: true,
			loading: true,
		}),
		queryAsync: query => {
			const searched = Promise.withResolvers<MentionSourceResult>();
			const items = query.query === found ? [file] : [];
			const answer = {
				category: "files" as const,
				items,
				bestTier: MATCH_TIER.Strong,
				total: items.length,
				available: true,
			};
			setTimeout(() => searched.resolve(answer), 5);
			return searched.promise;
		},
	};
}

function values(answer: MentionSourceResult | UnifiedMentionSnapshot | null): string[] {
	return answer?.items.map(row => row.value) ?? [];
}

function findPicker(node: UiNode): UiNode<"picker"> | undefined {
	if (node.kind === "picker") return node as UiNode<"picker">;
	for (const child of node.children()) {
		const hit = findPicker(child);
		if (hit) return hit;
	}
	return undefined;
}

/** A composer whose `@` list has `sources`, and what a test reads and does there. */
interface MentionList {
	readonly composer: Composer;
	readonly sent: string[];
	type(text: string): void;
	press(raw: string): void;
	text(): string;
	/** The picker's row ids, in order; none while it is closed. */
	rows(): string[];
	selected(): string | null | undefined;
}

function mentionList(sources: readonly MentionSource[]): MentionList {
	const noop = () => {};
	const provider = createPromptActionAutocompleteProvider({
		commands: [],
		basePath: "/",
		unifiedMentions: new UnifiedMentionEngine({ getBasePath: () => "/", sources }),
		keybindings: KeybindingsManager.inMemory(),
		copyCurrentLine: noop,
		copyPrompt: noop,
		undo: noop,
		moveCursorToMessageEnd: noop,
		moveCursorToMessageStart: noop,
		moveCursorToLineStart: noop,
		moveCursorToLineEnd: noop,
	});
	const sent: string[] = [];
	const composer = new Composer({ autocomplete: provider, onSubmit: text => sent.push(text) });
	paintNode(corpusEnvironment("dark"), composer.node, 80);
	const picker = (): TspPickerProps | undefined => findPicker(composer.node)?.props();
	return {
		composer,
		sent,
		type: text => {
			for (const char of text) sendKey(composer.node, composer.field, key(char));
		},
		press: raw => {
			sendKey(composer.node, composer.field, key(raw));
		},
		text: () => composer.text(),
		rows: () => picker()?.items?.map(row => row.id) ?? [],
		selected: () => picker()?.selected,
	};
}

async function until(ready: () => boolean): Promise<void> {
	for (const deadline = Date.now() + 3_000; !ready(); await Bun.sleep(5)) {
		if (Date.now() > deadline) throw new Error("timed out");
	}
}

describe("ModelsMentionSource discovery retry", () => {
	it("starts a due retry 1 s after the last key, and lists the models of a provider that came back", async () => {
		vi.useFakeTimers();
		const discovery = Promise.withResolvers<void>();
		let retries = 0;
		let back = false;
		const models = modelsSource({
			due: () => true,
			retry: () => {
				retries++;
				return discovery.promise;
			},
			available: () => (back ? [model] : []),
		});

		expect(models.querySync(q).items).toHaveLength(0);
		const answer = models.queryLate(q, new AbortController().signal);
		// Keys 200 or 300 ms apart, an ordinary rhythm, all come before the retry.
		vi.advanceTimersByTime(999);
		await drainMicrotasks();
		expect(retries).toBe(0);
		vi.advanceTimersByTime(1);
		await drainMicrotasks();
		expect(retries).toBe(1);
		back = true;
		discovery.resolve();
		expect(values(await answer)).toContain(selector);
	});

	it("starts no retry for a key that a later key replaced", async () => {
		vi.useFakeTimers();
		let retries = 0;
		const models = modelsSource({
			due: () => true,
			retry: () => {
				retries++;
				return undefined;
			},
			available: () => [],
		});

		const key = new AbortController();
		const answer = models.queryLate(q, key.signal);
		vi.advanceTimersByTime(300);
		key.abort();
		expect(await answer.catch(() => null)).toBeNull();
		vi.advanceTimersByTime(1_000);
		await drainMicrotasks();
		expect(retries).toBe(0);
	});

	it("answers a key at once when no retry is due", async () => {
		vi.useFakeTimers();
		let retries = 0;
		const models = modelsSource({
			due: () => false,
			retry: () => {
				retries++;
				return undefined;
			},
			available: () => [],
		});

		let answered = false;
		const answer = models.queryLate(q, new AbortController().signal);
		void answer.then(() => {
			answered = true;
		});
		await drainMicrotasks();
		expect(answered).toBe(true);
		expect(await answer).toBeNull();
		expect(retries).toBe(0);
	});
});

describe("The @ list while a model discovery retry is due", () => {
	it("shows the models that an earlier key's pass brought back to a key typed during that pass", async () => {
		vi.useFakeTimers();
		const { discovery, retries } = discoveryPass(300);
		const engine = new UnifiedMentionEngine({ getBasePath: () => "/", sources: [modelsSource(discovery)] });
		const shown: string[][] = [];
		const ask = (text: string, signal: AbortSignal) =>
			engine.queryAsync([text], 0, text.length, signal, partial => shown.push(values(partial)));

		const first = new AbortController();
		void ask(`@m:${model.id.slice(0, -1)}`, first.signal);
		await advance(1_000);
		expect(retries()).toBe(1);
		await advance(100);
		first.abort();
		void ask(`@m:${model.id}`, new AbortController().signal).then(final => shown.push(values(final)));
		// The pass ends 200 ms into the key's second; the key then reads the catalog again.
		await advance(1_100);
		expect(shown.some(rows => rows.includes(selector))).toBe(true);
	});

	it("answers another source's rows with the final at once", async () => {
		vi.useFakeTimers();
		const files = searchedFile("qfile-a", "qf");
		const engine = new UnifiedMentionEngine({
			getBasePath: () => "/",
			sources: [files, modelsSource(discoveryPass(300).discovery)],
		});
		let final: UnifiedMentionSnapshot | null | undefined;
		void engine
			.queryAsync(["@qf"], 0, 3, new AbortController().signal, () => {})
			.then(snapshot => {
				final = snapshot;
			});
		vi.advanceTimersByTime(5);
		await drainMicrotasks();
		expect(values(final ?? null)).toEqual(["qfile-a"]);
	});

	it("closes a list whose rows no longer match at once", async () => {
		const list = mentionList([searchedFile("qfile-a", "q"), modelsSource(discoveryPass(300).discovery)]);
		list.type("@q");
		await until(() => list.rows().length > 0);
		list.type("f");
		// The key's frame keeps the row, which still matches; the search then rejects it.
		expect(list.rows()).toEqual(["files:qfile-a"]);
		await Bun.sleep(50);
		expect(list.rows()).toEqual([]);
	});

	it("sends the text on Enter 500 ms after a key that left no matching rows", async () => {
		const list = mentionList([searchedFile("qfile-a", "q"), modelsSource(discoveryPass(300).discovery)]);
		list.type("@q");
		await until(() => list.rows().length > 0);
		list.type("f");
		await Bun.sleep(500);
		list.press(KEYS.enter);
		expect(list.sent).toEqual(["@qf"]);
	});

	it("starts no retry for a key within the second, and one a second after the last key", async () => {
		const { discovery, retries } = discoveryPass(300);
		const list = mentionList([searchedFile("qfile-a", "q"), modelsSource(discovery)]);
		list.type("@q");
		await Bun.sleep(500);
		list.type("f");
		await Bun.sleep(700);
		expect(retries()).toBe(0);
		await until(() => retries() === 1);
	});

	it("starts no retry for Escape or a send within the second", async () => {
		const escaped = discoveryPass(300);
		const list = mentionList([searchedFile("qfile-a", "q"), modelsSource(escaped.discovery)]);
		list.type("@q");
		await until(() => list.rows().length > 0);
		await Bun.sleep(500);
		list.press(KEYS.esc);
		expect(list.rows()).toEqual([]);

		const sent = discoveryPass(300);
		const other = mentionList([searchedFile("qfile-a", "q"), modelsSource(sent.discovery)]);
		other.type("@qx");
		await Bun.sleep(500);
		other.press(KEYS.enter);
		expect(other.sent).toEqual(["@qx"]);
		await Bun.sleep(700);
		expect(escaped.retries()).toBe(0);
		expect(sent.retries()).toBe(0);
	});

	it("passes the first Escape to a running turn after a finished request with no list open", async () => {
		const { discovery, retries } = discoveryPass(300);
		const list = mentionList([searchedFile("qfile-a", "q"), modelsSource(discovery)]);
		// The app's interrupt takes Escape while a turn runs.
		const interrupted: string[] = [];
		list.composer.addKeyHandler(event => {
			if (event.id !== "escape") return false;
			interrupted.push(list.text());
			return true;
		});
		list.type("@qx");
		await Bun.sleep(50);
		expect(list.rows()).toEqual([]);
		list.press(KEYS.esc);
		expect(interrupted).toEqual(["@qx"]);
		await Bun.sleep(1_100);
		expect(retries()).toBe(0);
	});

	it("opens the list with the models a retry brought back, and keeps the highlight on its row", async () => {
		const stem = model.id.slice(0, 3);
		const list = mentionList([searchedFile(`${stem}-notes`, stem), modelsSource(discoveryPass(50).discovery)]);
		list.type(`@${stem}`);
		await until(() => list.rows().length > 0);
		const highlighted = list.selected();
		expect(highlighted).toBe(`files:${stem}-notes`);
		await until(() => list.rows().some(row => row.endsWith(selector)));
		expect(list.selected()).toBe(highlighted);

		const closed = mentionList([modelsSource(discoveryPass(50).discovery)]);
		closed.type(`@m:${model.id}`);
		await Bun.sleep(50);
		expect(closed.rows()).toEqual([]);
		await until(() => closed.rows().some(row => row.endsWith(selector)));
	});
});
