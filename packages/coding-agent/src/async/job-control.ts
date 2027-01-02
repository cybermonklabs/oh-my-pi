/**
 * Lifecycle control for async background jobs (bash scripts,
 * subagents) owned by the calling agent: wait/cancel/snapshot plus the
 * running-agents roster for activity with no job entry.
 */

import type { AgentMessage, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { raceJobSettlement } from "./auto-background";
import { type ElapsedJobTail, unseenTerminalOutput } from "./wait-output";

import {
	type AsyncJob,
	type AsyncJobCancelOptions,
	type AsyncJobDetails,
	type AsyncJobManagerApi,
	type AsyncJobType,
	agentProgress,
	type EvictedJob,
} from "./job-manager";

import { renderStructuredJson, structuredStatusLabel, taskAgentHandles } from "../session/async-job-delivery";
import { AGENT_KILL_LABEL, type InterruptReason } from "../session/messages";
import type { StructuredSubagentOutput } from "../task/task-details";
import { parseConfiguredThinkingLevel } from "../thinking/levels";

import type { ToolSession } from "../tools";

import { formatDuration, formatNumber, isRecord, logger } from "@oh-my-pi/pi-utils";
import type { AgentActivitySnapshot, CancelOutcome, CoordinationDetails, JobSnapshot } from "../tools/details/wait";

import { isWaitingPollDetails } from "../tools/details/wait";
import { shellStep } from "../tools/shell-commands";
import { trackLateCleanup } from "../utils/late-cleanup";

/**
 * Resolve a list of job ids to job records visible to the calling agent.
 * Drops missing ids and ids owned by other agents, preventing cross-agent inspection.
 * An unowned caller (`ownerId` undefined) sees only unowned jobs.
 */
export function visibleJobs(manager: AsyncJobManagerApi, ids: string[], ownerId: string | undefined): AsyncJob[] {
	const out: AsyncJob[] = [];
	for (const id of ids) {
		const job = manager.getJob(id);
		if (!job) continue;
		if (job.ownerId !== ownerId) continue;
		out.push(job);
	}
	return out;
}

/**
 * Whether `job` still holds a wait: it runs, or it is a shell child whose cancellation has not finished.
 * Native cancellation requests TERM first; the unit's actual exit and final output arrive later.
 */
export function stillRunning(job: AsyncJob): boolean {
	return (
		job.status === "running" ||
		(job.origin === "shellChild" && job.status === "cancelled" && job.endTime === undefined)
	);
}

/** Whether `job` is a settled wave member whose push its wave still holds at `now` (see {@link AsyncJob.deliveryGroup}). */
export function waveHeld(job: Pick<AsyncJob, "waveHeldUntil">, now = Date.now()): boolean {
	return job.waveHeldUntil !== undefined && job.waveHeldUntil > now;
}

/** One {@link leftWave} leg per running job, keyed by its abort signal so row copies share it. */
const waveLegs = new WeakMap<AbortSignal, Promise<unknown>>();

/**
 * Settles once `job` stops holding its wave open: its run settles, or it is cancelled (which aborts it), even
 * while that run still unwinds. Every wait polling the job shares one abort listener, detached once the leg settles.
 */
export function leftWave(job: AsyncJob): Promise<unknown> {
	const { signal } = job.abortController;
	if (job.status !== "running" || signal.aborted) return Promise.resolve();
	let leg = waveLegs.get(signal);
	if (!leg) {
		const cancelled = Promise.withResolvers<void>();
		const onAbort = () => cancelled.resolve();
		signal.addEventListener("abort", onAbort, { once: true });
		leg = Promise.race([job.promise, cancelled.promise]).finally(() => signal.removeEventListener("abort", onAbort));
		waveLegs.set(signal, leg);
	}
	return leg;
}

/**
 * Settled jobs owned by `ownerId` whose completion was accepted but has not
 * reached the owner yet: delivery queued or awaiting yield-queue injection,
 * dead-lettered, or skipped while a `wait` watched it. Consumed, acknowledged,
 * and currently watched results are excluded, as are wave members their wave
 * still holds (see {@link AsyncJob.deliveryGroup}).
 */
export function undeliveredJobs(manager: AsyncJobManagerApi, ownerId: string | undefined): AsyncJob[] {
	const now = Date.now();
	return manager
		.getAllJobs({ ownerId })
		.filter(
			job =>
				(job.status === "completed" ||
					job.status === "failed" ||
					(job.origin === "shellChild" && job.status === "cancelled" && job.endTime !== undefined)) &&
				!manager.isJobResultConsumed(job.id) &&
				!manager.isDeliverySuppressed(job.id) &&
				!waveHeld(job, now),
		);
}

/**
 * Running subagents from the registry that are not covered by one of the
 * caller's running jobs. Agents woken via peer messaging (idle wake / park
 * revival) and spawns owned by another agent run with no AsyncJobManager
 * entry, yet the UI's agent badge counts them — a snapshot must account for
 * that activity instead of implying the system is quiet. Existence is
 * already public via the peer roster, so listing ids here leaks nothing new;
 * job *control* stays owner-scoped.
 *
 * Reporting deliberately uses the claimed `status`, not the session-corroborated
 * `registry.isRunning` used by the wait-sustaining gates: a ref that claims
 * `running` with no live turn is exactly the stale entry an operator must see
 * here to cancel it (#8634). Hiding it would match the badge count to nothing
 * and remove the only discovery path for the id.
 */
export function runningAgentsOutsideJobs(session: ToolSession): AgentActivitySnapshot[] {
	const registry = session.agentRegistry;
	if (!registry) return [];
	const selfId = session.getAgentId?.() ?? undefined;
	// Cover = the caller's RUNNING jobs only. A settled job still sitting in
	// delivery retention must not hide its agent if that agent was re-woken
	// (e.g. via a peer message) and is running again without a job.
	const covered = new Set<string>();
	const manager = session.asyncJobManager;
	if (manager) {
		for (const job of manager.getRunningJobs({ ownerId: selfId })) {
			covered.add(job.id);
			if (job.agentId) covered.add(job.agentId);
		}
	}
	const now = Date.now();
	// Accepted runs that never terminalized: reported as actionable state
	// instead of a generic stale-registration hint (#11079).
	const staleAccepted = new Set(registry.staleAcceptedRuns().map(ref => ref.id));
	const out: AgentActivitySnapshot[] = [];
	for (const ref of registry.list()) {
		if (ref.kind !== "sub" || ref.status !== "running") continue;
		if (ref.id === selfId || covered.has(ref.id)) continue;
		const acceptedAt = staleAccepted.has(ref.id) ? ref.lifecycle?.acceptedAt : undefined;
		out.push({
			id: ref.id,
			...(ref.parentId ? { parentId: ref.parentId } : {}),
			...(ref.activity ? { activity: ref.activity } : {}),
			ageMs: Math.max(0, now - ref.createdAt),
			live: registry.isRunning(ref),
			...(acceptedAt !== undefined ? { acceptedAt } : {}),
		});
	}
	return out;
}

/**
 * Suffix flagging a claimed-running agent with no turn in flight; empty for a
 * live one. Shared by `jobs`, empty-wait results, and the `proc://` roster so
 * every surface tells a finished-but-unterminalized run (#11079) from real work.
 */
export function agentStaleNote(agent: AgentActivitySnapshot): string {
	if (agent.live) return "";
	// An accepted final result with no turn in flight is the #11079 leak:
	// the run is over but the ref never terminalized, so say so actionably
	// instead of the generic stale-registration hint.
	return agent.acceptedAt !== undefined
		? ` — final result accepted ${formatDuration(Math.max(0, Date.now() - agent.acceptedAt))} ago but still running; clear it with \`write proc://${agent.id}/kill\``
		: " — no turn in flight (stale registration?)";
}

/** Model-facing lines for the running-agents section shared by `jobs` and empty-wait results. */
function describeAgents(agents: AgentActivitySnapshot[]): string[] {
	const lines = [`## Running Agents (${agents.length}) — not job-backed\n`];
	for (const agent of agents) {
		const parent = agent.parentId ? ` (spawned by \`${agent.parentId}\`)` : "";
		const activity = agent.activity ? ` — ${agent.activity}` : "";
		lines.push(`- \`${agent.id}\`${parent} — up ${formatDuration(agent.ageMs)}${activity}${agentStaleNote(agent)}`);
	}
	lines.push(
		"",
		"These agents have no job entry; message them via `write agent://<id>`, transcripts at `history://<id>`.",
	);
	if (agents.some(agent => !agent.live)) {
		lines.push(
			"An agent with no turn in flight cannot answer a message and never satisfies `wait`; clear it with `write proc://<id>/kill`.",
		);
	}
	return lines;
}

interface TrackedJobLike {
	id: string;
	/** See {@link AsyncJob.generation}. */
	generation?: number;
	/** See {@link AsyncJob.deliveryGroup}. */
	deliveryGroup?: string;
	/** See {@link AsyncJob.waveHeldUntil}. */
	waveHeldUntil?: number;
	type: AsyncJobType;
	status: string;
	label: string;
	/** See {@link AsyncJob.intent}. */
	intent?: string;
	startTime: number;
	endTime?: number;
	latestDetails?: AsyncJobDetails;
	resultText?: string;
	errorText?: string;
	structured?: StructuredSubagentOutput;
	/** See {@link AsyncJob.agentOutputPublished}. */
	agentOutputPublished?: boolean;
}

export function snapshotJobs(session: ToolSession, jobs: TrackedJobLike[], live = false): JobSnapshot[] {
	return readJobs(session, jobs, live).map(job => job.snapshot);
}

/**
 * Snapshots, each with the images of a result not handed over yet: apart, as snapshots are persisted, but from
 * one read, as a worker's job row can change or expire between two.
 */
function readJobs(
	session: ToolSession,
	jobs: TrackedJobLike[],
	live: boolean,
): { snapshot: JobSnapshot; images: ImageContent[]; generation?: number }[] {
	const now = Date.now();
	return jobs.map(j => {
		const row = session.asyncJobManager?.getJob(j.id);
		// The row only while it is still the job the caller chose: a later job, maybe another owner's, can take the id.
		const current = row && (j.generation === undefined || row.generation === j.generation) ? row : undefined;
		const latest = current ?? j;
		const resultConsumed = session.asyncJobManager?.isJobResultConsumed(latest.id, latest.generation) === true;
		let resolvedModel: string | undefined;
		const exitCode = typeof latest.latestDetails?.exitCode === "number" ? latest.latestDetails.exitCode : undefined;
		let resolvedModelIdentity: string | undefined;
		let resolvedThinkingLevel: JobSnapshot["resolvedThinkingLevel"];
		let advisor = false;
		let completionPercent: number | undefined;
		let stage: string | undefined;
		let requests: number | undefined;
		let cost: number | undefined;
		let contextTokens: number | undefined;
		let contextWindow: number | undefined;
		let retry: JobSnapshot["retry"];
		if (latest.type === "task") {
			// A collided job id is suffixed (`Foo-2`) while its agent id stays `Foo`.
			const progressRecord = agentProgress(latest.latestDetails, current?.agentId ?? latest.id);
			if (progressRecord) {
				const modelValue = progressRecord?.resolvedModel;
				if (typeof modelValue === "string") {
					const trimmed = modelValue.trim();
					if (trimmed) resolvedModel = trimmed;
				}
				const identityValue = progressRecord?.resolvedModelIdentity;
				if (typeof identityValue === "string") {
					const trimmed = identityValue.trim();
					if (trimmed) resolvedModelIdentity = trimmed;
				}
				const thinkingValue = progressRecord?.resolvedThinkingLevel;
				if (typeof thinkingValue === "string") {
					resolvedThinkingLevel = parseConfiguredThinkingLevel(thinkingValue);
				}
				advisor = progressRecord?.advisor === true;
				const completionValue = progressRecord?.completionPercent;
				if (typeof completionValue === "number" && Number.isFinite(completionValue)) {
					completionPercent = completionValue;
				}
				const stageValue = progressRecord?.stage;
				if (typeof stageValue === "string") {
					const trimmed = stageValue.trim();
					if (trimmed) stage = trimmed;
				}
				requests = finiteNumber(progressRecord?.requests);
				cost = finiteNumber(progressRecord?.cost);
				contextTokens = finiteNumber(progressRecord?.contextTokens);
				contextWindow = finiteNumber(progressRecord?.contextWindow);
				retry = retrySnapshot(progressRecord?.retryState, now);
			}
		}
		const running = current ? stillRunning(current) : latest.status === "running";
		const widget = current ? session.asyncJobManager?.widgets?.view(current) : undefined;
		const step = shellStep(current?.process?.trace?.());
		const snapshot: JobSnapshot = {
			id: latest.id,
			type: latest.type,
			status: running ? "running" : (latest.status as JobSnapshot["status"]),
			label: latest.label,
			...(step ? { step } : {}),
			...(latest.intent ? { intent: latest.intent } : {}),
			durationMs: Math.max(0, (latest.endTime ?? now) - latest.startTime),
			...(live && running ? { startedAtMs: latest.startTime } : {}),
			...(latest.endTime !== undefined ? { settledAtMs: latest.endTime } : {}),
			...(exitCode !== undefined ? { exitCode } : {}),
			...(resolvedModel ? { resolvedModel } : {}),
			...(resolvedModelIdentity ? { resolvedModelIdentity } : {}),
			...(resolvedThinkingLevel !== undefined ? { resolvedThinkingLevel } : {}),
			...(advisor ? { advisor: true } : {}),
			...(completionPercent !== undefined && running ? { completionPercent } : {}),
			...(stage ? { stage } : {}),
			...(requests !== undefined && running ? { requests } : {}),
			...(cost !== undefined && running ? { cost } : {}),
			...(contextTokens !== undefined && running ? { contextTokens } : {}),
			...(contextWindow !== undefined && running ? { contextWindow } : {}),
			...(retry && running ? { retry } : {}),
			...(widget ? { widget } : {}),
			...(!resultConsumed && latest.resultText ? { resultText: latest.resultText } : {}),
			...(!resultConsumed && latest.errorText ? { errorText: latest.errorText } : {}),
			...(!resultConsumed && latest.latestDetails?.meta ? { meta: latest.latestDetails.meta } : {}),
			...(!resultConsumed && latest.structured ? { structured: latest.structured } : {}),
			...(latest.type === "task" ? { agentUrlId: current?.agentId ?? latest.id } : {}),
			...(latest.agentOutputPublished !== undefined ? { agentOutputPublished: latest.agentOutputPublished } : {}),
		};
		const images = (!resultConsumed && latest.latestDetails?.images) || [];
		// The job this read saw: a later job can take the id before the result is acknowledged.
		return { snapshot, images, generation: latest.generation };
	});
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Snapshot the retry countdown without reporting a failure while recovery is in progress. */
function retrySnapshot(state: unknown, now: number): JobSnapshot["retry"] {
	if (!isRecord(state)) return undefined;
	const attempt = finiteNumber(state.attempt);
	const maxAttempts = finiteNumber(state.maxAttempts);
	if (attempt === undefined || maxAttempts === undefined) return undefined;
	const startedAtMs = finiteNumber(state.startedAtMs) ?? now;
	const delayMs = finiteNumber(state.delayMs) ?? 0;
	return {
		attempt,
		maxAttempts,
		remainingMs: Math.max(0, startedAtMs + delayMs - now),
	};
}

/**
 * Progress suffix for a running task row, e.g.
 * ` — 5h7m · 90 req · $18.40 · ctx 160K/1M · stage: implementing`, from the
 * fields {@link snapshotJobs} copies out of the task's latest progress record.
 * A task in an automatic retry leads with it, so a row that is only
 * re-sending a failed request does not read as work. Once the delay elapses,
 * the row says the retry is due, not that the request has gone out.
 * Returns `""` for any other row and for a running task without progress
 * fields, so those rows keep their plain shape; duration alone never makes a
 * suffix. Pass `duration: false` where the row already shows the run time.
 */
export function runningTaskProgressSuffix(job: JobSnapshot, options: { duration: boolean }): string {
	if (job.type !== "task" || job.status !== "running") return "";
	const parts: string[] = [];
	if (job.retry) {
		const { attempt, maxAttempts, remainingMs } = job.retry;
		parts.push(
			remainingMs > 0
				? `retrying ${attempt}/${maxAttempts} in ${formatDuration(remainingMs)}`
				: `retry ${attempt}/${maxAttempts} due`,
		);
	}
	if (job.requests !== undefined && job.requests > 0) parts.push(`${job.requests} req`);
	if (job.cost !== undefined && job.cost > 0) parts.push(job.cost < 0.005 ? "<$0.01" : `$${job.cost.toFixed(2)}`);
	if (job.contextTokens !== undefined && job.contextTokens > 0) {
		parts.push(
			job.contextWindow !== undefined && job.contextWindow > 0
				? `ctx ${formatNumber(job.contextTokens)}/${formatNumber(job.contextWindow)}`
				: `ctx ${formatNumber(job.contextTokens)}`,
		);
	}
	if (job.completionPercent !== undefined) parts.push(`~${job.completionPercent}%`);
	if (job.stage) parts.push(`stage: ${job.stage.replace(/\s+/g, " ")}`);
	if (parts.length === 0) return "";
	if (options.duration) parts.unshift(formatDuration(job.durationMs));
	return ` — ${parts.join(" · ")}`;
}

/** Ids of `ownerId`'s jobs that have already settled — a call's entry state. */
export function settledJobIds(manager: AsyncJobManagerApi, ownerId: string | undefined): Set<string> {
	return new Set(
		manager
			.getAllJobs({ ownerId })
			.filter(job => !stillRunning(job))
			.map(job => job.id),
	);
}

/** Inputs that let a snapshot describe how a settled result reached its owner. */
export interface JobResultOptions {
	/**
	 * Ids already settled when this call started, captured before its first
	 * await. A settled job outside this set finished while the call was in
	 * flight, so the call itself handed the result over. Membership is the
	 * evidence — comparing timestamps would call a job settled in the same
	 * millisecond as the call "delivered by it" (#16052 review).
	 *
	 * Absent for `jobs`, which never waits and therefore only ever reports
	 * results it did not deliver.
	 */
	settledAtEntry?: ReadonlySet<string>;
	/**
	 * Epoch ms when this call started. Used only to state how long before the
	 * call a genuinely late result had settled.
	 */
	startedAtMs?: number;
	/** Jobs a kill found running and stopped, as opposed to an agent it killed after its job had settled. */
	killedJobs?: ReadonlySet<string>;
	/** Settled `wake: "all"` members a `wait` held with the rest of their wave; their push never left. */
	heldAtEntry?: ReadonlySet<string>;
	elapsedTails?: ReadonlyMap<string, ElapsedJobTail>;
	/**
	 * Leave out settled `wake: "all"` members their wave still holds (see {@link waveHeld}), judged from fresh rows:
	 * a worker's row copies cannot hold a member the manager already released.
	 */
	holdOpenWaves?: boolean;
}

/**
 * Model-facing delivery line for one settled job. Three very different
 * situations used to read as the same "not auto-delivered" failure:
 *
 * - the job finished while this call was already running: the call is what
 *   handed the result over — the completion push was never lost, the call
 *   simply won the race;
 * - it had already finished and its push was still queued when this snapshot
 *   consumed it: the snapshot superseded that push, so the follow-up cannot
 *   arrive — promising one would make the model expect a duplicate;
 * - it had already finished and nothing is on the way: a genuinely late
 *   result, reported with how long before the call it settled.
 *
 * A queued push this snapshot consumed is always reported as superseded:
 * `consumeJobResults` re-checks `isDeliveryPending` per id before it
 * acknowledges the queue, so every pending push the snapshot reads lands in
 * the superseded set — a "push still on the way" line could never be reached.
 *
 * `watchedByWait` is the fallback evidence for a snapshot that did not capture
 * its entry state (a direct `buildJobResult` call): a suppressed delivery means
 * a `wait` was watching the job when it settled, so that wait handed the result
 * over. It keeps the wording #17040 gave it. Entry-state membership decides
 * whenever it is available, because a job suppressed by an earlier, interrupted
 * wait is settled at this call's entry and was not delivered by it.
 */
function describeDelivery(
	job: JobSnapshot,
	op: "wait" | "cancel" | "jobs",
	options: JobResultOptions,
	alreadyConsumed: boolean,
	deliverySuperseded: boolean,
	watchedByWait: boolean,
): string {
	if (alreadyConsumed) return "Delivery: already delivered or recovered.";
	if (options.heldAtEntry?.has(job.id)) return "Delivery: delivered by this wait with the rest of its wave.";
	if (options.settledAtEntry === undefined) {
		if (watchedByWait) return "Delivery: delivered directly to wait.";
	} else if (!options.settledAtEntry.has(job.id)) {
		const surface = op === "wait" ? "this wait" : "this call";
		const when = op === "wait" ? "it finished while you were waiting" : "it finished as the call ran";
		return `Delivery: delivered by ${surface} — ${when}.`;
	}
	const settledAt = job.settledAtMs;
	const startedAt = options.startedAtMs;
	const age =
		settledAt !== undefined && startedAt !== undefined && startedAt > settledAt
			? formatDuration(startedAt - settledAt)
			: undefined;
	if (deliverySuperseded) {
		const before = age === undefined ? "" : ` (it finished ${age} before this call)`;
		return `Delivery: handed over by this snapshot${before} — this snapshot superseded its queued completion push.`;
	}
	return `Delivery: not auto-delivered; recovered by this snapshot${
		age === undefined ? "" : ` — it had already finished ${age} before this call`
	}.`;
}

export function buildJobResult(
	session: ToolSession,
	manager: AsyncJobManagerApi,
	op: "wait" | "cancel",
	jobs: TrackedJobLike[],
	cancelOutcomes: CancelOutcome[],
	agents: AgentActivitySnapshot[] = [],
	options: JobResultOptions = {},
): AgentToolResult<CoordinationDetails> {
	// Deduplicate by id (cancelled jobs may also appear in the watched set).
	const seen = new Set<string>();
	const uniqueJobs = jobs.filter(j => {
		if (seen.has(j.id)) return false;
		seen.add(j.id);
		return true;
	});
	const now = Date.now();
	const reads = readJobs(session, uniqueJobs, false).filter(
		({ snapshot }, index) =>
			snapshot.status === "running" ||
			!options.holdOpenWaves ||
			uniqueJobs[index]!.deliveryGroup === undefined ||
			!waveHeld(manager.getJob(snapshot.id) ?? uniqueJobs[index]!, now),
	);
	const jobResults = reads.map(job => job.snapshot);
	// The process tree, not the output capture that follows it, decides whether a killed job is still running.
	const savingOutput = new Set<string>();
	if (op === "cancel") {
		for (const job of jobResults) {
			if (job.status !== "running" || !manager.getJob(job.id)?.process?.exited?.()) continue;
			job.status = "cancelled";
			savingOutput.add(job.id);
		}
	}
	// Each read names the job it saw: a later job under the id has marks of its own.
	const readGenerations = new Map(reads.map(read => [read.snapshot.id, read.generation] as const));
	const alreadyConsumed = new Set(
		jobResults.filter(job => manager.isJobResultConsumed(job.id, readGenerations.get(job.id))).map(job => job.id),
	);
	const watchedByWait = new Set(
		op === "wait"
			? jobResults
					.filter(
						job =>
							!alreadyConsumed.has(job.id) && manager.isDeliverySuppressed(job.id, readGenerations.get(job.id)),
					)
					.map(job => job.id)
			: [],
	);

	const taken = reads.filter(read => read.snapshot.status !== "running");
	manager.consumeJobResults(
		taken.map(read => read.snapshot.id),
		Object.fromEntries(
			taken.flatMap(read => (read.generation === undefined ? [] : [[read.snapshot.id, read.generation] as const])),
		),
	);

	// Read AFTER `consumeJobResults`: that call is what supersedes a queued push,
	// so reading before it would always miss the jobs this snapshot handed over
	// and the line would promise a follow-up that cannot arrive (#16135 review).
	const deliverySuperseded = new Set(
		jobResults.filter(job => manager.isDeliverySuperseded(job.id)).map(job => job.id),
	);

	const running = jobResults.filter(j => j.status === "running");
	const survivors = new Set(running.map(j => j.id));
	const killed = cancelOutcomes.filter(o => o.status === "cancelled" && !survivors.has(o.id));
	// A job this kill ended is reported there alone; one whose leftover agent it killed keeps its own result.
	const killedIds = new Set(killed.filter(o => options.killedJobs?.has(o.id)).map(o => o.id));
	const completed = jobResults.filter(j => j.status !== "running" && !killedIds.has(j.id));

	const lines: string[] = [];

	const describeSettled = (j: JobSnapshot): void => {
		if (j.intent) lines.push(`Intent: ${j.intent}`);
		lines.push(`Label: ${j.label}`);
		const handles = taskAgentHandles(j.id, j, j.agentUrlId);
		if (handles) {
			lines.push(
				handles === "agent"
					? `Agent: agent://${j.agentUrlId}, history://${j.agentUrlId}`
					: `Agent: history://${j.agentUrlId}`,
			);
		}
		if (j.status !== "cancelled" && !killedIds.has(j.id)) {
			lines.push(
				describeDelivery(
					j,
					op,
					options,
					alreadyConsumed.has(j.id),
					deliverySuperseded.has(j.id),
					watchedByWait.has(j.id),
				),
			);
		}
		if (j.resultText) {
			lines.push("```", j.resultText, "```");
		}
		if (j.errorText) {
			lines.push(`Error: ${j.errorText}`);
		}
		const row = manager.getJob(j.id);
		const generation = readGenerations.get(j.id);
		const job = row && (generation === undefined || row.generation === generation) ? row : undefined;
		const terminal =
			job && !alreadyConsumed.has(j.id) && unseenTerminalOutput(job, session.getAgentId?.() ?? "", manager);
		if (terminal) lines.push(terminal);
		if (savingOutput.has(j.id)) lines.push(`Output: proc://${j.id}/streams (still being saved)`);
		if (j.structured) {
			const hasData = Object.hasOwn(j.structured, "data");
			let header = `Structured output: ${structuredStatusLabel(j.structured.status)}`;
			if (j.structured.error) header += `: ${j.structured.error}`;
			// Valid results never inline the JSON here — it duplicates the
			// `<output>` block above (or breaks mid-JSON once truncated at
			// 4k), which contradicts async-result.md's contract of pointing
			// to `agent://<id>` instead (PR #10625 review).
			if (hasData) header += `; full payload at agent://${j.agentUrlId}, fields via agent://${j.agentUrlId}/<field>`;
			lines.push(header);
			if (j.structured.status !== "valid") {
				const block = renderStructuredJson(j.structured);
				if (block) lines.push("```json", block, "```");
			}
		}
		lines.push("");
	};

	for (const o of cancelOutcomes) {
		if (survivors.has(o.id)) {
			const kill =
				o.status === "cancelled"
					? `Kill sent to background job ${o.id}, but it is still running`
					: `An earlier kill of background job ${o.id} is still in progress`;
			lines.push(`${kill}; its end will be delivered.`, "");
		} else if (o.status !== "cancelled") lines.push(o.message, "");
	}

	if (killed.length > 0) {
		lines.push(`## Cancelled (${killed.length})\n`);
		for (const o of killed) {
			lines.push(`- ${o.message}`);
			const job = killedIds.has(o.id) ? jobResults.find(j => j.id === o.id) : undefined;
			if (job) describeSettled(job);
			else lines.push("");
		}
	}

	if (completed.length > 0) {
		lines.push(`## Completed (${completed.length})\n`);
		for (const j of completed) {
			lines.push(`### ${j.id} [${j.type}] — ${j.status}`);
			describeSettled(j);
		}
	}

	if (running.length > 0) {
		lines.push(`## Still Running (${running.length})\n`);
		for (const j of running) {
			const intent = j.intent ? `${j.intent} — ` : "";
			// A terminal result beats an elapsed snapshot; don't show uncommitted tails beside it.
			const tail = !completed.length ? options.elapsedTails?.get(j.id) : undefined;
			let suffix = runningTaskProgressSuffix(j, { duration: true });
			if (j.type === "bash") {
				const job = manager.getJob(j.id);
				const deadline = job?.deadlineAt;
				let modified = tail?.lastOutputAt ?? job?.process?.outputModified?.();
				// Outside an elapsed wait use cached watermarks, never index a redirected file to paint a row.
				if (!tail && job?.process?.streams) {
					for (const stream of job.process.streams.list()) {
						if (stream.total > 0 && stream.modified > 0) modified = Math.max(modified ?? 0, stream.modified);
					}
				}
				const now = Date.now();
				suffix = ` — up ${formatDuration(j.durationMs)}; ${deadline === undefined ? "no deadline" : `deadline in ${formatDuration(Math.max(0, deadline - now))}`}`;
				if (!tail?.quietText) {
					if (modified !== undefined) suffix += `; last output ${formatDuration(Math.max(0, now - modified))} ago`;
					else if (!tail?.block)
						suffix += job?.outputs ? "; last output time unavailable" : "; no output since launch";
				}
			}
			lines.push(`- \`${j.id}\` [${j.type}] — ${intent}${j.label}${suffix}`);
			if (tail?.block) lines.push(tail.block);
			if (tail?.quietText) lines.push(tail.quietText);
			if (tail?.alsoNew) lines.push(tail.alsoNew);
		}
	}

	if (agents.length > 0) {
		if (lines.length > 0) lines.push("");
		lines.push(...describeAgents(agents));
	}

	// A tool result must never be empty text — the model cannot tell "no
	// jobs" from a malfunction (reported exactly that way in QA).
	if (lines.length === 0) {
		lines.push("No background jobs.");
	}

	const details: CoordinationDetails = {
		op,
		// The report is complete even when an individual job's raw capture failed.
		meta: { source: { type: "report", value: "background jobs snapshot" } },
		jobs: jobResults,
		...(!completed.length && options.elapsedTails && running.some(job => options.elapsedTails?.get(job.id)?.block)
			? { hasNewOutput: true }
			: {}),
		...(cancelOutcomes.length ? { cancelled: cancelOutcomes.map(({ id, status }) => ({ id, status })) } : {}),
		...(agents.length ? { agents } : {}),
	};
	return {
		// This report replaces the jobs' own deliveries, so it carries their images too.
		content: [
			{ type: "text", text: lines.join("\n").trimEnd() },
			...reads.flatMap(job => (completed.includes(job.snapshot) ? job.images : [])),
		],
		details,
		// A wait where everything is still running carries no new information
		// once a later wait exists — same predicate the TUI uses to displace
		// stale waiting frames.
		...(isWaitingPollDetails(details) ? { useless: true } : {}),
	};
}

/**
 * Longest a kill waits for shell children to end: the native shell sends TERM at once and KILL a second
 * later, so a process tree still alive now outlived both.
 */
const KILL_SETTLE_MS = 2_000;

/**
 * `cancel`: kill the named jobs and report how each ended. One that outlives the kill is reported as
 * running, and its end is delivered later. Throws once `signal` aborts, leaving what ended to its delivery.
 */
export async function executeCancel(
	session: ToolSession,
	manager: AsyncJobManagerApi,
	ownerId: string | undefined,
	ids: string[],
	options: { startedAtMs?: number; settledAtEntry?: ReadonlySet<string>; signal?: AbortSignal } = {},
): Promise<AgentToolResult<CoordinationDetails>> {
	// Same rule as `wait`: a job that settled after this call began is one this
	// call is handing over, not a lost completion push (#16052). The caller may
	// pass its own start time — `write proc://<id>/kill` awaits a broker lookup
	// first, so stamping here would miss a job that settled during that await.
	const callStartedAt = options.startedAtMs ?? Date.now();
	const settledAtEntry = options.settledAtEntry ?? settledJobIds(manager, ownerId);
	// Watched until the report is built, so a job that ends meanwhile is reported here and not also pushed.
	const watched = visibleJobs(manager, ids, ownerId).filter(stillRunning);
	const watchedIds = watched.map(job => job.id);
	const watchedGenerations = Object.fromEntries(watched.map(job => [job.id, job.generation] as const));
	manager.watchJobs(watchedIds, watchedGenerations);
	// Agent jobs this call cancelled, for their owner if the caller stops waiting for the report.
	const cancelledHere: CancelledAgentJob[] = [];
	try {
		// One deadline for the whole call: every kill starts now and the report waits for them together, so a kill of
		// several jobs answers as soon as a kill of one.
		const deadlineAt = Date.now() + KILL_SETTLE_MS;
		const killOptions = { deadlineAt, signal: options.signal };
		// A kill that reaches the agent through its registration (its own job row is gone or settled) ends the job of a
		// later turn it runs as cancelled, not failed; that job tells the owner of its end, as it did when it failed.
		const registrationKill = { ...killOptions, jobs: { by: "you", tellOwner: true } };
		const outcomes: Array<Promise<CancelOutcome>> = [];
		const killedJobs = new Set<string>();
		for (const id of ids) {
			const existing = manager.getJob(id);
			if (!existing || existing.ownerId !== ownerId) {
				// No job by this id (or it belongs to another agent): a budget-aborted
				// keep-alive subagent lives on as a jobless registration long after its
				// job row is reaped, so let cancel reach the agent registration too.
				outcomes.push(cancelAgentRegistration(session, ownerId, id, AGENT_KILL_LABEL, registrationKill));
				continue;
			}
			if (existing.status !== "running") {
				// The job row settled but may still be inside the retention window.
				// The agent registration behind it (job id == agent id for task
				// spawns) can outlive the row as an idle/parked zombie — try the
				// registration kill before reporting the row as already done.
				const status = existing.status;
				outcomes.push(
					cancelAgentRegistration(session, ownerId, id, AGENT_KILL_LABEL, registrationKill).then(
						(regOutcome): CancelOutcome =>
							regOutcome.status === "cancelled"
								? regOutcome
								: { id, status: "already_completed", message: `Background job ${id} is already ${status}.` },
					),
				);
				continue;
			}
			// Cancelling a task job alone only aborts its current turn: the agent stays
			// live and idle, and the next message queued for it starts it again. Kill
			// the agent too, as an explicit kill, before its run observes the abort.
			const runAgent = agentRunOf(existing);
			// Read before the kill detaches it: whether the agent's tool calls still run tells, if the caller stops
			// waiting, a run that ended from one the kill cut short ({@link tellOwnerOfRunsEndedFirst}).
			const agentSession = runAgent ? (session.agentRegistry?.get(runAgent)?.session ?? null) : null;
			const killing = runAgent
				? cancelAgentRegistration(session, ownerId, runAgent, AGENT_KILL_LABEL, killOptions)
				: undefined;
			// The kill's first step has run (the abort that labels the stopped turn, the tombstone): end the job now, before
			// the stopped run settles it as failed. This call's report tells the owner of it, so the job delivers nothing.
			// A job with no agent ends here as before.
			const cancelled = manager.cancel(id, { ownerId }, runAgent ? { by: "you" } : undefined);
			if (cancelled && runAgent && killing) {
				cancelledHere.push({ id, generation: existing.generation, agentId: runAgent, agentSession, killing });
			}
			outcomes.push(
				(async (): Promise<CancelOutcome> => {
					const agentKill = await killing;
					if (manager.getJob(id)?.status !== "cancelled" && agentKill?.status !== "cancelled") {
						return { id, status: "already_completed", message: `Background job ${id} is already completed.` };
					}
					killedJobs.add(id);
					return {
						id,
						status: "cancelled",
						message:
							agentKill?.status === "cancelled"
								? `Cancelled background job ${id}. ${agentKill.message}`
								: `Cancelled background job ${id}.`,
					};
				})(),
			);
		}
		const cancelOutcomes = await Promise.all(outcomes);
		const stopping = visibleJobs(manager, ids, ownerId).filter(stillRunning);
		if (stopping.length > 0) {
			await raceJobSettlement(
				Promise.all(stopping.map(job => job.promise)),
				Math.max(1, deadlineAt - Date.now()),
				options.signal,
			);
		}
		// The caller is gone, so nothing would read this report.
		options.signal?.throwIfAborted();
		return buildJobResult(session, manager, "cancel", visibleJobs(manager, ids, ownerId), cancelOutcomes, [], {
			startedAtMs: callStartedAt,
			settledAtEntry,
			killedJobs,
		});
	} catch (error) {
		if (options.signal?.aborted) tellOwnerOfRunsEndedFirst(session, manager, cancelledHere);
		throw error;
	} finally {
		manager.unwatchJobs(watchedIds, watchedGenerations);
	}
}

/** A job that a kill cancelled in its first step: the agent whose run it is, that agent's session, the kill's outcome. */
interface CancelledAgentJob {
	id: string;
	/** The cancelled job's generation: a later job can take the id before the owner is told. */
	generation: number;
	agentId: string;
	agentSession: KillableSession | null;
	killing: Promise<unknown>;
}

/**
 * The caller of a kill stopped waiting for its report, so the report does not reach the owner. Each of `jobs`, which
 * the kill cancelled, tells the owner how it ended if its run ended before the agent's close did (the release of its
 * registration, or the kill itself where no lifecycle releases it): the job settled with no tool call of the agent
 * still running. A kill that cancelled jobs only after the agent's close found such a job settled, with the result the
 * owner then got once the kill's watch ended. A run that the kill cut short, with a tool call still running when its
 * job settles, or one that goes on past the close, tells nothing, as such a job that kill cancelled did not.
 */
function tellOwnerOfRunsEndedFirst(
	session: ToolSession,
	manager: AsyncJobManagerApi,
	jobs: readonly CancelledAgentJob[],
): void {
	const lifecycle = session.agentLifecycle?.();
	for (const { id, generation, agentId, agentSession, killing } of jobs) {
		const job = manager.getJob(id);
		// The row of the job this kill cancelled: once it is gone, a later job under the id is not the kill's to tell of.
		if (!job || job.generation !== generation) continue;
		const runEnded = (): boolean => !agentSession || runningToolCalls(agentSession).length === 0;
		if (job.endTime !== undefined) {
			if (runEnded()) manager.tellOwnerOfCancel(id, generation);
			continue;
		}
		const closed = lifecycle ? lifecycle.whenReleased(agentId) : killing;
		void Promise.race([
			job.promise.then(
				() => true,
				() => true,
			),
			closed.then(
				() => false,
				() => false,
			),
		]).then(settledFirst => {
			if (settledFirst && runEnded()) manager.tellOwnerOfCancel(id, generation);
		});
	}
}

/**
 * What became of an evicted job, in one line: when it settled, whether its
 * result reached the owner, and why its row is gone.
 */
export function describeEvictedJob(record: EvictedJob, now: number = Date.now()): string {
	const settled = record.endTime === undefined ? "" : ` ${formatDuration(Math.max(0, now - record.endTime))} ago`;
	const result = record.delivered
		? "its result reached you then (a follow-up message or a wait result)"
		: record.reason === "cleared"
			? "its undelivered result was dropped"
			: "its result was never read";
	const gone =
		record.reason === "cleared"
			? "its row was cleared when your session was reset, replaced, or switched"
			: "its row has since expired";
	return `${record.id} [${record.type}] ${record.status}${settled} — ${record.label.replace(/\s+/g, " ")}; ${result}; ${gone}.`;
}

/**
 * The agent whose run `job` is: a spawned agent's job, or a later turn's job of
 * it, which takes the agent id with a `-N` collision suffix. Undefined for any
 * other job, including a workpool batch, which runs on a pool worker it does not own.
 */
export function agentRunOf(job: AsyncJob): string | undefined {
	const agentId = job.agentId;
	if (job.type !== "task" || !agentId) return undefined;
	if (job.id === agentId) return agentId;
	return job.id.startsWith(`${agentId}-`) && /^\d+$/.test(job.id.slice(agentId.length + 1)) ? agentId : undefined;
}

/** What killing an agent registration reaches: the registry it lives in and the lifecycle that releases it. */
export type AgentKillScope = Pick<ToolSession, "agentRegistry" | "agentLifecycle">;

/**
 * Stop agent `id` for good on its parent's behalf, as cancelling its task job
 * does (see {@link executeCancel}): kill its registration so no queued message
 * restarts it, and in the same step cancel the job that runs it, if one still
 * runs, as cancelled by `by`, telling its owner nothing.
 * `reason` goes to {@link cancelAgentRegistration}.
 */
export async function stopAgentRun(
	scope: AgentKillScope,
	manager: AsyncJobManagerApi | undefined,
	id: string,
	reason: InterruptReason,
	by: string,
): Promise<CancelOutcome> {
	const jobs: AsyncJobCancelOptions = { by };
	const killing = cancelAgentRegistration(scope, scope.agentRegistry?.get(id)?.parentId, id, reason, { jobs });
	// The kill's first step has run and ended the jobs its parent owns; a job in `manager` it missed ends here.
	let cancelledJob = false;
	for (const job of manager?.getRunningJobs() ?? []) {
		if (agentRunOf(job) === id && manager?.cancel(job.id, { ownerId: job.ownerId }, jobs)) cancelledJob = true;
	}
	const outcome = await killing;
	if (outcome.status === "cancelled" || !cancelledJob) return outcome;
	return { id, status: "cancelled", message: `Cancelled the job running agent ${id}.` };
}

/**
 * Longest a kill waits for the agent it stops to close before it answers. The kill's first step already keeps the
 * agent from starting anything more, so the answer waits neither for a tool that ignores the abort nor for the last
 * transcript write: the close goes on behind the answer, and a failure of it is logged.
 */
export const AGENT_KILL_ANSWER_MS = 2_000;

/**
 * Longest the close of a killed agent waits for its turn to end before the session is sealed. The answer does not wait
 * for it, so it is long: a tool that ignores the abort still gets its result, and the turn its abort record, into the
 * transcript that `history://` shows and that a later message reopens. A process end cuts it short; the transcript
 * then records each call still running as of unknown outcome, and the turn's stop (see the dispose option
 * `stoppedTurnReason`).
 */
export const KILLED_AGENT_DRAIN_MS = 10 * 60_000;

/** How the close of a killed agent stood when the kill answered. */
export type AgentKillClose = (
	| { state: "closed"; released: boolean }
	| { state: "failed"; error: unknown }
	| { state: "closing" }
) & {
	/**
	 * Tool calls still running at the answer, of the agent and of the helpers below it, as `name {arguments}` (a
	 * helper's with `(in its helper <id>)`): the abort asked them to stop.
	 */
	runningTools: string[];
};

/** Longest argument preview of a still-running tool call in a kill's answer. */
const RUNNING_TOOL_PREVIEW_CHARS = 160;

/** What a kill reads of the session of the agent it stops, or of the agent that owns the stopped agent's jobs. */
export interface KillableSession {
	abort(options: { reason: InterruptReason }): Promise<void>;
	readonly agent?: {
		readonly state: { readonly messages: readonly AgentMessage[]; readonly pendingToolCalls?: ReadonlySet<string> };
	};
	/** The jobs this agent owns, its helpers' runs among them. */
	readonly asyncJobManager?: Pick<AsyncJobManagerApi, "getRunningJobs" | "cancel">;
}

/** What a kill reads of the agent it stops: a registry ref, or the agent hub's view of one. */
export interface KillableAgent {
	readonly id: string;
	readonly status: string;
	readonly parentId?: string;
	readonly session: KillableSession | null;
}

/** How a kill answers, what it reads the roster for, and how it ends the killed agent's jobs. */
export interface AgentKillOptions {
	deadlineAt?: number;
	signal?: AbortSignal;
	/**
	 * The agents the kill looks through: for the helpers of the killed agent whose tools still run, and, with `jobs`,
	 * for the agent that owns the killed agent's jobs (its parent).
	 */
	agents?: () => Iterable<KillableAgent>;
	/**
	 * End the running jobs of the killed agent (its spawn, a later turn) in its parent's job manager, in the kill's
	 * first step, so each ends `cancelled` before the stopped run settles; how the parent hears of it is up to these
	 * options. Without them a job settles as its stopped run does.
	 */
	jobs?: AsyncJobCancelOptions;
}

/**
 * Kill agent `ref` for good: abort its turn with `reason` and release it as an `aborted` tombstone (the agent
 * lifecycle's `release` with `tombstone: true`). Both start in this call's first step, with no await between them: the
 * abort labels the turn it stops, and the release detaches the session and publishes `aborted` before the caller's
 * next step, so no queued message, wake or end of the agent's run starts it again. Neither waits for the other.
 *
 * Answers once the agent has closed, or at `deadlineAt` (default: {@link AGENT_KILL_ANSWER_MS} from now) or when
 * `signal` aborts, with the close still going on: a tool that ignores the abort, or the last transcript write, then
 * ends behind the answer, and a failure of the close is logged. `failed` means the abort or the tombstone's write
 * failed; the session is detached and disposed either way. The answer names the tool calls still running, the
 * agent's and those of its helpers among `agents`.
 */
export function killAgent<T extends KillableAgent>(
	lifecycle: {
		release(
			id: string,
			expected: NoInfer<T>,
			options: { tombstone: true; dispose: { drainTimeoutMs: number; stoppedTurnReason: string } },
		): Promise<boolean>;
	},
	ref: T,
	reason: InterruptReason,
	options: AgentKillOptions = {},
): Promise<AgentKillClose> {
	// Read first: the release detaches the session from the ref.
	const session = ref.session;
	const aborting = session && ref.status === "running" ? Promise.try(() => session.abort({ reason })) : undefined;
	const releasing = lifecycle.release(ref.id, ref, {
		tombstone: true,
		dispose: { drainTimeoutMs: KILLED_AGENT_DRAIN_MS, stoppedTurnReason: reason },
	});
	// After the abort, which labels the stopped turn: a job's own cancel aborts the run without that label.
	if (options.jobs) {
		try {
			cancelAgentJobs(options.agents?.(), ref, options.jobs);
		} catch (error) {
			// A manager on a thread that has gone away: the kill still happened, and the stopped run settles its job.
			logger.warn("Could not cancel the jobs of a killed agent", { id: ref.id, error: String(error) });
		}
	}
	const closing = Promise.allSettled([releasing, aborting]).then(([released, aborted]) => {
		if (released.status === "rejected") throw released.reason;
		if (aborted.status === "rejected") throw aborted.reason;
		return released.value;
	});
	return answerAgentKill(closing, ref.id, session, options);
}

/**
 * Cancel the running jobs that run agent `ref` (its spawn, a later turn), in the job manager of its parent among
 * `agents`, which owns them. Returns how many it cancelled.
 */
export function cancelAgentJobs(
	agents: Iterable<KillableAgent> | undefined,
	ref: { readonly id: string; readonly parentId?: string },
	options: AsyncJobCancelOptions,
): number {
	if (!agents || !ref.parentId) return 0;
	let manager: KillableSession["asyncJobManager"];
	for (const agent of agents) {
		if (agent.id === ref.parentId) manager = agent.session?.asyncJobManager;
	}
	let cancelled = 0;
	for (const job of manager?.getRunningJobs() ?? []) {
		if (agentRunOf(job) === ref.id && manager?.cancel(job.id, { ownerId: job.ownerId }, options)) cancelled++;
	}
	return cancelled;
}

async function answerAgentKill(
	closing: Promise<boolean>,
	id: string,
	session: KillableSession | null,
	options: AgentKillOptions,
): Promise<AgentKillClose> {
	const deadlineAt = options.deadlineAt ?? Date.now() + AGENT_KILL_ANSWER_MS;
	const closed = closing.then(
		(released): AgentKillClose => ({ state: "closed", released, runningTools: [] }),
		(error: unknown): AgentKillClose => ({ state: "failed", error, runningTools: [] }),
	);
	const ended = await raceJobSettlement(closed, Math.max(1, deadlineAt - Date.now()), options.signal);
	const runningTools = [...(session ? runningToolCalls(session) : []), ...helperToolCalls(id, options.agents?.())];
	if ("state" in ended) return { ...ended, runningTools };
	trackLateCleanup(
		closing.then(() => {}),
		{ id, resource: "killed agent" },
	);
	return { state: "closing", runningTools };
}

/** The tool calls `session` has dispatched and not finished, as `name {arguments}`. */
function runningToolCalls(session: KillableSession): string[] {
	try {
		return pendingToolCallNames(session);
	} catch (error) {
		// A session on another thread that has gone away: the kill still happened; its tools go unnamed.
		logger.warn("Could not read the running tool calls of a killed agent", { error: String(error) });
		return [];
	}
}

function pendingToolCallNames(session: KillableSession): string[] {
	const state = session.agent?.state;
	const pendingToolCalls = state?.pendingToolCalls;
	if (!state || !pendingToolCalls?.size) return [];
	const messages = state.messages;
	const named = new Map<string, string>();
	// Tools run after their assistant message ends: the pending calls are in the newest assistant turns.
	for (let i = messages.length - 1; i >= 0 && named.size < pendingToolCalls.size; i--) {
		const message = messages[i];
		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			if (block.type !== "toolCall" || !pendingToolCalls.has(block.id)) continue;
			const args = JSON.stringify(block.arguments) ?? "";
			const preview =
				args.length > RUNNING_TOOL_PREVIEW_CHARS ? `${args.slice(0, RUNNING_TOOL_PREVIEW_CHARS)}…` : args;
			named.set(block.id, `${block.name} ${preview}`);
		}
	}
	return [...pendingToolCalls].map(callId => named.get(callId) ?? `a tool call (${callId})`);
}

/** The running tool calls of the helpers below agent `id` among `agents`, each as `name {arguments} (in its helper <id>)`. */
function helperToolCalls(id: string, agents: Iterable<KillableAgent> | undefined): string[] {
	if (!agents) return [];
	const children = new Map<string, KillableAgent[]>();
	for (const agent of agents) {
		if (!agent.parentId) continue;
		const siblings = children.get(agent.parentId);
		if (siblings) siblings.push(agent);
		else children.set(agent.parentId, [agent]);
	}
	const calls: string[] = [];
	const reached = new Set([id]);
	const parents = [id];
	for (let parent = parents.shift(); parent !== undefined; parent = parents.shift()) {
		for (const helper of children.get(parent) ?? []) {
			if (reached.has(helper.id)) continue;
			reached.add(helper.id);
			parents.push(helper.id);
			if (!helper.session) continue;
			for (const call of runningToolCalls(helper.session)) calls.push(`${call} (in its helper ${helper.id})`);
		}
	}
	return calls;
}

/** The kill's answer about agent `id`, for the agent or person who killed it. */
export function describeAgentKill(id: string, close: AgentKillClose): string {
	const transcript = `Its transcript stays at history://${id}.`;
	if (close.state === "failed") {
		const error = close.error;
		const running =
			close.runningTools.length > 0 ? ` Tool calls of it still run: ${close.runningTools.join("; ")}.` : "";
		return `Agent ${id} could not be fully cancelled: ${error instanceof Error ? error.message : String(error)}.${running}`;
	}
	if (close.runningTools.length > 0) {
		return `Killed agent ${id}. It starts nothing more, but tool calls of it still run: ${close.runningTools.join("; ")}. The kill told them to stop; until they end, they can still change files. ${transcript}`;
	}
	if (close.state === "closing") {
		return `Killed agent ${id}. It starts nothing more; its session is still closing. ${transcript}`;
	}
	return `Killed agent ${id}; its transcript stays at history://${id}.`;
}

/**
 * Kill an agent registration named by `id`: abort any in-flight turn and
 * release it from the lifecycle as an explicit kill (dispose the session and
 * keep a terminal `aborted` row, so no queued message wakes it, while a message
 * sent to it later reopens its transcript). It is the kill path for a task
 * job's agent and for a keep-alive subagent that was budget-aborted, went
 * `idle`/`parked`, and outlived its job row. The caller supplies `reason` to
 * control its interrupt label. Scope limits this function to the caller's own
 * descendants and blocks cross-agent kills. An unowned caller reaches only
 * parentless subs. The function never touches Main, the caller, or advisor transcripts.
 * It answers once the agent has closed, or at `options.deadlineAt` with the close still going on, and names the tool
 * calls still running, the agent's and its helpers' (see {@link killAgent}).
 */
export async function cancelAgentRegistration(
	session: AgentKillScope,
	ownerId: string | undefined,
	id: string,
	reason: InterruptReason,
	options: Omit<AgentKillOptions, "agents"> = {},
): Promise<CancelOutcome> {
	const registry = session.agentRegistry;
	const ref = registry?.get(id);
	if (ref?.kind !== "sub") {
		return { id, status: "not_found", message: `Background job not found: ${id}` };
	}
	if (id === ownerId) {
		return { id, status: "not_found", message: `Cannot cancel yourself (${id}).` };
	}
	if (ref.parentId !== ownerId) {
		return { id, status: "not_found", message: `Agent ${id} was not spawned by you and cannot be cancelled.` };
	}
	const lifecycle = session.agentLifecycle?.();
	const killOptions: AgentKillOptions = { ...options, agents: () => registry?.list() ?? [] };
	const close = lifecycle
		? await killAgent(lifecycle, ref, reason, killOptions)
		: await answerAgentKill(
				(async () => {
					const aborting = ref.status === "running" && ref.session ? ref.session.abort({ reason }) : undefined;
					// After the abort, which labels the stopped turn, as in killAgent.
					if (killOptions.jobs) cancelAgentJobs(killOptions.agents?.(), ref, killOptions.jobs);
					await aborting;
					await ref.session?.dispose();
					return registry?.unregister(id) ?? false;
				})(),
				id,
				ref.session,
				killOptions,
			);
	return {
		id,
		status: close.state === "failed" ? "already_completed" : "cancelled",
		message: describeAgentKill(id, close),
	};
}
