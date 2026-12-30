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
 * Final-message reminders per step input of a run without a `yield` tool. Lower than
 * {@link MAX_YIELD_RETRIES}: such a run answers in one turn, so a second silent turn is already the
 * signal to stop asking and report the empty end to the parent.
 */
const MAX_EMPTY_FINAL_RETRIES = 2;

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

interface YieldReminderLoopBase {
	session: AgentSession;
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
	 * after each drop and each wait, and gives the reminder up when it holds. A throw ends the ladder.
	 */
	send(reminder: string, options: PromptOptions, final: boolean, abandon?: () => boolean): Promise<void>;
}

/**
 * A run with a `yield` tool is reminded to call it. A run without one (`structured: false`) returns its
 * final message as its result: it gets the reminders of {@link FinalMessageReminders}, and a budget stop
 * sends it one text-only wrap-up.
 */
export type YieldReminderLoop =
	| (YieldReminderLoopBase & { structured: true })
	| (YieldReminderLoopBase & { structured: false; finalMessage: FinalMessageReminders });

/**
 * The final-message reminders of a run without a `yield` tool. The caller keeps one per step input (the
 * task, then each step prompt) and resets `sent` at each step boundary. Not per ladder entry: the ladder
 * is entered again after every settled background job, and a count kept per entry would ask a run that
 * keeps delivering jobs without end. Not per run: a later step would get no reminder once an earlier
 * step had used both.
 */
export interface FinalMessageReminders {
	/** Whether the current step input got its final message. */
	given(): boolean;
	/**
	 * Whether the run ended for a reason its last turn does not show, which any further prompt (a
	 * reminder, the budget wrap-up, the next step) would override or meet again: a person or a parent
	 * agent stopped it ({@link AgentSession.explicitlyStopped}: a Stop or a retry cancel during the
	 * backoff after the retry removed the failed turn leaves its tool call last, as the session's own
	 * skip of that retry does), the shared cost cap refused its next request, or the session's recovery
	 * gave up on its last turn and dropped it (the empty-stop retry cap).
	 */
	ended(): boolean;
	/** Reminders sent for the current step input; the ladder counts each one it sends. */
	sent: number;
}

/**
 * Remind a model that stopped without yielding, up to {@link MAX_YIELD_RETRIES} times. A run without a
 * `yield` tool is asked for its final message instead, up to {@link MAX_EMPTY_FINAL_RETRIES} times per step
 * input. A rate-limited turn that the session's retry removed leaves exactly that end: the last turn the
 * session holds is a tool call, with no error left to read. So that reminder keeps the run's tools and
 * pins no tool choice: the silent turn's next step may be the tool call it never made.
 */
export async function remindUntilYield(loop: YieldReminderLoop): Promise<void> {
	const { session } = loop;
	const finalMessage = loop.structured ? undefined : loop.finalMessage;
	// The forced final turn must answer through `yield`, or with no tools at all.
	const toolChoice = loop.structured ? buildNamedToolChoice("yield", session.model) : "none";
	// Ends every prompt of the ladder, the budget wrap-up included.
	const halted = (): boolean => loop.yielded() || loop.stopped() || (finalMessage?.ended() ?? false);
	let retryCount = 0;
	while (retryCount < MAX_YIELD_RETRIES && !halted()) {
		// A budget stop collapses the ladder to a single forced final yield: wait for the stop's
		// session abort to settle, then prompt once with the wrap-up reminder + named tool choice.
		const budgetStop = loop.budgetStop?.requested() ?? false;
		if (budgetStop) {
			retryCount = MAX_YIELD_RETRIES - 1;
			await loop.budgetStop?.wait();
			if (halted()) break;
		}
		// A terminal model error (rate-limit cap, auth failure) would meet the same wall again.
		const stopReason = session.getLastAssistantMessage()?.stopReason;
		if (stopReason === "error") break;
		if (!budgetStop) {
			// A run still open once its loop stopped is a scheduling pause: something can wake it. The
			// caller waits for the run to end before a reminder counts against it.
			if (session.isRunActive) break;
			if (finalMessage) {
				// A run that answered is done; one whose last turn was stopped has a reason of its own.
				if (finalMessage.given() || stopReason === "aborted" || finalMessage.sent >= MAX_EMPTY_FINAL_RETRIES) {
					break;
				}
				finalMessage.sent++;
				const reminder = prompt.render(finalMessageReminderTemplate, {
					retryCount: finalMessage.sent,
					maxRetries: MAX_EMPTY_FINAL_RETRIES,
				});
				// A budget stop that drops the reminder before dispatch, or lands during its turn, owns
				// the next prompt: the forced wrap-up.
				await loop.send(
					reminder,
					{ attribution: "agent", synthetic: true },
					false,
					() => halted() || (loop.budgetStop?.requested() ?? false),
				);
				continue;
			}
		}
		retryCount++;
		const final = retryCount >= MAX_YIELD_RETRIES;
		const reminder = prompt.render(submitReminderTemplate, {
			retryCount,
			maxRetries: MAX_YIELD_RETRIES,
			budgetStop,
			structured: loop.structured,
			workPool: session.getWorkPoolYieldItems().length > 0,
		});
		if (final) session.forcedFinalYield = true;
		try {
			await loop.send(
				reminder,
				{ attribution: "agent", synthetic: true, ...(final && toolChoice ? { toolChoice } : {}) },
				final,
				finalMessage ? halted : undefined,
			);
		} finally {
			if (final) session.forcedFinalYield = false;
		}
	}
}
