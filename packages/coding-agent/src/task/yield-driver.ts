/**
 * The `yield` rules a subagent run and a headless `--output-schema` run share: which background
 * results supersede a recorded yield, and the reminder ladder that asks a model for the
 * yield it skipped.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isRecord, prompt } from "@oh-my-pi/pi-utils";
import finalMessageReminderTemplate from "../prompts/system/subagent-final-message-reminder.md" with { type: "text" };
import submitReminderTemplate from "../prompts/system/subagent-yield-reminder.md" with { type: "text" };
import type { AgentSession, PromptOptions } from "../session/agent-session";
import { ASYNC_RESULT_MESSAGE_TYPE } from "../session/async-job-delivery";
import { isUserInterruptAbort } from "../session/messages";
import { buildNamedToolChoice } from "../utils/tool-choice";

const MAX_YIELD_RETRIES = 3;
/**
 * Reminders an unstructured run gets when it goes idle with no final message. Lower than
 * {@link MAX_YIELD_RETRIES}: a run with no `yield` tool answers in one turn, so a second silent
 * turn is already the signal to stop asking and report the empty end to the parent.
 */
export const MAX_EMPTY_FINAL_RETRIES = 2;

/** Consecutive rejected `yield` calls after which a run stops asking: a model that never gets one accepted would loop on paid requests forever. */
export const MAX_YIELD_TOOL_ERRORS = 6;

/** The text parts of a tool result, joined by newlines and trimmed; empty when it has none. */
export function toolResultText(result: { content?: unknown } | undefined): string {
	const content = result?.content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (isRecord(block) && block.type === "text" && typeof block.text === "string") parts.push(block.text);
	}
	return parts.join("\n").trim();
}

/**
 * Whether `message` is a background result that makes a `yield` recorded before it stale: the
 * session-injected async-result follow-up of at least one job that holds the run. A delivery of only
 * passive (observe-only) jobs, which never hold the run open, leaves the yield alone.
 */
export function supersedesYield(message: AgentMessage | undefined): boolean {
	if (message?.role !== "custom" || message.customType !== ASYNC_RESULT_MESSAGE_TYPE) return false;
	const jobs = isRecord(message.details) && Array.isArray(message.details.jobs) ? message.details.jobs : [];
	return !(jobs.length > 0 && jobs.every(job => isRecord(job) && job.holdsRun === false));
}

/**
 * Whether the session's last turn was a deliberate stop (Esc, an extension's `ctx.abort()`, a parent's
 * kill). A reminder would restart the run it ended and let a later yield hide the stop. The
 * session's own pauses and a budget stop abort without the user-interrupt flag, so they do not count.
 */
export function endedByDeliberateStop(session: Pick<AgentSession, "getLastAssistantMessage">): boolean {
	const last = session.getLastAssistantMessage();
	return last?.stopReason === "aborted" && isUserInterruptAbort(last);
}

export interface YieldReminderLoop {
	session: AgentSession;
	/**
	 * False for a run without a `yield` tool: it gets the reminders of {@link finalMessage}, and a
	 * budget stop sends it one text-only wrap-up.
	 */
	structured: boolean;
	yielded(): boolean;
	/** The caller's own reason to stop asking, checked before every reminder. */
	stopped(): boolean;
	/** A request budget stop collapses the ladder to one forced wrap-up reminder. */
	budgetStop?: { requested(): boolean; wait(): Promise<void> };
	/**
	 * Sends one reminder and waits for its turn. `final` is the last reminder: `options` pin `toolChoice`
	 * to `yield`, and the ladder arms `session.forcedFinalYield` for `send` and clears it after. A sender
	 * clears it earlier while nothing it sent is running: the executor between dropped attempts, print mode
	 * once the reminder's own turn is over. A sender that sends a dropped reminder again asks `abandon`
	 * first and gives up when it holds. A throw ends the ladder.
	 */
	send(reminder: string, options: PromptOptions, final: boolean, abandon?: () => boolean): Promise<void>;
	/**
	 * A run without a `yield` tool: its final message is its result. Unset, such a run is asked
	 * again only on a budget stop.
	 */
	finalMessage?: FinalMessageReminders;
}

/**
 * The final-message reminders of one run without a `yield` tool. The caller keeps one per step input
 * (the whole drive when there are no steps), not per ladder entry: the ladder is entered again after
 * every settled background job, and a count kept per entry would ask a run that keeps delivering jobs
 * without end.
 */
export interface FinalMessageReminders {
	/** Whether the run's last turn of its own ended with its final message. */
	given(): boolean;
	/**
	 * Whether the run already ended for a reason its last turn does not show: the shared cost cap
	 * refused its next request, or the session's recovery gave up on its last turn and dropped it
	 * (the empty-stop retry cap). Another prompt would meet the same wall.
	 */
	terminal(): boolean;
	/** Reminders sent so far; the ladder counts each one it sends. */
	sent: number;
}

