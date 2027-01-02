import { isRecord } from "@oh-my-pi/pi-utils";
import { type OutputMeta } from "../output-meta-format";
import { type ConfiguredThinkingLevel } from "../../utils/render-utils";
import type { StructuredSubagentOutput } from "../../task/task-details";
import { type JobWidgetView } from "./job-widget";
import type { IrcDeliveryReceipt } from "../../irc/irc-types";

/** A replaceable progress snapshot, not an elapsed wait that delivered previously unseen output. */
export function isWaitingPollDetails(details: unknown): boolean {
	const d = details as CoordinationDetails | undefined;
	if (!d || !Array.isArray(d.jobs) || d.jobs.length === 0) return false;
	if (d.hasNewOutput || d.cancelled?.length) return false;
	return d.jobs.every(job => job?.status === "running");
}

/**
 * A wait result whose card stays open for what follows: a waiting poll ({@link isWaitingPollDetails}),
 * a wait cut short by news that lands next, such as the job output that woke it, or a wait that ran
 * out with nothing to show (`expired`), which the next wait takes over.
 */
export function isOpenWaitDetails(details: unknown): boolean {
	if (isWaitingPollDetails(details)) return true;
	const d = details as CoordinationDetails | undefined;
	return d?.interrupted === true || d?.expired === true;
}

/**
 * `job` without its widget when the widget may draw a pipe's or redirected file's lines: a bash
 * job's always, and any job's whose view drew a field such a stream fed (`fromStream`), such as a
 * task's rule that read a child command's pipe.
 */
function withoutBashWidget(job: unknown): unknown {
	if (!isRecord(job) || !Object.hasOwn(job, "widget")) return job;
	if (job.type !== "bash" && !(isRecord(job.widget) && job.widget.fromStream === true)) return job;
	const { widget: _widget, ...rest } = job;
	return rest;
}

/** The job rows of tool result details (`jobs`, `job`, and the same under `proc`) without bash widgets. */
function detailsWithoutBashWidgets(details: Record<string, unknown>): Record<string, unknown> {
	let out = details;
	if (Array.isArray(details.jobs)) {
		const jobs: readonly unknown[] = details.jobs;
		let kept: unknown[] | undefined;
		for (let i = 0; i < jobs.length; i++) {
			const job = withoutBashWidget(jobs[i]);
			if (job !== jobs[i]) (kept ??= jobs.slice())[i] = job;
		}
		if (kept) out = { ...out, jobs: kept };
	}
	const job = withoutBashWidget(details.job);
	if (job !== details.job) out = { ...out, job };
	if (isRecord(details.proc)) {
		const proc = detailsWithoutBashWidgets(details.proc);
		if (proc !== details.proc) out = { ...out, proc };
	}
	return out;
}

/**
 * A tool result, a message that carries one, or a session entry that holds such a message, as it
 * may leave the process for a store, a model or another viewer: without the widget of any bash job
 * its details list (a `wait` result, a `proc://` read or kill), nor any other job's widget that
 * drew a pipe's or redirected file's lines ({@link withoutBashWidget}). Such lines are seen only by
 * the person at this terminal. `value` itself when it holds no such widget.
 */
export function withoutBashWidgets<T>(value: T): T {
	if (!isRecord(value)) return value;
	// A session entry (messages and tool results have no `type`): only a message entry can hold a
	// tool result, and another entry's fields stay unread, so an entry kept on disk stays there.
	if (typeof value.type === "string") {
		if (value.type !== "message" || !isRecord(value.message)) return value;
		const message = withoutBashWidgets(value.message);
		return message === value.message ? value : ({ ...value, message } as T);
	}
	if (!isRecord(value.details)) return value;
	const details = detailsWithoutBashWidgets(value.details);
	return details === value.details ? value : ({ ...value, details } as T);
}

/** Coordination details retained by wait and background job operations. */
export type CoordinationOp = "send" | "wait" | "cancel";

