/**
 * Probe entry for browser-relay-extension-groups.test.ts, run in a fresh process for each scenario and variant: the
 * worker keeps state between calls. It builds the Chrome model, loads the relay extension's service worker,
 * accepts the relay socket the worker dials, plays the relay through one scenario, and
 * prints a {@link ProbeReport}. Environment: `PROBE_VARIANT` (`source`: the TypeScript entrypoint; `asset`: the script
 * `relayExtensionFiles("18.18.6")` installs), `PROBE_SCENARIO` (a key of {@link SCENARIOS}), and `PROBE_INPUT` (JSON
 * `{ requests }`: RPC frames a test captured from an actual RelayBridge, which scenario `captured` sends unchanged).
 */
import * as path from "node:path";
import { relayExtensionFiles } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/extension-files";
import type { RelayRpcRequest, RelayToExtMessage } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/protocol";
import {
	ChromeModel,
	FakeWebSocket,
	heldTimers,
	NO_GROUP,
	type ProbeReport,
	type Variant,
	type WireFrame,
} from "./browser-relay-extension-groups-stubs";

/**
 * Bundle the worker's actual TypeScript entrypoint without importing its Chrome/DOM-typed code into this package's
 * type program.
 */
const WORKER = path.resolve(import.meta.dir, "../../../browser-relay/extension/background.ts");
/** The omp version that stamps the installed script. */
const INSTALLED_BY = "18.18.6";
/** The relay's group title and color, as `startRelayServer`'s default sends them. */
const TITLE = "omp";
const COLOR = "cyan";

type RpcFrame = Extract<RelayToExtMessage, { t: "rpc" }>;

function parseVariant(value: string | undefined): Variant {
	if (value === "source" || value === "asset") return value;
	throw new Error(`PROBE_VARIANT must be "source" or "asset", not ${value}`);
}

const variant = parseVariant(Bun.env.PROBE_VARIANT);
const model = new ChromeModel();
const report: ProbeReport = {
	variant,
	mutations: model.mutations,
	tabs: [],
	groups: [],
	replies: {},
	steps: {},
	ids: {},
};

/** Turn the event loop until `done` holds; false once `ms` passed without it. */
async function waitFor(done: () => boolean, ms: number): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (!done()) {
		if (Date.now() > deadline) return false;
		await Bun.sleep(1);
	}
	return true;
}

/** Wait until gate `name` holds the call it was armed for. */
async function held(name: string): Promise<void> {
	if (!(await waitFor(() => model.holding(name) > 0, 10_000))) {
		throw new Error(`the worker made no call that gate ${name} holds within 10s`);
	}
}

/** The group tab `tabId` is in now. */
function groupOf(tabId: number): number {
	return model.tabs.get(tabId)?.groupId ?? NO_GROUP;
}

/** Matches a `chrome.tabs.query` call that enumerates group `groupId`. */
function queriesGroup(groupId: number): (args: unknown[]) => boolean {
	return ([filter]) =>
		typeof filter === "object" && filter !== null && "groupId" in filter && filter.groupId === groupId;
}

/** Bundle source in memory or read the installed script, then run either with the same scoped browser APIs. */
async function loadWorker(): Promise<void> {
	let script: string;
	if (variant === "source") {
		// Match build-extension.ts without its outdir, so no generated extension assets are written.
		const bundle = await Bun.build({
			entrypoints: [WORKER],
			target: "browser",
			sourcemap: "none",
		});
		if (!bundle.success) throw new AggregateError(bundle.logs, "Relay extension source compilation failed");
		const output = bundle.outputs[0];
		if (!output) throw new Error("Relay extension source compilation produced no script");
		script = await output.text();
	} else {
		const asset = relayExtensionFiles(INSTALLED_BY)["background.js"];
		if (asset === undefined) throw new Error("relayExtensionFiles names no background.js");
		script = asset;
	}
	const scope: Record<string, unknown> = {
		chrome: model.chrome,
		WebSocket: FakeWebSocket,
		...heldTimers,
		navigator: { userAgent: "Mozilla/5.0 Chrome/154.0.0.0" },
	};
	// Both variants run as classic scripts with the model's browser globals in scope.
	new Function(...Object.keys(scope), script)(...Object.values(scope));
}

/** The relay's end of the worker's socket. */
class Relay {
	readonly socket: FakeWebSocket;
	#nextId = 1;

	constructor(socket: FakeWebSocket) {
		this.socket = socket;
	}

	/** Send RPC `request` as the relay does; returns its id. */
	send(request: RelayRpcRequest): number {
		const id = this.#nextId++;
		this.socket.receive({ t: "rpc", id, ...request });
		return id;
	}

	/** Record the worker's answer to RPC `id` in the report, or null when none comes within 5s. */
	async reply(id: number): Promise<WireFrame | null> {
		const find = () => this.socket.sent.find(frame => frame.t === "rpcResult" && frame.id === id);
		await waitFor(() => find() !== undefined, 5_000);
		const answer = find() ?? null;
		report.replies[String(id)] = answer;
		return answer;
	}

