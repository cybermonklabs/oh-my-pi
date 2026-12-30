import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { setSupersededKernelGraceMs } from "../../src/eval/superseded-reclaim";
import { createKernelSessionRegistry, type KernelSession } from "../../src/eval/kernel-session-registry";

interface TestOptions {
	sessionId?: string;
	kernelOwnerId?: string;
	interpreter?: string;
	reset?: boolean;
	signal?: AbortSignal;
	deadlineMs?: number;
	claimKernelRestartNotice?: () => boolean;
}

interface TestResult {
	cancelled: boolean;
	value: string;
}

class TestCancelledError extends Error {
	constructor(readonly timedOut: boolean) {
		super(timedOut ? "timed out" : "cancelled");
		this.name = "TestCancelledError";
	}
}

class FakeKernel {
	alive = true;
	shutdowns = 0;
	pendingWork = false;
	readonly executions: string[] = [];

	constructor(readonly index: number) {}

	isAlive(): boolean {
		return this.alive;
	}

	hasPendingWork(): boolean {
		return this.pendingWork;
	}

	async shutdown(): Promise<{ confirmed: boolean }> {
		this.alive = false;
		this.shutdowns += 1;
		return { confirmed: true };
	}
}

type ExecuteFakeKernel = (kernel: FakeKernel, code: string, options: TestOptions) => Promise<TestResult>;
type StartFakeKernel = (kernel: FakeKernel, options: TestOptions) => Promise<void>;

function createFakeRegistry(executeWithKernel: ExecuteFakeKernel, onStartKernel?: StartFakeKernel) {
	const kernels: FakeKernel[] = [];
	const registry = createKernelSessionRegistry<FakeKernel, TestOptions, TestResult, KernelSession<FakeKernel>>({
		languageLabel: "Test",
		cancelledErrorClass: TestCancelledError,
		buildSessionKey: (sessionId, _cwd, options) => `${sessionId}\0${options.interpreter ?? ""}`,
		createSession: session => session,
		startKernel: async (_cwd, options) => {
			const kernel = new FakeKernel(kernels.length);
			kernels.push(kernel);
			await onStartKernel?.(kernel, options);
			return kernel;
		},
		executeWithKernel,
	});
	const run = (code: string, options: TestOptions) => registry.executeOnSession(code, "/tmp", options);
	return { kernels, registry, run };
}

/** Kernels in `deadAtStart` start dead; starting each kernel in `gated` blocks until its gate is released. */
function gatedRegistry(executeWithKernel: ExecuteFakeKernel, deadAtStart = [0], gated = [1]) {
	const gates = new Map(
		gated.map(index => [index, { started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }]),
	);
	const startOptions: TestOptions[] = [];
	const fake = createFakeRegistry(executeWithKernel, async (kernel, options) => {
		startOptions[kernel.index] = options;
		if (deadAtStart.includes(kernel.index)) kernel.alive = false;
		const gate = gates.get(kernel.index);
		if (!gate) return;
		gate.started.resolve();
		await gate.release.promise;
	});
	const gate = (index = gated[0]!) => gates.get(index)!;
	return {
		...fake,
		startOptions,
		started: (index?: number) => gate(index).started.promise,
		release: (index?: number) => gate(index).release.resolve(),
		async [Symbol.asyncDispose]() {
			for (const { release } of gates.values()) release.resolve();
			await fake.registry.disposeAll();
		},
	};
}

const echo: ExecuteFakeKernel = async (_kernel, code) => ({ cancelled: false, value: code });

async function expectCancelled(execution: Promise<unknown>, timedOut = false): Promise<void> {
	await expect(execution).rejects.toBeInstanceOf(TestCancelledError);
	await expect(execution).rejects.toMatchObject({ timedOut });
}

/** Whether `promise` settles before the event loop's next turn. */
async function settlesThisTurn(promise: Promise<unknown>): Promise<boolean> {
	const nextTurn = Promise.withResolvers<void>();
	setImmediate(nextTurn.resolve);
	return Promise.race([promise.then(() => true), nextTurn.promise.then(() => false)]);
}

