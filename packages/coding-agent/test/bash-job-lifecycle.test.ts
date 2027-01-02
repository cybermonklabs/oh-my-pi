import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type AsyncJob, AsyncJobManager } from "../src/async";
import { buildJobResult } from "../src/async/job-control";
import type { JobOutputLines, JobOutputSet, JobOutputStreamInfo } from "../src/async/job-output";
import { Settings } from "../src/config/settings";
import type { ToolSession } from "../src/tools";
import { BashTool, type BashToolInput } from "../src/tools/bash";
import { releaseShellSessions } from "../src/exec/bash-executor";
import * as shellJobController from "../src/exec/shell-job-controller";
import { convertToLlm } from "../src/session/messages";
import { runEvalShell } from "../src/eval/shell-bridge";
import { unseenTerminalOutput } from "../src/async/wait-output";
import { WriteTool } from "../src/tools/write";
import { messageTexts, toolCallResponse, useSessionHarness } from "./helpers/agent-session-8";

let dir: TempDir;
let manager: AsyncJobManager;

function session(file: string | null = null): ToolSession {
	return {
		cwd: dir.path(),
		hasUI: false,
		getSessionFile: () => file,
		getSessionId: () => dir.path(),
		getSessionSpawns: () => "*",
		asyncJobManager: manager,
		settings: Settings.isolated(),
	};
}

/**
 * Runs `command` as a shell child and returns its settled row. The child waits until the launcher
 * has returned: one that finishes sooner is reported inline and never becomes a job.
 */
async function settleShellChild(tool: BashTool, command: string, gate = "release"): Promise<AsyncJob> {
	const result = await tool.execute("shell-child", {
		command: `(until test -e ${gate}; do sleep 0.02; done; ${command}) &`,
	});
	const id = result.details?.backgroundJobs?.[0]?.id;
	if (!id) throw new Error("expected a published shell child");
	await Bun.write(dir.join(gate), "");
	await manager.waitForAll();
	const job = manager.getJob(id);
	if (!job) throw new Error("expected the settled child row");
	return job;
}

beforeEach(() => {
	dir = TempDir.createSync("omp-bash-job-");
	manager = new AsyncJobManager({});
});

afterEach(async () => {
	manager.cancelAll();
	await manager.dispose();
	releaseShellSessions(dir.path());
	await dir.remove();
});

it("returns a short command inline without claiming any background work", async () => {
	const result = await new BashTool(session()).execute("inline", { command: "printf 'ready'" });
	const text = result.content.find(part => part.type === "text")?.text;
	expect(text).toContain("ready");
	expect(text).not.toContain("proc://");
	expect(result.details?.async).toBeUndefined();
	expect(result.details?.backgroundJobs).toBeUndefined();
	expect(manager.getAllJobs()).toEqual([]);
});

it("refuses an unbounded strict-scope command before any side effect", async () => {
	const tool = new BashTool({ ...session(), strictJobScope: true });
	await expect(tool.execute("unbounded", { command: "echo started > marker", timeout: 0 })).rejects.toThrow(
		"finite timeout",
	);
	expect(await Bun.file(dir.join("marker")).exists()).toBe(false);
	expect(manager.getAllJobs()).toEqual([]);
});

it("refuses a shell launch at capacity without starting untracked work", async () => {
	const full = new AsyncJobManager({ maxRunningJobs: 1 });
	const gate = Promise.withResolvers<string>();
	full.register("task", "occupied slot", () => gate.promise);
	try {
		const tool = new BashTool({ ...session(), asyncJobManager: full });
		const result = await tool.execute("no-slot", { command: "echo ran > marker &" });
		expect(result.isError).toBe(true);
		expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("background job limit") });
		expect(result.details?.backgroundJobs).toBeUndefined();
		expect(full.getAllJobs().map(job => job.type)).toEqual(["task"]);
		expect(await Bun.file(dir.join("marker")).exists()).toBe(false);
	} finally {
		gate.resolve("done");
		await full.dispose();
	}
});

it("publishes each survivor before returning a failing launcher, and preserves each status", async () => {
	const tool = new BashTool(session());
	const result = await tool.execute("two", {
		command:
			"(until test -e finish; do sleep 0.02; done; exit 3) & (until test -e finish; do sleep 0.02; done; exit 7) & echo started; exit 2",
	});
	expect(result.details?.exitCode).toBe(2);
	const jobs = result.details?.backgroundJobs ?? [];
	expect(new Set(jobs.map(job => job.id)).size).toBe(2);
	const text = result.content.find(part => part.type === "text")?.text;
	for (const { id } of jobs) {
		expect(text).toContain(`proc://${id}`);
		const job = manager.getJob(id);
		expect(job).toMatchObject({ status: "running", holdsRun: false, origin: "shellChild" });
		expect(job?.deadlineAt).toBeUndefined();
	}
	await Bun.write(dir.join("finish"), "");
	await manager.waitForAll();
	expect(jobs.map(({ id }) => manager.getJob(id)?.errorText).sort()).toEqual(["exit 3", "exit 7"]);
});

