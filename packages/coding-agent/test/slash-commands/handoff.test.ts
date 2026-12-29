import { describe, expect, it, vi } from "bun:test";
import {
	MaintenanceBusyError,
	type ManualPass,
	type SessionHandoffOptions,
} from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { FailuresAfterCommit } from "@oh-my-pi/pi-coding-agent/session/failures-after-commit";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import { fakeManualPasses } from "../helpers/fake-manual-pass";

function acpRuntime({
	isStreaming = false,
	handoffResult,
	handoffError,
}: {
	isStreaming?: boolean;
	handoffResult?: unknown;
	handoffError?: Error;
}) {
	const passes = fakeManualPasses();
	const handoff = vi.fn(async (_instructions?: string, _options?: SessionHandoffOptions & { pass?: ManualPass }) => {
		if (handoffError) throw handoffError;
		return handoffResult;
	});
	const output = vi.fn();
	// An ACP client's command, as the ACP agent's runtime marks it: input from outside the session, recorded as the
	// ACP client's pass.
	const runtime = {
		session: { isStreaming, handoff, beginManualPass: passes.beginManualPass },
		output,
		origin: "outside",
		maintenanceInitiator: "acp-slash",
	} as unknown as SlashCommandRuntime;
	return { handoff, output, runtime, passes };
}

describe("/handoff dispatch (ACP)", () => {
	it("refuses to hand off while streaming, before it takes the session", async () => {
		const h = acpRuntime({ isStreaming: true });
		await executeAcpBuiltinSlashCommand("/handoff", h.runtime);
		expect(h.handoff).not.toHaveBeenCalled();
		expect(h.passes.passes).toEqual([]);
		expect((h.output.mock.calls[0]?.[0] as string) ?? "").toContain("before handing off");
	});

	it("refuses as a notice, not a failure, while another handoff holds the session", async () => {
		const h = acpRuntime({});
		h.passes.refuseWith = new MaintenanceBusyError("A handoff is already in progress");
		const result = await executeAcpBuiltinSlashCommand("/handoff", h.runtime);
		expect(h.handoff).not.toHaveBeenCalled();
		expect(h.output.mock.calls).toEqual([["A handoff is already in progress; try /handoff again when it ends."]]);
		expect(result).toEqual({ consumed: true });
	});

	it("takes the session's record as the host's pass and passes focus instructions through, undefined when bare", async () => {
		const h1 = acpRuntime({ handoffResult: { document: "doc" } });
		await executeAcpBuiltinSlashCommand("/handoff focus on auth", h1.runtime);
		const [pass] = h1.passes.passes;
		expect({ kind: pass?.kind, initiator: pass?.initiator }).toEqual({ kind: "handoff", initiator: "acp-slash" });
		expect(h1.handoff).toHaveBeenCalledWith("focus on auth", {
			origin: "outside",
			pass,
			failuresAfterCommit: expect.any(FailuresAfterCommit),
		});

		const h2 = acpRuntime({ handoffResult: { document: "doc" } });
		await executeAcpBuiltinSlashCommand("/handoff", h2.runtime);
		expect(h2.handoff).toHaveBeenCalledWith(undefined, {
			origin: "outside",
			pass: h2.passes.passes[0],
			failuresAfterCommit: expect.any(FailuresAfterCommit),
		});
	});

	it("leaves the RPC command queue free while handoff generation runs, holding the session from the dispatch", async () => {
		const handoffStarted = Promise.withResolvers<void>();
		const handoffFinished = Promise.withResolvers<{ document: string }>();
		const h = acpRuntime({});
		h.handoff.mockImplementation(async () => {
			handoffStarted.resolve();
			return await handoffFinished.promise;
		});
		const backgroundTasks: Promise<void>[] = [];
		h.runtime.runCommandInBackground = task => {
			backgroundTasks.push(task());
		};

		const result = await executeAcpBuiltinSlashCommand("/handoff", h.runtime);
		await handoffStarted.promise;
		expect(result).toEqual({ consumed: true });
		expect(h.output).not.toHaveBeenCalled();
		expect(h.passes.current).toBe(h.passes.passes[0]);

		handoffFinished.resolve({ document: "doc" });
		await Promise.all(backgroundTasks);
		expect(h.output).toHaveBeenCalledWith("Context handed off and compacted in place.");
	});

	it("reports success as a single line and never reports a saved path", async () => {
		// `SessionHandoff` only writes the document to disk under
		// `options.autoTriggered`, which the user-invoked path never passes, so
		// `savedPath` is unreachable here even when the type allows it.
		const h = acpRuntime({ handoffResult: { document: "doc", savedPath: "/tmp/handoff.md" } });
		await executeAcpBuiltinSlashCommand("/handoff", h.runtime);
		expect(h.output).toHaveBeenCalledTimes(1);
		expect(h.output).toHaveBeenCalledWith("Context handed off and compacted in place.");
	});

	it("reports cancellation when the handoff resolves undefined", async () => {
		const h = acpRuntime({ handoffResult: undefined });
		await executeAcpBuiltinSlashCommand("/handoff", h.runtime);
		expect(h.output).toHaveBeenCalledWith("Handoff cancelled.");
	});

	it("reports cancellation without the failed prefix when the handoff throws cancellation", async () => {
		const h = acpRuntime({ handoffError: new Error("Handoff cancelled") });
		await executeAcpBuiltinSlashCommand("/handoff", h.runtime);
		expect(h.output).toHaveBeenCalledWith("Handoff cancelled.");
	});

	it("stays silent when the owning turn was cancelled by the user", async () => {
		// ACP `session/cancel` aborts with USER_INTERRUPT_LABEL, which
		// `throwIfHandoffAborted` rethrows verbatim. The turn has already
		// resolved as `cancelled`, so any output here would be an out-of-turn
		// chunk reporting a false failure.
		const h = acpRuntime({ handoffError: new Error(USER_INTERRUPT_LABEL) });
		const result = await executeAcpBuiltinSlashCommand("/handoff", h.runtime);
		expect(h.output).not.toHaveBeenCalled();
		expect(result).toEqual({ consumed: true });
	});

	it("surfaces other failures behind the Handoff failed prefix and frees the session", async () => {
		const h = acpRuntime({ handoffError: new Error("Nothing to hand off (no messages yet)") });
		await executeAcpBuiltinSlashCommand("/handoff", h.runtime);
		expect(h.output).toHaveBeenCalledWith("Handoff failed: Nothing to hand off (no messages yet)");
		expect({ abandoned: h.passes.passes[0]?.abandoned, held: h.passes.current }).toEqual({
			abandoned: 1,
			held: undefined,
		});
	});

	it("reports the session's busy refusal as a notice, not a failure", async () => {
		const h = acpRuntime({ handoffError: new MaintenanceBusyError("Compaction already in progress") });
		const result = await executeAcpBuiltinSlashCommand("/handoff", h.runtime);
		expect(h.output).toHaveBeenCalledWith("Compaction already in progress; try /handoff again when it ends.");
		expect(result).toEqual({ consumed: true });
	});
});

