/**
 * Lifecycle control for async background jobs (bash scripts,
 * subagents) owned by the calling agent: wait/cancel/snapshot plus the
 * running-agents roster for activity with no job entry.
 */

import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";

import {
	type AsyncJob,
	type AsyncJobDetails,
	type AsyncJobManagerApi,
	type AsyncJobType,
	agentProgress,
	type JobResultPayload,
	NO_OWNER_CONVERSATION,
	type ResultClaimHolder,
	type ResultRefusal,
	type ResultViewer,
} from "./job-manager";

import { type AgentRef, refInstanceId } from "../registry/agent-registry";
import { renderStructuredJson, structuredStatusLabel, taskAgentHandles } from "../session/async-job-delivery";
import { plainTurnAbortReason } from "../session/exit-diagnostics";
import { USER_INTERRUPT_LABEL } from "../session/messages";
import { parseConfiguredThinkingLevel } from "@oh-my-pi/pi-tui/thinking";

import type { ToolSession } from "../tools";

import { formatDuration, formatNumber } from "@oh-my-pi/pi-tui/render/render-utils";
import type {
	AgentActivitySnapshot,
	CancelOutcome,
	CoordinationDetails,
	JobSnapshot,
} from "@oh-my-pi/pi-tui/tools/wait";

import { isWaitingPollDetails } from "@oh-my-pi/pi-tui/tools/wait";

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
 * Settled jobs owned by `ownerId` whose completion was accepted but has not
 * reached the owner yet: delivery queued or awaiting yield-queue injection,
 * dead-lettered, or skipped while a `wait` watched it. A result some route
 * holds the claim on (taken by a snapshot or a delivery, or on its way as a
 * marked owner report), acknowledged, or currently watched is excluded.
 */
export function undeliveredJobs(manager: AsyncJobManagerApi, ownerId: string | undefined): AsyncJob[] {
	return manager
		.getAllJobs({ ownerId })
		.filter(
			job =>
				(job.status === "completed" || job.status === "failed") &&
				manager.resultClaimHolder(job.id) === undefined &&
				!manager.isDeliverySuppressed(job.id),
		);
}

/**
 * The conversation a tool call of `session` hands results to or shows them in: its session instance, and whether its
 * branch still holds an entry (`AgentSessionHandle.holdsEntry`; a handle of a session homed on another thread has
 * none, and every entry counts as held there).
 */
export function callerConversation(session: ToolSession): ResultViewer {
	const self = session.getAgentSession?.();
	const holdsEntry = self?.holdsEntry?.bind(self);
	return { instanceId: self?.instanceId, holdsEntry };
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
	type: AsyncJobType;
	status: string;
	/** See {@link AsyncJob.cancelledByRun}. */
	cancelledByRun?: boolean;
	label: string;
	/** See {@link AsyncJob.intent}. */
	intent?: string;
	startTime: number;
	endTime?: number;
	latestDetails?: AsyncJobDetails;
	/** See {@link AsyncJob.registration}. */
	registration?: string;
	/** See {@link AsyncJob.agentOutputPublished}. */
	agentOutputPublished?: boolean;
}

/**
 * Snapshots of `jobs` as the caller reads them now. A settled job's result is in its snapshot only when `payloads`
 * holds it: what the caller's claim on it returned (`wait`, a kill), or its inspection (`proc://<id>`). No snapshot
 * reads a result from its row.
 */