it("publishes the still-live child of a handed-off unit to its current owner", async () => {
	const tool = new BashTool({ ...session(), getAgentId: () => "worker" });
	const result = await tool.execute("outer", {
		command: "(until test -e release-outer; do sleep 0.02; done; sleep 20 & exit 3) & echo started",
	});
	const id = result.details?.backgroundJobs?.[0]?.id;
	const outer = id && manager.getJob(id);
	if (!outer) throw new Error("expected outer unit");
	manager.transferJobs("worker", "parent");
	await Bun.write(dir.join("release-outer"), "");
	await outer.promise;
	const [inner] = manager.getRunningJobs({ ownerId: "parent" });
	if (!inner) throw new Error("expected surviving inner unit");
	expect(outer.errorText).toContain(`proc://${inner.id}`);
	expect(manager.cancel(inner.id, { ownerId: "worker" })).toBe(false);
	expect(manager.cancel(inner.id, { ownerId: "parent" })).toBe(true);
	await inner.promise;
});

it("lists an auto-backgrounded finite-timeout command with its deadline, not as unbounded", async () => {
	const tool = new BashTool(session());
	// A 1.2s timeout leaves a 0.2s foreground window before the call backgrounds the run.
	const result = await tool.execute("timed", { command: "sleep 30", timeout: 1.2 });
	const jobId = result.details?.async?.jobId;
	const job = jobId && manager.getJob(jobId);
	if (!job) throw new Error("expected a backgrounded job");
	const snapshot = buildJobResult(session(), manager, "wait", [job], []).content[0];
	const row = (snapshot?.type === "text" ? snapshot.text : "").split("\n").find(line => line.includes(job.id));
	expect(row).toMatch(/; deadline in \S+;/);
	expect(row).not.toContain("no deadline");
});

it("keeps the absolute finite deadline after the root spent part of it in the foreground", async () => {
	const tool = new BashTool({ ...session(), backgroundLifecycle: "interactive", timedPromotion: false });
	const result = await tool.execute("deadline", { command: "sleep 30 & sleep 0.3", timeout: 2 });
	const child = result.details?.backgroundJobs?.[0];
	if (!child?.deadlineAt) throw new Error("expected a finite child deadline");
	const job = manager.getJob(child.id);
	if (!job) throw new Error("expected registered job");
	expect(job.holdsRun).toBe(true);
	// A fresh 2s budget at publication instead of launch would exceed the child's start by ~300ms.
	expect(child.deadlineAt - job.startTime).toBeLessThan(2_100);
	await job.promise;
	expect(job.status).toBe("failed");
	expect(job.errorText).toContain("timed out");
});

it("in an external host, a finite-timeout `&` child holds the run only when the host waits (#22422)", async () => {
	const command = "(echo done > marker; sleep 1) & sleep 0.3";
	const observed = await new BashTool({ ...session(), timedPromotion: false }).execute("observed-child", {
		command,
		timeout: 2,
	});
	const observedChild = observed.details?.backgroundJobs?.[0];
	if (!observedChild) throw new Error("expected a published child");
	expect(manager.getJob(observedChild.id)?.holdsRun).toBe(false);
	manager.cancel(observedChild.id);

	const tool = new BashTool({ ...session(), timedPromotion: false, waitShellJobs: true });
	const result = await tool.execute("timed-child", { command, timeout: 2 });
	const child = result.details?.backgroundJobs?.[0];
	if (!child) throw new Error("expected a published child");
	const job = manager.getJob(child.id);
	if (!job) throw new Error("expected a registered job");
	expect(job.holdsRun).toBe(true);
	await job.promise;
	expect(job.status).toBe("completed");
	expect(await Bun.file(dir.join("marker")).exists()).toBe(true);
});

