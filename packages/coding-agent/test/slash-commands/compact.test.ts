import { describe, expect, it, vi } from "bun:test";
import { CompactionCancelledError } from "@oh-my-pi/pi-agent-core/compaction";
import type { CompactOptions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import {
	MaintenanceBusyError,
	MaintenanceRefusedError,
	type ManualPass,
} from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import type { CompactMode } from "@oh-my-pi/pi-coding-agent/session/compact-modes";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import { fakeManualPasses } from "../helpers/fake-manual-pass";

function acpRuntime() {
	const passes = fakeManualPasses();
	const compact = vi.fn(async (_instructions?: string, _options?: CompactOptions & { pass?: ManualPass }) => {});
	const getContextUsage = vi.fn(() => undefined);
	const output = vi.fn();
	// An ACP client's command, as the ACP agent's runtime marks it: input from outside the session, recorded as the
	// ACP client's pass.
	const runtime = {
		session: { compact, getContextUsage, beginManualPass: passes.beginManualPass },
		output,
		origin: "outside",
		maintenanceInitiator: "acp-slash",
	} as unknown as SlashCommandRuntime;
	return { compact, output, runtime, passes };
}

function tuiRuntime() {
	const handleCompactCommand = vi.fn(async () => "ok" as const);
	const setText = vi.fn();
	const showWarning = vi.fn();
	const runtime = {
		ctx: {
			editor: { setText } as unknown as InteractiveModeContext["editor"],
			handleCompactCommand,
			showWarning,
		} as unknown as InteractiveModeContext,
	};
	return { handleCompactCommand, setText, showWarning, runtime };
}

describe("/compact dispatch (ACP)", () => {
	it("takes the session's record as the host's pass and compacts with the configured strategy for a bare invocation", async () => {
		const h = acpRuntime();
		await executeAcpBuiltinSlashCommand("/compact", h.runtime);
		const [pass] = h.passes.passes;
		expect({ kind: pass?.kind, initiator: pass?.initiator }).toEqual({ kind: "compact", initiator: "acp-slash" });
		expect(h.compact).toHaveBeenCalledWith(undefined, { origin: "outside", pass });
	});

	it("threads each mode subcommand into compact()", async () => {
		for (const mode of ["soft", "remote", "snapcompact"] as const satisfies readonly CompactMode[]) {
			const h = acpRuntime();
			await executeAcpBuiltinSlashCommand(`/compact ${mode}`, h.runtime);
			expect(h.compact).toHaveBeenCalledWith(undefined, { mode, origin: "outside", pass: h.passes.passes[0] });
		}
	});

	it("splits a mode from its focus instructions", async () => {
		const h = acpRuntime();
		await executeAcpBuiltinSlashCommand("/compact soft focus on the parser", h.runtime);
		expect(h.compact).toHaveBeenCalledWith("focus on the parser", {
			mode: "soft",
			origin: "outside",
			pass: h.passes.passes[0],
		});
	});

	it("treats a non-mode argument as plain focus instructions (backward compatible)", async () => {
		const h = acpRuntime();
		await executeAcpBuiltinSlashCommand("/compact summarize the auth flow", h.runtime);
		expect(h.compact).toHaveBeenCalledWith("summarize the auth flow", {
			origin: "outside",
			pass: h.passes.passes[0],
		});
	});

	it("rejects focus text on snapcompact before it takes the session", async () => {
		const h = acpRuntime();
		const result = await executeAcpBuiltinSlashCommand("/compact snapcompact keep the diffs", h.runtime);
		expect(h.compact).not.toHaveBeenCalled();
		expect(h.passes.passes).toEqual([]);
		expect(result).toEqual({ consumed: true, failed: true });
		expect((h.output.mock.calls[0]?.[0] as string) ?? "").toContain("snapcompact");
	});

	it("leaves the RPC command queue free while compaction runs, holding the session from the dispatch", async () => {
		const compactStarted = Promise.withResolvers<void>();
		const compactFinished = Promise.withResolvers<void>();
		const h = acpRuntime();
		h.compact.mockImplementation(async () => {
			compactStarted.resolve();
			await compactFinished.promise;
		});
		const backgroundTasks: Promise<void>[] = [];
		h.runtime.runCommandInBackground = task => {
			backgroundTasks.push(task());
		};

		// The dispatcher must resolve before compaction finishes so the RPC
		// serialized queue can dequeue a follow-up abort.
		const result = await executeAcpBuiltinSlashCommand("/compact", h.runtime);
		await compactStarted.promise;
		expect(result).toEqual({ consumed: true });
		expect(h.output).not.toHaveBeenCalled();
		// The record was taken before the command went to the background, and is still held.
		expect(h.passes.current).toBe(h.passes.passes[0]);

		compactFinished.resolve();
		await Promise.all(backgroundTasks);
		expect(h.output).toHaveBeenCalledWith("Compaction complete.");
	});

	it("stays silent when compaction is cancelled by a user interrupt", async () => {
		const h = acpRuntime();
		h.compact.mockImplementation(async () => {
			throw new CompactionCancelledError(undefined, { cause: USER_INTERRUPT_LABEL });
		});
		const backgroundTasks: Promise<void>[] = [];
		h.runtime.runCommandInBackground = task => {
			backgroundTasks.push(task());
		};

		const result = await executeAcpBuiltinSlashCommand("/compact", h.runtime);
		expect(result).toEqual({ consumed: true });
		await Promise.all(backgroundTasks);
		expect(h.output).not.toHaveBeenCalled();
	});

	it("surfaces extension cancellation instead of treating it as a user interrupt", async () => {
		const h = acpRuntime();
		h.compact.mockImplementation(async () => {
			throw new CompactionCancelledError();
		});

		await executeAcpBuiltinSlashCommand("/compact", h.runtime);
		expect(h.output).toHaveBeenCalledWith("Compaction failed: Compaction cancelled");
	});

	it("surfaces other failures behind the Compaction failed prefix and frees the session", async () => {
		const h = acpRuntime();
		h.compact.mockImplementation(async () => {
			throw new Error("no model selected");
		});

		await executeAcpBuiltinSlashCommand("/compact", h.runtime);
		expect(h.output).toHaveBeenCalledWith("Compaction failed: no model selected");
		// The session never took the record up: the command let it go, so the session is free again.
		expect({ abandoned: h.passes.passes[0]?.abandoned, held: h.passes.current }).toEqual({
			abandoned: 1,
			held: undefined,
		});
	});

	it("refuses as a notice, not a failure, while another pass holds the session", async () => {
		const h = acpRuntime();
		h.passes.refuseWith = new MaintenanceBusyError("A handoff is already in progress");

		const result = await executeAcpBuiltinSlashCommand("/compact", h.runtime);
		expect(h.compact).not.toHaveBeenCalled();
		expect(h.output.mock.calls).toEqual([["A handoff is already in progress; try /compact again when it ends."]]);
		expect(result).toEqual({ consumed: true });
	});

	it("reports a disposed session as a failure", async () => {
		const h = acpRuntime();
		h.passes.refuseWith = new MaintenanceRefusedError("Session disposed");

		const result = await executeAcpBuiltinSlashCommand("/compact", h.runtime);
		expect(h.compact).not.toHaveBeenCalled();
		expect(h.output).toHaveBeenCalledWith("Compaction failed: Session disposed");
		expect(result).toEqual({ consumed: true, failed: true });
	});
});

describe("/compact dispatch (TUI)", () => {
	it("routes mode + focus to handleCompactCommand and clears the editor", async () => {
		const h = tuiRuntime();
		const handled = await executeBuiltinSlashCommand("/compact soft fix the bug", h.runtime);
		expect(handled).toBe(true);
		expect(h.setText).toHaveBeenCalledWith("");
		expect(h.handleCompactCommand).toHaveBeenCalledWith("fix the bug", "soft", undefined, { origin: "outside" });
	});

	it("passes no mode for a bare /compact", async () => {
		const h = tuiRuntime();
		await executeBuiltinSlashCommand("/compact", h.runtime);
		expect(h.handleCompactCommand).toHaveBeenCalledWith(undefined, undefined, undefined, { origin: "outside" });
	});

	it("warns on snapcompact + focus text and does not compact", async () => {
		const h = tuiRuntime();
		await executeBuiltinSlashCommand("/compact snapcompact keep diffs", h.runtime);
		expect(h.handleCompactCommand).not.toHaveBeenCalled();
		expect(h.showWarning).toHaveBeenCalled();
	});
});

describe("/compact in the background (RPC)", () => {
	/**
	 * A backgrounded compaction whose session call settles as `settle` decides, given the record's signal. The
	 * runtime's maintenance signal is RPC's: its request's abort joined with the client's disconnect.
	 */
	async function background(settle: (signal: AbortSignal) => Promise<void>) {
		const runtimeAbort = new AbortController();
		const h = acpRuntime();
		h.compact.mockImplementation(async (_instructions, options) => {
			if (!options?.pass) throw new Error("Expected the record the command took");
			return settle(options.pass.signal);
		});
		const tasks: Promise<void>[] = [];
		h.runtime.runCommandInBackground = task => {
			tasks.push(task());
		};
		h.runtime.maintenanceInitiator = "rpc-slash";
		h.runtime.maintenanceSignal = runtimeAbort.signal;
		await executeAcpBuiltinSlashCommand("/compact", h.runtime);
		return { ...h, runtimeAbort, settled: () => Promise.all(tasks) };
	}

	it("takes the record with the runtime's signal and stays silent when that signal ends the compaction", async () => {
		const h = await background(async signal => {
			const { promise, reject } = Promise.withResolvers<never>();
			signal.addEventListener(
				"abort",
				() => reject(new CompactionCancelledError(undefined, { cause: signal.reason })),
				{ once: true },
			);
			return promise;
		});
		expect(h.passes.passes[0]?.callerSignal).toBe(h.runtimeAbort.signal);
		h.runtimeAbort.abort("RPC client disconnected");
		await h.settled();
		expect(h.output).not.toHaveBeenCalled();
		expect(h.passes.current).toBeUndefined();
	});

	it("reports an extension's veto that lands as the runtime's signal aborts", async () => {
		const h = await background(async signal => {
			const { promise, reject } = Promise.withResolvers<never>();
			signal.addEventListener("abort", () => reject(new CompactionCancelledError("Compaction cancelled by hook")), {
				once: true,
			});
			return promise;
		});
		h.runtimeAbort.abort("RPC command aborted by host");
		await h.settled();
		expect(h.output).toHaveBeenCalledWith("Compaction failed: Compaction cancelled by hook");
	});

	it("is refused before it touches the session, silently, when the client is already gone", async () => {
		// A `/compact` that reaches its turn after stdin closed (it waited in an input hook or behind earlier frames).
		const h = acpRuntime();
		const disconnected = new AbortController();
		disconnected.abort("RPC client disconnected");
		const tasks: Promise<void>[] = [];
		h.runtime.runCommandInBackground = task => {
			tasks.push(task());
		};
		h.runtime.maintenanceInitiator = "rpc-slash";
		h.runtime.maintenanceSignal = disconnected.signal;

		const result = await executeAcpBuiltinSlashCommand("/compact", h.runtime);
		await Promise.all(tasks);
		expect({
			result,
			compacted: h.compact.mock.calls.length,
			records: h.passes.passes.length,
			output: h.output.mock.calls,
		}).toEqual({ result: { consumed: true }, compacted: 0, records: 0, output: [] });
	});
});