/** Background-job row surfaced by `wait`/`cancel` results and `proc://` listings. */
export interface JobSnapshot {
	id: string;
	type: "bash" | "task" | "eval" | "extension";
	status: "running" | "completed" | "failed" | "cancelled";
	label: string;
	/** The shell step executing when sampled, or the final step of a settled command. */
	step?: string;
	/** What the job is for, in the model's words (a process job's `label` is its command line). */
	intent?: string;
	durationMs: number;
	/** Epoch ms for the visible elapsed clock; only a running job in a live wait update carries it. */
	startedAtMs?: number;
	/**
	 * When the run settled (epoch ms); absent while it is still running. Lets a
	 * snapshot tell a result that finished during the call from one recovered
	 * from an earlier, never-delivered completion (#16052).
	 */
	settledAtMs?: number;
	/** Process exit status when the job reports one. */
	exitCode?: number;
	/** Effective task model selector, including an explicit reasoning suffix when configured. */
	resolvedModel?: string;
	/** Provider/id including routing, with no added thinking suffix. */
	resolvedModelIdentity?: string;
	/** Explicit thinking metadata, independent of the model identity. */
	resolvedThinkingLevel?: ConfiguredThinkingLevel;
	/** True when the task progress reports an attached live advisor. */
	advisor?: boolean;
	/** The task agent's latest self-estimated completion (0–100); see `AgentProgress.completionPercent`. */
	completionPercent?: number;
	/** The task agent's latest stage in its own words; see `AgentProgress.stage`. */
	stage?: string;
	/** Running task only: assistant requests so far; see `AgentProgress.requests`. */
	requests?: number;
	/** Running task only: cumulative cost in USD; see `AgentProgress.cost`. */
	cost?: number;
	/** Running task only: latest per-turn context size; see `AgentProgress.contextTokens`. */
	contextTokens?: number;
	/** Running task only: the model's context window; see `AgentProgress.contextWindow`. */
	contextWindow?: number;
	/**
	 * Running task only: the automatic retry the agent is waiting on, with the
	 * wait left when the snapshot was taken; see `AgentProgress.retryState`.
	 */
	retry?: { attempt: number; maxAttempts: number; remainingMs: number };
	/** The job's live widget, while one is being drawn; frozen at its last state once the job settles. */
	widget?: JobWidgetView;
	resultText?: string;
	errorText?: string;
	/** Source-output metadata retained for per-job warnings and persisted row rendering. */
	meta?: OutputMeta;
	/** Capture error in historical snapshots; new snapshots store source metadata in `meta`. */
	artifactError?: OutputMeta["artifactError"];
	structured?: StructuredSubagentOutput;
	/**
	 * `agent://<id>` handle backing this job's artifacts — the job-row's
	 * registry `agentId` when the manager disambiguated a requested job id
	 * on collision, else the job id itself. See {@link AsyncJob.agentId}.
	 */
	agentUrlId?: string;
	/**
	 * Whether this job's turn published `<agentUrlId>.md`. False where the job
	 * body reported that it wrote none, so `agent://` still holds an earlier
	 * turn's output; undefined where the body does not report it.
	 */
	agentOutputPublished?: boolean;
}

/** Outcome of cancelling one background job. */
export type CancelStatus = "cancelled" | "not_found" | "already_completed";

/** Cancellation outcome and its model-facing explanation. */
export interface CancelOutcome {
	id: string;
	status: CancelStatus;
	message: string;
}

/**
 * A live subagent from the AgentRegistry that has no backing job in the
 * AsyncJobManager — e.g. an idle agent woken (or a parked agent revived) via
 * a peer message, or a spawn owned by another agent. Surfaced by background
 * snapshots so the displayed picture matches the UI's running-agent
 * count.
 */
export interface AgentActivitySnapshot {
	id: string;
	parentId?: string;
	/** Latest activity gist recorded by the registry (display-only). */
	activity?: string;
	/** Time since the agent was registered. */
	ageMs: number;
	/**
	 * Whether an attached session corroborates the `running` claim. False marks
	 * a ref that says `running` with no turn in flight — either a spawn still
	 * wiring up or a stale registration that an explicit cancellation clears (#8634).
	 */
	live: boolean;
	/**
	 * Acceptance time of the agent's final result, when the registry recorded
	 * one. With `live: false` this is an accepted run the parent may cancel
	 * instead of waiting on (#11079).
	 */
	acceptedAt?: number;
}

/** Details shared by messaging receipts and job/wait results. */
export interface CoordinationDetails {
	meta?: OutputMeta;
	op: CoordinationOp;
	from?: string;
	to?: string;
	/** Session title of a recipient in another omp instance, shown in place of its pid `to`. */
	toLabel?: string;
	receipts?: IrcDeliveryReceipt[];
	jobs?: JobSnapshot[];
	cancelled?: { id: string; status: CancelStatus }[];
	/** Running subagents not represented by a job row in this result. */
	agents?: AgentActivitySnapshot[];
	/** `wait` was cut short by steering, a peer message, or a completion notice that injects next. */
	interrupted?: boolean;
	/**
	 * `wait` ran out its idle window with nothing to report (a reply, parent or service wait that
	 * timed out). Display only: its card shows no body and strikes its icon through.
	 */
	expired?: boolean;
	/** This elapsed result delivered complete lines that the reader will not receive again. */
	hasNewOutput?: boolean;
}