it("in an external host that waits or takes agent turns, a finite-timeout `&` child holds the run, and the note says whether it does", async () => {
	// A held run pauses for the child, whose result starts the agent's next turn. Told that such a child
	// will not hold its answer, the model plans for a result that is never coming.
	const run = async (call: string, options: Partial<ToolSession>, timeout?: number) => {
		// A generous timeout: the first call also starts the shell.
		const result = await new BashTool({ ...session(), timedPromotion: false, ...options }).execute(call, {
			command: "sleep 30 & sleep 0.3",
			...(timeout === undefined ? {} : { timeout }),
		});
		const child = result.details?.backgroundJobs?.[0];
		if (!child) throw new Error(`${call}: expected a published child`);
		const text = result.content[0];
		return { holdsRun: manager.getJob(child.id)?.holdsRun, note: text?.type === "text" ? text.text : "" };
	};
	const held = expect.stringContaining("Holds the run open until it ends; its result arrives as a follow-up.");
	const notHeld = expect.stringContaining("Won't hold your final answer open.");

	expect(await run("plain", {}, 10)).toEqual({ holdsRun: false, note: notHeld });
	expect(await run("waiting-host", { waitShellJobs: true }, 10)).toEqual({ holdsRun: true, note: held });
	expect(await run("turn-taking-host", { hostTakesAgentTurns: true }, 10)).toEqual({ holdsRun: true, note: held });
	expect(await run("no-timeout", { hostTakesAgentTurns: true })).toEqual({ holdsRun: false, note: notHeld });
}, 30_000);

it("in an external host, a strict-scope `&` child holds the run only when the host waits", async () => {
	const command = "sleep 5 & echo started";
	const observed = await new BashTool({ ...session(), timedPromotion: false, strictJobScope: true }).execute(
		"strict-observed",
		{ command },
	);
	const observedChild = observed.details?.backgroundJobs?.[0];
	if (!observedChild) throw new Error("expected a published child");
	expect(manager.getJob(observedChild.id)?.holdsRun).toBe(false);

	const waiting = await new BashTool({
		...session(),
		timedPromotion: false,
		strictJobScope: true,
		waitShellJobs: true,
	}).execute("strict-held", { command });
	const heldChild = waiting.details?.backgroundJobs?.[0];
	if (!heldChild) throw new Error("expected a published child");
	expect(manager.getJob(heldChild.id)?.holdsRun).toBe(true);
});

/** Prints `late 42` once the test wrote `release`, so it never ends before the test allows it. */
const RELEASED_COMMAND = "until test -e release; do sleep 0.02; done; echo late $((40 + 2))";

it("answers an `async` call while its command still runs, whatever the session or its window", async () => {
	const hosts: Partial<ToolSession>[] = [
		{},
		{ backgroundLifecycle: "interactive" },
		{ timedPromotion: false },
		{ strictJobScope: true },
	];
	for (const [index, host] of hosts.entries()) {
		const result = await new BashTool({ ...session(), ...host }).execute(`async-${index}`, {
			command: RELEASED_COMMAND,
			async: true,
		});
		const job = manager.getJob(result.details?.async?.jobId ?? "");
		expect(job).toMatchObject({ status: "running", origin: "command" });
		// Unset, not false: the run waits for this job on every host.
		expect(job?.holdsRun).toBeUndefined();
	}
	await Bun.write(dir.join("release"), "");
	await manager.waitForAll();
	expect(manager.getAllJobs().map(job => job.resultText?.includes("late 42"))).toEqual(hosts.map(() => true));
}, 10_000);

it("ends an `async` command at its own timeout and says so in the result", async () => {
	// Without `async` the call would stay in the foreground until 1 s before the deadline, past the marker.
	const result = await new BashTool(session()).execute("async-deadline", {
		command: "echo begun; sleep 1; touch marker; sleep 30",
		async: true,
		timeout: 3,
	});
	expect(await Bun.file(dir.join("marker")).exists()).toBe(false);
	const job = manager.getJob(result.details?.async?.jobId ?? "");
	if (!job) throw new Error("expected a background job");
	await job.promise;
	expect(job.status).toBe("failed");
	expect(job.errorText).toContain("begun");
	expect(job.errorText).toContain("timed out");
	expect(await Bun.file(dir.join("marker")).exists()).toBe(true);
});

it("runs an `async` command without the terminal that `pty` asks for, and says so", async () => {
	const result = await new BashTool({ ...session(), hasUI: true }).execute("async-pty", {
		command: "test -t 1 && echo on a terminal || echo no terminal",
		async: true,
		pty: true,
	});
	expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("[pty ignored") });
	const job = manager.getJob(result.details?.async?.jobId ?? "");
	await job?.promise;
	expect(job?.resultText).toContain("no terminal");
});

it("refuses an `async` call it cannot run in the background, before any side effect", async () => {
	const full = new AsyncJobManager({ maxRunningJobs: 1 });
	const gate = Promise.withResolvers<string>();
	full.register("task", "occupied slot", () => gate.promise);
	const call = { command: "touch marker", async: true };
	try {
		await expect(new BashTool({ ...session(), asyncJobManager: full }).execute("full", call)).rejects.toThrow(
			"Background job limit reached (1)",
		);
		await expect(new BashTool({ ...session(), asyncJobManager: undefined }).execute("none", call)).rejects.toThrow(
			"async is unavailable",
		);
		expect(await Bun.file(dir.join("marker")).exists()).toBe(false);
	} finally {
		gate.resolve("done");
		await full.dispose();
	}
});

