/**
 * Fleet threads: an agent unfolds at its task card's row (open, reveal, its tail, ask and
 * actions) and a background job at its own tool card; prose `agent://` / `proc://` references to
 * fleet items become chips that follow the item's state; a main-owned background job that settles leaves one
 * receipt; a draft that starts with an agent's mention addresses that agent.
 */
import { describe, expect, it, vi } from "bun:test";
import {
	computed,
	createRoot,
	isUiNode,
	type JSXNode,
	setNativeRenderingForTest,
	signal,
	type UiNode,
} from "@oh-my-pi/pi-tui";
import type { TspTrayStatus } from "@oh-my-pi/pi-wire";
import type { PipeStreams } from "@oh-my-pi/pi-natives";
import type { AsyncJob, AsyncJobManagerApi, AsyncJobProcess } from "../../src/async/job-manager";
import { InputController } from "../../src/modes/controllers/input-controller";
import { type FleetRow, FleetThreads, type FleetThreadsHost, fleetMentions } from "../../src/modes/fleet-threads";
import type { InteractiveModeContext } from "../../src/modes/types";
import type { ObservableSession } from "../../src/task/session-observer-registry";
import type { AgentProgress, TaskToolDetails } from "../../src/task/task-details";
import type { AgentActivitySnapshot, CoordinationDetails, JobSnapshot } from "../../src/tools/details/wait";
import { draftAddress } from "../../src/ui/composer/address";
import { Composer } from "../../src/ui/composer/composer";
import type { TrayAgentItem, TrayItem, TrayJob } from "../../src/ui/dock/tray";
import { FleetReceipt } from "../../src/ui/fleet/thread";
import type { FleetView, Receipt } from "../../src/ui/fleet/types";
import { bashPresenter } from "../../src/ui/tools/bash";
import "../../src/ui/tools/task";
import "../../src/ui/tools/wait";
import { AsyncResult, type AsyncResultJob } from "../../src/ui/transcript/messages/async-cards";
import { ToolCall } from "../../src/ui/transcript/tool-block";

/** Every node under `value` (accessors read, lists flattened), depth first. */
function nodes(value: JSXNode): UiNode[] {
	if (value === undefined || value === null || typeof value === "boolean" || value === "") return [];
	if (Array.isArray(value)) return value.flatMap(item => nodes(item as JSXNode));
	if (typeof value === "function") return nodes(value());
	if (!isUiNode(value)) return [];
	return [value, ...value.children().flatMap(child => nodes(child))];
}

/** A node's wire props, read by name. */
function propsOf(node: UiNode): Readonly<Record<string, unknown>> {
	return node.props();
}

/** The click acts of the buttons under `value`, in order. */
function clicks(value: JSXNode): string[] {
	return nodes(value).flatMap(node => {
		const actions = propsOf(node).actions;
		const click =
			node.kind === "button" && typeof actions === "object" && actions && "click" in actions
				? actions.click
				: undefined;
		return typeof click === "string" ? [click] : [];
	});
}

function byRole(value: JSXNode, role: string): UiNode[] {
	return nodes(value).filter(node => propsOf(node).role === role);
}

function progress(id: string, extra: Partial<AgentProgress> = {}): AgentProgress {
	return {
		index: 0,
		id,
		agent: "task",
		agentSource: "bundled",
		status: "running",
		task: `${id}'s assignment`,
		recentTools: [],
		recentOutput: [],
		toolCount: 1,
		requests: 1,
		tokens: 100,
		cost: 0,
		durationMs: 1000,
		...extra,
	} as AgentProgress;
}

function taskCall(id: string, agents: readonly string[]): ToolCall {
	const call = new ToolCall({ id, name: "task", args: { tasks: [] } });
	const details: TaskToolDetails = {
		projectAgentsDir: null,
		results: [],
		totalDurationMs: 0,
		progress: agents.map(agent => progress(agent)),
	};
	call.updateResult({ content: [{ type: "text", text: "" }], details }, true);
	return call;
}

function agentItem(ref: string, status: TrayAgentItem["status"], extra: Partial<TrayAgentItem> = {}): TrayItem {
	return {
		item: "agent",
		key: `agent:${ref}`,
		ref,
		name: ref,
		status,
		why: "",
		...extra,
	} as TrayAgentItem;
}

function job(id: string, status: AsyncJob["status"], extra: Partial<AsyncJob> = {}): AsyncJob {
	return { id, type: "bash", status, startTime: 1_000, label: id, ownerId: "Main", ...extra } as AsyncJob;
}