/**
 * Remind a model that stopped without yielding, up to {@link MAX_YIELD_RETRIES} times. A run without a
 * `yield` tool is asked for its final message instead ({@link remindForFinalMessage}).
 */
export async function remindUntilYield(loop: YieldReminderLoop): Promise<void> {
	const { session, structured } = loop;
	// The forced final turn must answer through `yield`, or with no tools at all.
	const toolChoice = structured ? buildNamedToolChoice("yield", session.model) : "none";
	let retryCount = 0;
	while (!loop.yielded() && retryCount < MAX_YIELD_RETRIES && !loop.stopped()) {
		// A budget stop collapses the ladder to a single forced final yield: wait for the stop's
		// session abort to settle, then prompt once with the wrap-up reminder + named tool choice.
		const budgetStop = loop.budgetStop?.requested() ?? false;
		if (!structured && !budgetStop) {
			await remindForFinalMessage(loop);
			// A budget stop that landed during a reminder's turn still gets its forced wrap-up.
			if (loop.budgetStop?.requested()) continue;
			break;
		}
		if (budgetStop) {
			retryCount = MAX_YIELD_RETRIES - 1;
			await loop.budgetStop?.wait();
			if (loop.yielded() || loop.stopped()) break;
		}
		// A terminal model error (rate-limit cap, auth failure) would meet the same wall again.
		if (session.getLastAssistantMessage()?.stopReason === "error") break;
		// A run still open once its loop stopped is a scheduling pause: something can wake it. The
		// caller waits for the run to end before a reminder counts against it.
		if (!budgetStop && session.isRunActive) break;
		retryCount++;
		const final = retryCount >= MAX_YIELD_RETRIES;
		const reminder = prompt.render(submitReminderTemplate, {
			retryCount,
			maxRetries: MAX_YIELD_RETRIES,
			budgetStop,
			structured,
			workPool: session.getWorkPoolYieldItems().length > 0,
		});
		if (final) session.forcedFinalYield = true;
		try {
			await loop.send(
				reminder,
				{ attribution: "agent", synthetic: true, ...(final && toolChoice ? { toolChoice } : {}) },
				final,
			);
		} finally {
			if (final) session.forcedFinalYield = false;
		}
	}
}

/**
 * Ask a run without a `yield` tool that went idle with no final message for the message it owes,
 * up to {@link MAX_EMPTY_FINAL_RETRIES} times per step input. A rate-limited turn that the session's
 * retry removed leaves exactly this end: the last turn the session holds is a tool call, with no
 * error left to read. The reminder keeps the run's tools and pins no tool choice, because the
 * silent turn's next step may be the tool call it never made. A run that answered is done; a run
 * whose last turn failed or was stopped has a reason of its own, which another prompt would only
 * walk back into or override. So has a run an explicit stop ended while it held no turn to abort
 * (a Stop or a retry cancel during the backoff after the retry removed the failed turn), and a run
 * that {@link FinalMessageReminders.terminal} reports ended.
 */
async function remindForFinalMessage(loop: YieldReminderLoop): Promise<void> {
	const { session, finalMessage } = loop;
	if (!finalMessage) return;
	while (!finalMessage.given() && finalMessage.sent < MAX_EMPTY_FINAL_RETRIES && !loop.stopped()) {
		const stopReason = session.getLastAssistantMessage()?.stopReason;
		if (stopReason === "error" || stopReason === "aborted") return;
		if (finalMessage.terminal()) return;
		// An explicit stop during a retry's backoff leaves the removed turn's tool call last, as the
		// session's own skip of that retry does (compaction, a newer prompt): only the session tells.
		if (session.explicitlyStopped) return;
		// A run still open once its loop stopped is a scheduling pause: something can wake it, and
		// the caller waits for the run to end before a reminder counts against it.
		if (session.isRunActive) return;
		// A budget stop that landed meanwhile owns the next prompt: the forced wrap-up.
		if (loop.budgetStop?.requested()) return;
		finalMessage.sent++;
		const reminder = prompt.render(finalMessageReminderTemplate, {
			retryCount: finalMessage.sent,
			maxRetries: MAX_EMPTY_FINAL_RETRIES,
		});
		// A Stop or a budget stop that lands while the reminder is still being dispatched drops it: do
		// not send it again. After a budget stop the forced wrap-up goes out instead.
		await loop.send(
			reminder,
			{ attribution: "agent", synthetic: true },
			false,
			() => session.explicitlyStopped || (loop.budgetStop?.requested() ?? false),
		);
	}
}
