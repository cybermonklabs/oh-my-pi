import { afterEach, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMemory } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import { describeHostWork } from "@oh-my-pi/pi-utils/host-work";
import { startFlakyHttpMcpServer } from "../fixtures/flaky-http-mcp";
import { useSessionHarness } from "../helpers/agent-session-8";

const harness = useSessionHarness();
const managers: AsyncJobManager[] = [];
const idle = { turnRunning: false, backgroundJobs: 0, earliestWakeup: null };

afterEach(async () => {
	for (const manager of managers.splice(0)) await manager.dispose({ timeoutMs: 1000 });
});

function actor() {
	const jobs = new AsyncJobManager({});
	managers.push(jobs);
	const sessionManager = SessionManager.inMemory(harness.cwd);
	const runner = new ExtensionRunner([], new ExtensionRuntime(), harness.cwd, sessionManager, harness.modelRegistry);
	const { session } = harness.create({
		sessionManager,
		settings: { "launch.enabled": false },
		config: { extensionRunner: runner, ownedAsyncJobManager: jobs, agentId: "Main" },
	});
	const ctx = runner.createContext();
	return { session, ctx };
}

it("reports the deadline and the in-flight request for a startup retry after a failed MCP header command", async () => {
	const { ctx } = await actor();
	const token = path.join(harness.cwd, "mcp-token");
	const enteredRetry = Promise.withResolvers<number>();
	const releaseRetry = Promise.withResolvers<void>();
	const timeout = 5_000;
	let retrying = false;
	const fixture = startFlakyHttpMcpServer({
		authorization: () => "Bearer ok",
		beforeRequest: async request => {
			if (!retrying || request.method !== "POST") return;
			enteredRetry.resolve(Date.now());
			await releaseRetry.promise;
		},
	});
	let armed: { fire: () => void; delay: number; armedAt: number } | undefined;
	const manager = new MCPManager(harness.cwd, undefined, undefined, undefined, {
		retryBaseMs: 15_000,
		retryMaxMs: 30_000,
		setTimer: (fire, delay) => {
			armed = { fire, delay, armedAt: Date.now() };
			return () => {
				armed = undefined;
			};
		},
	});
	try {
		expect(ctx.pendingWork()).toEqual(idle);
		const beforeStartup = Date.now();
		await manager.connectServers(
			{ flaky: { type: "http", url: fixture.url, timeout, headers: { Authorization: `!cat '${token}'` } } },
			{},
			undefined,
			0,
		);
		expect((await manager.waitForStartup(0)).failed).toEqual([
			{ name: "flaky", error: expect.stringContaining("401") },
		]);
		if (!armed) throw new Error("MCP startup did not arm a retry");
		const retry = armed;
		expect(retry.delay).toBe(15_000);
		const scheduledWork = ctx.pendingWork();
		const scheduledHostWork = describeHostWork();

		await Bun.write(token, "Bearer ok");
		retrying = true;
		const retryStartedAt = Date.now();
		retry.fire();
		const requestEnteredAt = await enteredRetry.promise;
		const requestWork = ctx.pendingWork();
		const requestHostWork = describeHostWork();
		const attempt = manager.reconnectServer("flaky");
		releaseRetry.resolve();
		expect(await attempt).not.toBeNull();
		expect({ reading: ctx.pendingWork(), pending: describeHostWork() }).toEqual({ reading: idle, pending: [] });

		const deadline = Date.parse(scheduledWork.earliestWakeup ?? "");
		const requestDeadline = Date.parse(requestWork.earliestWakeup ?? "");
		const requestTimeoutScheduled =
			requestDeadline >= retryStartedAt + timeout && requestDeadline <= requestEnteredAt + timeout;
		const wakeScheduled = deadline >= beforeStartup + retry.delay && deadline <= retry.armedAt + retry.delay;
		expect({
			wakeScheduled,
			requestWork: { ...requestWork, earliestWakeup: requestTimeoutScheduled },
			hostWork:
				!wakeScheduled || !requestTimeoutScheduled
					? { scheduled: scheduledHostWork, request: requestHostWork }
					: undefined,
		}).toEqual({
			wakeScheduled: true,
			requestWork: { turnRunning: true, backgroundJobs: 0, earliestWakeup: true },
			hostWork: undefined,
		});
	} finally {
		releaseRetry.resolve();
		await manager.disconnectAll();
		fixture.stop();
		await disposeLocalMcpHost();
	}
}, 15_000);

it("reports work while /clear holds an idle transcript save", async () => {
	const { session, ctx } = await actor();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const reset = SessionMemory.prototype.resetContextForNewTranscript;
	vi.spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(async function (
		this: SessionMemory,
	) {
		entered.resolve();
		await release.promise;
		await reset.call(this);
	});
	expect(ctx.pendingWork()).toEqual(idle);
	const clearing = session.resetSessionContext();
	try {
		await entered.promise;
		let saved = false;
		session.recordIdle({
			save: () => {
				saved = true;
			},
		});
		expect(saved).toBe(false);
		const during = ctx.pendingWork();
		release.resolve();
		await clearing;
		expect(saved).toBe(true);
		expect(ctx.pendingWork()).toEqual(idle);
		expect(during).toEqual({ turnRunning: true, backgroundJobs: 0, earliestWakeup: null });
	} finally {
		release.resolve();
		await clearing;
	}
}, 15_000);
