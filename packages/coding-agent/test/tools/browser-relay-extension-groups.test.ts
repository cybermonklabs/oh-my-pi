import { expect, it } from "bun:test";
import { RelayBridge, type RelaySocket } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/bridge";
import type {
	ExtToRelayMessage,
	RelayToExtMessage,
	TabSnapshot,
} from "@oh-my-pi/pi-coding-agent/tools/browser/relay/protocol";
import type {
	ModelGroup,
	ModelTab,
	Mutation,
	MutationApi,
	ProbeReport,
	Variant,
	WireFrame,
} from "./browser-relay-extension-groups-stubs";

// Table v19's fork source/installed-asset route (section 5, fork item 2). Each row runs the relay extension's actual
// service worker in a fresh process twice: from its TypeScript entrypoint (`source`) and as the script
// `relayExtensionFiles("18.18.6")` installs (`asset`). browser-relay-extension-groups-probe.ts plays the relay against
// the Chrome model in browser-relay-extension-groups-stubs.ts and reports what the worker sent and did to Chrome; these
// rows assert on that report. Predictions below are source-derived at H8 (d2196fcd), not run results; `Bg` is
// packages/browser-relay/extension/background.ts and `Asset` its installed bundle, extension-assets/background.js.txt.

const PROBE = `${import.meta.dir}/browser-relay-extension-groups-probe.ts`;
const VARIANTS: Array<{ variant: Variant }> = [{ variant: "source" }, { variant: "asset" }];
/** A probe process that has not exited by then is killed; each of its own waits ends sooner. */
const PROBE_TIMEOUT_MS = 20_000;
/** A row waits for at most one probe process, which starts Bun and loads the worker. */
const ROW_TIMEOUT_MS = 30_000;