describe("kernel session recovery", () => {
	it("preserves partial output without replaying side effects and recovers on the next call", async () => {
		const effects: string[] = [];
		await using fake = gatedRegistry(
			async (kernel, code) => {
				effects.push(code);
				if (kernel.index > 0) return { cancelled: false, value: "new cell completed" };
				kernel.alive = false;
				return { cancelled: true, value: "partial output before death" };
			},
			[],
			[],
		);
		expect(await fake.run("first effect", { sessionId: "recovery" })).toEqual({
			cancelled: true,
			value: "partial output before death",
		});
		expect(fake.kernels).toHaveLength(1);
		expect(await fake.run("next effect", { sessionId: "recovery" })).toEqual({
			cancelled: false,
			value: "new cell completed",
		});
		expect(effects).toEqual(["first effect", "next effect"]);
		expect(fake.kernels[0]?.shutdowns).toBe(1);
	});

	it("coalesces concurrent recovery before dispatch to a dead kernel", async () => {
		const executions: string[] = [];
		await using fake = gatedRegistry(async (kernel, code) => {
			executions.push(code);
			return echo(kernel, code, {});
		});
		const first = fake.run("first", { sessionId: "concurrent" });
		await fake.started();
		const second = fake.run("second", { sessionId: "concurrent" });
		fake.release();
		expect(await Promise.all([first, second])).toEqual([
			{ cancelled: false, value: "first" },
			{ cancelled: false, value: "second" },
		]);
		expect(executions.sort()).toEqual(["first", "second"]);
		expect(fake.kernels).toHaveLength(2);
		expect(fake.kernels[0]?.shutdowns).toBe(1);
	});

	it("does not replay a stale execution after a newer call replaces its dead kernel", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const effects: string[] = [];
		await using fake = gatedRegistry(
			async (kernel, code) => {
				effects.push(code);
				if (code !== "old") return { cancelled: false, value: "new result" };
				kernel.alive = false;
				started.resolve();
				await release.promise;
				return { cancelled: true, value: "old partial output" };
			},
			[],
			[],
		);
		const old = fake.run("old", { sessionId: "stale" });
		await started.promise;
		expect(await fake.run("new", { sessionId: "stale" })).toEqual({ cancelled: false, value: "new result" });
		release.resolve();
		expect(await old).toEqual({ cancelled: true, value: "old partial output" });
		expect(effects).toEqual(["old", "new"]);
	});

	it("keeps a shared replacement alive when its initiating caller aborts", async () => {
		const controller = new AbortController();
		const executions: Array<{ code: string; kernel: number }> = [];
		await using fake = gatedRegistry(async (kernel, code) => {
			executions.push({ code, kernel: kernel.index });
			return { cancelled: false, value: `recovered ${code}` };
		});
		const first = fake.run("first", {
			sessionId: "independent-recovery",
			signal: controller.signal,
			deadlineMs: Date.now() + 60_000,
		});
		await fake.started();
		const second = fake.run("second", { sessionId: "independent-recovery" });
		await Promise.resolve();
		controller.abort(new Error("cancelled by caller"));

		await expectCancelled(first);
		// The replacement is shared, so it must not inherit the initiating caller's signal or deadline.
		expect(fake.startOptions[1]?.signal).toBeUndefined();
		expect(fake.startOptions[1]?.deadlineMs).toBeUndefined();

		fake.release();
		expect(await second).toEqual({ cancelled: false, value: "recovered second" });
		expect(executions).toEqual([{ code: "second", kernel: 1 }]);
		expect(fake.kernels[0]?.shutdowns).toBe(1);
	});

	it("does not dispatch a cell when the caller aborts during replacement", async () => {
		const controller = new AbortController();
		const executions: number[] = [];
		await using fake = gatedRegistry(async kernel => {
			executions.push(kernel.index);
			return { cancelled: true, value: "cancelled" };
		});
		const execution = fake.run("code", { sessionId: "abort-during-replacement", signal: controller.signal });
		await fake.started();
		controller.abort(new Error("cancelled by caller"));
		fake.release();

		await expectCancelled(execution);
		expect(executions).toEqual([]);
		expect(fake.kernels).toHaveLength(2);
	});

	it.each([
		{ name: "the caller aborted", abort: true, deadlineMs: undefined },
		{ name: "its deadline passed", abort: false, deadlineMs: Date.now() - 1 },
	])("preserves a dead-kernel cancellation without retrying when $name", async ({ abort, deadlineMs }) => {
		const controller = new AbortController();
		const executions: number[] = [];
		await using fake = gatedRegistry(
			async kernel => {
				executions.push(kernel.index);
				kernel.alive = false;
				if (abort) controller.abort(new Error("cancelled by caller"));
				return { cancelled: true, value: "partial output" };
			},
			[],
			[],
		);
		expect(await fake.run("code", { sessionId: "no-retry", signal: controller.signal, deadlineMs })).toEqual({
			cancelled: true,
			value: "partial output",
		});
		expect(executions).toEqual([0]);
		expect(fake.kernels).toHaveLength(1);
	});

	it("times out while acquiring a replacement without dispatching the cell", async () => {
		const executions: string[] = [];
		await using fake = gatedRegistry(async (kernel, code) => {
			executions.push(code);
			return echo(kernel, code, {});
		});
		const execution = fake.run("expired", { sessionId: "deadline", deadlineMs: Date.now() + 200 });
		await fake.started();
		await expectCancelled(execution, true);
		expect(executions).toEqual([]);
		fake.release();
		expect(await fake.run("next", { sessionId: "deadline" })).toEqual({ cancelled: false, value: "next" });
		expect(executions).toEqual(["next"]);
	});

	it("surfaces uncertain completion after an exception without replaying effects", async () => {
		const effects: string[] = [];
		const failure = new Error("transport closed");
		await using fake = gatedRegistry(
			async (kernel, code) => {
				effects.push(code);
				if (kernel.index > 0) return { cancelled: false, value: "recovered" };
				kernel.alive = false;
				throw failure;
			},
			[],
			[],
		);
		await expect(fake.run("first", { sessionId: "throw" })).rejects.toMatchObject({
			cause: failure,
			message: expect.stringContaining("completion is uncertain"),
		});
		expect(await fake.run("next", { sessionId: "throw" })).toEqual({ cancelled: false, value: "recovered" });
		expect(effects).toEqual(["first", "next"]);
	});

	it("keeps disposeAll pending until an in-flight replacement shuts down", async () => {
		const controller = new AbortController();
		await using fake = gatedRegistry(async () => ({ cancelled: true, value: "kernel died" }));
		const execution = fake.run("code", { sessionId: "dispose-all-replacement", signal: controller.signal });
		await fake.started();
		controller.abort(new Error("caller left"));
		await expectCancelled(execution);

		const disposal = fake.registry.disposeAll();
		expect(await settlesThisTurn(disposal)).toBe(false);
		expect(fake.kernels[1]?.shutdowns).toBe(0);

		fake.release();
		await disposal;
		expect(fake.kernels[1]?.shutdowns).toBe(1);
		expect(fake.kernels[1]?.alive).toBe(false);
	});

	it("keeps last-owner disposal pending for its replacement without awaiting another owner", async () => {
		await using fake = gatedRegistry(async () => ({ cancelled: true, value: "kernel died" }), [0, 2], [1, 3]);
		for (const [owner, replacement] of [
			["target", 1],
			["unrelated", 3],
		] as const) {
			const controller = new AbortController();
			const execution = fake.run(owner, {
				sessionId: `${owner}-session`,
				kernelOwnerId: `${owner}-owner`,
				signal: controller.signal,
			});
			await fake.started(replacement);
			controller.abort(new Error(`${owner} caller left`));
			await expectCancelled(execution);
		}

		const disposal = fake.registry.disposeByOwner("target-owner");
		expect(await settlesThisTurn(disposal)).toBe(false);
		expect(fake.kernels[1]?.shutdowns).toBe(0);
		fake.release(1);
		expect(await settlesThisTurn(disposal)).toBe(true);
		expect(fake.kernels[1]).toMatchObject({ shutdowns: 1, alive: false });
		expect(fake.kernels[3]).toMatchObject({ shutdowns: 0, alive: true });
	});
});

