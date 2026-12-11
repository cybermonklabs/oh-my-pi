/**
 * A model of the Chrome APIs the relay extension's service worker calls, for browser-relay-extension-groups-probe.ts.
 * It keeps Chrome's tab-group rules: every tab is in one window and in at most one group, a group belongs to one
 * window, grouping moves tabs into the group's window and unpins them, and a group that loses its last tab is gone. A
 * closed tab is absent: a read or a mutation that names it fails as Chrome's does, and no read makes one up. Every group
 * mutation the worker makes is logged with its outcome, whether the model applied it or refused it.
 *
 * A gate ({@link ChromeModel.arm}) holds the next call that matches it until the probe releases it. A held call reads or
 * changes the model only when released (`answer: "release"`, the default), so the probe can change Chrome's state before
 * the worker sees it; `answer: "call"` reads the model at the call and answers late, as a stale enumeration does. Gate
 * `"state"` holds the next call to any API that reads or changes tabs, groups or stored state.
 *
 * Nothing here is installed as a global: the probe passes the model's `chrome`, {@link FakeWebSocket} and
 * {@link heldTimers} to the worker. The worker's timers never fire; a scenario lasts milliseconds and needs none of them.
 */

/** The probe's two ways to run the worker: the TypeScript entrypoint, or the script omp installs. */
export type Variant = "source" | "asset";

/** A tab as the model keeps it; `groupId` is -1 when the tab is in no group. */
export interface ModelTab {
	id: number;
	windowId: number;
	url: string;
	title: string;
	active: boolean;
	pinned: boolean;
	groupId: number;
	discarded: boolean;
}

/** A tab group as the model keeps it. */
export interface ModelGroup {
	id: number;
	windowId: number;
	title: string;
	color: string;
	collapsed: boolean;
}

/** A Chrome call by which the worker changes tab groups. */
export type MutationApi = "tabs.group" | "tabs.ungroup" | "tabGroups.update";

/** One group mutation the worker asked for, as the model logged it. */
export interface Mutation {
	/** The step of the scenario the call came in ({@link ChromeModel.phase}). */
	phase: string;
	api: MutationApi;
	/** The tabs the call names; empty for `tabGroups.update`. */
	tabIds: number[];
	/** The group the call names: the target of `tabs.group`, the group `tabGroups.update` changes; absent when none. */
	groupId?: number;
	/** Whether the model applied the call; false when it refused it as Chrome would. */
	ok: boolean;
}

/** A frame the worker sent the relay. */
export interface WireFrame {
	t: string;
	[key: string]: unknown;
}

/** What the probe prints: the model's final state, the worker's mutations and the frames it sent. */
export interface ProbeReport {
	variant: Variant;
	mutations: Mutation[];
	tabs: ModelTab[];
	groups: ModelGroup[];
	/** The worker's answer to each RPC the probe sent, by RPC id; null when none came within the probe's wait. */
	replies: Record<string, WireFrame | null>;
	/** The frames the worker sent during each named step of a scenario, in order. */
	steps: Record<string, WireFrame[]>;
	/** Values a scenario names for its assertions: the ids of the groups it made, of the RPCs it sent. */
	ids: Record<string, number>;
}

/** Chrome's group id of a tab in no group (`chrome.tabGroups.TAB_GROUP_ID_NONE`). */
export const NO_GROUP = -1;

/** The calls that read or change tabs, groups or stored state: gate "state" holds the next of any of them. */
const STATE_APIS: Record<string, true> = {
	"tabs.get": true,
	"tabs.query": true,
	"tabs.group": true,
	"tabs.ungroup": true,
	"tabGroups.get": true,
	"tabGroups.query": true,
	"tabGroups.update": true,
	"storage.local.get": true,
	"storage.session.get": true,
};

/** The `chrome.tabs.query` filters the model answers; Chrome's `title` and `url` patterns match here exactly. */
const TAB_FILTERS: Record<string, true> = {
	active: true,
	pinned: true,
	discarded: true,
	title: true,
	url: true,
	groupId: true,
	windowId: true,
};

