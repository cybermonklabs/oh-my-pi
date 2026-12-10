import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession, AsyncJobSnapshot } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

describe("AsyncJobManager ownership across concurrent top-level sessions", () => {
	// One network-free registry for every session: manager ownership is independent of model resolution.
	const kit = new LeanSessionKit("@pi-sdk-async-singleton-");
	const spawn = (extensions: ExtensionFactory[] = []) =>
		kit.start({ settings: Settings.isolated({ "bash.autoBackground.enabled": true }), extensions });

	afterEach(async () => {
		await kit.disposeSessions();
		AsyncJobManager.resetForTests();
	});
	afterAll(() => kit[Symbol.asyncDispose]());

	/** Starts a subagent with the root's job manager, as the task executor does. */
	function spawnSubagent(root: AgentSession) {
		return kit.start({
			parentTaskPrefix: "0-Sub",
			taskDepth: 1,
			agentId: "0-Sub",
			asyncJobManager: root.asyncJobManager,
		});
	}

	/** Registers jobs owned by this agent that run until `release` settles. */
	function registerHeldJobs(session: AgentSession, ownerId: string, count: number, release: Promise<void>): string[] {
		const manager = session.asyncJobManager!;
		const ids: string[] = [];
		for (let i = 0; i < count; i++) {
			ids.push(
				manager.register(
					"bash",
					`sleep 300 (${ownerId} ${i})`,
					async () => {
						await release;
						return "done";
					},
					{ ownerId },
				),
			);
		}
		return ids;
	}

	it("runs 101 background jobs between a root session with async.maxJobs 0 and a subagent under it", async () => {
		const root = await kit.start({ settings: Settings.isolated({ "async.maxJobs": 0 }) });
		const subagent = await spawnSubagent(root);
		const release = Promise.withResolvers<void>();
		try {
			expect(subagent.asyncJobManager).toBe(root.asyncJobManager!);
			const ids = [
				...registerHeldJobs(root, "Main", 50, release.promise),
				...registerHeldJobs(subagent, "0-Sub", 51, release.promise),
			];
			expect(root.asyncJobManager!.getRunningJobs().map(job => job.id)).toEqual(ids);
		} finally {
			release.resolve();
			await root.asyncJobManager!.waitForAll();
			await subagent.dispose();
			await root.dispose();
		}
	}, 60000);

	it("lets a root session's async.maxJobs above 100 cap it and its subagent", async () => {
		const root = await kit.start({ settings: Settings.isolated({ "async.maxJobs": 101 }) });
		const subagent = await spawnSubagent(root);
		const release = Promise.withResolvers<void>();
		try {
			registerHeldJobs(root, "Main", 50, release.promise);
			registerHeldJobs(subagent, "0-Sub", 51, release.promise);
			expect(root.asyncJobManager!.getRunningJobs()).toHaveLength(101);
			expect(() => registerHeldJobs(subagent, "0-Sub", 1, release.promise)).toThrow(
				"Background job limit reached (101)",
			);
		} finally {
			release.resolve();
			await root.asyncJobManager!.waitForAll();
			await subagent.dispose();
			await root.dispose();
		}
	}, 60000);

	it("still refuses the 101st background job of a root session and its subagent at the async.maxJobs default", async () => {
		const root = await spawn();
		const subagent = await spawnSubagent(root);
		const release = Promise.withResolvers<void>();
		try {
			registerHeldJobs(root, "Main", 50, release.promise);
			registerHeldJobs(subagent, "0-Sub", 50, release.promise);
			expect(() => registerHeldJobs(subagent, "0-Sub", 1, release.promise)).toThrow(
				"Background job limit reached (100)",
			);
			expect(root.asyncJobManager!.getRunningJobs()).toHaveLength(100);
		} finally {
			release.resolve();
			await root.asyncJobManager!.waitForAll();
			await subagent.dispose();
			await root.dispose();
		}
	}, 60000);

	it("does not cancel the primary session's running jobs when a secondary session disposes (#1923)", async () => {
		const primary = await spawn();
		const manager = AsyncJobManager.instance()!;
		const release = Promise.withResolvers<string>();
		const jobId = manager.register(
			"bash",
			"sleep",
			async ({ signal }) => {
				const aborted = Promise.withResolvers<void>();
				signal.addEventListener("abort", () => aborted.resolve(), { once: true });
				await Promise.race([release.promise, aborted.promise]);
				return signal.aborted ? "aborted" : "completed";
			},
			{ ownerId: "Main" },
		);
		expect(primary.getAsyncJobSnapshot()?.running.some(job => job.id === jobId)).toBe(true);

		const secondary = await spawn();
		expect(secondary.getAsyncJobSnapshot()?.running.some(job => job.id === jobId)).toBe(false);
		await secondary.dispose();

		expect(manager.getJob(jobId)?.status).toBe("running");
		release.resolve("done");
		await manager.waitForAll();
	}, 60000);

	it("exposes the owning session's jobs through a production extension context", async () => {
		let observed: AsyncJobSnapshot | null | undefined;
		const session = await spawn([
			pi =>
				pi.registerTool({
					name: "capture_async_job_snapshot",
					label: "Capture async job snapshot",
					description: "Capture the session-owned async job snapshot for this test.",
					parameters: type({}),
					approval: "read",
					async execute(_id, _params, _signal, _onUpdate, ctx) {
						observed = ctx.getAsyncJobSnapshot();
						return { content: [{ type: "text", text: "captured" }] };
					},
				}),
		]);
		const manager = AsyncJobManager.instance()!;
		const release = Promise.withResolvers<string>();
		const jobId = manager.register("bash", "extension snapshot test", () => release.promise, { ownerId: "Main" });
		try {
			await session.getToolByName("capture_async_job_snapshot")!.execute("call-snapshot", {});
			expect(observed?.running.some(job => job.id === jobId)).toBe(true);
		} finally {
			release.resolve("done");
			await manager.waitForAll();
		}
	}, 60000);

	it("clears a manager installed before a top-level session startup failure takes ownership", async () => {
		await expect(
			kit.create({
				settings: Settings.isolated({ "bash.autoBackground.enabled": true }),
				systemPrompt: () => {
					throw new Error("forced startup failure");
				},
			}),
		).rejects.toThrow("forced startup failure");
		expect(AsyncJobManager.instance()).toBeUndefined();

		const replacement = await spawn();
		expect(AsyncJobManager.instance()).toBeDefined();
		expect(replacement.getAsyncJobSnapshot()).not.toBeNull();
	}, 60000);
});