describe("/handoff in the background (RPC)", () => {
	/**
	 * A backgrounded handoff whose session call settles as `settle` decides, given the record's signal. The runtime's
	 * maintenance signal is RPC's: its request's abort joined with the client's disconnect.
	 */
	async function background(settle: (signal: AbortSignal) => Promise<unknown>) {
		const runtimeAbort = new AbortController();
		const h = acpRuntime({});
		h.handoff.mockImplementation(async (_instructions, options) => {
			if (!options?.pass) throw new Error("Expected the record the command took");
			return settle(options.pass.signal);
		});
		const tasks: Promise<void>[] = [];
		h.runtime.runCommandInBackground = task => {
			tasks.push(task());
		};
		h.runtime.maintenanceInitiator = "rpc-slash";
		h.runtime.maintenanceSignal = runtimeAbort.signal;
		await executeAcpBuiltinSlashCommand("/handoff", h.runtime);
		return { ...h, runtimeAbort, settled: () => Promise.all(tasks) };
	}

	it("takes the record with the runtime's signal and stays silent when that signal ends the handoff", async () => {
		const h = await background(async signal => {
			const { promise, reject } = Promise.withResolvers<never>();
			signal.addEventListener("abort", () => reject(new Error(String(signal.reason))), { once: true });
			return promise;
		});
		expect(h.passes.passes[0]?.callerSignal).toBe(h.runtimeAbort.signal);
		h.runtimeAbort.abort("RPC client disconnected");
		await h.settled();
		expect(h.output).not.toHaveBeenCalled();
		expect(h.passes.current).toBeUndefined();
	});

	it("reports a provider failure that lands as the runtime's signal aborts", async () => {
		const h = await background(async signal => {
			const { promise, reject } = Promise.withResolvers<never>();
			signal.addEventListener("abort", () => reject(new Error("provider returned 500")), { once: true });
			return promise;
		});
		h.runtimeAbort.abort("RPC command aborted by host");
		await h.settled();
		expect(h.output).toHaveBeenCalledWith("Handoff failed: provider returned 500");
	});

	it("is refused before it touches the session, silently, when the client is already gone", async () => {
		// A `/handoff` that reaches its turn after stdin closed (it waited in an input hook or behind earlier frames).
		const h = acpRuntime({ handoffResult: { document: "doc" } });
		const disconnected = new AbortController();
		disconnected.abort("RPC client disconnected");
		const tasks: Promise<void>[] = [];
		h.runtime.runCommandInBackground = task => {
			tasks.push(task());
		};
		h.runtime.maintenanceInitiator = "rpc-slash";
		h.runtime.maintenanceSignal = disconnected.signal;

		const result = await executeAcpBuiltinSlashCommand("/handoff", h.runtime);
		await Promise.all(tasks);
		expect({
			result,
			handedOff: h.handoff.mock.calls.length,
			records: h.passes.passes.length,
			output: h.output.mock.calls,
		}).toEqual({ result: { consumed: true }, handedOff: 0, records: 0, output: [] });
	});

	it("ends silently when the client is already gone, even while a response streams", async () => {
		// The turn a cancelled pass's queued steer started still streams when this `/handoff` comes to its turn after
		// stdin closed: the client is gone, so no streaming refusal goes out either.
		const h = acpRuntime({ isStreaming: true });
		const disconnected = new AbortController();
		disconnected.abort("RPC client disconnected");
		h.runtime.runCommandInBackground = () => {};
		h.runtime.maintenanceInitiator = "rpc-slash";
		h.runtime.maintenanceSignal = disconnected.signal;

		const result = await executeAcpBuiltinSlashCommand("/handoff", h.runtime);
		expect({ result, records: h.passes.passes.length, output: h.output.mock.calls }).toEqual({
			result: { consumed: true },
			records: 0,
			output: [],
		});
	});
});