describe("a background command that ends after the model's final answer", () => {
	const harness = useSessionHarness();

	/** Texts of each model request: the call is made, the answer given, and only then the command released. */
	async function requestsAround(call: BashToolInput, backgroundLifecycle: ToolSession["backgroundLifecycle"]) {
		const toolSession: ToolSession = { ...session(), getAgentId: () => "Main", backgroundLifecycle };
		const { session: agent, mock } = harness.create({
			mock: {
				responses: [toolCallResponse("bash", { ...call }), { content: ["Started it."] }, { content: ["Noted."] }],
			},
			tools: [new BashTool(toolSession)],
			agent: { convertToLlm },
			settings: { "todo.enabled": false },
			config: { agentId: "Main", asyncJobManager: manager, evalToolSession: toolSession },
		});
		await agent.prompt("start it");
		await agent.waitForIdle();
		expect(agent.getLastAssistantText()).toBe("Started it.");
		await Bun.write(dir.join("release"), "");
		await manager.waitForAll();
		await manager.drainDeliveries();
		await agent.waitForRunEnd();
		return mock.calls.map(request => messageTexts(request.context.messages).join("\n"));
	}

	it.each(["externalHost", "interactive"] as const)(
		"wakes the session with the output of an `async` command (%s)",
		async lifecycle => {
			const requests = await requestsAround({ command: RELEASED_COMMAND, async: true }, lifecycle);
			expect(requests.map(text => text.includes("late 42"))).toEqual([false, false, true]);
		},
		10_000,
	);

	it("starts no turn for a finite `&` command on an external host", async () => {
		const requests = await requestsAround({ command: `(${RELEASED_COMMAND}) &`, timeout: 20 }, "externalHost");
		expect(requests).toHaveLength(2);
	});
});

it("publishes children of eval sh without substituting their status for the root's", async () => {
	const result = await runEvalShell({ command: "sleep 30 & exit 6" }, { session: session() });
	expect(result.exitCode).toBe(6);
	const [child] = manager.getRunningJobs();
	expect(child?.origin).toBe("shellChild");
	expect(result.output).toContain(`proc://${child.id}`);
	expect(manager.cancel(child.id)).toBe(true);
	await child.promise;
});

it.skipIf(process.platform === "win32")(
	"allows a cancelled bash job to run its TERM cleanup",
	async () => {
		const script = dir.join("cleanup.sh");
		const tool = new BashTool(session());
		// The marker is renamed into place: a `>>` redirect creates it empty first, and Linux
		// reports that creation to the watcher before the write lands.
		await Bun.write(
			script,
			"trap 'sleep 0.2; printf cleaned > cleaned.tmp; mv cleaned.tmp cleaned; exit 0' TERM\nprintf 'ready\\n'\nwhile :; do :; done\n",
		);
		const ready = Promise.withResolvers<void>();
		const result = await tool.execute(
			"term-cleanup",
			{ command: `sh ${JSON.stringify(script)}`, timeout: 1 },
			undefined,
			update => {
				if (update.content?.some(block => block.type === "text" && block.text.includes("ready"))) ready.resolve();
			},
		);
		await ready.promise;
		const id = result.details?.async?.jobId;
		if (!id) throw new Error("expected background job");
		const watchAbort = new AbortController();
		const watcher = fs.watch(dir.path(), { signal: watchAbort.signal });
		const cleaned = (async () => {
			for await (const event of watcher) {
				if (event.filename === "cleaned") return true;
			}
			return false;
		})();
		// A real subprocess handles TERM; fake timers cannot bound its OS-level cleanup.
		const deadline = Promise.withResolvers<false>();
		const watchdog = setTimeout(() => deadline.resolve(false), 3_000);
		try {
			// Services are not under test: the kill would look the id up among them in the per-user daemon, which
			// outlives the file's end.
			const cancelled = await new WriteTool({
				...session(),
				settings: Settings.isolated({ "launch.enabled": false }),
			}).execute("cancel-cleanup", {
				path: `proc://${id}/kill`,
				content: "",
			});
			expect(cancelled.details?.proc).toMatchObject({ cancelled: [{ id, status: "cancelled" }] });
			await manager.waitForAll();
			expect(await Promise.race([cleaned, deadline.promise])).toBe(true);
			expect(await Bun.file(dir.join("cleaned")).text()).toBe("cleaned");
		} finally {
			clearTimeout(watchdog);
			watchAbort.abort();
			await cleaned.catch(() => {});
		}
	},
	10_000,
);