describe("kernel restart notice claim", () => {
	/** A cell in `failBeforeStart` throws before claiming (as a failing prelude does); one in `failAfterStart` claims, then throws. */
	function claimingRegistry(options?: {
		unconfirmedShutdown?: boolean;
		failBeforeStart?: string[];
		failAfterStart?: string[];
	}) {
		const fake = createFakeRegistry(
			async (_kernel, code, runOptions) => {
				if (options?.failBeforeStart?.includes(code)) throw new Error(`${code}: prelude failed`);
				const restarted = runOptions.claimKernelRestartNotice?.() ?? false;
				if (options?.failAfterStart?.includes(code)) throw new Error(`${code}: failed after start`);
				return { cancelled: false, value: restarted ? "notice" : "none" };
			},
			async kernel => {
				if (!options?.unconfirmedShutdown) return;
				kernel.shutdown = async () => {
					kernel.alive = false;
					kernel.shutdowns += 1;
					return { confirmed: false };
				};
			},
		);
		return {
			...fake,
			cell: async (code: string, extra?: Partial<TestOptions>): Promise<string> =>
				(await fake.run(code, { sessionId: "claimed", ...extra })).value,
			async [Symbol.asyncDispose]() {
				for (const kernel of fake.kernels) kernel.shutdown = FakeKernel.prototype.shutdown;
				await fake.registry.disposeAll();
			},
		};
	}

	it("gives the notice to the first cell on a replacement for a kernel that died between cells, once", async () => {
		await using fake = claimingRegistry();
		expect(await fake.cell("first")).toBe("none");
		expect(await fake.cell("second")).toBe("none");
		fake.kernels[0]!.alive = false;
		expect(await fake.cell("after death")).toBe("notice");
		expect(await fake.cell("after notice")).toBe("none");
		expect(fake.kernels).toHaveLength(2);
	});

	it("leaves the notice for the next cell when a cell fails before it starts", async () => {
		await using fake = claimingRegistry({ failBeforeStart: ["prelude"] });
		expect(await fake.cell("first")).toBe("none");
		fake.kernels[0]!.alive = false;
		await expect(fake.cell("prelude")).rejects.toThrow("prelude failed");
		expect(await fake.cell("next")).toBe("notice");
		expect(await fake.cell("after notice")).toBe("none");
	});

	it("does not hand the notice back when the cell that claimed it throws after it starts", async () => {
		await using fake = claimingRegistry({ failAfterStart: ["throws"] });
		expect(await fake.cell("first")).toBe("none");
		fake.kernels[0]!.alive = false;
		await expect(fake.cell("throws")).rejects.toThrow("failed after start");
		expect(await fake.cell("next")).toBe("none");
	});

	it.each([false, true])(
		"gives the notice when a session is recreated after disposeByOwner (unconfirmed shutdown: %p)",
		async unconfirmedShutdown => {
			await using fake = claimingRegistry({ unconfirmedShutdown });
			const owned = { kernelOwnerId: "owner" };
			expect(await fake.cell("first", owned)).toBe("none");
			await fake.registry.disposeByOwner("owner");
			expect(fake.kernels[0]?.alive).toBe(false);
			expect(await fake.cell("after disposal", owned)).toBe("notice");
			expect(await fake.cell("after notice", owned)).toBe("none");
			expect(fake.kernels).toHaveLength(2);
		},
	);

	it("gives no notice after disposeAll or an explicit reset", async () => {
		await using fake = claimingRegistry();
		expect(await fake.cell("first")).toBe("none");
		await fake.registry.disposeAll();
		expect(await fake.cell("after disposeAll")).toBe("none");
		expect(await fake.cell("reset", { reset: true })).toBe("none");
		expect(fake.kernels).toHaveLength(3);
	});
});