/** The `chrome.tabGroups.query` filters the model answers; Chrome's `title` pattern matches here exactly. */
const GROUP_FILTERS: Record<string, true> = { title: true, color: true, collapsed: true, windowId: true };

type Callback = (...args: unknown[]) => unknown;

/** How a gate holds a call (see the module comment). */
export interface GateOptions {
	answer?: "release" | "call";
	/** Holds only a call whose arguments match; any call by default. */
	match?: (args: unknown[]) => boolean;
}

interface Gate {
	answer: "release" | "call";
	match: (args: unknown[]) => boolean;
	armed: number;
	/** The held calls, oldest first: each resumes when called. */
	held: Array<() => void>;
}

/** A call's result or its failure, read before the caller may see it. */
type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

function attempt<T>(run: () => T): Outcome<T> {
	try {
		return { ok: true, value: run() };
	} catch (error) {
		return { ok: false, error };
	}
}

function copyTab(tab: ModelTab): ModelTab {
	return { ...tab };
}

function copyGroup(group: ModelGroup): ModelGroup {
	return { ...group };
}

/** Whether `item` has each value `filter` names; a filter the model does not answer is a probe defect. */
function matches(item: object, filter: Record<string, unknown>, known: Record<string, true>, api: string): boolean {
	const fields: Record<string, unknown> = { ...item };
	return Object.entries(filter).every(([key, value]) => {
		if (known[key] !== true) throw new Error(`the model has no ${api} filter "${key}"`);
		return fields[key] === value;
	});
}

/** `chrome.storage` `get` over `items`, honoring the key shapes Chrome accepts. */
function readArea(
	items: Map<string, unknown>,
	keys?: string | string[] | Record<string, unknown> | null,
): Record<string, unknown> {
	if (keys === undefined || keys === null) return Object.fromEntries(items);
	if (typeof keys === "string") keys = [keys];
	if (Array.isArray(keys))
		return Object.fromEntries(keys.filter(key => items.has(key)).map(key => [key, items.get(key)]));
	const found: Record<string, unknown> = {};
	for (const [key, fallback] of Object.entries(keys)) found[key] = items.has(key) ? items.get(key) : fallback;
	return found;
}

/** The worker's relay socket: the probe accepts it, speaks for the relay on it, and reads what the worker sent. */
export class FakeWebSocket {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSING = 2;
	static readonly CLOSED = 3;
	/** Every socket the worker made in this process, oldest first. */
	static readonly made: FakeWebSocket[] = [];
	readonly url: string;
	readyState = FakeWebSocket.CONNECTING;
	onopen: (() => void) | null = null;
	onmessage: ((event: { data: unknown }) => void) | null = null;
	onclose: (() => void) | null = null;
	onerror: (() => void) | null = null;
	/** What the worker sent on this socket, in order. */
	readonly sent: WireFrame[] = [];

	constructor(url: string) {
		this.url = url;
		FakeWebSocket.made.push(this);
	}

	send(text: string): void {
		if (this.readyState !== FakeWebSocket.OPEN) throw new Error("WebSocket is not open");
		const frame: WireFrame = JSON.parse(text);
		this.sent.push(frame);
	}

	close(): void {
		this.#end();
	}

	/** The relay accepts the connection: the worker's `onopen` runs and builds its hello. */
	accept(): void {
		this.readyState = FakeWebSocket.OPEN;
		this.onopen?.();
	}

	/** The relay sends `message` on this socket. */
	receive(message: object): void {
		this.onmessage?.({ data: JSON.stringify(message) });
	}

	/** The relay goes away: the worker's `onclose` runs. */
	drop(): void {
		this.#end();
	}

	#end(): void {
		if (this.readyState === FakeWebSocket.CLOSED) return;
		this.readyState = FakeWebSocket.CLOSED;
		this.onclose?.();
	}
}

/** Timer functions whose timers never fire, for the worker's ping, reconnect and retry timers. */
export const heldTimers = {
	setTimeout: (_run: Callback, _delay?: number): number => 0,
	clearTimeout: (_handle?: number): void => {},
	setInterval: (_run: Callback, _delay?: number): number => 0,
	clearInterval: (_handle?: number): void => {},
};

