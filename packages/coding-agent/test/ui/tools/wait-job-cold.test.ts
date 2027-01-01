/**
 * A wait card draws its jobs' live runs from the fleet, which ticks on every job's change. Only the job console may
 * follow those ticks: the card's view reads the result, and an older result is a cold message, whose every field read
 * parses its whole record back from the store.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { createRoot, effect, isUiNode, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { AsyncJob, AsyncJobManagerApi } from "../../../src/async/job-manager";
import { FleetThreads } from "../../../src/modes/fleet-threads";
import { isColdMessage } from "../../../src/session/cold-message";
import { CURRENT_SESSION_VERSION, type SessionMessageEntry } from "../../../src/session/session-entries";
import { SessionManager } from "../../../src/session/session-manager";
import { FileSessionStorage } from "../../../src/session/session-storage";
import type { JobSnapshot } from "../../../src/tools/details/wait";
import type { TrayItem, TrayJob } from "../../../src/ui/dock/tray";
import type { FleetView, JobRun } from "../../../src/ui/fleet/types";
import { waitPresenter } from "../../../src/ui/tools/wait";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";
import "../../../src/ui/styles/tools";

const TIMESTAMP = "2027-01-01T08:00:00.000Z";
/** More cards than the store keeps materialized records (8), so each read of a card's record parses it again. */
const CARDS = 24;

function snapshot(id: string, status: JobSnapshot["status"]): JobSnapshot {
	return { id, type: "bash", status, label: `watch ${id}`, durationMs: 5_000, resultText: `${id} done` };
}

/** A session of `cards` wait calls, each result listing `jobs(n)`; a compaction leaves them all cold. */
function sessionText(cwd: string, cards: number, jobs: (n: number) => JobSnapshot[]): string {
	const lines: object[] = [
		{ type: "session", version: CURRENT_SESSION_VERSION, id: path.basename(cwd), timestamp: TIMESTAMP, cwd },
	];
	let parentId: string | null = null;
	const add = (type: string, id: string, fields: object): void => {
		lines.push({ type, id, parentId, timestamp: TIMESTAMP, ...fields });
		parentId = id;
	};
	const user = (id: string): void =>
		add("message", id, { message: { role: "user", content: [{ type: "text", text: id }], timestamp: 1 } });
	const assistant = (id: string, toolCall?: object): void =>
		add("message", id, {
			message: {
				role: "assistant",
				content: [{ type: "text", text: id }, ...(toolCall ? [{ type: "toolCall", ...toolCall }] : [])],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: toolCall ? "toolUse" : "stop",
				timestamp: 2,
			},
		});
	for (let n = 0; n < cards; n++) {
		user(`u${n}`);
		assistant(`a${n}`, { id: `wait-${n}`, name: "wait", arguments: {} });
		add("message", `r${n}`, {
			message: {
				role: "toolResult",
				toolCallId: `wait-${n}`,
				toolName: "wait",
				content: [{ type: "text", text: `wait ${n} settled` }],
				details: { op: "wait", jobs: jobs(n), agents: [] },
				isError: false,
				timestamp: 3,
			},
		});
	}
	user("kept");
	assistant("kept-reply");
	add("compaction", "c1", { summary: "summary", firstKeptEntryId: "kept", tokensBefore: 1_000 });
	user("next");
	return lines.map(line => `${JSON.stringify(line)}\n`).join("");
}