	/** Group `tabIds` through the worker, as the relay does once a client claims them. */
	async group(tabIds: number[]): Promise<void> {
		const answer = await this.reply(this.send({ op: "group", tabIds, title: TITLE, color: COLOR }));
		if (answer?.ok !== true) {
			throw new Error(`the worker did not group ${tabIds.join(", ")}: ${JSON.stringify(answer)}`);
		}
	}

	/** Run `step`, then keep the frames the worker sent during it in the report under `name`. */
	async step(name: string, run: () => void): Promise<void> {
		const from = this.socket.sent.length;
		model.phase = name;
		run();
		await model.idle();
		report.steps[name] = this.socket.sent.slice(from);
	}
}

/** One scenario: Chrome's state before the worker starts, and the relay's part after the worker's hello. */
interface Scenario {
	seed(): void;
	run(relay: Relay): Promise<void>;
}

/** Window 1: relay group `primary` with tab 31, a duplicate same-title group `dupe` with 32 and 33, tab 34 alone. */
function seedDuplicates(): void {
	for (const id of [31, 32, 33, 34]) model.addTab({ id });
	report.ids.primary = model.addGroup(1, TITLE, COLOR, [31]);
	report.ids.dupe = model.addGroup(1, TITLE, COLOR, [32, 33]);
}

/** Tab 1 grouped through the worker; then an ungroup of it held before its handler's first Chrome call. */
async function heldUngroup(relay: Relay, userMoves: boolean): Promise<void> {
	await relay.group([1]);
	report.ids.relay = groupOf(1);
	model.phase = "held";
	model.arm("state");
	report.ids.rpc = relay.send({ op: "ungroup", tabIds: [1] });
	await held("state");
	if (userMoves) report.ids.research = model.userGroup([1], "research");
	model.release("state");
	await relay.reply(report.ids.rpc);
}

/** The requests scenario `captured` sends, from `PROBE_INPUT`. */
function capturedRequests(): RpcFrame[] {
	const input: { requests?: RpcFrame[] } | null = JSON.parse(Bun.env.PROBE_INPUT ?? "null");
	const requests = input?.requests;
	if (!Array.isArray(requests)) throw new Error("scenario captured needs PROBE_INPUT.requests");
	return requests;
}