/** Starts `command` as an `&` job of agent `Main` and records what is later delivered to it. */
async function startOwnedChild(command: string, extra: Partial<ToolSession> = {}) {
	const owner: ToolSession = {
		...session(),
		getAgentId: () => "Main",
		settings: Settings.isolated({ "launch.enabled": false }),
		...extra,
	};
	const delivered: string[] = [];
	manager.registerDeliverySink("Main", async jobId => {
		delivered.push(jobId);
	});
	const started = await new BashTool(owner).execute("child", {
		command: `(${command}; touch ready; sleep 30) & until test -e ready; do sleep 0.02; done`,
	});
	const id = started.details?.backgroundJobs?.[0]?.id;
	if (!id) throw new Error("expected a published shell child");
	const kill = async () => {
		const result = await new WriteTool(owner).execute("kill", { path: `proc://${id}/kill`, content: "" });
		return result.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
	};
	return { id, kill, delivered };
}

it("reports a killed `&` job once, as cancelled with its output, and delivers nothing later", async () => {
	const { id, kill, delivered } = await startOwnedChild("echo last words");
	const text = await kill();
	expect(text).toContain(`## Cancelled (1)\n\n- Cancelled background job ${id}.`);
	expect(text).toContain("last words");
	expect(text).not.toContain("## Completed");
	expect(text).not.toContain("## Still Running");
	await manager.drainDeliveries();
	expect(delivered).toEqual([]);
});

it("reports a killed `&` job as cancelled once it has exited, even while its output is still being saved", async () => {
	const saving = Promise.withResolvers<void>();
	const save = Promise.withResolvers<void>();
	const { id, kill, delivered } = await startOwnedChild("echo last words", {
		allocateOutputArtifact: async () => {
			saving.resolve();
			await save.promise;
			return { id: "9", path: dir.join("9.log") };
		},
	});
	vi.useFakeTimers();
	try {
		const killing = kill();
		await saving.promise;
		vi.advanceTimersByTime(10_000);
		const text = await killing;
		expect(text).toContain("## Cancelled (1)");
		expect(text).toContain(`proc://${id}/streams`);
		expect(text).not.toContain("## Still Running");
	} finally {
		vi.useRealTimers();
		save.resolve();
	}
	await manager.getJob(id)?.promise;
	await manager.drainDeliveries();
	expect(delivered).toEqual([]);
	expect(manager.getJob(id)?.resultTail?.lines).toEqual(["last words"]);
});

// The bound is the harness's, not an assertion wait: on a loaded pod (load average 82-115) this row
// took 4.7-5.6 s, both before and after the settled-result wait, at bun's 5 s default.
it("spills a settled shell child with more than 20 lines to a local artifact", async () => {
	const artifactPath = dir.join("artifacts", "7.log");
	const tool = new BashTool({
		...session(),
		allocateOutputArtifact: async () => ({ id: "7", path: artifactPath }),
	});
	const job = await settleShellChild(tool, "seq 1 300");
	expect(job.resultTail?.uri).toBe("local://7.log");
	expect(job.resultTail?.spilled).toBe(true);
	const spilled = await Bun.file(artifactPath).text();
	expect(spilled.trimEnd().split("\n")).toHaveLength(300);
	expect(spilled).toContain("1\n2\n");
	expect(spilled.trimEnd().endsWith("300")).toBe(true);
	await manager.dispose();
}, 30_000);

it("spills a settled shell child with 20 lines or fewer to a local artifact", async () => {
	const artifactPath = dir.join("artifacts", "8.log");
	const tool = new BashTool({
		...session(),
		allocateOutputArtifact: async () => ({ id: "8", path: artifactPath }),
	});
	const job = await settleShellChild(tool, "seq 1 5");
	expect(job.resultTail?.uri).toBe("local://8.log");
	expect(job.resultTail?.spilled).toBe(true);
	expect(await Bun.file(artifactPath).text()).toBe("1\n2\n3\n4\n5\n");
	await manager.dispose();
});

it("leaves resultTail unset and skips allocation for a silent settled shell child", async () => {
	let allocated = 0;
	const tool = new BashTool({
		...session(),
		allocateOutputArtifact: async () => {
			allocated += 1;
			return { id: "9", path: dir.join("artifacts", "9.log") };
		},
	});
	const job = await settleShellChild(tool, "true");
	expect(job.resultTail).toBeUndefined();
	expect(allocated).toBe(0);
	await manager.dispose();
});