export function snapshotJobs(
	session: ToolSession,
	jobs: TrackedJobLike[],
	payloads?: ReadonlyMap<string, JobResultPayload>,
): JobSnapshot[] {
	const now = Date.now();
	return jobs.map(j => {
		const current = session.asyncJobManager?.getJob(j.id);
		const latest = current ?? j;
		const payload = payloads?.get(latest.id);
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
			}
		}
		const running = latest.status === "running";
		const widget = current ? session.asyncJobManager?.widgets?.view(current) : undefined;
		// A running job's output metadata is progress; a settled job's is part of its result.
		const meta = running ? latest.latestDetails?.meta : payload?.meta;
		return {
			id: latest.id,
			type: latest.type,
			status: latest.status as JobSnapshot["status"],
			...(latest.cancelledByRun ? { cancelledByRun: true } : {}),
			label: latest.label,
			...(latest.intent ? { intent: latest.intent } : {}),
			durationMs: Math.max(0, (latest.endTime ?? now) - latest.startTime),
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
			...(widget ? { widget } : {}),
			...(payload?.text ? { resultText: payload.text } : {}),
			...(payload?.error ? { errorText: payload.error } : {}),
			...(meta ? { meta } : {}),
			...(payload?.structured ? { structured: payload.structured } : {}),
			// A settled job's result hands over its subagents' results too (a work pool's workers): a `wait` or a kill
			// that takes the job's result carries them, or `omp --restore` reads the owner as still waiting on them.
			...(!running && payload && latest.latestDetails?.agentResults
				? { agentResults: latest.latestDetails.agentResults }
				: {}),
			...(latest.type === "task" ? { agentUrlId: current?.agentId ?? latest.id } : {}),
			...(latest.agentOutputPublished !== undefined ? { agentOutputPublished: latest.agentOutputPublished } : {}),
		};
	});
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Progress suffix for a running task row, e.g.
 * ` — 5h7m · 90 req · $18.40 · ctx 160K/1M · stage: implementing`, from the
 * fields {@link snapshotJobs} copies out of the task's latest progress record.
 * Returns `""` for any other row and for a running task without progress
 * fields, so those rows keep their plain shape; duration alone never makes a
 * suffix. Pass `duration: false` where the row already shows the run time.
 */
export function runningTaskProgressSuffix(job: JobSnapshot, options: { duration: boolean }): string {
	if (job.type !== "task" || job.status !== "running") return "";
	const parts: string[] = [];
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
			.filter(job => job.status !== "running")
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
	/**
	 * The calling conversation's session instance (a `wait` passes the one it started in). A job whose row binds it
	 * to another conversation of the caller's name ({@link AsyncJob.ownerInstanceId}; a rebind can move a wake job
	 * there while a `wait` watches it) is not the caller's: the snapshot neither reports nor claims its result, which
	 * stays for that conversation, and says only that the job moved. Absent: the instance of the caller's session
	 * now (`callerConversation`), so a kill from a replacement conversation after `/new` takes nothing of the prior
	 * one's.
	 */
	instanceId?: string;
}

/**
 * Whose `row`'s result is, when it is not the caller's conversation's: another conversation of the caller's name
 * (`moved`, naming that conversation's session only when the job's binding names it), or a turn a leaf move took
 * off this conversation's branch (`left`).
 */
function awayFromCaller(row: Pick<AsyncJob, "id" | "type" | "ownerConversation">, reason: "moved" | "left"): string {
	if (reason === "left") {
		return `\`${row.id}\` [${row.type}] was asked for by a turn this conversation moved its leaf back past.`;
	}
	const { sessionId, title } = row.ownerConversation ?? {};
	const session = sessionId ? ` (session ${sessionId}${title ? `, "${title}"` : ""})` : "";
	return `\`${row.id}\` [${row.type}] moved to another conversation under your name${session}.`;
}

/**
 * The line for a job whose result is not the caller's conversation's ({@link awayFromCaller}), with where its result
 * went: as `holder`, the claim's holder before this call, says it went, else where it goes.
 */
export function describeMovedJob(
	row: Pick<AsyncJob, "id" | "type" | "ownerConversation">,
	reason: "moved" | "left",
	holder: ResultClaimHolder | undefined,
): string {
	let went: string;
	if (holder === "reported") went = "Its result was already reported to your name by IRC message; not repeated here.";
	else if (holder === "reporting") went = "Its result is on its way to your name as an IRC report; not repeated here.";
	else if (holder !== undefined) went = "Its result was already delivered or recovered; not repeated here.";
	else if (reason === "left")
		went = "Its result reaches you as a marked report, not as this conversation's task result.";
	else went = "Its result goes to that conversation as its task result, not to this conversation.";
	return `${awayFromCaller(row, reason)} ${went}`;
}