/** Run scenario `scenario` of the probe for `variant` in a fresh process, with `input` as `PROBE_INPUT`. */
async function runProbe(variant: Variant, scenario: string, input: unknown = null): Promise<ProbeReport> {
	const child = Bun.spawn([process.execPath, PROBE], {
		env: { ...Bun.env, PROBE_VARIANT: variant, PROBE_SCENARIO: scenario, PROBE_INPUT: JSON.stringify(input) },
		stdout: "pipe",
		stderr: "pipe",
		timeout: PROBE_TIMEOUT_MS,
	});
	try {
		const [exitCode, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect(exitCode, stderr).toBe(0);
		return JSON.parse(stdout) as ProbeReport;
	} finally {
		if (child.exitCode === null) child.kill();
		await child.exited;
	}
}

const runs = new Map<string, Promise<ProbeReport>>();

/** One probe run per scenario and variant, shared by the cells that read the same run. */
function probe(variant: Variant, scenario: string): Promise<ProbeReport> {
	const key = `${scenario}/${variant}`;
	let run = runs.get(key);
	if (!run) {
		run = runProbe(variant, scenario);
		runs.set(key, run);
	}
	return run;
}

function tabIn(report: ProbeReport, tabId: number): ModelTab {
	const tab = report.tabs.find(candidate => candidate.id === tabId);
	if (!tab) throw new Error(`Chrome has no tab ${tabId} at the end of the run`);
	return tab;
}

function groupIn(report: ProbeReport, groupId: number): ModelGroup | undefined {
	return report.groups.find(group => group.id === groupId);
}

/** The worker's `api` calls after the scenario's setup; with `tabId`, only those that name it. */
function calls(report: ProbeReport, api: MutationApi, tabId?: number): Mutation[] {
	return report.mutations.filter(
		call => call.phase !== "setup" && call.api === api && (tabId === undefined || call.tabIds.includes(tabId)),
	);
}

/** A value the scenario named: a group it made, an RPC it sent. */
function named(report: ProbeReport, name: string): number {
	const value = report.ids[name];
	if (value === undefined) throw new Error(`the ${name} scenario value is missing from the report`);
	return value;
}

/** The worker's answer to RPC `id`, or null when it sent none. */
function answer(report: ProbeReport, id: number): WireFrame | null | undefined {
	return report.replies[String(id)];
}

// ---- RC-R1-ext-writer (Table 4A, last writer row) ----

const NAVIGATED: TabSnapshot = {
	tabId: 4,
	url: "https://example.com/c",
	title: "A",
	active: true,
	discarded: false,
	windowId: 1,
	pinned: false,
	groupId: -1,
};

// Causal for Fix-RC-R1. Predicted at H8, both variants: fails at its only assertion, since the writer ignores
// `changeInfo` (Bg:444-448, Asset:477-481) and sends no marker.
it.each(VARIANTS)(
	"RC-R1-ext-writer / url-change: an update whose changeInfo has a URL carries urlChanged ($variant)",
	async ({ variant }) => {
		const report = await probe(variant, "ext-writer");
		expect(report.steps.url).toEqual([{ t: "tabUpdated", tab: NAVIGATED, urlChanged: true }]);
	},
	ROW_TIMEOUT_MS,
);

// Guard, predicted to pass at H8 and after: a title-only update is no navigation.
it.each(VARIANTS)(
	"RC-R1-ext-writer / title-only: an update whose changeInfo has only a title omits urlChanged ($variant)",
	async ({ variant }) => {
		const report = await probe(variant, "ext-writer");
		expect(report.steps.title).toEqual([{ t: "tabUpdated", tab: { ...NAVIGATED, title: "Retitled" } }]);
	},
	ROW_TIMEOUT_MS,
);

// Guard, predicted to pass at H8 and after: an activation report (Bg:459-478) is no navigation.
it.each(VARIANTS)(
	"RC-R1-ext-writer / activation: an activation report omits urlChanged ($variant)",
	async ({ variant }) => {
		const report = await probe(variant, "ext-writer");
		expect(report.steps.activation).toEqual([
			{
				t: "tabUpdated",
				tab: { ...NAVIGATED, tabId: 5, url: "https://example.com/b", title: "B" },
			},
		]);
	},
	ROW_TIMEOUT_MS,
);

// ---- RC-G1 (Table 4D): the relay's group RPC ----

// Causal for Fix-RC-G1. Predicted at H8, both variants: fails at the first assertion. groupTabs (Bg:127-163,
// Asset:207-242) skips only pinned and closed tabs, so the held request takes tab 1 out of "research".
it.each(VARIANTS)(
	"RC-G1-user-group / held group: a tab the user moved into a group before the handler read it stays there ($variant)",
	async ({ variant }) => {
		const report = await probe(variant, "g1-user-group");
		const research = named(report, "research");
		const rpc = named(report, "rpc");
		expect(calls(report, "tabs.group", 1)).toEqual([]);
		expect(tabIn(report, 1).groupId).toBe(research);
		expect(groupIn(report, research)?.title).toBe("research");
		expect(answer(report, rpc)).toEqual({ t: "rpcResult", id: rpc, ok: true, result: { grouped: {} } });
	},
	ROW_TIMEOUT_MS,
);

// Positive guard (table v19). Predicted at H8, both variants: the kept-tab, reuse, pinned, closed-tab and empty-call
// assertions pass; the row then fails at user-group tab 12, which H8 moves into the relay group too. That is
// RC-G1-user-group's defect, which earns this row no fix credit.
it.each(VARIANTS)(
	"RC-G1-mixed-windows / batch and empty call: only open, unpinned tabs in no group or the relay's join their window's relay group ($variant)",
	async ({ variant }) => {
		const report = await probe(variant, "g1-mixed-windows");
		const relay = named(report, "relay");
		const batch = named(report, "batch");
		const empty = named(report, "empty");
		// Window 1 reuses its relay group; window 2 gets one relay group of its own.
		expect([tabIn(report, 11).groupId, tabIn(report, 15).groupId]).toEqual([relay, relay]);
		const second = tabIn(report, 21).groupId;
		expect(groupIn(report, second)).toMatchObject({ windowId: 2, title: "omp", color: "cyan" });
		expect(report.groups.filter(group => group.title === "omp").map(group => group.windowId)).toEqual([1, 2]);
		expect(tabIn(report, 13)).toMatchObject({ pinned: true, groupId: -1 });
		// No Chrome call names no tab, and the call that names none changes nothing.
		expect(calls(report, "tabs.group").filter(call => call.tabIds.length === 0)).toEqual([]);
		expect(report.mutations.filter(call => call.phase === "empty")).toEqual([]);
		expect(answer(report, empty)).toEqual({ t: "rpcResult", id: empty, ok: true, result: { grouped: {} } });
		// The answer maps only the tabs it grouped: not the user's, the pinned or the closed one.
		expect(tabIn(report, 12).groupId).toBe(named(report, "research"));
		expect(answer(report, batch)).toEqual({
			t: "rpcResult",
			id: batch,
			ok: true,
			result: { grouped: { "11": relay, "15": relay, "21": second } },
		});
	},
	ROW_TIMEOUT_MS,
);

// Guard, predicted to pass at H8 and after: a duplicate same-title relay group still heals (Bg:150-154).
it.each(VARIANTS)(
	"RC-G1-dupe-heal / valid: a duplicate relay group's tabs heal into the primary relay group ($variant)",
	async ({ variant }) => {
		const report = await probe(variant, "g1-dupe-heal-valid");
		const primary = named(report, "primary");
		const rpc = named(report, "rpc");
		const healed = [31, 32, 33, 34].map(tabId => tabIn(report, tabId).groupId);
		expect(healed).toEqual([primary, primary, primary, primary]);
		expect(groupIn(report, named(report, "dupe"))).toBeUndefined();
		expect(answer(report, rpc)).toEqual({
			t: "rpcResult",
			id: rpc,
			ok: true,
			result: { grouped: { "34": primary } },
		});
	},
	ROW_TIMEOUT_MS,
);

// Causal for Fix-RC-G1. Predicted at H8, both variants: fails at the first assertion. The heal (Bg:150-154) moves the
// ids its enumeration read without reading them again, so tab 33 leaves "research". Healed tab 32 and requested tab 34
// are this cell's guards.
it.each(VARIANTS)(
	"RC-G1-dupe-heal / moved-to-user: a duplicate's tab moved into a user group after the enumeration stays there ($variant)",
	async ({ variant }) => {
		const report = await probe(variant, "g1-dupe-heal-moved");
		const primary = named(report, "primary");
		const rpc = named(report, "rpc");
		expect(calls(report, "tabs.group", 33)).toEqual([]);
		expect(tabIn(report, 33).groupId).toBe(named(report, "research"));
		expect([tabIn(report, 32).groupId, tabIn(report, 34).groupId]).toEqual([primary, primary]);
		expect(answer(report, rpc)).toEqual({
			t: "rpcResult",
			id: rpc,
			ok: true,
			result: { grouped: { "34": primary } },
		});
	},
	ROW_TIMEOUT_MS,
);

// ---- RC-G2 (Table 4D): the relay's ungroup RPC and the restore on disconnect ----

// Causal for Fix-RC-G2. Predicted at H8, both variants: fails at the first assertion. The ungroup handler (Bg:326-328,
// Asset:376-378) ungroups the ids without reading them, which takes tab 1 out of "research".
it.each(VARIANTS)(
	"RC-G2-user-group / held ungroup: a tab the user moved from the relay group into a user group stays there ($variant)",
	async ({ variant }) => {
		const report = await probe(variant, "g2-user-group");
		const research = named(report, "research");
		const rpc = named(report, "rpc");
		expect(calls(report, "tabs.ungroup", 1)).toEqual([]);
		expect(tabIn(report, 1).groupId).toBe(research);
		expect(groupIn(report, research)?.title).toBe("research");
		expect(answer(report, rpc)).toEqual({ t: "rpcResult", id: rpc, ok: true, result: {} });
	},
	ROW_TIMEOUT_MS,
);

// Positive guard, predicted to pass at H8 and after: the same hold with the tab still in the relay group ungroups it.
it.each(VARIANTS)(
	"RC-G2-positive-relay-group / held ungroup: a tab still in the relay group leaves it ($variant)",
	async ({ variant }) => {
		const report = await probe(variant, "g2-positive");
		const rpc = named(report, "rpc");
		expect(calls(report, "tabs.ungroup", 1)).toEqual([expect.objectContaining({ ok: true })]);
		expect(tabIn(report, 1).groupId).toBe(-1);
		expect(groupIn(report, named(report, "relay"))).toBeUndefined();
		expect(answer(report, rpc)).toEqual({ t: "rpcResult", id: rpc, ok: true, result: {} });
	},
	ROW_TIMEOUT_MS,
);

// Guard (table v19). Predicted at H8, both variants: fails at the first assertion all the same, because the H8 handler
// calls chrome.tabs.ungroup whatever the tabs are (Bg:326-328), though this worker knows no relay title.
it.each(VARIANTS)(
	"RC-G2-no-title / no stored title: an ungroup changes no group ($variant)",
	async ({ variant }) => {
		const report = await probe(variant, "g2-no-title");
		const rpc = named(report, "rpc");
		expect(calls(report, "tabs.ungroup")).toEqual([]);
		expect(tabIn(report, 1).groupId).toBe(named(report, "stale"));
		expect(answer(report, rpc)).toEqual({ t: "rpcResult", id: rpc, ok: true, result: {} });
	},
	ROW_TIMEOUT_MS,
);

// Guard (table v19). Predicted at H8, both variants: fails at the first assertion all the same. The H8 handler calls
// chrome.tabs.ungroup with the closed and ungrouped ids, which Chrome refuses, and again with no id; it swallows both
// refusals (Bg:326-328), so the answers pass.
it.each(VARIANTS)(
	"RC-G2-mixed-empty / closed, ungrouped and no tabs: an ungroup makes no Chrome call ($variant)",
	async ({ variant }) => {
		const report = await probe(variant, "g2-mixed-empty");
		expect(calls(report, "tabs.ungroup")).toEqual([]);
		for (const rpc of [named(report, "closedAndUngrouped"), named(report, "empty")]) {
			expect(answer(report, rpc)).toEqual({ t: "rpcResult", id: rpc, ok: true, result: {} });
		}
		expect(tabIn(report, 3).groupId).toBe(named(report, "relay"));
	},
	ROW_TIMEOUT_MS,
);

// Negative control, predicted to pass at H8 and after: the group sent right behind the ungroup completes, so an ungroup
// never waits on the worker's own group queue.
it.each(VARIANTS)(
	"RC-G2-no-deadlock / group behind ungroup: the later group completes ($variant)",
	async ({ variant }) => {
		const report = await probe(variant, "g2-no-deadlock");
		const group = named(report, "group");
		const ungroup = named(report, "ungroup");
		const joined = tabIn(report, 2).groupId;
		expect(answer(report, group)).toEqual({
			t: "rpcResult",
			id: group,
			ok: true,
			result: { grouped: { "2": joined } },
		});
		expect(groupIn(report, joined)?.title).toBe("omp");
		expect(answer(report, ungroup)).toEqual({ t: "rpcResult", id: ungroup, ok: true, result: {} });
		expect(tabIn(report, 1).groupId).toBe(-1);
	},
	ROW_TIMEOUT_MS,
);

// Causal for Fix-RC-G2. Predicted at H8, both variants: fails at the first assertion. restoreGroups (Bg:166-179,
// Asset:243-257) ungroups the ids its query read, though tab 2 moved to "research" before the ungroup.
it.each(VARIANTS)(
	"RC-G2-restore / moved-to-user: a relay tab moved into a user group during the disconnect restore stays there ($variant)",
	async ({ variant }) => {
		const report = await probe(variant, "g2-restore");
		expect(calls(report, "tabs.ungroup", 2)).toEqual([]);
		expect(tabIn(report, 2).groupId).toBe(named(report, "research"));
	},
	ROW_TIMEOUT_MS,
);

// Guard, predicted to pass at H8 and after: the tab still in the relay group leaves it on disconnect.
it.each(VARIANTS)(
	"RC-G2-restore / relay: a tab still in the relay group leaves it on disconnect ($variant)",
	async ({ variant }) => {
		const report = await probe(variant, "g2-restore");
		expect(calls(report, "tabs.ungroup", 1)).toEqual([expect.objectContaining({ ok: true })]);
		expect(tabIn(report, 1).groupId).toBe(-1);
	},
	ROW_TIMEOUT_MS,
);

// ---- RC-R2 (Table 4B): requests an actual RelayBridge sends from replay, executed by the worker ----

/** The relay's end of an extension socket: the frames a RelayBridge sends on it. */
class CapturingSocket implements RelaySocket {
	readonly sent: RelayToExtMessage[] = [];
	send(text: string): void {
		this.sent.push(JSON.parse(text) as RelayToExtMessage);
	}
	close(): void {}
}

/** Drain the bridge's chained continuations without timers, as the bridge rows do between frames. */
async function drain(): Promise<void> {
	for (let i = 0; i < 12; i++) await Promise.resolve();
}

async function deliver(bridge: RelayBridge, socket: RelaySocket, frame: ExtToRelayMessage): Promise<void> {
	bridge.extMessage(socket, JSON.stringify(frame));
	await drain();
}

/** Tab 1, the claimed tab, in group `groupId` (-1: in none). */
function claimed(groupId: number): TabSnapshot {
	return {
		tabId: 1,
		url: "https://example.com/claimed",
		title: "Claimed",
		active: false,
		discarded: false,
		windowId: 1,
		pinned: false,
		groupId,
	};
}

/** A current extension's hello listing tab 1 in group `groupId`, with no tab event before its tab list. */
function hello(groupId: number): ExtToRelayMessage {
	return {
		t: "hello",
		instanceId: "chrome",
		browserSession: "run-1",
		userAgent: "test",
		browserVersion: "Chrome/151.0.0.0",
		discardedTabsProtocol: 1,
		tabs: [claimed(groupId)],
		attachedTabIds: [],
		tabEventsBeforeSnapshot: 0,
	};
}

/**
 * Run the public schedule of RC-R2-replay-group or RC-R2-replay-detach (Table 4B; the bridge rows of the same ids in
 * browser-relay-bridge.test.ts) on an actual RelayBridge, and return the group and ungroup RPC frames it sent on the
 * new socket, unchanged and captured before socket cleanup. User groups 77 and 88 stand for A and B.
 */
async function replayRequests(schedule: "replay-group" | "replay-detach"): Promise<RelayToExtMessage[]> {
	const bridge = new RelayBridge({ group: { title: "omp", color: "cyan" } });
	const ext = new CapturingSocket();
	const back = new CapturingSocket();
	try {
		bridge.extConnected(ext);
		await drain();
		await deliver(bridge, ext, hello(schedule === "replay-group" ? 77 : -1));
		const target = bridge.listTargets().find(listed => listed.url === claimed(-1).url)?.id;
		if (!target) throw new Error("the relay lists no tab 1");
		// A worker claims tab 1 as the tab worker does (`/cdp?claim=`).
		bridge.cdpConnected({ send() {}, close() {} }, target);
		await drain();
		if (schedule === "replay-group") {
			bridge.extClosed(ext);
			await drain();
			bridge.extConnected(back);
			await drain();
			await deliver(bridge, back, { t: "tabUpdated", tab: claimed(-1) });
			await deliver(bridge, back, { t: "tabUpdated", tab: claimed(88) });
			await deliver(bridge, back, hello(77));
		} else {
			const group = ext.sent.find(frame => frame.t === "rpc" && frame.op === "group");
			if (group?.t !== "rpc") throw new Error("the claim sent no group request");
			await deliver(bridge, ext, { t: "rpcResult", id: group.id, ok: true, result: { grouped: { "1": 501 } } });
			await deliver(bridge, ext, { t: "tabUpdated", tab: claimed(501) });
			// The replacement socket's hello comes before the relay hears the first socket close.
			bridge.extConnected(back);
			await drain();
			await deliver(bridge, back, { t: "detached", tabId: 1, reason: "target_closed" });
			await deliver(bridge, back, { t: "tabUpdated", tab: claimed(88) });
			await deliver(bridge, back, hello(-1));
		}
		const requests = back.sent.filter(frame => frame.t === "rpc" && (frame.op === "group" || frame.op === "ungroup"));
		return requests;
	} finally {
		bridge.extClosed(back);
		bridge.extClosed(ext);
		await drain();
	}
}

const REPLAY_CASES: Array<{ schedule: "replay-group" | "replay-detach"; variant: Variant }> = [
	{ schedule: "replay-group", variant: "source" },
	{ schedule: "replay-group", variant: "asset" },
	{ schedule: "replay-detach", variant: "source" },
	{ schedule: "replay-detach", variant: "asset" },
];

// Table 4B's captured-request check: the worker executes, unchanged, every group and ungroup request the bridge sent on
// the new socket while Chrome has tab 1 in the user's group "research" (B). Causal for Fix-RC-R2 with the bridge rows of
// the same ids. Predicted at H8, both schedules and variants: fails at the first assertion. The bridge sends group([1])
// from replay (bridge.ts:2499 for the update, :2426 for the detach), and the H8 handler moves the tab into a relay
// group. With no request sent, the tab stays.
it.each(REPLAY_CASES)(
	"RC-R2-$schedule / extension: the requests the bridge sends from replay leave the tab in its user group ($variant)",
	async ({ schedule, variant }) => {
		const report = await runProbe(variant, "captured", { requests: await replayRequests(schedule) });
		expect(tabIn(report, 1).groupId).toBe(named(report, "research"));
		expect(calls(report, "tabs.group", 1)).toEqual([]);
		expect(calls(report, "tabs.ungroup", 1)).toEqual([]);
	},
	ROW_TIMEOUT_MS,
);