const SCENARIOS: Record<string, Scenario> = {
	// RC-R1-ext-writer: the worker's own tabs.onUpdated writer and its activation report.
	"ext-writer": {
		seed() {
			model.addTab({ id: 4, url: "https://example.com/a", title: "A", active: true });
			model.addTab({ id: 5, url: "https://example.com/b", title: "B" });
		},
		async run(relay) {
			await relay.step("url", () => model.navigate(4, "https://example.com/c"));
			await relay.step("title", () => model.retitle(4, "Retitled"));
			await relay.step("activation", () => model.activate(5));
		},
	},
	// RC-G1-user-group: the group RPC has reached the worker; before its handler reads Chrome, the user moves the tab.
	"g1-user-group": {
		seed() {
			model.addTab({ id: 1 });
		},
		async run(relay) {
			model.phase = "held";
			model.arm("state");
			report.ids.rpc = relay.send({ op: "group", tabIds: [1], title: TITLE, color: COLOR });
			await held("state");
			report.ids.research = model.userGroup([1], "research");
			model.release("state");
			await relay.reply(report.ids.rpc);
		},
	},
	// RC-G1-mixed-windows: window 1 holds ungrouped 11, user-group 12, pinned 13 and relay-group 15; tab 14 has closed;
	// window 2 holds ungrouped 21. One batch names them all, then a call names none.
	"g1-mixed-windows": {
		seed() {
			for (const id of [11, 12, 15]) model.addTab({ id });
			model.addTab({ id: 13, pinned: true });
			model.addTab({ id: 21, windowId: 2 });
			report.ids.relay = model.addGroup(1, TITLE, COLOR, [15]);
			report.ids.research = model.addGroup(1, "research", "blue", [12]);
		},
		async run(relay) {
			model.phase = "batch";
			report.ids.batch = relay.send({ op: "group", tabIds: [11, 12, 13, 14, 15, 21], title: TITLE, color: COLOR });
			await relay.reply(report.ids.batch);
			await model.idle();
			model.phase = "empty";
			report.ids.empty = relay.send({ op: "group", tabIds: [], title: TITLE, color: COLOR });
			await relay.reply(report.ids.empty);
		},
	},
	// RC-G1-dupe-heal, cell valid: grouping tab 34 heals the duplicate group.
	"g1-dupe-heal-valid": {
		seed: seedDuplicates,
		async run(relay) {
			model.phase = "heal";
			report.ids.rpc = relay.send({ op: "group", tabIds: [34], title: TITLE, color: COLOR });
			await relay.reply(report.ids.rpc);
		},
	},
	// RC-G1-dupe-heal, cell moved-to-user: the duplicate's enumeration answers as it read, after the user moved tab 33.
	"g1-dupe-heal-moved": {
		seed: seedDuplicates,
		async run(relay) {
			model.phase = "heal";
			model.arm("tabs.query", { answer: "call", match: queriesGroup(report.ids.dupe!) });
			report.ids.rpc = relay.send({ op: "group", tabIds: [34], title: TITLE, color: COLOR });
			await held("tabs.query");
			report.ids.research = model.userGroup([33], "research");
			model.release("tabs.query");
			await relay.reply(report.ids.rpc);
		},
	},
	// RC-G2-user-group: the stale ungroup is held before its handler runs; the user moves the tab into "research".
	"g2-user-group": {
		seed() {
			model.addTab({ id: 1 });
		},
		run: relay => heldUngroup(relay, true),
	},
	// RC-G2-positive-relay-group: the same hold, and the tab stays in the relay group.
	"g2-positive": {
		seed() {
			model.addTab({ id: 1 });
		},
		run: relay => heldUngroup(relay, false),
	},
	// RC-G2-no-title: tab 1 is in a group titled as the relay's, left from before; this worker knows no relay title.
	"g2-no-title": {
		seed() {
			model.addTab({ id: 1 });
			report.ids.stale = model.addGroup(1, TITLE, COLOR, [1]);
		},
		async run(relay) {
			model.phase = "ungroup";
			report.ids.rpc = relay.send({ op: "ungroup", tabIds: [1] });
			await relay.reply(report.ids.rpc);
		},
	},
	// RC-G2-mixed-empty: the relay title is known; an ungroup names closed tab 99 and ungrouped tab 1, another none.
	"g2-mixed-empty": {
		seed() {
			model.addTab({ id: 1 });
			model.addTab({ id: 3 });
		},
		async run(relay) {
			await relay.group([3]);
			report.ids.relay = groupOf(3);
			model.phase = "ungroup";
			report.ids.closedAndUngrouped = relay.send({ op: "ungroup", tabIds: [99, 1] });
			await relay.reply(report.ids.closedAndUngrouped);
			report.ids.empty = relay.send({ op: "ungroup", tabIds: [] });
			await relay.reply(report.ids.empty);
		},
	},
	// RC-G2-no-deadlock: a group sent right after an ungroup waits behind it on the worker's group queue.
	"g2-no-deadlock": {
		seed() {
			model.addTab({ id: 1 });
			model.addTab({ id: 2 });
		},
		async run(relay) {
			await relay.group([1]);
			report.ids.relay = groupOf(1);
			model.phase = "queued";
			report.ids.ungroup = relay.send({ op: "ungroup", tabIds: [1] });
			report.ids.group = relay.send({ op: "group", tabIds: [2], title: TITLE, color: COLOR });
			await relay.reply(report.ids.ungroup);
			await relay.reply(report.ids.group);
		},
	},
	// RC-G2-restore: tabs 1 and 2 are in the relay group, whose title an earlier worker of this browser run stored. The
	// relay goes away; the restore's enumeration answers as it read, after the user moved tab 2 into "research".
	"g2-restore": {
		seed() {
			model.addTab({ id: 1 });
			model.addTab({ id: 2 });
			report.ids.relay = model.addGroup(1, TITLE, COLOR, [1, 2]);
			model.session.set("ompGroupTitle", TITLE);
		},
		async run(relay) {
			model.phase = "restore";
			model.arm("tabs.query", { answer: "call", match: queriesGroup(report.ids.relay!) });
			relay.socket.drop();
			await held("tabs.query");
			report.ids.research = model.userGroup([2], "research");
			model.release("tabs.query");
		},
	},
	// The RC-R2 rows' captured requests, sent unchanged while Chrome has tab 1 in the user's group "research".
	captured: {
		seed() {
			model.addTab({ id: 1 });
			report.ids.research = model.addGroup(1, "research", "blue", [1]);
		},
		async run(relay) {
			model.phase = "captured";
			for (const request of capturedRequests()) {
				relay.socket.receive(request);
				await relay.reply(request.id);
			}
		},
	},
};

const scenario = SCENARIOS[Bun.env.PROBE_SCENARIO ?? ""];
if (!scenario) throw new Error(`unknown PROBE_SCENARIO ${Bun.env.PROBE_SCENARIO}`);
scenario.seed();
await loadWorker();
if (!(await waitFor(() => FakeWebSocket.made.length > 0, 10_000))) {
	throw new Error("the worker dialed no relay socket within 10s");
}
const socket = FakeWebSocket.made[0]!;
socket.accept();
if (!(await waitFor(() => socket.sent.some(frame => frame.t === "hello"), 10_000))) {
	throw new Error("the worker sent no hello within 10s");
}
await model.idle();
await scenario.run(new Relay(socket));
// Every body the scenario started, the restore after a dropped socket among them, has made its last Chrome call.
await model.idle();
report.tabs = [...model.tabs.values()].sort((a, b) => a.id - b.id);
report.groups = [...model.groups.values()].sort((a, b) => a.id - b.id);
await Bun.write(Bun.stdout, `${JSON.stringify(report)}\n`);
// Nothing is left to finish: every Chrome call has answered and the worker's timers never fire. Exit now rather than
// wait on any handle a dependency's import left open.
process.exit(0);