/**
 * What `proc://<id>` shows a conversation in place of a settled result that is not its ({@link awayFromCaller}):
 * the status only, and for a task where its full result stays readable (`agent://`, `history://`), whatever became
 * of its delivery (a report that failed for good leaves it there alone).
 */
export function describeHiddenResult(
	row: Pick<AsyncJob, "id" | "type" | "ownerConversation" | "agentId">,
	reason: "moved" | "left",
): string {
	const away = `${awayFromCaller(row, reason)} This conversation sees its status only.`;
	if (row.type !== "task") return away;
	const agentId = row.agentId ?? row.id;
	return `${away} Its full result stays readable at agent://${agentId} and history://${agentId}.`;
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
	heldBefore: ResultClaimHolder | undefined,
	deliverySuperseded: boolean,
	watchedByWait: boolean,
): string {
	// A result a marked owner report carried (`reportUndeliveredOwnerResult`) is in the transcript as that message.
	if (heldBefore === "reported") return "Delivery: already reported to you by IRC message; not repeated here.";
	if (heldBefore === "reporting") return "Delivery: on its way to you as an IRC report; not repeated here.";
	if (heldBefore !== undefined) return "Delivery: already delivered or recovered.";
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
	const caller = callerConversation(session);
	const viewer: ResultViewer = { instanceId: options.instanceId ?? caller.instanceId, holdsEntry: caller.holdsEntry };
	// Who held each result's claim before this call, and whether a `wait` watched it as it settled: read before the
	// claims below, which drop the queued pushes they supersede.
	const heldBefore = new Map<string, ResultClaimHolder>();
	for (const job of uniqueJobs) {
		const holder = manager.resultClaimHolder(job.id, job.registration);
		if (holder !== undefined) heldBefore.set(job.id, holder);
	}
	const watchedByWait = new Set(
		op === "wait"
			? uniqueJobs
					.filter(job => !heldBefore.has(job.id) && manager.isDeliverySuppressed(job.id, job.registration))
					.map(job => job.id)
			: [],
	);
	// Take the claim on each settled result for the caller's conversation BEFORE anything is built from it: of every
	// route that hands a result over (another `wait`, a kill, the marked IRC report, the completion push) exactly
	// one gets it, and the payload this call shows is only what its claim returned. A result bound to another
	// conversation of the caller's name, or asked for by a turn a leaf move took off the caller's branch, is
	// neither claimed nor shown. The claim names the registration the caller tracked: a later job under the id is
	// not its result, and a result whose row is gone is claimed where a pending delivery kept it, or not at all.
	const payloads = new Map<string, JobResultPayload>();
	const refused = new Map<string, ResultRefusal>();
	for (const job of uniqueJobs) {
		const row = manager.getJob(job.id);
		const status = row?.registration === job.registration || job.registration === undefined ? row?.status : undefined;
		if ((status ?? job.status) === "running") continue;
		const claim = manager.claimResult(
			{ id: job.id, registration: job.registration ?? row?.registration },
			{ route: "snapshot", ...viewer },
		);
		if (claim.won) payloads.set(job.id, claim.payload);
		else refused.set(job.id, claim.reason);
	}
	const snapshot = snapshotJobs(session, uniqueJobs, payloads);
	// The jobs not the caller's conversation's. A running one bound to another conversation is listed as moved too:
	// it can still move again, but the snapshot takes nothing of a running job. A settled one whose claim this call
	// won is the caller's whatever its binding names: the claim decided it (a lost report's result is open to any
	// conversation of the owner's name), and its result is in this call's output.
	const away = new Map<string, { row: AsyncJob; reason: "moved" | "left" }>();
	for (const job of snapshot) {
		const row = manager.getJob(job.id);
		if (!row || payloads.has(job.id)) continue;
		const reason = refused.get(job.id);
		if (reason === "moved" || reason === "left") {
			away.set(job.id, { row, reason });
		} else if (
			viewer.instanceId !== undefined &&
			row.ownerInstanceId !== undefined &&
			row.ownerInstanceId !== viewer.instanceId
		) {
			away.set(job.id, { row, reason: "moved" });
		}
	}
	const jobResults = snapshot.filter(job => !away.has(job.id));
	// A settled result this call tracked whose claim found no row and no delivery that kept it: dropped, never
	// delivered here or anywhere this call can name. Reported as an error, never as handed over. An owner's cancel
	// had no result to lose.
	const lost = new Set(
		uniqueJobs
			.filter(job => refused.get(job.id) === "gone" && (job.status !== "cancelled" || job.cancelledByRun))
			.map(job => job.id),
	);

	// Read AFTER the claims: a snapshot's claim is what supersedes a queued push,
	// so reading before it would always miss the jobs this snapshot handed over
	// and the line would promise a follow-up that cannot arrive (#16135 review).
	const deliverySuperseded = new Set(
		jobResults.filter(job => manager.isDeliverySuperseded(job.id)).map(job => job.id),
	);

	const completed = jobResults.filter(j => j.status !== "running");
	const running = jobResults.filter(j => j.status === "running");

	const lines: string[] = [];

	if (cancelOutcomes.length > 0) {
		lines.push(`## Cancelled (${cancelOutcomes.length})\n`);
		for (const o of cancelOutcomes) lines.push(`- ${o.message}`);
		lines.push("");
	}

	if (away.size > 0) {
		lines.push(`## Moved (${away.size})\n`);
		for (const { row, reason } of away.values()) {
			lines.push(`- ${describeMovedJob(row, reason, heldBefore.get(row.id))}`);
		}
		lines.push("");
	}

	if (completed.length > 0) {
		lines.push(`## Completed (${completed.length})\n`);
		for (const j of completed) {
			lines.push(`### ${j.id} [${j.type}] — ${j.status}`);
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
			// A cancellation the job's own run reported is delivered, as a failure is, so it has a delivery line;
			// a cancel the owner asked for delivers nothing.
			if (lost.has(j.id)) {
				const surface = op === "wait" ? "this wait" : "this call";
				lines.push(
					`Delivery: failed — its result was dropped before ${surface} could take it (its row is gone and no delivery carries it); nothing was delivered.`,
				);
			} else if (j.status !== "cancelled" || j.cancelledByRun) {
				lines.push(
					describeDelivery(
						j,
						op,
						options,
						heldBefore.get(j.id),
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
			if (j.structured) {
				const hasData = Object.hasOwn(j.structured, "data");
				let header = `Structured output: ${structuredStatusLabel(j.structured.status)}`;
				if (j.structured.error) header += `: ${j.structured.error}`;
				// Valid results never inline the JSON here — it duplicates the
				// `<output>` block above (or breaks mid-JSON once truncated at
				// 4k), which contradicts async-result.md's contract of pointing
				// to `agent://<id>` instead (PR #10625 review).
				if (hasData)
					header += `; full payload at agent://${j.agentUrlId}, fields via agent://${j.agentUrlId}/<field>`;
				lines.push(header);
				if (j.structured.status !== "valid") {
					const block = renderStructuredJson(j.structured);
					if (block) lines.push("```json", block, "```");
				}
			}
			lines.push("");
		}
	}

	if (running.length > 0) {
		lines.push(`## Still Running (${running.length})\n`);
		for (const j of running) {
			const intent = j.intent ? `${j.intent} — ` : "";
			lines.push(
				`- \`${j.id}\` [${j.type}] — ${intent}${j.label}${runningTaskProgressSuffix(j, { duration: true })}`,
			);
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
		...(cancelOutcomes.length ? { cancelled: cancelOutcomes.map(({ id, status }) => ({ id, status })) } : {}),
		...(agents.length ? { agents } : {}),
	};
	return {
		content: [{ type: "text", text: lines.join("\n").trimEnd() }],
		details,
		...(lost.size > 0 ? { isError: true } : {}),
		// A wait where everything is still running carries no new information
		// once a later wait exists — same predicate the TUI uses to displace
		// stale waiting frames. A job that moved to another conversation is news.
		...(away.size === 0 && isWaitingPollDetails(details) ? { useless: true } : {}),
	};
}

/**
 * What a kill acts on under one id, captured as it starts, before anything it awaits. A job is identified by its
 * registration; an agent by its record's session instance. A job that registers under the id later is this target
 * only when it runs the agent selected here (its `agentId` is the id, and the id's record still names the session
 * instance selected here); any other registration under the id is not, whatever conversation it is bound to.
 */
export interface KillTarget {
	/** The registration of the job the id held as the kill started; undefined when it held no job then. */
	readonly registration: string | undefined;
	/** The session instance of the agent record the id held as the kill started; undefined when it held none. */
	readonly agentInstance: string | undefined;
}

/**
 * What a kill acts on, captured as it starts, before anything it awaits: the caller's conversation and the
 * {@link KillTarget} under each id it names. A conversation change, or a job or agent that takes a named id while the
 * kill waits (a `proc://<id>/kill` awaits the daemon broker first, and each agent abort is awaited), is not what the
 * kill selected.
 */
export interface KillSelection {
	/** The caller's session instance as the kill started ({@link callerConversation}). */
	instanceId: string | undefined;
	/** The target under each named id as the kill started. */
	targets: ReadonlyMap<string, KillTarget>;
}

/** The {@link KillTarget} under `id` now. */
function killTargetOf(session: ToolSession, manager: AsyncJobManagerApi | undefined, id: string): KillTarget {
	const agent = session.agentRegistry?.get(id);
	return { registration: manager?.getJob(id)?.registration, agentInstance: agent ? refInstanceId(agent) : undefined };
}

/** The {@link KillSelection} of a kill of `ids` that starts now. */
export function selectKill(
	session: ToolSession,
	manager: AsyncJobManagerApi | undefined,
	ids: readonly string[],
): KillSelection {
	return {
		instanceId: callerConversation(session).instanceId,
		targets: new Map(ids.map(id => [id, killTargetOf(session, manager, id)])),
	};
}

/** The agent record under `id` now when it is the one `target` selected: the same session instance. */
function selectedAgent(session: ToolSession, id: string, target: KillTarget): AgentRef | undefined {
	if (target.agentInstance === undefined) return undefined;
	const ref = session.agentRegistry?.get(id);
	return ref && refInstanceId(ref) === target.agentInstance ? ref : undefined;
}

/**
 * The job row under `id` now when it is the one `target` selected: the selected registration, or, for an agent the
 * kill selected with no job, a job of that agent's selected session instance (its own wake turn registering meanwhile).
 */
function selectedJob(
	session: ToolSession,
	manager: AsyncJobManagerApi,
	id: string,
	target: KillTarget,
): AsyncJob | undefined {
	const row = manager.getJob(id);
	if (!row) return undefined;
	if (target.registration !== undefined) return row.registration === target.registration ? row : undefined;
	if (row.agentId !== id || !selectedAgent(session, id, target)) return undefined;
	if (row.agentInstanceId !== undefined && row.agentInstanceId !== target.agentInstance) return undefined;
	return row;
}

/** `cancel`: kill the named jobs; returns immediately with outcomes + snapshots. */
export async function executeCancel(
	session: ToolSession,
	manager: AsyncJobManagerApi,
	ownerId: string | undefined,
	ids: string[],
	options: { startedAtMs?: number; settledAtEntry?: ReadonlySet<string>; selection?: KillSelection } = {},
): Promise<AgentToolResult<CoordinationDetails>> {
	// Same rule as `wait`: a job that settled after this call began is one this
	// call is handing over, not a lost completion push (#16052). The caller may
	// pass its own start time — `write proc://<id>/kill` awaits a broker lookup
	// first, so stamping here would miss a job that settled during that await.
	const callStartedAt = options.startedAtMs ?? Date.now();
	const settledAtEntry = options.settledAtEntry ?? settledJobIds(manager, ownerId);
	// The kill acts on what it selected as it started, whatever it awaited since (the caller's own selection when it
	// awaited before this call), also across the awaits between the ids below. Every step after an await reaches a
	// job or an agent only through its target, never by the bare id.
	const callerInstance = options.selection?.instanceId ?? callerConversation(session).instanceId;
	const targets = new Map(
		ids.map(id => [id, options.selection?.targets.get(id) ?? killTargetOf(session, manager, id)] as const),
	);
	const cancelOutcomes: CancelOutcome[] = [];
	for (const [id, target] of targets) {
		const existing = selectedJob(session, manager, id, target);
		if (!existing && manager.getJob(id)) {
			// Another job took the id after the kill selected it (the selected one settled and was evicted, or a
			// `/new` retired it): neither that job nor the agent behind it is the one the kill named.
			cancelOutcomes.push({ id, status: "refused", message: replacedKill(id) });
			continue;
		}
		if (!existing || existing.ownerId !== ownerId) {
			// No job by this id (or it belongs to another agent): a budget-aborted
			// keep-alive subagent lives on as a jobless registration long after its
			// job row is reaped, so let cancel reach the agent registration too, when it is the one selected.
			cancelOutcomes.push(await cancelSelectedAgent(session, ownerId, id, target, existing));
			continue;
		}
		// A kill acts only on the jobs of the caller's own conversation. A job bound to another session instance of
		// the caller's name (the conversation a `/new` or a switch left, or one bound to no conversation) is that one's:
		// neither its run nor the agent behind it is touched, running or settled.
		if (
			existing.ownerInstanceId !== undefined &&
			callerInstance !== undefined &&
			existing.ownerInstanceId !== callerInstance
		) {
			cancelOutcomes.push({ id, status: "refused", message: refusedKill(existing) });
			continue;
		}
		if (existing.status !== "running") {
			// The job row settled but may still be inside the retention window.
			// The agent registration behind it (job id == agent id for task
			// spawns) can outlive the row as an idle/parked zombie — try the
			// registration kill before reporting the row as already done.
			const regOutcome = await cancelSelectedAgent(session, ownerId, id, target, existing);
			cancelOutcomes.push(
				regOutcome.status === "cancelled"
					? regOutcome
					: {
							id,
							status: "already_completed",
							message: `Background job ${id} is already ${existing.status}.`,
						},
			);
			continue;
		}
		// The owner's cancel stops the job's run: a subagent of the job reads its kind from the reason. `existing` is
		// the selected row; the manager checks that the row under the id is still its registration in the step that
		// cancels, which for a worker's manager is on main: a job that took the id meanwhile is not cancelled.
		const cancelled = manager.cancel(
			id,
			{ ownerId, registration: existing.registration },
			plainTurnAbortReason("stop"),
		);
		cancelOutcomes.push(
			cancelled
				? { id, status: "cancelled", message: `Cancelled background job ${id}.` }
				: { id, status: "already_completed", message: `Background job ${id} is already completed.` },
		);
	}
	// The snapshot shows and claims only the rows the kill selected: a later job under a named id is not its result.
	const selectedRows: AsyncJob[] = [];
	for (const [id, target] of targets) {
		const row = selectedJob(session, manager, id, target);
		if (row && row.ownerId === ownerId) selectedRows.push(row);
	}
	return buildJobResult(session, manager, "cancel", selectedRows, cancelOutcomes, [], {
		startedAtMs: callStartedAt,
		settledAtEntry,
	});
}

/** Why a kill left `row` alone: it is bound to another conversation of the caller's name, named by its instance. */
function refusedKill(row: Pick<AsyncJob, "id" | "ownerInstanceId" | "ownerConversation">): string {
	if (row.ownerInstanceId === NO_OWNER_CONVERSATION) {
		return `Did not cancel background job ${row.id}: it is bound to no conversation of your name, and a kill acts only on this conversation's jobs.`;
	}
	const { sessionId, title } = row.ownerConversation ?? {};
	const session = sessionId ? `, session ${sessionId}${title ? ` "${title}"` : ""}` : "";
	return `Did not cancel background job ${row.id}: it is bound to another conversation under your name (instance ${row.ownerInstanceId}${session}), and a kill acts only on this conversation's jobs.`;
}

/** Why a kill left the job under `id` alone: another job took the id after the kill selected it. */
function replacedKill(id: string): string {
	return `Did not cancel background job ${id}: another job took that id after this kill started, and a kill acts only on the job it selected.`;
}

/** A kill target that selected nothing: neither a job nor an agent held the id as the kill started. */
export const NO_TARGET: KillTarget = { registration: undefined, agentInstance: undefined };

/**
 * The agent kill ({@link cancelAgentRegistration}) of a kill's `target` under `id`, on the record the kill selected
 * only. `selectedRow` is the selected job's row while it is still registered. When everything the kill selected is
 * gone, it had already finished: an agent or a job registered under the id since is left alone.
 */
export async function cancelSelectedAgent(
	session: ToolSession,
	ownerId: string | undefined,
	id: string,
	target: KillTarget,
	selectedRow?: AsyncJob,
): Promise<CancelOutcome> {
	const agent = selectedAgent(session, id, target);
	if (agent) return cancelAgentRegistration(session, ownerId, id, agent);
	if (selectedRow || (target.registration === undefined && target.agentInstance === undefined)) {
		return { id, status: "not_found", message: `Background job not found: ${id}` };
	}
	return {
		id,
		status: "already_completed",
		message: `Background job ${id} had already finished; nothing registered under that id since this kill started is touched.`,
	};
}

/**
 * Kill a non-job-backed agent registration named by `id`: abort any in-flight
 * turn, then release it from the lifecycle (dispose session + unregister). This
 * is the only kill path for a keep-alive subagent that was budget-aborted, went
 * `idle`/`parked`, and outlived its job row — otherwise it is unstoppable short
 * of a broker restart (issue #6315). Scoped to the caller's own descendants so
 * cross-agent kills stay impossible; an unowned caller (no owner id) reaches
 * only parentless subs. Never touches Main, the caller, or advisor transcripts.
 * It acts on the record `expected` (by default the one under `id` as it starts), never on a record that takes the
 * id while it awaits the abort.
 */
export async function cancelAgentRegistration(
	session: ToolSession,
	ownerId: string | undefined,
	id: string,
	expected?: AgentRef,
): Promise<CancelOutcome> {
	const registry = session.agentRegistry;
	const ref = registry?.get(id);
	// `expected` is the record minted with its generation: a copy read on another thread is another object.
	if (ref?.kind !== "sub" || (expected !== undefined && ref.generation !== expected.generation)) {
		return { id, status: "not_found", message: `Background job not found: ${id}` };
	}
	if (id === ownerId) {
		return { id, status: "not_found", message: `Cannot cancel yourself (${id}).` };
	}
	if (ref.parentId !== ownerId) {
		return { id, status: "not_found", message: `Agent ${id} was not spawned by you and cannot be cancelled.` };
	}
	const lifecycle = session.agentLifecycle?.();
	try {
		if (ref.status === "running" && ref.session) {
			await ref.session.abort({ reason: USER_INTERRUPT_LABEL });
		}
		// A kill: the agent's own jobs stop with it, so their subagents end and `--restore` leaves them. Only the
		// record read above is released: one that took the id while the abort was awaited is not this kill's.
		if (lifecycle) {
			await lifecycle.release(id, ref, { dispose: { ownedJobsEnd: "stop" } });
		} else {
			await ref.session?.dispose({ ownedJobsEnd: "stop" });
			registry?.unregister(id, ref);
		}
	} catch (error) {
		return {
			id,
			status: "already_completed",
			message: `Agent ${id} could not be fully cancelled: ${error instanceof Error ? error.message : String(error)}.`,
		};
	}
	return { id, status: "cancelled", message: `Cancelled agent ${id} (killed session, dropped registration).` };
}