it("keeps pipe input out of a settled shell child's result when its output is discarded", async () => {
	const saved: string[] = [];
	const tool = new BashTool({
		...session(),
		allocateOutputArtifact: async () => {
			const path = dir.join("artifacts", `${saved.length}.log`);
			saved.push(path);
			return { id: String(saved.length - 1), path };
		},
	});
	const job = await settleShellChild(tool, `{ echo "secret-1" | sed "s/secret/safe/"; } > /dev/null`);
	expect(job.status).toBe("completed");
	// The pipe stays readable on request.
	const pipe = (await job.outputs?.list())?.find(stream => stream.kind === "pipe");
	if (!pipe) throw new Error("expected a tapped pipe");
	expect((await job.outputs?.readLines(pipe.id, { from: 1, max: 1 }))?.lines[0]).toStartWith("secret-");
	expect(job.resultTail?.lines.join("\n") ?? "").not.toContain("secret-");
	for (const path of saved) expect(await Bun.file(path).text()).not.toContain("secret-");
});

it("keeps proc:// without spilled when saving a shell child artifact fails", async () => {
	const tool = new BashTool({
		...session(),
		allocateOutputArtifact: async () => {
			throw new Error("disk full");
		},
	});
	const job = await settleShellChild(tool, "seq 1 5");
	expect(job.resultTail?.uri).toBe(`proc://${job.id}/streams/0`);
	expect(job.resultTail?.spilled).toBeUndefined();
	await manager.dispose();
});

/**
 * A program of its own that forks: a writer the shell does not know (`sh` is the shell's own).
 * The writer's `after` seconds count from its parent's exit (end of file on a pipe the parent
 * holds), not from the fork, so start-up and fork times do not move it. A sleep can still end
 * late: on macOS runners `time.sleep(0.1)` took 100-175 ms (run 53050784662).
 */
function forkedWriter(after: number, line: string): string {
	return `python3 -I -c 'import os, sys, time; r, w = os.pipe(); os.fork() and sys.exit(); os.close(w); os.read(r, 1); time.sleep(${after}); print("${line}")'`;
}

/** Windows has no fork(): no program there can leave the writer these rows need behind. */
const forkless = process.platform === "win32";

/** Reads `job`'s stream again until it holds `line`, as an agent is told to. */
async function readUntil(job: AsyncJob, line: string): Promise<readonly string[] | undefined> {
	// A real process writes it later, and no event follows a settled job's output: poll.
	let lines: readonly string[] | undefined;
	for (const deadline = Date.now() + 10_000; Date.now() < deadline; await Bun.sleep(50)) {
		lines = (await job.outputs?.readLines(0, { from: 1, max: 10 }))?.lines;
		if (lines?.includes(line)) break;
	}
	return lines;
}

it("says nothing more of settled shell children whose output ended with them", async () => {
	const tool = new BashTool({
		...session(),
		allocateOutputArtifact: async () => ({ id: "q", path: dir.join("artifacts", "q.log") }),
	});
	for (let round = 0; round < 20; round++) {
		const job = await settleShellChild(tool, "seq 1 300", `release-${round}`);
		expect(job.resultTail?.live, `round ${round}`).toBeUndefined();
		expect(job.resultTail?.lines.at(-1), `round ${round}`).toBe("300");
		const text = unseenTerminalOutput(job, "");
		expect(text, `round ${round}`).toContain("Output: local://q.log");
		expect(text, `round ${round}`).not.toContain("may still come");
	}
}, 60_000);

it.skipIf(forkless)(
	"waits for a writer a settled shell child left behind that ends soon, and says nothing more",
	async () => {
		const artifactPath = dir.join("artifacts", "11.log");
		const tool = new BashTool({
			...session(),
			allocateOutputArtifact: async () => ({ id: "11", path: artifactPath }),
		});
		// Ends 50 ms after the job's own program (at most about 125 ms on macOS), inside the 250 ms wait.
		const job = await settleShellChild(tool, `echo early; ${forkedWriter(0.05, "tail")}`);
		expect(job.resultTail?.lines).toEqual(["early", "tail"]);
		expect(job.resultTail?.live).toBeUndefined();
		expect(await Bun.file(artifactPath).text()).toBe("early\ntail\n");
		expect(unseenTerminalOutput(job, "")).not.toContain("may still come");
	},
	30_000,
);

it.skipIf(forkless)(
	"says more output may still come of a settled shell child that left a writer behind, which a later read has",
	async () => {
		const artifactPath = dir.join("artifacts", "10.log");
		const tool = new BashTool({
			...session(),
			allocateOutputArtifact: async () => ({ id: "10", path: artifactPath }),
		});
		const job = await settleShellChild(tool, `echo early; ${forkedWriter(1, "late")}`);
		const live = `proc://${job.id}/streams/0`;
		expect(job.resultTail).toMatchObject({ uri: "local://10.log", spilled: true, live, lines: ["early"] });
		// The output so far is saved: it is all the agent has if the row goes.
		expect(await Bun.file(artifactPath).text()).toBe("early\n");
		const text = unseenTerminalOutput(job, "");
		expect(text).toContain("early\nOutput so far: local://10.log\n");
		expect(text).toContain(`More output may still come; read the job again: ${live}`);
		expect(await readUntil(job, "late")).toEqual(["early", "late"]);
	},
	30_000,
);