/** A job manager whose jobs the test sets; `set` tells the listeners, and `reads` counts the jobs looked up. */
function jobManager(initial: AsyncJob[]) {
	let jobs = initial;
	let reads = 0;
	const listeners = new Set<() => void>();
	const manager = {
		getAllJobs: () => jobs,
		getJob: (id: string) => {
			reads++;
			return jobs.find(candidate => candidate.id === id);
		},
		onJobsChanged: (listener: () => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	} as unknown as AsyncJobManagerApi;
	return {
		manager,
		reads: () => reads,
		set(next: AsyncJob[]) {
			jobs = next;
			for (const listener of listeners) listener();
		},
	};
}

/** Every node under `node`, depth first. */
function nodesOf(node: UiNode): UiNode[] {
	return [node, ...node.children().flatMap(child => (isUiNode(child) ? nodesOf(child) : []))];
}

describe("a wait card whose result is cold", () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	/**
	 * Cold wait cards drawn over a fleet of `jobs(n)`'s jobs, all settled: by a terminal, which paints each card (and
	 * draws a wait's jobs from its own snapshot), or by a host that reads every node, consoles included. `open` unfolds
	 * each card's first tile.
	 */
	async function drawn(jobs: (n: number) => JobSnapshot[], open: boolean, reader: "terminal" | "every node") {
		const dir = TempDir.createSync("@omp-wait-job-cold-");
		cleanups.push(() => dir.removeSync());
		const file = path.join(dir.path(), "session.jsonl");
		await Bun.write(file, sessionText(dir.path(), CARDS, jobs));
		const session = await SessionManager.open(file, undefined, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		cleanups.push(() => session.close());
		const results = session
			.getEntries()
			.filter((entry): entry is SessionMessageEntry => entry.type === "message")
			.map(entry => entry.message)
			.filter(message => message.role === "toolResult");
		expect(results.length).toBe(CARDS);
		// The control: each card's result is a cold message, whose field reads the store counts.
		expect(results.every(message => isColdMessage(message))).toBe(true);

		const settled = Array.from({ length: CARDS }, (_, n) => jobs(n))
			.flat()
			.map(
				job =>
					({
						id: job.id,
						type: "bash",
						status: "completed",
						startTime: 1_000,
						endTime: 6_000,
						resultText: job.resultText,
						label: job.label,
						ownerId: "Main",
					}) as AsyncJob,
			);
		const manager = jobManager(settled);
		const fleet = new FleetThreads<ToolCall>({
			items: signal<readonly TrayItem[]>([]),
			fleetJobs: signal<readonly TrayJob[]>([]),
			observers: { getSession: () => undefined, onChange: () => () => {} },
			jobs: () => manager.manager,
			transcript: () => [],
			toolCall: call => call,
			receipts: () => true,
			record: () => {},
			openableMentions: refs => new Set(refs),
			act: () => {},
			isTangent: () => false,
			runsElsewhere: () => false,
			now: () => 10_000,
		});
		const env = staticEnvironment(loadThemeSync("dark"));
		const cards: ToolCall[] = [];
		createRoot(dispose => {
			cleanups.push(dispose);
			for (const [n, message] of results.entries()) {
				const card = new ToolCall({ id: `wait-${n}`, name: "wait", presenter: waitPresenter, args: {} });
				card.setRenderContext({ fleet });
				card.setExecutionStarted();
				card.updateResult(message as Parameters<ToolCall["updateResult"]>[0], false);
				if (open) {
					const toggle = card.state().renderContext?.toggleJob;
					if (typeof toggle !== "function") throw new Error("Expected a wait card's tile toggle");
					toggle(jobs(n)[0]!.id);
				}
				cards.push(card);
				const block = ToolBlock({ call: card });
				if (!isUiNode(block)) throw new Error("Expected a transcript tool node");
				// What a screen does: it draws the card again when a change it read comes.
				effect(() => {
					if (reader === "terminal") paintNode(env, block, 100);
					else for (const node of nodesOf(block)) node.props();
				});
			}
		});
		return { session, manager, settled, cards };
	}

	async function expectNoReadOnTicks(
		jobs: (n: number) => JobSnapshot[],
		open: boolean,
		reader: "terminal" | "every node",
	): Promise<void> {
		const { session, manager, settled, cards } = await drawn(jobs, open, reader);
		const before = session.coldStoreStats().materializations;
		const looked = manager.reads();
		const ticks = 3;
		for (let tick = 0; tick < ticks; tick++) manager.set([...settled]);
		expect(session.coldStoreStats().materializations - before).toBe(0);
		if (reader === "every node") {
			// The control: every tick reached every card's console, which asked the fleet for its job again.
			expect(manager.reads() - looked).toBeGreaterThanOrEqual(ticks * CARDS);
			return;
		}
		// The control: the terminal draws each card's view again when the view changes, and the store counts the
		// parse that view's read of the result costs. Unfolding each card changes its view.
		const unfolded = session.coldStoreStats().materializations;
		for (const card of cards) card.setExpanded(true);
		expect(session.coldStoreStats().materializations - unfolded).toBeGreaterThanOrEqual(CARDS);
	}

	it("reads its result no more when the fleet ticks, on a terminal, folded on its one job", async () => {
		await expectNoReadOnTicks(n => [snapshot(`bg_${n}`, "completed")], false, "terminal");
	});

	it("reads its result no more when the fleet ticks, on a terminal, with a tile's console open", async () => {
		await expectNoReadOnTicks(
			n => [snapshot(`bg_${n}`, "completed"), snapshot(`bg_${n}b`, "completed")],
			true,
			"terminal",
		);
	});

	it("reads its result no more when the fleet ticks, read node by node, folded on its one job", async () => {
		await expectNoReadOnTicks(n => [snapshot(`bg_${n}`, "completed")], false, "every node");
	});

	it("reads its result no more when the fleet ticks, read node by node, with a tile's console open", async () => {
		await expectNoReadOnTicks(
			n => [snapshot(`bg_${n}`, "completed"), snapshot(`bg_${n}b`, "completed")],
			true,
			"every node",
		);
	});
});

describe("a wait card's job console", () => {
	/** A fleet whose job runs the test sets. */
	function fleetView() {
		const runs = signal<ReadonlyMap<string, JobRun>>(new Map());
		const fleet: FleetView = {
			status: () => undefined,
			thread: () => undefined,
			mentions: () => undefined,
			openMention() {},
			job: id => runs().get(id),
		};
		return { fleet, runs };
	}

	it("follows its running job until it settles, while the card's view stays as it was", () => {
		const { fleet, runs } = fleetView();
		const call = new ToolCall({ id: "wait-1", name: "wait", presenter: waitPresenter, args: {} });
		call.setExpanded(true);
		call.setRenderContext({ fleet });
		call.setExecutionStarted();
		runs.set(new Map([["bg_1", { status: "running", output: "compiling", durationMs: 1_000 }]]));
		call.updateResult(
			{
				content: [{ type: "text", text: "bg_1 running" }],
				details: { op: "wait", jobs: [snapshot("bg_1", "running")], agents: [] },
			},
			false,
		);
		createRoot(dispose => {
			const block = ToolBlock({ call });
			if (!isUiNode(block)) throw new Error("Expected a transcript tool node");
			// A native host reads every node (a terminal paints the wait's own snapshot).
			effect(() => {
				for (const node of nodesOf(block)) node.props();
			});
			const output = (): unknown => {
				const props: Readonly<Record<string, unknown>> | undefined = nodesOf(block)
					.find(node => node.props().role === "omp.wait.output")
					?.props();
				return props?.text;
			};
			expect(output()).toBe("compiling");
			const view = call.view();

			runs.set(new Map([["bg_1", { status: "completed", output: "built in 4s", exitCode: 0, durationMs: 4_000 }]]));
			expect(output()).toBe("built in 4s");
			// The console changed in place: the card's view was not built again.
			expect(call.view()).toBe(view);

			// Gone from the manager: the wait's own snapshot.
			runs.set(new Map());
			expect(output()).toBe("bg_1 done");
			dispose();
		});
	});
});
