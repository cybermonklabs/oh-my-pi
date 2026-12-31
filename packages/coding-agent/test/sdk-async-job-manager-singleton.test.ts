import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AsyncJobSnapshot } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

describe("AsyncJobManager ownership across concurrent top-level sessions", () => {
	// One network-free registry for every session: manager ownership is independent of model resolution.
	const kit = new LeanSessionKit("pi-sdk-async-singleton-");
	const spawn = (extensions: ExtensionFactory[] = []) => kit.start({ settings: Settings.isolated(), extensions });

	afterEach(async () => {
		await kit.disposeSessions();
		AsyncJobManager.resetForTests();
	});
	afterAll(() => kit[Symbol.asyncDispose]());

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

	it.each([0, 101])(
		"async.maxJobs at %d lets 101 jobs run, and bash start one with &",
		async maxJobs => {
			const session = await kit.start({ settings: Settings.isolated({ "async.maxJobs": maxJobs }) });
			const manager = session.asyncJobManager!;
			const release = Promise.withResolvers<string>();
			try {
				const bash = await session
					.getToolByName("bash")!
					.execute("call-bash", { command: "sleep 60 & echo started" });
				expect(JSON.stringify(bash.content)).toContain("started");
				expect(manager.getRunningJobs()).toHaveLength(1);
				for (let i = 0; i < 100; i++) manager.register("bash", "held", () => release.promise, { ownerId: "Main" });
				expect(manager.getRunningJobs()).toHaveLength(101);
			} finally {
				release.resolve("done");
				for (const job of manager.getRunningJobs()) manager.cancel(job.id);
				await manager.waitForAll();
			}
		},
		60000,
	);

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
				settings: Settings.isolated(),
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