it.skipIf(forkless)(
	"names the file a settled job wrote, and says more output may still come while the job's own output is open",
	async () => {
		const tool = new BashTool({
			...session(),
			allocateOutputArtifact: async () => ({ id: "12", path: dir.join("artifacts", "12.log") }),
		});
		// No line of its own yet: the result names the file the job wrote and shows none of it.
		const job = await settleShellChild(tool, `echo file > out.txt; ${forkedWriter(1, "late")}`);
		const live = `proc://${job.id}/streams/0`;
		expect(job.resultTail).toMatchObject({ uri: live, lines: [], live });
		expect(job.resultText).toContain(`Files written: proc://${job.id}/streams/1 (1 line, 5B)`);
		expect(unseenTerminalOutput(job, "")).toBe(`More output may still come; read the job again: ${live}`);
		expect(await readUntil(job, "late")).toEqual(["late"]);
	},
	30_000,
);

it("shows all 600 lines of a waited job's own waited job before what follows `wait`", async () => {
	const twice = Array.from({ length: 300 }, (_, i) => [i + 1, i + 1]).flat();
	const numbers = (lines: string[]) =>
		lines
			.filter(line => /^\d+$/.test(line))
			.map(Number)
			.sort((a, b) => a - b);
	for (let round = 0; round < 5; round++) {
		const result = await new BashTool(session()).execute(`waited-${round}`, {
			command: "( (seq 1 300) & seq 1 300; wait ) & wait; echo END",
		});
		const lines = (result.content.find(part => part.type === "text")?.text ?? "").split("\n");
		const end = lines.indexOf("END");
		expect([round, end, numbers(lines.slice(0, end))]).toEqual([round, 600, twice]);
	}
	// The same job left running: its result and saved output hold all 600 lines before END.
	const artifactPath = dir.join("artifacts", "13.log");
	const tool = new BashTool({
		...session(),
		allocateOutputArtifact: async () => ({ id: "13", path: artifactPath }),
	});
	const job = await settleShellChild(tool, "(seq 1 300) & seq 1 300; wait; echo END");
	expect(job.resultTail?.lines.at(-1)).toBe("END");
	const saved = (await Bun.file(artifactPath).text()).trimEnd().split("\n");
	expect([saved.length, saved.at(-1), numbers(saved.slice(0, -1))]).toEqual([601, "END", twice]);
}, 60_000);

it("reports what a settled shell child's own `sh` started in the background as a job of its own", async () => {
	// The shell runs `sh` itself: `( … ) &` there is its job, published apart, so the
	// parent's output ended with it.
	const job = await settleShellChild(new BashTool(session()), "echo early; sh -c '(sleep 1; echo late) &'");
	expect(job.resultTail?.lines).toEqual(["early"]);
	expect(job.resultTail?.live).toBeUndefined();
	const child = manager.getAllJobs().find(other => other.id !== job.id);
	if (!child) throw new Error("expected the published child job");
	expect(await readUntil(child, "late")).toEqual(["late"]);
}, 30_000);

it.skipIf(process.platform === "win32")("gives a background job the session identity", async () => {
	const sessionFile = dir.join("sessions", "bg.jsonl");
	const result = await new BashTool(session(sessionFile)).execute("bg-env", {
		command: `printf '%s|%s|%s' "$PI_SESSION_ID" "$PI_SESSION_FILE" "$PI_TOOL_CALL_ID" > env.txt`,
		timeout: 1,
	});
	if (!result.details?.async?.jobId) throw new Error("expected background job");
	await manager.waitForAll();
	expect(await Bun.file(dir.join("env.txt")).text()).toBe(`${dir.path()}|${sessionFile}|bg-env`);
});

