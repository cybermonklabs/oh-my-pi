import { afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import { AsyncJobManager } from "../src/async";
import { Settings } from "../src/config/settings";
import { daemonClientForProject } from "../src/launch/client";
import type { ToolSession } from "../src/tools";
import { BashTool } from "../src/tools/bash";
import { WriteTool } from "../src/tools/write";
import { closeProjectDaemonBrokers } from "./helpers/daemon-brokers";

let cwd: string;
let manager: AsyncJobManager;
let tool: BashTool;
let write: WriteTool;

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-job-lifecycle-"));
	manager = new AsyncJobManager({});
	const session: ToolSession = {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionId: () => cwd,
		getSessionSpawns: () => "*",
		asyncJobManager: manager,
		settings: Settings.isolated({}),
	};
	tool = new BashTool(session);
	write = new WriteTool(session);
});

/** Ends the daemon broker the test's tools reached in `dir`, then removes `dir`, also when the teardown throws. */
async function removeTestDir(dir: string): Promise<void> {
	let brokersLeft: string[];
	try {
		// A `proc://` kill reached the project's daemon broker, which this process started and keeps open.
		brokersLeft = await closeProjectDaemonBrokers([dir]);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
	if (brokersLeft.length > 0) {
		throw new Error(`Daemon broker teardown: ${brokersLeft.join("; ")}`);
	}
}

afterEach(async () => {
	await manager.dispose();
	await removeTestDir(cwd);
});

it.skipIf(process.platform === "win32")(
	"allows a cancelled bash job to run its TERM cleanup",
	async () => {
		const script = path.join(cwd, "cleanup.sh");
		// The trap creates its file, then writes to it a moment later, as `printf … >> file` does in a shorter window.
		await Bun.write(
			script,
			"trap 'sleep 0.2; : >> cleaned; sleep 0.2; printf cleaned >> cleaned; exit 0' TERM\nprintf 'ready\\n'\nwhile :; do :; done\n",
		);
		const ready = Promise.withResolvers<void>();
		const result = await tool.execute(
			"term-cleanup",
			{ command: `sh ${JSON.stringify(script)}`, async: true, timeout: 0 },
			undefined,
			update => {
				if (update.content?.some(block => block.type === "text" && block.text.includes("ready"))) ready.resolve();
			},
		);
		await ready.promise;
		const id = result.details?.async?.jobId;
		if (!id) throw new Error("expected background job");
		// The first event for the file can be its creation, before the trap wrote to it: each event for it reads
		// the file, and the wait ends on its content, not on its creation.
		const cleanedPath = path.join(cwd, "cleaned");
		const watchAbort = new AbortController();
		const watcher = fs.watch(cwd, { signal: watchAbort.signal });
		const cleaned = (async () => {
			for await (const event of watcher) {
				if (event.filename !== "cleaned") continue;
				const text = await Bun.file(cleanedPath).text();
				if (text !== "") return text;
			}
			return "";
		})();
		// A real subprocess handles TERM; fake timers cannot bound its OS-level cleanup.
		const deadline = Promise.withResolvers<string>();
		const watchdog = setTimeout(() => {
			Bun.file(cleanedPath)
				.text()
				.then(deadline.resolve, () => deadline.resolve("UNKNOWN: no file after 3 s"));
		}, 3_000);
		try {
			const cancelled = await write.execute("cancel-cleanup", { path: `proc://${id}/kill` });
			expect(cancelled.details?.proc).toMatchObject({ cancelled: [{ id, status: "cancelled" }] });
			await manager.waitForAll();
			expect(await Promise.race([cleaned, deadline.promise])).toBe("cleaned");
		} finally {
			clearTimeout(watchdog);
			watchAbort.abort();
			await cleaned.catch(() => {});
		}
	},
	10_000,
);

it.skipIf(process.platform === "win32")("gives a background job the session identity", async () => {
	const sessionFile = path.join(cwd, "sessions", "bg.jsonl");
	const job = new BashTool({
		cwd,
		hasUI: false,
		getSessionFile: () => sessionFile,
		getSessionId: () => "session-bg",
		getSessionSpawns: () => "*",
		asyncJobManager: manager,
		settings: Settings.isolated({}),
	});
	const result = await job.execute("bg-env", {
		command: `printf '%s|%s|%s' "$PI_SESSION_ID" "$PI_SESSION_FILE" "$PI_TOOL_CALL_ID" > env.txt`,
		async: true,
	});
	if (!result.details?.async?.jobId) throw new Error("expected background job");
	await manager.waitForAll();
	const [id, file, callId] = (await Bun.file(path.join(cwd, "env.txt")).text()).split("|");
	expect(id).toBe("session-bg");
	expect(file).toBe(sessionFile);
	expect(callId).toBe("bg-env");
});

// The teardown itself: a real broker this process starts, and a request to it that fails during the teardown.
for (const rejects of [false, true]) {
	it(`removes the test directory and leaves no broker when the teardown request ${rejects ? "rejects" : "answers (control)"}`, async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-job-lifecycle-teardown-"));
		const client = await daemonClientForProject(dir);
		const identity = await client.request({ op: "ping" });
		const broker = identity.op === "ping" && identity.pid !== undefined ? Process.fromPid(identity.pid) : null;
		const injected = new Error("injected: the broker connection dropped during the teardown request");
		const request = rejects ? spyOn(client, "request").mockRejectedValueOnce(injected) : undefined;
		try {
			if (!broker || identity.op !== "ping" || broker.startMark !== identity.processStart) {
				throw new Error("UNKNOWN: the test's broker could not be pinned");
			}
			const outcome = await removeTestDir(dir).then(
				() => undefined,
				(error: unknown) => error,
			);
			expect({
				outcome,
				dirLeft: await fs.exists(dir),
				brokerRunning: broker.status() === ProcessStatus.Running,
			}).toEqual({ outcome: rejects ? injected : undefined, dirLeft: false, brokerRunning: false });
		} finally {
			request?.mockRestore();
			await fs.rm(dir, { recursive: true, force: true });
			if (broker && !(await broker.waitForExit({ timeoutMs: 10_000 }))) {
				await broker.terminate({ group: true, gracefulMs: 0, timeoutMs: 2_000 });
			}
		}
	}, 30_000);
}