/** A job manager whose jobs the test sets; `change()` tells the listeners. */
function jobManager(initial: AsyncJob[] = []) {
	let jobs = initial;
	const listeners = new Set<() => void>();
	const manager = {
		getAllJobs: () => jobs,
		getJob: (id: string) => jobs.find(candidate => candidate.id === id),
		onJobsChanged: (listener: () => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	} as unknown as AsyncJobManagerApi;
	return {
		manager,
		set(next: AsyncJob[]) {
			jobs = next;
			for (const listener of listeners) listener();
		},
	};
}

function fleet(overrides: Partial<FleetThreadsHost<ToolCall>> & { sessions?: Map<string, ObservableSession> } = {}) {
	const items = signal<readonly TrayItem[]>([]);
	const fleetJobs = signal<readonly TrayJob[]>([]);
	const rows: FleetRow[] = [];
	const acts: [string, string][] = [];
	const sessions = overrides.sessions ?? new Map<string, ObservableSession>();
	const observerListeners = new Set<() => void>();
	const threads = new FleetThreads({
		items,
		fleetJobs,
		observers: {
			getSession: id => sessions.get(id),
			onChange: listener => {
				observerListeners.add(listener);
				return () => observerListeners.delete(listener);
			},
		},
		jobs: () => undefined,
		transcript: () => [],
		toolCall: call => call,
		receipts: () => true,
		record: row => rows.push(row),
		openableMentions: refs => new Set(refs),
		act: (act, ref) => acts.push([act, ref]),
		isTangent: () => false,
		runsElsewhere: () => false,
		now: () => 10_000,
		...overrides,
	});
	const observed = () => {
		for (const listener of observerListeners) listener();
	};
	return { threads, items, fleetJobs, rows, acts, observed };
}

describe("unfolded agents", () => {
	it("open an agent at its task card's row with its tail, output and actions, and fold it back", () => {
		const card = taskCall("call-1", ["UxPhone", "UxDialogs"]);
		const sessions = new Map<string, ObservableSession>([
			[
				"UxPhone",
				{
					id: "UxPhone",
					kind: "subagent",
					label: "UxPhone",
					status: "active",
					lastUpdate: 0,
					progress: progress("UxPhone", {
						currentTool: "bash",
						currentToolArgs: '{"command":"git push origin proto-phone"}',
						currentToolStartMs: 9_000,
						recentTools: [{ tool: "edit", args: '{"path":"phone.rs"}', endMs: 8_000 }],
						recentOutput: ["pushed the branch"],
					}),
				},
			],
		]);
		const { threads, items } = fleet({ sessions, transcript: () => [card] });
		items.set([agentItem("UxPhone", "running")]);
		card.setRenderContext({ fleet: threads satisfies FleetView });
		createRoot(dispose => {
			const rowOf = (id: string) =>
				nodes(card.view()?.body).find(node => node.kind === "agent" && propsOf(node).name === id)!;
			expect(propsOf(rowOf("UxPhone")).open).toBeUndefined();

			expect(threads.open("UxPhone")).toBe(true);
			const row = rowOf("UxPhone");
			expect(propsOf(row)).toMatchObject({ open: true, reveal: 1, collapsed: false });
			const evs = byRole(row, "omp.agent.ev");
			expect(evs.map(ev => propsOf(ev).state)).toEqual(["ok", "run"]);
			expect(byRole(row, "omp.agent.out").length).toBe(1);
			const acts = byRole(row, "omp.agent.acts")[0]!;
			expect(clicks(acts)).toEqual([
				"tray.open=UxPhone",
				"tray.stop=UxPhone",
				"tray.kill=UxPhone",
				"agent.fold=UxPhone",
			]);
			// Only the unfolded agent: its sibling stays a plain row.
			expect(propsOf(rowOf("UxDialogs")).open).toBeUndefined();

			// Asked again, the row reveals again.
			threads.open("UxPhone");
			expect(propsOf(rowOf("UxPhone")).reveal).toBe(2);

			threads.fold("UxPhone");
			expect(propsOf(rowOf("UxPhone")).open).toBeUndefined();
			expect(byRole(rowOf("UxPhone"), "omp.agent.acts")).toEqual([]);
			dispose();
		});
	});

	it("offer no Stop turn for an agent that runs elsewhere", () => {
		const card = taskCall("call-1", ["Remote", "Local"]);
		const { threads, items } = fleet({ transcript: () => [card], runsElsewhere: id => id === "Remote" });
		items.set([agentItem("Remote", "running"), agentItem("Local", "running")]);
		card.setRenderContext({ fleet: threads satisfies FleetView });
		createRoot(dispose => {
			threads.open("Remote");
			threads.open("Local");
			const offered = (id: string) => {
				const row = nodes(card.view()?.body).find(node => node.kind === "agent" && propsOf(node).name === id)!;
				return clicks(byRole(row, "omp.agent.acts")[0]!);
			};
			expect(offered("Remote")).toEqual(["tray.open=Remote", "tray.kill=Remote", "agent.fold=Remote"]);
			expect(offered("Local")).toEqual([
				"tray.open=Local",
				"tray.stop=Local",
				"tray.kill=Local",
				"agent.fold=Local",
			]);
			dispose();
		});
	});

	it("find nothing to unfold when no card here spawned the agent", () => {
		const { threads } = fleet({ transcript: () => [taskCall("call-1", ["UxDialogs"])] });
		expect(threads.open("UxCharts")).toBe(false);
	});

	it("unfold a job at its tool card with Cancel while it runs and Re-run once it failed", () => {
		const card = new ToolCall({ id: "call-2", name: "bash", args: { command: "cargo build --release" } });
		card.updateResult({ content: [{ type: "text", text: "" }], details: { async: { jobId: "bg_7" } } }, false);
		const jobs = jobManager([job("bg_7", "running")]);
		const { threads } = fleet({ transcript: () => [card], jobs: () => jobs.manager });
		expect(threads.open("bg_7")).toBe(true);
		expect(card.thread()).toMatchObject({ reveal: 1 });
		expect(card.thread()?.buttons.map(button => button.act)).toEqual(["tray.stop=bg_7", "agent.fold=bg_7"]);
		expect(card.state().expanded).toBe(true);

		jobs.set([job("bg_7", "failed")]);
		expect(card.thread()?.buttons.map(button => button.act)).toEqual(["tray.retry=bg_7", "agent.fold=bg_7"]);

		threads.fold("bg_7");
		expect(card.thread()).toBeUndefined();
	});

	it("unfold a background subagent's job as the agent", () => {
		const card = taskCall("call-3", ["UxMenus"]);
		const jobs = jobManager([job("task-9", "running", { type: "task", agentId: "UxMenus" })]);
		const { threads } = fleet({ transcript: () => [card], jobs: () => jobs.manager });
		expect(threads.open("task-9")).toBe(true);
		expect(threads.thread("UxMenus")).toBeDefined();
	});
});

describe("wait cards", () => {
	function snapshot(
		id: string,
		type: JobSnapshot["type"],
		status: JobSnapshot["status"],
		extra: Partial<JobSnapshot> = {},
	): JobSnapshot {
		return { id, type, status, label: id, durationMs: 5_000, ...extra };
	}

	function waitCall(jobs: JobSnapshot[], agents: AgentActivitySnapshot[]): ToolCall {
		const call = new ToolCall({ id: "wait-1", name: "wait", args: {} });
		const details: CoordinationDetails = { op: "wait", jobs, agents };
		call.updateResult({ content: [{ type: "text", text: "" }], details }, false);
		return call;
	}

	/** The click act of `node`. */
	function act(node: UiNode): string | undefined {
		const actions = propsOf(node).actions;
		if (typeof actions !== "object" || actions === null || !("click" in actions)) return undefined;
		return typeof actions.click === "string" ? actions.click : undefined;
	}

	/** The job a tile node draws (its terminal look's `tile`). */
	function tileId(node: UiNode): string | undefined {
		const term = propsOf(node).term;
		if (typeof term !== "object" || term === null || !("tile" in term)) return undefined;
		const tile = term.tile;
		return typeof tile === "object" && tile !== null && "id" in tile && typeof tile.id === "string"
			? tile.id
			: undefined;
	}

	/** Click `node` as Tern does: its action event goes to the node's own handler. */
	function click(node: UiNode): void {
		const name = act(node)!;
		node.handlers.onAction?.(name, { type: "action", key: "", act: name, mods: [] });
	}

	it("puts a single job's name in the header and its live output directly in the disclosure", () => {
		const jobs = jobManager([job("bg_1", "running", { progressText: "Compiling 3/9" })]);
		const { threads } = fleet({ jobs: () => jobs.manager });
		const card = waitCall([snapshot("bg_1", "bash", "running", { label: "Build Tern", step: "cargo build" })], []);
		card.setRenderContext({ fleet: threads satisfies FleetView });
		createRoot(dispose => {
			const view = card.view();
			expect(view?.label).toBe("Build Tern");
			expect(view?.preview).toBe("none");
			expect(byRole(view?.body, "omp.wait.output").map(node => propsOf(node).text)).toEqual(["Compiling 3/9"]);
			expect(byRole(view?.body, "omp.job.tile")).toEqual([]);
			expect(byRole(view?.body, "omp.wait.command")).toEqual([]);
			jobs.set([job("bg_1", "running", { progressText: "Compiling 9/9" })]);
			expect(byRole(card.view()?.body, "omp.wait.output").map(node => propsOf(node).text)).toEqual([
				"Compiling 9/9",
			]);
			card.setRun({
				waits: 2,
				earlierMs: 1_000,
				reports: [
					{
						id: "worker",
						type: "service",
						pattern: "ready",
						lines: ["worker ready"],
						omitted: 0,
						running: true,
						stopped: false,
					},
				],
			});
			const merged = card.view();
			expect(merged?.preview).toBe("none");
			expect(byRole(merged?.body, "omp.wait.output").map(node => propsOf(node).text)).toEqual([
				"worker ready",
				"Compiling 9/9",
			]);
			dispose();
		});
	});

	/** A bash job's process redirecting into `/tmp/ship.log`, which holds `run.log`; `run.wrote` is its own last write. */
	function shipProcess(run: { log: string; open: boolean; wrote?: number }): AsyncJobProcess {
		const streams = {
			list: () => [
				{
					id: 1,
					kind: "file",
					producer: "ship.py >/tmp/ship.log",
					consumer: "/tmp/ship.log",
					total: run.log.length,
					open: run.open,
					modified: 9_000,
				},
			],
			read: () => ({ start: 0, end: run.log.length, data: Buffer.from(run.log), open: run.open }),
		} as unknown as PipeStreams;
		return {
			command: "ship.py >/tmp/ship.log",
			cwd: "/work",
			pids: () => [],
			streams,
			outputModified: () => run.wrote,
		};
	}

	it("keeps a bash card mounted across other jobs' updates but switches back when its log goes away", () => {
		const ship = job("ship-prod", "completed", {
			process: shipProcess({ log: "rollout verified\n", open: false }),
			endTime: 6_000,
		});
		const jobs = jobManager([ship]);
		const { threads } = fleet({ jobs: () => jobs.manager });
		const card = new ToolCall({
			id: "ship",
			name: "bash",
			presenter: bashPresenter,
			args: { command: ship.process!.command },
			shellVisualization: false,
		});
		try {
			card.setRenderContext({ fleet: threads });
			card.updateResult(
				{ content: [{ type: "text", text: "done" }], details: { async: { jobId: ship.id, state: "completed" } } },
				false,
			);
			const output = () => byRole(card.view()?.body, "omp.tool.bash.output")[0]!;
			const log = output();
			expect(propsOf(log).text).toBe("rollout verified");
			jobs.set([ship, job("build", "running")]);
			expect(output()).toBe(log);
			jobs.set([]);
			expect(propsOf(output()).text).toBe("done");
		} finally {
			card.dispose();
			threads.dispose();
		}
	});

	/** What a single-job wait card's console shows: the source it names and its output. */
	function consoleOf(card: ToolCall) {
		const body = card.view()?.body;
		return {
			source: byRole(body, "omp.wait.source").map(node => (propsOf(node).spans as readonly { t: string }[])[0]?.t),
			output: byRole(body, "omp.wait.output").map(node => propsOf(node).text),
		};
	}

	it("shows the log a running job redirects into, read again on a poll, until its own output flows", () => {
		vi.useFakeTimers();
		const run: { log: string; open: boolean; wrote?: number } = { log: "tofu: plan 1 to add\n", open: true };
		const process = shipProcess(run);
		const jobs = jobManager([job("ship-prod", "running", { progressText: "", process })]);
		const { threads } = fleet({ jobs: () => jobs.manager });
		const card = waitCall([snapshot("ship-prod", "bash", "running", { step: "ship.py" })], []);
		card.setRenderContext({ fleet: threads satisfies FleetView });
		try {
			createRoot(dispose => {
				expect(consoleOf(card)).toEqual({ source: ["/tmp/ship.log"], output: ["tofu: plan 1 to add"] });
				// Writes to the file raise no job event: the poll reads them.
				run.log += "tofu: rollout verified\n";
				vi.advanceTimersByTime(500);
				expect(consoleOf(card).output).toEqual(["tofu: plan 1 to add\ntofu: rollout verified"]);
				run.wrote = 9_900;
				jobs.set([job("ship-prod", "running", { progressText: "retrying push", process })]);
				expect(consoleOf(card)).toEqual({ source: [], output: ["retrying push"] });
				dispose();
			});
		} finally {
			threads.dispose();
			vi.useRealTimers();
		}
	});

	it("shows a settled job's log over its no-output notice, but its result when it wrote output itself", () => {
		const settled = (resultText: string, wrote?: number) =>
			job("ship-prod", "completed", {
				resultText,
				endTime: 6_000,
				process: shipProcess({ log: "tofu: rollout verified\n", open: false, wrote }),
			});
		const jobs = jobManager([settled("(no output, exit code 0)")]);
		const { threads } = fleet({ jobs: () => jobs.manager });
		const card = waitCall([snapshot("ship-prod", "bash", "completed")], []);
		card.setRenderContext({ fleet: threads satisfies FleetView });
		createRoot(dispose => {
			expect(consoleOf(card)).toEqual({ source: ["/tmp/ship.log"], output: ["tofu: rollout verified"] });
			jobs.set([settled("deployed", 5_000)]);
			expect(consoleOf(card)).toEqual({ source: [], output: ["deployed"] });
			dispose();
		});
	});

	it("keeps a lone subagent's tile, which opens its chat, instead of a single-job disclosure", () => {
		const card = waitCall([snapshot("GeminiRootCause", "task", "running", { agentUrlId: "Gemini" })], []);
		const view = card.view();
		expect(view?.preview).not.toBe("none");
		expect(byRole(view?.body, "omp.job.tile").map(act)).toEqual(["fleet.open=Gemini"]);
		expect(byRole(view?.body, "omp.wait.output")).toEqual([]);
	});

	it("show a command job's output under its tile, live while it runs; a task's tile and an agent row open its chat", () => {
		const jobs = jobManager([job("bg_2", "running", { progressText: "compiling 3/9" })]);
		const { threads } = fleet({ jobs: () => jobs.manager });
		const card = waitCall(
			[
				snapshot("bg_1", "bash", "completed", {
					label: "cargo nextest run ...",
					step: "just tern-shots",
					resultText: "test result: ok",
					exitCode: 0,
				}),
				snapshot("bg_2", "bash", "running", { label: "cargo build" }),
				snapshot("Charts-2", "task", "running", { agentUrlId: "Charts" }),
			],
			[{ id: "Scout", ageMs: 1_000, live: true }],
		);
		card.setRenderContext({ fleet: threads satisfies FleetView });
		createRoot(dispose => {
			const body = () => card.view()?.body;
			const tile = (id: string) => byRole(body(), "omp.job.tile").find(node => tileId(node) === id)!;
			const output = () => byRole(body(), "omp.wait.output").map(node => propsOf(node).text);
			const command = () => byRole(body(), "omp.wait.command").map(node => propsOf(node).text);

			// A subagent's tile and an agent row go on to the transcript, which opens the agent's chat.
			expect(act(tile("Charts-2"))).toBe("fleet.open=Charts");
			expect(tile("Charts-2").handlers.onAction).toBeUndefined();
			expect(byRole(body(), "omp.wait.agent").map(act)).toEqual(["fleet.open=Scout"]);

			// A settled job the manager no longer holds shows what the wait saw.
			expect(output()).toEqual([]);
			click(tile("bg_1"));
			expect(output()).toEqual(["test result: ok"]);
			expect(command()).toEqual(["just tern-shots"]);
			expect(propsOf(tile("bg_1")).mark).toBe("pick");

			// Another tile moves the console; a running job's output follows the manager.
			click(tile("bg_2"));
			expect(output()).toEqual(["compiling 3/9"]);
			expect(command()).toEqual([]);
			expect(propsOf(tile("bg_1")).mark).toBeUndefined();
			jobs.set([job("bg_2", "running", { progressText: "compiling 3/9\ncompiling 9/9" })]);
			expect(output()).toEqual(["compiling 3/9\ncompiling 9/9"]);

			// Its tile again closes it.
			click(tile("bg_2"));
			expect(output()).toEqual([]);
			dispose();
		});
	});
});

describe("mention chips", () => {
	const known = new Map([
		["UxDialogs", { kind: "agent" as const, status: "running" as const }],
		["bg_4", { kind: "job" as const, status: "failed" as const }],
		["Main", { kind: "agent" as const, status: "running" as const }],
	]);
	const settings = (status: TspTrayStatus) => ({
		text: "UxSettings finished the page",
		marks: [{ t: "UxSettings", from: 0, to: 10, href: "agent://UxSettings", status }],
	});

	it("chip agent:// and proc:// references to known items as their ids, leaving bare names and unknown ids as written", () => {
		const text =
			"UxDialogs: agent://UxDialogs is editing; proc://bg_4 failed. Main, agent://Gone and agent://all wait.";
		expect(fleetMentions(text, known)).toEqual({
			text: "UxDialogs: UxDialogs is editing; bg_4 failed. Main, agent://Gone and agent://all wait.",
			marks: [
				{ t: "UxDialogs", from: 11, to: 20, href: "agent://UxDialogs", status: "running" },
				{ t: "bg_4", from: 33, to: 37, href: "job://bg_4", status: "failed" },
			],
		});
		expect(fleetMentions("UxDialogs is editing; bg_4 failed. Main waits.", known)).toBeUndefined();
	});

	it("chip a code span holding just a reference, leaving other code, links, longer URLs and resource paths as written", () => {
		const agents = new Map([
			["run", { kind: "agent" as const, status: "done" as const }],
			["run.lint", { kind: "agent" as const, status: "running" as const }],
		]);
		const kept =
			"`agent://run --help`, agent://run/output, x.dev/agent://run, [run](agent://run) and\n```sh\n`agent://run`\n```\n";
		const shown = fleetMentions(`${kept}\`agent://run.lint\` ends after agent://run.`, agents);
		const text = `${kept}run.lint ends after run.`;
		expect(shown).toEqual({
			text,
			marks: [
				{ t: "run.lint", from: kept.length, to: kept.length + 8, href: "agent://run.lint", status: "running" },
				{ t: "run", from: text.length - 4, to: text.length - 1, href: "agent://run", status: "done" },
			],
		});
	});

	it("shift the text's own marks past shortened references, and leave a reference another mark holds", () => {
		const agents = new Map([["Parent", { kind: "agent" as const, status: "running" as const }]]);
		const own = [{ t: "#1", from: 20, to: 22, href: "file:///a.png" }];
		expect(fleetMentions("agent://Parent sent #1", agents, own)).toEqual({
			text: "Parent sent #1",
			marks: [
				{ t: "Parent", from: 0, to: 6, href: "agent://Parent", status: "running" },
				{ t: "#1", from: 12, to: 14, href: "file:///a.png" },
			],
		});
		expect(fleetMentions("see agent://Parent", agents, [{ t: "agent://Parent", from: 4, to: 18 }])).toBeUndefined();
	});

	it("follow the item's state, and keep a card that went at how its run ended", () => {
		const sessions = new Map<string, ObservableSession>();
		const { threads, items } = fleet({ sessions });
		items.set([agentItem("UxSettings", "running")]);
		createRoot(dispose => {
			const chips = computed(() => threads.mentions("agent://UxSettings finished the page"));
			expect(chips()).toEqual(settings("running"));
			sessions.set("UxSettings", {
				id: "UxSettings",
				kind: "subagent",
				label: "UxSettings",
				status: "completed",
				lastUpdate: 0,
			});
			// Its result reached the parent: the card goes, the chip reads done.
			items.set([]);
			expect(chips()).toEqual(settings("done"));
			dispose();
		});
	});

	it("re-ask the tray when the shown transcript changes, where a thread unfolds", () => {
		const transcript = signal<readonly ToolCall[]>([]);
		const { threads, items } = fleet({
			transcript,
			openableMentions: (refs, canOpenThread) => new Set([...refs].filter(canOpenThread)),
		});
		items.set([agentItem("UxSettings", "running")]);
		createRoot(dispose => {
			const chips = computed(() => threads.mentions("agent://UxSettings finished the page"));
			expect(chips()).toBeUndefined();
			// The view swapped to a transcript holding its card.
			const card = taskCall("call-1", ["UxSettings"]);
			transcript.set([card]);
			expect(chips()).toEqual(settings("running"));
			card.updateResult({ content: [], details: { results: [], progress: [] } }, false);
			expect(chips()).toBeUndefined();
			const next = taskCall("call-2", ["UxSettings"]);
			transcript.set([next, card]);
			expect(threads.canOpen("UxSettings")).toBe(true);
			transcript.set([card]);
			expect(threads.canOpen("UxSettings")).toBe(false);
			dispose();
		});
	});

	it("mark an item only while the tray can open its mention, re-asked as the job manager changes", () => {
		const jobs = jobManager([job("bench-1", "running")]);
		// The tray opens a job's mention while the job manager holds it (its sheet lists it).
		const { threads, fleetJobs } = fleet({
			jobs: () => jobs.manager,
			openableMentions: refs => new Set([...refs].filter(ref => jobs.manager.getJob(ref))),
		});
		fleetJobs.set([{ ref: "bench-1", status: "running" }]);
		createRoot(dispose => {
			const chips = computed(() => threads.mentions("proc://bench-1 reports a regression"));
			const bench = (status: TspTrayStatus) => ({
				text: "bench-1 reports a regression",
				marks: [{ t: "bench-1", from: 0, to: 7, href: "job://bench-1", status }],
			});
			expect(chips()).toEqual(bench("running"));
			jobs.set([job("bench-1", "completed", { endTime: 2_000 })]);
			fleetJobs.set([{ ref: "bench-1", status: "done" }]);
			expect(chips()).toEqual(bench("done"));
			// Retention evicted it: its jobs sheet would say "no such job".
			jobs.set([]);
			expect(chips()).toBeUndefined();
			dispose();
		});
	});
});

describe("receipts", () => {
	it("record one receipt when a main-owned background agent settles, none for plain jobs or others", () => {
		const jobs = jobManager([
			job("bg_2", "running"),
			job("bg_9", "running", { ownerId: "Worker" }),
			job("task-1", "running", { type: "task", agentId: "UxSettings" }),
		]);
		const sessions = new Map<string, ObservableSession>([
			[
				"UxSettings",
				{
					id: "UxSettings",
					kind: "subagent",
					label: "UxSettings",
					status: "completed",
					lastUpdate: 0,
					progress: progress("UxSettings", {
						status: "completed",
						cost: 0.58,
						recentTools: [
							{ tool: "edit", args: "a.rs", added: 100, removed: 20, endMs: 1 },
							{ tool: "edit", args: "b.rs", added: 84, removed: 21, endMs: 2 },
						],
						recentOutput: ["Added the Files & Editor settings page"],
					}),
				},
			],
		]);
		const { rows, items } = fleet({ sessions, jobs: () => jobs.manager });
		items.set([agentItem("UxSettings", "running")]);
		jobs.set([
			job("bg_2", "failed", { endTime: 61_000, errorText: "bench: regression\n" }),
			job("bg_9", "completed", { ownerId: "Worker", endTime: 2_000 }),
			job("task-1", "completed", { type: "task", agentId: "UxSettings", endTime: 721_000 }),
		]);
		expect(rows.map(row => row.details)).toEqual([
			{
				ref: "UxSettings",
				kind: "agent",
				name: "UxSettings",
				status: "done",
				added: 184,
				removed: 41,
				durationMs: 720_000,
				cost: 0.58,
				summary: "Added the Files & Editor settings page",
			},
		]);
		// Settled already: a later change records nothing more.
		jobs.set([...jobs.manager.getAllJobs()]);
		expect(rows.length).toBe(1);
	});

	it("say what the report leads with, as plain text, and count only the run's own edits", () => {
		const report = (body: string) =>
			`<task-result id="UxMenus" agent="task" status="completed" duration="1m">\n<output>\n${body}\n</output>\n</task-result>`;
		const tools = [{ tool: "edit", args: "a.rs", added: 10, removed: 2, endMs: 1 }];
		const session = (recentTools: AgentProgress["recentTools"]): ObservableSession => ({
			id: "UxMenus",
			kind: "subagent",
			label: "UxMenus",
			status: "completed",
			lastUpdate: 0,
			progress: progress("UxMenus", { status: "completed", recentTools, recentOutput: ["Nothing is committed."] }),
		});
		const sessions = new Map([["UxMenus", session(tools)]]);
		const run = (id: string, status: AsyncJob["status"], extra: Partial<AsyncJob> = {}) =>
			job(id, status, { type: "task", agentId: "UxMenus", ...extra });
		const jobs = jobManager([run("task-1", "running")]);
		const { rows } = fleet({ sessions, jobs: () => jobs.manager });
		jobs.set([
			run("task-1", "completed", {
				resultText: report(
					"## Summary\n\n- **Gave** git menus visible row actions (`menus.rs`).\n- Rendered goldens.",
				),
			}),
		]);
		sessions.set("UxMenus", session([...tools, { tool: "edit", args: "b.rs", added: 3, removed: 1, endMs: 2 }]));
		jobs.set([run("task-2", "running")]);
		jobs.set([run("task-2", "completed", { resultText: report("Done: the menus golden is green.") })]);
		const receipts = rows.map(row => row.details as Receipt);
		expect(receipts.map(({ summary, added, removed }) => ({ summary, added, removed }))).toEqual([
			{ summary: "Gave git menus visible row actions (menus.rs).", added: 10, removed: 2 },
			{ summary: "Done: the menus golden is green.", added: 3, removed: 1 },
		]);
	});

	it("record none where the tray is not drawn", () => {
		const jobs = jobManager([job("task-1", "running", { type: "task", agentId: "UxSettings" })]);
		const { rows } = fleet({ jobs: () => jobs.manager, receipts: () => false });
		jobs.set([job("task-1", "completed", { type: "task", agentId: "UxSettings", endTime: 2_000 })]);
		expect(rows).toEqual([]);
	});

	it("offer Show (the agent's chat), and Retry for a failure", () => {
		const details: Receipt = {
			ref: "UxCharts",
			kind: "agent",
			name: "UxCharts",
			status: "failed",
			summary: "error[E0425] cpu.rs:652",
		};
		createRoot(dispose => {
			const receipt = FleetReceipt({ details });
			expect(propsOf(nodes(receipt)[0]!)).toMatchObject({
				role: "omp.fleet.receipt",
				ref: "UxCharts",
				status: "failed",
			});
			expect(clicks(receipt)).toEqual(["tray.open=UxCharts", "tray.retry=UxCharts"]);
			dispose();
		});
	});

	it("draw a delivery's jobs natively, leaving its task jobs to their agents' receipts", () => {
		const delivery = (...jobs: AsyncResultJob[]) => ({ customType: "async-result", content: "", details: { jobs } });
		const task: AsyncResultJob = { jobId: "UxCharts", type: "task", status: "completed" };
		const bash: AsyncResultJob = {
			jobId: "bg_4",
			type: "bash",
			status: "failed",
			intent: "Clippy: lint",
			exitCode: 101,
		};
		setNativeRenderingForTest(true);
		try {
			createRoot(dispose => {
				const mixed = AsyncResult({ message: delivery(task, bash), expanded: false, visible: true });
				expect(byRole(mixed, "omp.fleet.receipt").map(node => propsOf(node).ref)).toEqual(["bg_4"]);
				expect(byRole(mixed, "omp.fleet.receipt.line").map(node => propsOf(node).text)).toEqual(["Clippy"]);
				// Show unfolds the job's tool card; a failed job is re-run.
				expect(clicks(mixed)).toEqual(["tray.thread=bg_4", "tray.retry=bg_4"]);
				const tasks = AsyncResult({ message: delivery(task), expanded: false, visible: true });
				expect(byRole(tasks, "omp.activity").map(node => propsOf(node).hidden)).toEqual([true]);
				dispose();
			});
		} finally {
			setNativeRenderingForTest(false);
		}
	});
});

describe("composer address", () => {
	it("reads only a leading local agent mention as the address", () => {
		expect(draftAddress("agent://UxDialogs tighten the radius")).toEqual({ ids: ["UxDialogs"], bodyFrom: 18 });
		expect(draftAddress("  agent://UxDialogs")).toEqual({ ids: ["UxDialogs"], bodyFrom: 19 });
		expect(draftAddress("agent://A + agent://B agent://C is the point")).toEqual({
			ids: ["A", "B"],
			bodyFrom: 22,
		});
		expect(draftAddress("ask agent://UxDialogs")).toBeUndefined();
		expect(draftAddress("agent://4242/Worker hi")).toBeUndefined();
		expect(draftAddress("agent://all hi")).toBeUndefined();
	});

	it("show the addressee's state and drop the address, keeping the message", () => {
		const composer = new Composer();
		composer.setAddressee(id =>
			id === "UxDialogs" ? { status: "running", doing: "running · Edit dialog.css" } : undefined,
		);
		composer.setText("agent://UxDialogs tighten the radius");
		expect(composer.address()).toMatchObject({ ids: ["UxDialogs"], status: "running" });
		const part = byRole(composer.node, "omp.composer.to")[0]!;
		expect(propsOf(part)).toMatchObject({ ref: "UxDialogs", status: "running" });
		composer.setText("agent://Nobody hi");
		expect(composer.address()).toBeUndefined();
		composer.setText("agent://UxDialogs tighten the radius");
		expect(composer.clearAddress()).toBe(true);
		expect(composer.text()).toBe("tighten the radius");
		expect(composer.clearAddress()).toBe(false);
	});

	it.each(["typed address", "address chip", "selected group"])(
		"sends a %s to the agent without touching the viewed session",
		async kind => {
			const prompt = vi.fn(async () => true);
			const sendToAgent = vi.fn<InteractiveModeContext["sendToAgent"]>(async () => {});
			const recipients = kind === "selected group" ? ["UxDialogs", "UxMenus"] : ["UxDialogs"];
			const ctx = {
				composer: new Composer(),
				session: { isStreaming: false, isCompacting: false, prompt, extensionRunner: undefined },
				viewSession: { isStreaming: false, prompt },
				approvalOwnsComposer: false,
				isAddressable: (id: string) => recipients.includes(id),
				sendToAgent,
				showError: vi.fn(),
				sessionManager: { putBlob: vi.fn(), getSessionId: () => "s" },
				locallySubmittedUserSignatures: new Set<string>(),
			} as unknown as InteractiveModeContext;
			const controller = new InputController(ctx);
			controller.setupEditorSubmitHandler();

			if (kind === "typed address") ctx.composer.setText("agent://UxDialogs tighten the radius");
			else {
				ctx.composer.addressTo(recipients);
				ctx.composer.insertText("tighten the radius");
			}
			ctx.composer.submit();
			await controller.waitForSubmissionDispatches();
			expect(sendToAgent.mock.calls).toEqual(
				recipients.map(id => [id, "tighten the radius", undefined, ["tighten the radius"]]),
			);
			expect(prompt).not.toHaveBeenCalled();

			// A bare address sends nothing and stays for the message.
			ctx.composer.addressTo(recipients);
			ctx.composer.submit();
			await controller.waitForSubmissionDispatches();
			expect(sendToAgent).toHaveBeenCalledTimes(recipients.length);
			expect(ctx.composer.expandedText()).toBe(`${recipients.map(id => `agent://${id}`).join(" + ")} `);
		},
	);
});

describe("card index", () => {
	/** Reads of the cards' result details: a resumed session's older results are read back from its store. */
	let reads = 0;
	/** A result whose details count their reads, as a cold message's do. A class instance: shown as it is. */
	class StoredResult {
		readonly content = [{ type: "text" as const, text: "" }];
		readonly #details: unknown;
		constructor(details: unknown) {
			this.#details = details;
		}
		get details(): unknown {
			reads++;
			return this.#details;
		}
	}
	type Result = Parameters<ToolCall["updateResult"]>[0];

	function settle(call: ToolCall, details: unknown): ToolCall {
		call.updateResult(new StoredResult(details) as unknown as Result, false);
		return call;
	}
	/** A backgrounded `bash` call's card: its result names job `jobId`. */
	function jobCard(id: string, jobId: string): ToolCall {
		return settle(new ToolCall({ id, name: "bash", args: { command: "cargo test" } }), { async: { jobId } });
	}
	function storedTaskCard(id: string, agents: readonly string[]): ToolCall {
		const details: TaskToolDetails = {
			projectAgentsDir: null,
			results: [],
			totalDurationMs: 0,
			progress: agents.map(agent => progress(agent)),
		};
		return settle(new ToolCall({ id, name: "task", args: { tasks: [] } }), details);
	}

	/** A shown block: a tool card, or a message or reply view with none. */
	interface Block {
		readonly card?: ToolCall;
	}
	const message = (): Block => ({});

	/** Fleet threads over `initial` blocks, with jobs `jobIds` running; counts reads from here on. */
	function shown(
		initial: readonly Block[],
		jobIds: readonly string[],
		sessions = new Map<string, ObservableSession>(),
	) {
		const blocks = signal<readonly Block[]>(initial);
		const items = signal<readonly TrayItem[]>([]);
		const jobs = jobManager(jobIds.map(id => job(id, "running")));
		const threads = new FleetThreads<Block>({
			items,
			fleetJobs: signal<readonly TrayJob[]>([]),
			observers: { getSession: id => sessions.get(id), onChange: () => () => {} },
			jobs: () => jobs.manager,
			transcript: blocks,
			toolCall: block => block.card,
			receipts: () => true,
			record: () => {},
			openableMentions: (refs, canOpenThread) => new Set([...refs].filter(canOpenThread)),
			act: () => {},
			isTangent: () => false,
			runsElsewhere: () => false,
			now: () => 10_000,
		});
		reads = 0;
		return { threads, blocks, items };
	}
	const cards = (ids: readonly number[]) => ids.map(n => ({ card: jobCard(`call-${n}`, `bg_${n}`) }));
	const openable = (threads: FleetThreads<Block>, ids: readonly number[]) =>
		ids.filter(n => threads.canOpen(`bg_${n}`));

	it("read no kept card's result again when the last block goes, or when a block goes and one comes", () => {
		const six = cards([0, 1, 2, 3, 4, 5]);
		const [seventh] = cards([6]);
		const reply = message();
		const { threads, blocks } = shown([...six, reply], ["bg_0", "bg_1", "bg_2", "bg_3", "bg_4", "bg_5", "bg_6"]);

		// The reply view moves below a new message: it goes from the end, and comes back after the message.
		blocks.set(six);
		expect(reads).toBe(0);
		blocks.set([...six, message(), reply]);
		expect(reads).toBe(0);

		// The last card goes: only its job loses its card.
		blocks.set(six.slice(0, 5));
		expect(reads).toBe(0);
		expect(openable(threads, [0, 1, 2, 3, 4, 5])).toEqual([0, 1, 2, 3, 4]);

		// A card goes and another comes in one change: only the new one is read.
		blocks.set([...six.slice(0, 4), message(), seventh!]);
		expect(reads).toBe(1);
		expect(openable(threads, [0, 1, 2, 3, 4, 5, 6])).toEqual([0, 1, 2, 3, 6]);
	});

	it("read only the cards after a block that goes from the middle, and follow their results there", () => {
		const six = cards([0, 1, 2, 3, 4, 5]);
		const { threads, blocks } = shown(six, ["bg_0", "bg_1", "bg_2", "bg_3", "bg_4", "bg_5", "bg_9"]);
		const rest = [...six.slice(0, 2), ...six.slice(3)];
		blocks.set(rest);
		expect(reads).toBe(3);
		expect(openable(threads, [0, 1, 2, 3, 4, 5])).toEqual([0, 1, 3, 4, 5]);

		// A moved card's new result moves its job; once the card goes, the job has no card left.
		settle(six[3]!.card!, { async: { jobId: "bg_9" } });
		expect(openable(threads, [3, 9])).toEqual([9]);
		blocks.set(rest.filter(block => block !== six[3]));
		expect(openable(threads, [3, 9])).toEqual([]);
	});

	it("unfold an agent at the task card that comes after a removed first card with its call id", () => {
		const sessions = new Map<string, ObservableSession>([
			[
				"UxPhone",
				{
					id: "UxPhone",
					kind: "subagent",
					label: "UxPhone",
					status: "active",
					lastUpdate: 0,
					parentToolCallId: "call-1",
				},
			],
		]);
		const first = storedTaskCard("call-1", ["UxPhone"]);
		const reply = message();
		const { threads, blocks, items } = shown([{ card: first }, reply], [], sessions);
		items.set([agentItem("UxPhone", "running")]);
		const chips = () => threads.mentions("agent://UxPhone is done")?.marks.length ?? 0;
		expect(chips()).toBe(1);

		// The card goes: nothing unfolds the agent, so its mention is no chip.
		blocks.set([reply]);
		expect(threads.canOpen("UxPhone")).toBe(false);
		expect(chips()).toBe(0);

		// The call's card comes again, drawn anew: the agent unfolds at the new card.
		const again = storedTaskCard("call-1", ["UxPhone"]);
		const firstToggle = vi.spyOn(first, "toggle");
		const againToggle = vi.spyOn(again, "toggle");
		blocks.set([reply, { card: again }]);
		expect(chips()).toBe(1);
		expect(threads.open("UxPhone")).toBe(true);
		expect(againToggle).toHaveBeenCalled();
		expect(firstToggle).not.toHaveBeenCalled();
	});

	const subagent = (id: string, parentToolCallId: string): [string, ObservableSession] => [
		id,
		{ id, kind: "subagent", label: id, status: "active", lastUpdate: 0, parentToolCallId },
	];

	it("unfold an agent at a kept task card by the id it was renamed to, and the old id at the card that has it now", () => {
		const sessions = new Map([subagent("Renamed", "call-2"), subagent("Later", "call-1")]);
		// A streamed card is drawn under its streamed id, then renamed in place to the final one.
		const streamed = storedTaskCard("call-1", []);
		const first = { card: streamed };
		const reply = message();
		const { threads, blocks } = shown([first, reply], [], sessions);
		streamed.rename("call-2");

		// The reply view moves below a new message: the renamed card is indexed again under its new id.
		blocks.set([first]);
		blocks.set([first, message(), reply]);
		const streamedToggle = vi.spyOn(streamed, "toggle");
		expect(threads.open("Renamed")).toBe(true);
		expect(streamedToggle).toHaveBeenCalled();

		// A view switch drops the renamed card; another card has the old id now.
		const later = storedTaskCard("call-1", []);
		const laterToggle = vi.spyOn(later, "toggle");
		streamedToggle.mockClear();
		blocks.set([reply, { card: later }]);
		expect(threads.open("Later")).toBe(true);
		expect(laterToggle).toHaveBeenCalled();
		expect(streamedToggle).not.toHaveBeenCalled();
	});

	it("index an extension's task result whose progress is no list by its results, and the cards after it", () => {
		const sessions = new Map([subagent("Child", "call-1")]);
		const odd = settle(new ToolCall({ id: "call-1", name: "task", args: {} }), {
			results: [{ id: "Listed" }],
			progress: 3,
		});
		const after = cards([1]);
		const { threads, blocks } = shown([{ card: odd }, ...after], ["bg_1"], sessions);
		expect(threads.canOpen("Listed")).toBe(true);
		expect(threads.canOpen("Child")).toBe(true);
		expect(openable(threads, [1])).toEqual([1]);

		// Once the card goes, neither route leads to it.
		blocks.set(after);
		expect(threads.canOpen("Listed")).toBe(false);
		expect(threads.canOpen("Child")).toBe(false);
	});

	it("index every card again when no block is kept, and stop following results once disposed", () => {
		const six = cards([0, 1, 2, 3, 4, 5]);
		const { threads, blocks } = shown(six, ["bg_0", "bg_1", "bg_2", "bg_3", "bg_4", "bg_5", "bg_7"]);
		// A view switch or a rebuild draws new blocks.
		blocks.set(six.map(block => ({ card: block.card })));
		expect(reads).toBe(6);
		expect(openable(threads, [0, 1, 2, 3, 4, 5])).toEqual([0, 1, 2, 3, 4, 5]);

		// A result of a card the index no longer follows is read only as it is set, as one never shown.
		threads.dispose();
		const unshown = jobCard("call-8", "bg_8");
		reads = 0;
		settle(unshown, { async: { jobId: "bg_7" } });
		const settling = reads;
		reads = 0;
		settle(six[0]!.card!, { async: { jobId: "bg_7" } });
		expect(reads).toBe(settling);
	});
});