describe("a settled job's result reads its output within bounds", () => {
	const never = <T>() => new Promise<T>(() => {});
	const stream = (open: boolean): JobOutputStreamInfo => ({
		id: 0,
		kind: "output",
		label: "output",
		lines: 1,
		partial: false,
		firstKeptLine: 1,
		bytes: 6,
		open,
		binary: false,
	});
	const early: JobOutputLines = {
		from: 1,
		lines: ["early"],
		clipped: [],
		firstKeptLine: 1,
		total: 1,
		partial: false,
		open: true,
		binary: false,
	};
	/** The first list has the job's output open; each later one answers as `later` does. */
	const job = (
		later: () => Promise<readonly JobOutputStreamInfo[]>,
		read: JobOutputSet["readLines"] = async () => early,
	) => {
		let lists = 0;
		const outputs: JobOutputSet = {
			list: () => (lists++ === 0 ? Promise.resolve([stream(true)]) : later()),
			readLines: read,
		};
		return { id: "j", generation: 1, outputs };
	};

	it("stops waiting for a stream that stays open when the wait ends", async () => {
		const started = Date.now();
		const shown = await shellJobController.settledTail(
			job(async () => [stream(true)]),
			new AbortController().signal,
		);
		expect(shown?.tail.lines).toEqual(["early"]);
		expect(shown?.live?.uri).toBe("proc://j/streams/0");
		// The whole wait, and not much more.
		expect(Date.now() - started).toBeGreaterThanOrEqual(240);
		expect(Date.now() - started).toBeLessThan(1_500);
	});

	it("keeps what it last listed when a list fails while it waits, or at the wait's end", async () => {
		// List 1: open. List 2 fails; list 3 is still pending when the wait ends; list 4, the one
		// at the wait's end, fails too.
		let lists = 0;
		const outputs: JobOutputSet = {
			list: () => {
				lists++;
				if (lists === 1) return Promise.resolve([stream(true)]);
				return lists === 3 ? never() : Promise.reject(new Error(`list ${lists} failed`));
			},
			readLines: async () => early,
		};
		const shown = await shellJobController.settledTail(
			{ id: "j", generation: 1, outputs },
			new AbortController().signal,
		);
		expect([lists, shown?.live?.uri, shown?.tail.lines]).toEqual([4, "proc://j/streams/0", ["early"]]);
	});

	it("lists once more when the wait ends, so a stream that closed since its last list is not live", async () => {
		// A timer that fires late (macOS) leaves the last list of the wait older than the wait: here
		// the second list is still pending when the wait ends, and the stream has closed by then.
		let lists = 0;
		const outputs: JobOutputSet = {
			list: () => {
				lists++;
				return lists === 1
					? Promise.resolve([stream(true)])
					: lists === 2
						? never()
						: Promise.resolve([stream(false)]);
			},
			readLines: async () => (lists > 2 ? { ...early, lines: ["early", "tail"], total: 2, open: false } : early),
		};
		const started = Date.now();
		const shown = await shellJobController.settledTail(
			{ id: "j", generation: 1, outputs },
			new AbortController().signal,
		);
		expect([lists, shown?.live, shown?.tail.lines]).toEqual([3, undefined, ["early", "tail"]]);
		// The pending list ends with the wait, not with a read's longer bound.
		expect(Date.now() - started).toBeLessThan(1_500);
	});

	it("waits for a stream that closes within the wait, and reads it once it has closed", async () => {
		let lists = 0;
		let closed = false;
		const outputs: JobOutputSet = {
			// Open for the first three lists: only a result that lists again sees it close.
			list: async () => {
				closed = ++lists > 3;
				return [stream(!closed)];
			},
			readLines: async () => (closed ? { ...early, lines: ["early", "tail"], total: 2, open: false } : early),
		};
		const shown = await shellJobController.settledTail(
			{ id: "j", generation: 1, outputs },
			new AbortController().signal,
		);
		expect([lists, shown?.live, shown?.tail.lines]).toEqual([4, undefined, ["early", "tail"]]);
	});

	it("stops waiting at an abort during a list, and still reads what is there", async () => {
		const abort = new AbortController();
		const started = Date.now();
		const shown = await shellJobController.settledTail(
			job(() => {
				abort.abort();
				return never();
			}),
			abort.signal,
		);
		expect(shown?.tail.lines).toEqual(["early"]);
		// Long before the wait would end.
		expect(Date.now() - started).toBeLessThan(200);
	});

	it("lists no more after an abort, and still reads what is there", async () => {
		const abort = new AbortController();
		abort.abort();
		let later = 0;
		const shown = await shellJobController.settledTail(
			job(() => {
				later++;
				return Promise.reject(new Error("listed after the abort"));
			}),
			abort.signal,
		);
		// Past the longest pause before a list (32 ms): a list started at the abort has run by then,
		// and its failure is this row's.
		await Bun.sleep(100);
		expect([later, shown?.tail.lines]).toEqual([0, ["early"]]);
	});

	it("goes on without the output when its first list does not answer", async () => {
		const outputs: JobOutputSet = { list: never, readLines: async () => early };
		expect(
			await shellJobController.settledTail({ id: "j", generation: 1, outputs }, new AbortController().signal),
		).toBeUndefined();
	}, 10_000);

	it("goes on without the tail when its read does not answer", async () => {
		expect(
			await shellJobController.settledTail(
				job(async () => [stream(false)], never),
				new AbortController().signal,
			),
		).toBeUndefined();
	}, 10_000);
});
