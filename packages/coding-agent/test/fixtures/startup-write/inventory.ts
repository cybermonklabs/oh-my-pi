import type { DaemonCompletionNotification } from "@oh-my-pi/pi-coding-agent/launch/protocol";
import type { WriteFault } from "./write-control";

// binary-host.ts loads startupCompletion inside an external binary: keep this module free of workspace value imports.
/** A terminal process notice for this base's registered idle-delivery producer. */
export function startupCompletion(owner: string, name: string): DaemonCompletionNotification {
	const id = Bun.randomUUIDv7();
	const now = Date.now();
	return {
		event: "daemon-completed",
		completionId: id,
		owner,
		daemon: {
			name,
			id,
			state: "exited",
			createdAt: now,
			startedAt: now,
			exitedAt: now,
			exitCode: 0,
			restartCount: 0,
			outputBytes: 0,
			owner,
			persist: false,
			detached: false,
		},
	};
}

/** Each variant is a runtime stimulus, implemented by host.ts; no source-text assertions. */
export const STARTUP_ADMISSION_CASES = [
	{ row: "I01", stimulus: "sdk", route: "public SDK prompt → promptWithMessage" },
	{ row: "I01", stimulus: "print", route: "runPrintMode initial input → promptWithMessage" },
	{
		row: "I01",
		stimulus: "print-startup",
		route: "S16 session_start extension turn drains before runPrintMode initial input",
	},
	{ row: "I01", stimulus: "acp", route: "ACP session/prompt → promptWithMessage" },
	{ row: "I01", stimulus: "tui", route: "PTY keystrokes → InteractiveMode composer → promptWithMessage" },
	{ row: "I02", stimulus: "rpc", route: "RPC plain prompt and original request ID" },
	{ row: "I02", stimulus: "skill", route: "RPC /skill prompt → promptCustomMessage" },
	{ row: "I02", stimulus: "abort-and-prompt", route: "RPC abort_and_prompt and original request ID" },
	{ row: "I03", stimulus: "custom", route: "promptCustomMessage → dispatchCustomPrompt → promptWithMessage" },
	{ row: "I04", stimulus: "extension-user", route: "extension sendUserMessage → prompt" },
	{
		row: "I04",
		stimulus: "extension-custom",
		route: "extension triggerTurn → promptAgentInitiatedMessage (bypasses prompt)",
	},
	{ row: "I05", stimulus: "irc", route: "deliverIrcMessage → wakeForIrc (bypasses prompt)" },
	{ row: "I05", stimulus: "stranded-irc", route: "holdIrcWakes release → stranded IRC wake" },
	{ row: "I06", stimulus: "notify", route: "queueLaunchCompletion → yieldQueue injectIdle (bypasses prompt)" },
	{ row: "I06", stimulus: "yield-receipt", route: "yieldQueue delivery receipt → injectIdle (bypasses prompt)" },
	{
		row: "I07",
		stimulus: "scheduled",
		route: "resumeAfterAskReanswer → scheduleAgentContinue → runAgentContinue (bypasses prompt)",
	},
	{ row: "I07", stimulus: "resume", route: "resume of unanswered persisted user turn → scheduled manual-continue" },
	{
		row: "I08",
		stimulus: "hidden",
		route: "queueDeferredMessage → hidden-next-turn drain → promptWithMessage (bypasses prompt)",
	},
	{
		row: "I09",
		stimulus: "stream-recovery",
		route: "tool_stream_update production event → StreamingEditGuard → raw agent.continue (bypasses prompt)",
	},
	{
		row: "I09",
		stimulus: "header-recovery",
		route: "installed assistant-event interceptor → LoopGuards header-runaway → raw agent.continue",
	},
	{ row: "I10", stimulus: "follow-up", route: "idle followUp → queued-message-drain → runAgentContinue" },
	{ row: "I10", stimulus: "steer", route: "idle steer → queued-message-drain → runAgentContinue" },
	{ row: "I10", stimulus: "aside", route: "idle extension aside → direct agent-initiated turn" },
] as const;

export type StartupInterface = "legacy" | "startup";

export interface StartupProbeConfig {
	row: string;
	stimulus: string;
	interface: StartupInterface;
	holdMs: number;
	out: string;
	work: string;
	probeId: string;
	storage?: "file" | "postgres";
	dsnFile?: string;
	table?: string;
	/** Optional source-bound lease table used by prior published binaries. */
	leaseTable?: string;
	fault?: WriteFault;
	manualRelease?: boolean;
	scenario?: string;
	noBarrier?: boolean;
	fresh?: boolean;
	endsSession?: boolean;
}

/** These do not own the main session's first-turn slot. Their induced main-session sends remain I04. */
export const EXCLUDED_AGENT_INSTANCES = [
	{ agent: "SessionAdvisors reviewer Agents", owner: "each advisor's own history/session, not the primary Agent" },
	{ agent: "capture Agents", owner: "capture/side-question context, not the primary Agent" },
	{ agent: "commit Agents", owner: "commit generation context, not the primary Agent" },
] as const;

/** Source strings on release base 9058ab9d converge on the exercised I07 claim. */
export const SCHEDULED_CONTINUATION_SOURCES = [
	"compaction-queued-message",
	"auto-continue-queued-message",
	"manual-continue",
	"queued-message-drain",
	"checkpoint-rewind-reminder",
	"plan-mode-reminder",
	"ask-reanswer",
	"experimental-context-rollover-retry",
	"context-promotion-overflow",
	"promoted-model-overflow",
	"context-promotion-incomplete",
	"incomplete-retry",
	"frame-rescue-queued-message",
	"compaction-retry",
	"shake-retry",
	"malformed-function-call-retry",
	"stream-stall-continue",
	"empty-stop-retry",
	"unexpected-stop-retry",
	"automatic-retry",
	"manual-retry",
	"ttsr-injection",
	"ttsr-interrupt",
	"todo-reminder",
] as const;

/** The shared-boundary inventory is not a claim to have driven every producer. */
export const REMAINING_SOURCE_STIMULI = [
	"I06: dedicated async-job-result producer; injectIdle is driven by real launch-completion and delivery-receipt variants",
	"I07: faulted automatic/manual retry producers; the common final scheduled claim is driven by ask-reanswer and manual resume",
	"I08: compaction auto-continue producer; its direct promptWithMessage boundary is driven by the hidden-next-turn bypass",
	"I09: streaming-edit and header-runaway controller callbacks are driven; live native/provider runaway integration remains separate",
	"I10: grouped steer/follow-up requeue and contender release-order races remain separate; transition tests exercise hidden-next-turn batch order",
] as const;