// These kernels are in-memory fakes, so advance only the host's reclaim clock.
const TEST_GRACE_MS = 50;

function settleGrace(): Promise<void> {
	vi.advanceTimersByTime(TEST_GRACE_MS);
	return Promise.resolve();
}

describe("kernel session reclamation", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		setSupersededKernelGraceMs(TEST_GRACE_MS);
	});
	afterEach(() => {
		setSupersededKernelGraceMs();
		vi.useRealTimers();
	});

	it("shuts down the kernel an owner left behind under another session key", async () => {
		const { kernels, registry } = createFakeRegistry(async (_kernel, code) => ({ cancelled: false, value: code }));
		try {
			await registry.executeOnSession("in first dir", "/tmp/a", {
				sessionId: "left-behind:cwd:/tmp/a",
				kernelOwnerId: "agent-session:one",
			});
			await registry.executeOnSession("in second dir", "/tmp/b", {
				sessionId: "left-behind:cwd:/tmp/b",
				kernelOwnerId: "agent-session:one",
			});
			expect(kernels).toHaveLength(2);
			expect(kernels[0]?.alive).toBe(true);
			await settleGrace();
			expect(kernels[0]?.shutdowns).toBe(1);
			expect(kernels[0]?.alive).toBe(false);
			expect(kernels[1]?.alive).toBe(true);
		} finally {
			await registry.disposeAll();
		}
	});

	it("keeps a kernel that is still running a cell for the same owner", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { kernels, registry } = createFakeRegistry(async (kernel, code) => {
			if (kernel.index !== 0) return { cancelled: false, value: code };
			kernel.pendingWork = true;
			started.resolve();
			await release.promise;
			kernel.pendingWork = false;
			return { cancelled: false, value: code };
		});
		try {
			const slow = registry.executeOnSession("slow cell", "/tmp/a", {
				sessionId: "still-busy:cwd:/tmp/a",
				kernelOwnerId: "agent-session:one",
			});
			// Only once the cell is running is the first session registered and
			// its kernel reporting pending work, so the guard is actually asked.
			await started.promise;
			await registry.executeOnSession("next dir", "/tmp/b", {
				sessionId: "still-busy:cwd:/tmp/b",
				kernelOwnerId: "agent-session:one",
			});
			await settleGrace();
			expect(kernels[0]?.shutdowns).toBe(0);
			expect(kernels[0]?.alive).toBe(true);
			release.resolve();
			expect(await slow).toEqual({ cancelled: false, value: "slow cell" });
		} finally {
			release.resolve();
			await registry.disposeAll();
		}
	});

	it("keeps a kernel a borrower holds, and reclaims it once the borrow is released", async () => {
		const { kernels, registry } = createFakeRegistry(async (_kernel, code) => ({ cancelled: false, value: code }));
		try {
			await registry.executeOnSession("first dir", "/tmp/a", {
				sessionId: "borrowed:cwd:/tmp/a",
				kernelOwnerId: "agent-session:one",
			});
			const release = registry.borrowSession("/tmp/a", { sessionId: "borrowed:cwd:/tmp/a" });
			await registry.executeOnSession("second dir", "/tmp/b", {
				sessionId: "borrowed:cwd:/tmp/b",
				kernelOwnerId: "agent-session:one",
			});
			await settleGrace();
			expect(kernels[0]?.shutdowns).toBe(0);
			expect(kernels[0]?.alive).toBe(true);

			release();
			await registry.executeOnSession("third cell", "/tmp/b", {
				sessionId: "borrowed:cwd:/tmp/b",
				kernelOwnerId: "agent-session:one",
			});
			await settleGrace();
			expect(kernels[0]?.shutdowns).toBe(1);
			expect(kernels[0]?.alive).toBe(false);
		} finally {
			await registry.disposeAll();
		}
	});

	it("keeps a superseded kernel and its state when the owner returns inside the grace", async () => {
		setSupersededKernelGraceMs(60_000);
		const { kernels, registry } = createFakeRegistry(async (kernel, code) => {
			kernel.executions.push(code);
			return { cancelled: false, value: code };
		});
		try {
			await registry.executeOnSession("in first dir", "/tmp/a", {
				sessionId: "roundtrip:cwd:/tmp/a",
				kernelOwnerId: "agent-session:one",
			});
			await registry.executeOnSession("in second dir", "/tmp/b", {
				sessionId: "roundtrip:cwd:/tmp/b",
				kernelOwnerId: "agent-session:one",
			});
			await registry.executeOnSession("back in first dir", "/tmp/a", {
				sessionId: "roundtrip:cwd:/tmp/a",
				kernelOwnerId: "agent-session:one",
			});
			// Same kernel, so the namespace the first cell built is still there.
			expect(kernels).toHaveLength(2);
			expect(kernels[0]?.executions).toEqual(["in first dir", "back in first dir"]);
			expect(kernels[0]?.shutdowns).toBe(0);
		} finally {
			await registry.disposeAll();
		}
	});

	it("shuts a superseded kernel down even if its dispose arrives first", async () => {
		setSupersededKernelGraceMs(60_000);
		const { kernels, registry } = createFakeRegistry(async (_kernel, code) => ({ cancelled: false, value: code }));
		await registry.executeOnSession("in first dir", "/tmp/a", {
			sessionId: "disposed:cwd:/tmp/a",
			kernelOwnerId: "agent-session:one",
		});
		await registry.executeOnSession("in second dir", "/tmp/b", {
			sessionId: "disposed:cwd:/tmp/b",
			kernelOwnerId: "agent-session:one",
		});
		expect(kernels[0]?.alive).toBe(true);
		await registry.disposeAll();
		expect(kernels[0]?.alive).toBe(false);
		expect(kernels[1]?.alive).toBe(false);
	});

	it("keeps a kernel a concurrent cell of the same owner is still acquiring", async () => {
		const { kernels, registry } = createFakeRegistry(async (kernel, code) => {
			kernel.executions.push(code);
			return { cancelled: false, value: code };
		});
		try {
			await registry.executeOnSession("warm the first dir", "/tmp/a", {
				sessionId: "racing:cwd:/tmp/a",
				kernelOwnerId: "agent-session:one",
			});
			// Both start in one tick: the first is inside its acquire when the
			// second reclaims, which is exactly the window a hold must cover.
			const inFirstDir = registry.executeOnSession("first dir", "/tmp/a", {
				sessionId: "racing:cwd:/tmp/a",
				kernelOwnerId: "agent-session:one",
			});
			const inSecondDir = registry.executeOnSession("second dir", "/tmp/b", {
				sessionId: "racing:cwd:/tmp/b",
				kernelOwnerId: "agent-session:one",
			});
			// The first cell must run to completion on the kernel it acquired,
			// not come back cancelled because the second reclaimed it mid-flight.
			expect(await inFirstDir).toEqual({ cancelled: false, value: "first dir" });
			expect(await inSecondDir).toEqual({ cancelled: false, value: "second dir" });
			expect(kernels[0]?.executions).toEqual(["warm the first dir", "first dir"]);
		} finally {
			await registry.disposeAll();
		}
	});

	it("reclaims nothing when the caller has no explicit owner id", async () => {
		const { kernels, registry } = createFakeRegistry(async (_kernel, code) => ({ cancelled: false, value: code }));
		try {
			await registry.executeOnSession("first dir", "/tmp/a", { sessionId: "anonymous" });
			await registry.executeOnSession("second dir", "/tmp/b", { sessionId: "anonymous:other" });
			await settleGrace();
			expect(kernels[0]?.shutdowns).toBe(0);
			expect(kernels[0]?.alive).toBe(true);
		} finally {
			await registry.disposeAll();
		}
	});

	it("keeps a kernel a second owner still holds", async () => {
		const { kernels, registry } = createFakeRegistry(async (_kernel, code) => ({ cancelled: false, value: code }));
		try {
			const shared = { sessionId: "co-owned:cwd:/tmp/a" };
			await registry.executeOnSession("first owner", "/tmp/a", {
				...shared,
				kernelOwnerId: "agent-session:one",
			});
			await registry.executeOnSession("second owner", "/tmp/a", {
				...shared,
				kernelOwnerId: "agent-session:two",
			});
			await registry.executeOnSession("first owner moves", "/tmp/b", {
				sessionId: "co-owned:cwd:/tmp/b",
				kernelOwnerId: "agent-session:one",
			});
			await settleGrace();
			expect(kernels).toHaveLength(2);
			expect(kernels[0]?.shutdowns).toBe(0);
			expect(kernels[0]?.alive).toBe(true);
		} finally {
			await registry.disposeAll();
		}
	});

	it("borrows the selected interpreter's kernel while the same owner uses another interpreter", async () => {
		const { kernels, registry } = createFakeRegistry(echo);
		const options = { sessionId: "interpreters", kernelOwnerId: "owner", interpreter: "/python-a" };
		try {
			await registry.executeOnSession("define tool", "/cwd", options);
			const release = registry.borrowSession("/cwd", options);
			const moved = { ...options, interpreter: "/python-b" };
			await registry.executeOnSession("other interpreter", "/cwd", moved);
			await settleGrace();
			expect(kernels[0]?.shutdowns).toBe(0);
			release();
			release();
			await registry.executeOnSession("after release", "/cwd", moved);
			await settleGrace();
			expect(kernels[0]?.shutdowns).toBe(1);
			expect(kernels[1]?.alive).toBe(true);
		} finally {
			await registry.disposeAll();
		}
	});

	it("keeps a runner with a pending request after its acquiring cell has returned", async () => {
		const { kernels, registry } = createFakeRegistry(echo);
		const options = { sessionId: "pending", kernelOwnerId: "owner" };
		try {
			await registry.executeOnSession("first", "/cwd", options);
			kernels[0]!.pendingWork = true;
			const moved = { ...options, sessionId: "elsewhere" };
			await registry.executeOnSession("second", "/cwd", moved);
			await settleGrace();
			expect(kernels[0]?.shutdowns).toBe(0);
			kernels[0]!.pendingWork = false;
			await registry.executeOnSession("request settled", "/cwd", moved);
			await settleGrace();
			expect(kernels[0]?.shutdowns).toBe(1);
		} finally {
			await registry.disposeAll();
		}
	});
});
