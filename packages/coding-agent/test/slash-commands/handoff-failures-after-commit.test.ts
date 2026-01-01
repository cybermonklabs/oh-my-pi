/**
 * The headless `/handoff` (ACP, a typed RPC prompt, print mode) when a step fails after the handoff committed. The
 * command passes the session its own FailuresAfterCommit and writes each message once through the runtime's output,
 * after its own line: an ACP client receives no session notices, so the output is the one place it can show.
 */
import { describe, expect, it, vi } from "bun:test";
import type { ManualPass, SessionHandoffOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { failureAfterCommitMessage } from "@oh-my-pi/pi-coding-agent/session/failures-after-commit";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import { fakeManualPasses } from "../helpers/fake-manual-pass";

const STEP_FAILURE = "STEP-AFTER-COMMIT-FAILURE";

/** An ACP client's runtime whose session's handoff commits, then records `stepFailure` as a step after it. */
function acpRuntime(stepFailure?: string) {
	const passes = fakeManualPasses();
	const handoff = vi.fn(async (_instructions?: string, options?: SessionHandoffOptions & { pass?: ManualPass }) => {
		if (stepFailure) {
			options?.failuresAfterCommit?.add(
				failureAfterCommitMessage("Handed off the session", "handoff", new Error(stepFailure)),
			);
		}
		return { document: "doc" };
	});
	const output = vi.fn();
	const runtime = {
		session: { isStreaming: false, handoff, beginManualPass: passes.beginManualPass },
		output,
		origin: "outside",
		maintenanceInitiator: "acp-slash",
	} as unknown as SlashCommandRuntime;
	return { output, runtime };
}

describe("/handoff (headless) with a step that fails after the commit", () => {
	it("writes the failure once, after the handoff's own line", async () => {
		const h = acpRuntime(STEP_FAILURE);

		await executeAcpBuiltinSlashCommand("/handoff", h.runtime);

		expect(h.output.mock.calls).toEqual([
			["Context handed off and compacted in place."],
			[failureAfterCommitMessage("Handed off the session", "handoff", new Error(STEP_FAILURE))],
		]);
	});

	it("control: a handoff whose steps all succeed writes its line only", async () => {
		const h = acpRuntime();

		await executeAcpBuiltinSlashCommand("/handoff", h.runtime);

		expect(h.output.mock.calls).toEqual([["Context handed off and compacted in place."]]);
	});
});