/** Chrome as the relay extension's worker sees it: tabs, windows, tab groups, storage, and their events. */
export class ChromeModel {
	readonly tabs = new Map<number, ModelTab>();
	readonly groups = new Map<number, ModelGroup>();
	readonly mutations: Mutation[] = [];
	readonly local = new Map<string, unknown>();
	readonly session = new Map<string, unknown>();
	/** The scenario step that later mutations are logged under. */
	phase = "setup";
	readonly #listeners = new Map<string, Callback[]>();
	readonly #gates = new Map<string, Gate>();
	#nextGroupId = 100;
	/** Calls the worker made that have not answered yet, held ones included. */
	#pending = 0;

	/** The `chrome` object the worker runs against. */
	readonly chrome = {
		runtime: {
			id: "a".repeat(32),
			reload: (): void => {},
			openOptionsPage: this.#api("runtime.openOptionsPage", () => undefined),
			onInstalled: this.#event("runtime.onInstalled"),
			onStartup: this.#event("runtime.onStartup"),
		},
		action: {
			setBadgeText: this.#api("action.setBadgeText", (_details: object) => undefined),
			setBadgeBackgroundColor: this.#api("action.setBadgeBackgroundColor", (_details: object) => undefined),
			onClicked: this.#event("action.onClicked"),
		},
		alarms: {
			create: (_name: string, _info: object): void => {},
			onAlarm: this.#event("alarms.onAlarm"),
		},
		storage: {
			local: this.#area("storage.local", this.local),
			session: this.#area("storage.session", this.session),
			onChanged: this.#event("storage.onChanged"),
		},
		tabs: {
			get: this.#api("tabs.get", (tabId: number) => copyTab(this.#tab(tabId))),
			query: this.#api("tabs.query", (filter: Record<string, unknown> = {}) =>
				[...this.tabs.values()].filter(tab => matches(tab, filter, TAB_FILTERS, "tabs.query")).map(copyTab),
			),
			group: this.#api("tabs.group", (options: { tabIds: number | number[]; groupId?: number }) =>
				this.#group(options),
			),
			ungroup: this.#api("tabs.ungroup", (tabIds: number | number[]) => this.#ungroup(tabIds)),
			onCreated: this.#event("tabs.onCreated"),
			onUpdated: this.#event("tabs.onUpdated"),
			onActivated: this.#event("tabs.onActivated"),
			onRemoved: this.#event("tabs.onRemoved"),
		},
		tabGroups: {
			TAB_GROUP_ID_NONE: -1,
			get: this.#api("tabGroups.get", (groupId: number) => copyGroup(this.#groupById(groupId))),
			query: this.#api("tabGroups.query", (filter: Record<string, unknown> = {}) =>
				[...this.groups.values()]
					.filter(group => matches(group, filter, GROUP_FILTERS, "tabGroups.query"))
					.map(copyGroup),
			),
			update: this.#api("tabGroups.update", (groupId: number, changes: Partial<ModelGroup>) =>
				this.#updateGroup(groupId, changes),
			),
		},
		debugger: {
			// This extension holds no debugger attachment in these scenarios.
			getTargets: this.#api("debugger.getTargets", () => []),
			onEvent: this.#event("debugger.onEvent"),
			onDetach: this.#event("debugger.onDetach"),
		},
		downloads: {
			onCreated: this.#event("downloads.onCreated"),
			onChanged: this.#event("downloads.onChanged"),
		},
	};

	/** Hold the next call to `name` (an API such as `"tabs.query"`, or `"state"`) until {@link release}. */
	arm(name: string, options: GateOptions = {}): void {
		const gate: Gate = this.#gates.get(name) ?? { answer: "release", match: () => true, armed: 0, held: [] };
		gate.answer = options.answer ?? "release";
		gate.match = options.match ?? (() => true);
		gate.armed++;
		this.#gates.set(name, gate);
	}

	/** How many calls gate `name` holds now. */
	holding(name: string): number {
		return this.#gates.get(name)?.held.length ?? 0;
	}

	/** Let the oldest call gate `name` holds go on; throws when it holds none, so a scenario cannot skip a hold. */
	release(name: string): void {
		const resume = this.#gates.get(name)?.held.shift();
		if (!resume) throw new Error(`gate ${name} holds no call to release`);
		resume();
	}

	/** Whether a call the worker made is still unanswered. */
	get busy(): boolean {
		return this.#pending > 0;
	}

	/** Open `tab` in the model (defaults: window 1, in the background, unpinned, in no group). */
	addTab(tab: Partial<ModelTab> & { id: number }): void {
		this.tabs.set(tab.id, {
			windowId: 1,
			url: `https://example.com/${tab.id}`,
			title: `Tab ${tab.id}`,
			active: false,
			pinned: false,
			groupId: NO_GROUP,
			discarded: false,
			...tab,
		});
	}

	/** Make a group in `windowId` holding `tabIds`, as Chrome had it before the scenario; returns its id. */
	addGroup(windowId: number, title: string, color: string, tabIds: number[]): number {
		const group: ModelGroup = { id: this.#nextGroupId++, windowId, title, color, collapsed: false };
		this.groups.set(group.id, group);
		this.#move(
			tabIds.map(id => this.#tab(id)),
			group,
		);
		return group.id;
	}

	/** The user puts `tabIds` into a new group titled `title` in the first tab's window; returns its id. */
	userGroup(tabIds: number[], title: string): number {
		return this.addGroup(this.#tab(tabIds[0]!).windowId, title, "blue", tabIds);
	}

	/** Tab `tabId` navigates to `url`; the worker hears Chrome's update with `changeInfo.url`. */
	navigate(tabId: number, url: string): void {
		const tab = this.#tab(tabId);
		tab.url = url;
		this.#fire("tabs.onUpdated", tabId, { url }, copyTab(tab));
	}

	/** Tab `tabId`'s title changes; the worker hears Chrome's update with only `changeInfo.title`. */
	retitle(tabId: number, title: string): void {
		const tab = this.#tab(tabId);
		tab.title = title;
		this.#fire("tabs.onUpdated", tabId, { title }, copyTab(tab));
	}

	/** Tab `tabId` becomes the active tab of its window; the worker hears the activation. */
	activate(tabId: number): void {
		const { windowId } = this.#tab(tabId);
		for (const tab of this.tabs.values()) if (tab.windowId === windowId) tab.active = tab.id === tabId;
		this.#fire("tabs.onActivated", { tabId, windowId });
	}

	/**
	 * Turn the event loop until no call the worker made is waiting on the model, twice in a row, so a body that awaits
	 * one call after another has finished. Fails after 10s. Never call it while a gate holds a call.
	 */
	async idle(): Promise<void> {
		const deadline = Date.now() + 10_000;
		let quiet = 0;
		while (quiet < 2) {
			for (let tick = 0; tick < 50; tick++) await Promise.resolve();
			await Bun.sleep(0);
			for (let tick = 0; tick < 50; tick++) await Promise.resolve();
			quiet = this.busy ? 0 : quiet + 1;
			if (Date.now() > deadline) throw new Error("the worker kept a Chrome call waiting for 10s");
		}
	}

	/** An asynchronous API like Chrome's: `body` reads or changes the model when the call runs or a gate releases it. */
	#api<Args extends unknown[], Result>(
		name: string,
		body: (...args: Args) => Result,
	): (...args: Args) => Promise<Result> {
		return async (...args: Args): Promise<Result> => {
			this.#pending++;
			try {
				const gate = this.#take(name, args);
				if (!gate) return body(...args);
				const early = gate.answer === "call" ? attempt(() => body(...args)) : undefined;
				const resume = Promise.withResolvers<void>();
				gate.held.push(resume.resolve);
				await resume.promise;
				if (!early) return body(...args);
				if (!early.ok) throw early.error;
				return early.value;
			} finally {
				this.#pending--;
			}
		};
	}

	/** The armed gate that holds this call: one on its own API first, then `"state"`. */
	#take(name: string, args: unknown[]): Gate | undefined {
		for (const key of STATE_APIS[name] === true ? [name, "state"] : [name]) {
			const gate = this.#gates.get(key);
			if (gate && gate.armed > 0 && gate.match(args)) {
				gate.armed--;
				return gate;
			}
		}
		return undefined;
	}

	#event(name: string) {
		return {
			addListener: (callback: Callback): void => {
				const listeners = this.#listeners.get(name) ?? [];
				listeners.push(callback);
				this.#listeners.set(name, listeners);
			},
			removeListener: (callback: Callback): void => {
				this.#listeners.set(
					name,
					(this.#listeners.get(name) ?? []).filter(listener => listener !== callback),
				);
			},
		};
	}

	#fire(name: string, ...args: unknown[]): void {
		for (const listener of this.#listeners.get(name) ?? []) listener(...args);
	}

	#area(name: string, items: Map<string, unknown>) {
		return {
			get: this.#api(`${name}.get`, (keys?: string | string[] | Record<string, unknown> | null) =>
				readArea(items, keys),
			),
			set: this.#api(`${name}.set`, (values: Record<string, unknown>) => {
				for (const [key, value] of Object.entries(values)) items.set(key, value);
			}),
		};
	}

	#tab(tabId: number): ModelTab {
		const tab = this.tabs.get(tabId);
		if (!tab) throw new Error(`No tab with id: ${tabId}.`);
		return tab;
	}

	#groupById(groupId: number): ModelGroup {
		const group = this.groups.get(groupId);
		if (!group) throw new Error(`No group with id: ${groupId}.`);
		return group;
	}

	/** Put `tabs` in `group`: into its window, unpinned, as Chrome groups them; a group left with no tab is gone. */
	#move(tabs: ModelTab[], group: ModelGroup | null): void {
		for (const tab of tabs) {
			tab.groupId = group?.id ?? NO_GROUP;
			if (!group) continue;
			tab.windowId = group.windowId;
			tab.pinned = false;
		}
		for (const id of this.groups.keys()) {
			if (![...this.tabs.values()].some(tab => tab.groupId === id)) this.groups.delete(id);
		}
	}

	#log(api: MutationApi, tabIds: number[], groupId?: number): Mutation {
		const entry: Mutation = { phase: this.phase, api, tabIds, ok: false };
		if (groupId !== undefined) entry.groupId = groupId;
		this.mutations.push(entry);
		return entry;
	}

	/** `chrome.tabs.group`: into `groupId`, or a new group in the first tab's window; every tab must be open. */
	#group(options: { tabIds: number | number[]; groupId?: number }): number {
		const tabIds = Array.isArray(options.tabIds) ? [...options.tabIds] : [options.tabIds];
		const entry = this.#log("tabs.group", tabIds, options.groupId);
		// Chrome refuses a call that names no tab; the model logs it and refuses too, without claiming Chrome's wording.
		if (tabIds.length === 0) throw new Error("the model refuses a tabs.group call that names no tab");
		const tabs = tabIds.map(id => this.#tab(id));
		let group: ModelGroup;
		if (options.groupId === undefined) {
			group = { id: this.#nextGroupId++, windowId: tabs[0]!.windowId, title: "", color: "grey", collapsed: false };
			this.groups.set(group.id, group);
		} else {
			group = this.#groupById(options.groupId);
		}
		this.#move(tabs, group);
		entry.ok = true;
		return group.id;
	}

	/** `chrome.tabs.ungroup`: every tab must be open; a tab in no group stays so. */
	#ungroup(tabIds: number | number[]): void {
		const ids = Array.isArray(tabIds) ? [...tabIds] : [tabIds];
		const entry = this.#log("tabs.ungroup", ids);
		if (ids.length === 0) throw new Error("the model refuses a tabs.ungroup call that names no tab");
		this.#move(
			ids.map(id => this.#tab(id)),
			null,
		);
		entry.ok = true;
	}

	#updateGroup(groupId: number, changes: Partial<ModelGroup>): ModelGroup {
		const entry = this.#log("tabGroups.update", [], groupId);
		const group = this.#groupById(groupId);
		if (changes.title !== undefined) group.title = changes.title;
		if (changes.color !== undefined) group.color = changes.color;
		if (changes.collapsed !== undefined) group.collapsed = changes.collapsed;
		entry.ok = true;
		return copyGroup(group);
	}
}
