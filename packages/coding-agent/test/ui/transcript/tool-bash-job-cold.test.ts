/**
 * A bash card that names a background job follows that job's stream through the fleet, which ticks on every job's
 * change. The job a result names never changes, so a tick must not read the card's result again: an older result is
 * a cold message, and each read of one of its fields parses its whole record back from the store.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { createRoot, effect, signal } from "@oh-my-pi/pi-tui";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { AsyncJob, AsyncJobManagerApi } from "../../../src/async/job-manager";
import { FleetThreads } from "../../../src/modes/fleet-threads";
import { isColdMessage } from "../../../src/session/cold-message";
import { CURRENT_SESSION_VERSION, type SessionMessageEntry } from "../../../src/session/session-entries";
import { SessionManager } from "../../../src/session/session-manager";
import { FileSessionStorage } from "../../../src/session/session-storage";
import type { TrayItem, TrayJob } from "../../../src/ui/dock/tray";
import type { FleetView, JobRun } from "../../../src/ui/fleet/types";
import { bashPresenter } from "../../../src/ui/tools/bash";
import { ToolCall } from "../../../src/ui/transcript/tool-block";

const TIMESTAMP = "2027-01-01T08:00:00.000Z";
/** More cards than the store keeps materialized records (8), so each read of a card's record parses it again. */
const CARDS = 24;

/** A session of `cards` backgrounded bash runs, each result naming its job; a compaction leaves them all cold. */
function sessionText(cwd: string, cards: number): string {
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
		assistant(`a${n}`, { id: `call-${n}`, name: "bash", arguments: { command: `./watch.sh ${n}` } });
		add("message", `r${n}`, {
			message: {
				role: "toolResult",
				toolCallId: `call-${n}`,
				toolName: "bash",
				content: [{ type: "text", text: `Background job bg_${n} started` }],
				details: { async: { state: "running", jobId: `bg_${n}`, type: "bash" } },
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

describe("a bash card whose result is cold", () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	async function open(cards: number): Promise<SessionManager> {
		const dir = TempDir.createSync("@omp-bash-job-cold-");
		cleanups.push(() => dir.removeSync());
		const file = path.join(dir.path(), "session.jsonl");
		await Bun.write(file, sessionText(dir.path(), cards));
		const manager = await SessionManager.open(file, undefined, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		cleanups.push(() => manager.close());
		return manager;
	}

	it("reads its result no more when the fleet ticks", async () => {
		const manager = await open(CARDS);
		const results = manager
			.getEntries()
			.filter((entry): entry is SessionMessageEntry => entry.type === "message")
			.map(entry => entry.message)
			.filter(message => message.role === "toolResult");
		expect(results.length).toBe(CARDS);
		// The control: each card's result is a cold message, whose field reads the store counts.
		expect(results.every(message => isColdMessage(message))).toBe(true);

		const running = results.map(
			(_, n) =>
				({
					id: `bg_${n}`,
					type: "bash",
					status: "running",
					startTime: 1_000,
					label: `bg_${n}`,
					ownerId: "Main",
				}) as AsyncJob,
		);
		const jobs = jobManager(running);
		const fleet = new FleetThreads<ToolCall>({
			items: signal<readonly TrayItem[]>([]),
			fleetJobs: signal<readonly TrayJob[]>([]),
			observers: { getSession: () => undefined, onChange: () => () => {} },
			jobs: () => jobs.manager,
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
		createRoot(dispose => {
			cleanups.push(dispose);
			for (const [n, message] of results.entries()) {
				const card = new ToolCall({
					id: `call-${n}`,
					name: "bash",
					presenter: bashPresenter,
					args: { command: `./watch.sh ${n}` },
				});
				card.setRenderContext({ fleet });
				card.setExecutionStarted();
				card.updateResult(message as Parameters<ToolCall["updateResult"]>[0], false);
				// What the live screen does: something draws the card, so a change it reads reaches it.
				effect(() => {
					card.view();
				});
			}
		});
		const before = manager.coldStoreStats().materializations;
		const looked = jobs.reads();
		const ticks = 3;
		for (let tick = 0; tick < ticks; tick++) jobs.set([...running]);
		// The control: every tick reached every card, which asked the fleet for its job again.
		expect(jobs.reads() - looked).toBeGreaterThanOrEqual(ticks * CARDS);
		expect(manager.coldStoreStats().materializations - before).toBe(0);
	});
});

describe("a bash card that names a job", () => {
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

	function followed(card: ToolCall): unknown {
		return card.state().renderContext?.followed;
	}

	it("follows the stream its job writes through the job's life, and the job a new result names", () => {
		const { fleet, runs } = fleetView();
		const card = new ToolCall({ id: "ship", name: "bash", presenter: bashPresenter, args: { command: "ship.py" } });
		card.setRenderContext({ fleet });
		card.setExecutionStarted();
		const run = (output: string, source?: string, status: JobRun["status"] = "running"): JobRun => ({
			status,
			output,
			...(source ? { source } : {}),
			durationMs: 1,
		});
		createRoot(dispose => {
			effect(() => {
				card.view();
			});
			// A progress frame names the job before the manager lists it.
			card.updateResult({ content: [{ type: "text", text: "" }], details: { job: "bg_1" } }, true);
			expect(followed(card)).toBeUndefined();
			runs.set(new Map([["bg_1", run("tofu: planning", "/tmp/ship.log")]]));
			expect(followed(card)).toEqual({ source: "/tmp/ship.log", output: "tofu: planning" });

			// The settled result names the same job in its own form.
			card.updateResult(
				{ content: [{ type: "text", text: "" }], details: { async: { state: "running", jobId: "bg_1" } } },
				false,
			);
			const first = followed(card);
			expect(first).toEqual({ source: "/tmp/ship.log", output: "tofu: planning" });
			// Another job's change leaves the card's stream as it was, the same value.
			runs.set(new Map([...runs.peek(), ["bg_9", run("other")]]));
			expect(followed(card)).toBe(first);

			runs.set(new Map([["bg_1", run("tofu: applying", "/tmp/ship.log")]]));
			expect(followed(card)).toEqual({ source: "/tmp/ship.log", output: "tofu: applying" });
			runs.set(new Map([["bg_1", run("rollout verified", "deploy.sh | tee")]]));
			expect(followed(card)).toEqual({ source: "deploy.sh | tee", output: "rollout verified" });
			runs.set(new Map([["bg_1", run("done", "deploy.sh | tee", "completed")]]));
			expect(followed(card)).toEqual({ source: "deploy.sh | tee", output: "done" });
			// The job's own output, no stream: nothing to follow.
			runs.set(new Map([["bg_1", run("done", undefined, "completed")]]));
			expect(followed(card)).toBeUndefined();
			runs.set(new Map([["bg_1", run("done", "deploy.sh | tee", "completed")]]));
			expect(followed(card)).toEqual({ source: "deploy.sh | tee", output: "done" });
			// Evicted from the manager.
			runs.set(new Map());
			expect(followed(card)).toBeUndefined();

			// A new result for the same card names another job.
			runs.set(new Map([["bg_2", run("second run", "/tmp/second.log")]]));
			card.updateResult(
				{ content: [{ type: "text", text: "" }], details: { async: { state: "running", jobId: "bg_2" } } },
				false,
			);
			expect(followed(card)).toEqual({ source: "/tmp/second.log", output: "second run" });
			// And one that names none.
			card.updateResult({ content: [{ type: "text", text: "plain" }] }, false);
			expect(followed(card)).toBeUndefined();
			dispose();
		});
	});
});
