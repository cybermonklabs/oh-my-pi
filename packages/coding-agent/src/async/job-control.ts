/**
 * Lifecycle control for async background jobs (bash scripts,
 * subagents) owned by the calling agent: wait/cancel/snapshot plus the
 * running-agents roster for activity with no job entry.
 */

import type { AgentToolResult, ToolCallReceipt } from "@oh-my-pi/pi-agent-core";
import { isRecord } from "@oh-my-pi/pi-utils";

import { type AsyncJob, type AsyncJobManagerApi, agentProgress } from "./job-manager";
import {
	type ClaimToken,
	type ResultId,
	type ResultIdentity,
	type ResultOwnerIdentity,
	type ResultPayload,
	sameResultOwner,
} from "./result-custody";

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

export function captureJobOwner(session: ToolSession, expected?: ResultOwnerIdentity): ResultOwnerIdentity | undefined {
	const owner = session.captureResultOwnerBinding?.()?.owner;
	return owner && (!expected || sameResultOwner(owner, expected)) ? owner : undefined;
}

/** Claim a job only for a dispatcher that can settle its output. */
export function claimJobForReceipt(
	manager: AsyncJobManagerApi,
	receipt: ToolCallReceipt,
	job: AsyncJob,
	receiver: string,
	owner: ResultOwnerIdentity,
	stripDetails?: (details: unknown, payload: ResultPayload) => unknown,
): ResultPayload | undefined {
	const claim = manager.claim(job, receiver, owner);
	if (!claim) return undefined;
	const { token, payload } = claim;
	try {
		if (
			receipt.register({
				resultId: token.resultId,
				jobId: job.id,
				token,
				abandon: () => manager.abandon(token),
				confirm: claims => manager.confirmClaims(claims.map(claim => claim.token as ClaimToken)),
				stripDetails: stripDetails && (details => stripDetails(details, payload)),
			})
		) {
			return payload;
		}
	} catch (error) {
		manager.abandon(token);
		throw error;
	}
	manager.abandon(token);
	return undefined;
}

/** Settled results that can be recovered by a new wait. */
export function undeliveredJobs(manager: AsyncJobManagerApi, owner: ResultOwnerIdentity): AsyncJob[] {
	return manager
		.getAllJobs({ owner })
		.filter(
			job =>
				(job.status === "completed" || job.status === "failed") &&
				!manager.isJobResultConsumed(job) &&
				!manager.isDeliverySuppressed(job),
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
	const owner = captureJobOwner(session);
	if (manager && owner) {
		for (const job of manager.getRunningJobs({ owner })) {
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

/** Fields a job report can publish only when it includes the result. */
function projectJobResult(result: AsyncJob | ResultPayload, jobId: string) {
	const resultText = "text" in result ? (result.status === "completed" ? result.text : undefined) : result.resultText;
	const errorText = "text" in result ? (result.status === "failed" ? result.text : undefined) : result.errorText;
	const { structured, latestDetails, durableRunId, agentOutputPublished } = result;
	return {
		...(resultText ? { resultText } : {}),
		...(errorText ? { errorText } : {}),
		...(latestDetails?.meta ? { meta: latestDetails.meta } : {}),
		...(structured ? { structured } : {}),
		...(latestDetails?.agentResults ? { agentResults: latestDetails.agentResults } : {}),
		...(durableRunId ? { durableRunId } : {}),
		...(result.type === "task" ? { agentUrlId: result.agentId ?? jobId } : {}),
		...(agentOutputPublished !== undefined ? { agentOutputPublished } : {}),
	};
}

function stripJobResult(details: unknown, jobId: string, payload: ResultPayload, key: "proc" | undefined): unknown {
	if (!isRecord(details)) return details;
	const report = key ? details[key] : details;
	if (!isRecord(report) || !Array.isArray(report.jobs)) return details;
	const payloadKeys = Object.keys(projectJobResult(payload, jobId));
	const jobs = report.jobs.map(job => {
		if (!isRecord(job) || job.id !== jobId) return job;
		const status = { ...job };
		for (const field of payloadKeys) delete status[field];
		return status;
	});
	const stripped = { ...report, jobs };
	return key ? { ...details, [key]: stripped } : stripped;
}

export function snapshotJobs(
	session: ToolSession,
	jobs: readonly AsyncJob[],
	results?: ReadonlyMap<ResultId, ResultPayload>,
): JobSnapshot[] {
	const now = Date.now();
	return jobs.map(j => {
		const current = session.asyncJobManager?.getJob(j.id, { identity: j });
		const latest = current ?? j;
		const running = latest.status === "running";
		const payload = results?.get(latest.resultId);
		const result = results ? payload : session.asyncJobManager?.isJobResultConsumed(latest) ? undefined : latest;
		let resolvedModel: string | undefined;
		const details = latest.latestDetails;
		const exitCode = typeof details?.exitCode === "number" ? details.exitCode : undefined;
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
			const progressRecord = agentProgress(details, latest.agentId ?? latest.id);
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
		// A terminal widget can contain captured output, so a foreground report
		// displays it only while the job is still running.
		const widget = current && (!results || running) ? session.asyncJobManager?.widgets?.view(current) : undefined;
		return {
			id: latest.id,
			type: latest.type,
			status: latest.status as JobSnapshot["status"],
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
			...(latest.type === "task" && (!results || running || latest.status === "cancelled")
				? { agentUrlId: latest.agentId ?? latest.id }
				: {}),
			...(!results && latest.agentOutputPublished !== undefined
				? { agentOutputPublished: latest.agentOutputPublished }
				: {}),
			...(result ? projectJobResult(result, latest.id) : {}),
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

/** Result IDs already settled when a foreground call began. */
export function settledJobIds(manager: AsyncJobManagerApi, owner: ResultOwnerIdentity): Set<string> {
	return new Set(
		manager
			.getAllJobs({ owner })
			.filter(job => job.status !== "running")
			.map(job => job.resultId),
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
	owner?: ResultOwnerIdentity;
	toolCallReceipt?: ToolCallReceipt;
	detailsKey?: "proc";
}

/** Describe the handover using the exact result's state before the call and before the claim. */
function describeDelivery(
	job: JobSnapshot,
	op: "wait" | "cancel",
	options: JobResultOptions,
	resultId: ResultId,
	claimed: boolean,
	alreadyConsumed: boolean,
	deliverySuperseded: boolean,
	watchedByWait: boolean,
): string {
	if (alreadyConsumed) return "Delivery: already delivered or recovered.";
	if (!claimed) return "Result pending delivery.";
	if (options.settledAtEntry === undefined) {
		if (watchedByWait) return "Delivery: delivered directly to wait.";
	} else if (!options.settledAtEntry.has(resultId)) {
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
	jobs: AsyncJob[],
	cancelOutcomes: CancelOutcome[],
	agents: AgentActivitySnapshot[] = [],
	options: JobResultOptions = {},
): AgentToolResult<CoordinationDetails> {
	const owner = captureJobOwner(session, options.owner);
	const uniqueJobs = new Map<ResultId, AsyncJob>();
	if (owner) {
		for (const job of jobs) {
			const current = manager.getJob(job.id, { owner, identity: job });
			const owned =
				current ?? (job.ownerBinding && sameResultOwner(job.ownerBinding.owner, owner) ? job : undefined);
			if (owned) uniqueJobs.set(owned.resultId, owned);
		}
	}
	const receipt = options.toolCallReceipt;
	const claims = new Map<ResultId, ResultPayload>();
	const alreadyConsumed = new Set<ResultId>();
	const watchedByWait = new Set<ResultId>();
	const deliverySuperseded = new Set<ResultId>();
	try {
		if (owner) {
			for (const job of uniqueJobs.values()) {
				if (job.status !== "completed" && job.status !== "failed") continue;
				if (manager.isJobResultConsumed(job)) {
					alreadyConsumed.add(job.resultId);
					continue;
				}
				if (!receipt) continue;
				if (op === "wait" && manager.isDeliverySuppressed(job)) watchedByWait.add(job.resultId);
				if (manager.isDeliveryPending(job)) deliverySuperseded.add(job.resultId);
				const payload = claimJobForReceipt(manager, receipt, job, op, owner, (details, payload) =>
					stripJobResult(details, job.id, payload, options.detailsKey),
				);
				if (payload) claims.set(job.resultId, payload);
			}
		}
		return renderJobReport(
			session,
			op,
			[...uniqueJobs.values()],
			cancelOutcomes,
			agents,
			options,
			claims,
			alreadyConsumed,
			watchedByWait,
			deliverySuperseded,
		);
	} catch (error) {
		for (const resultId of claims.keys()) receipt?.unregister(resultId);
		throw error;
	}
}

function renderJobReport(
	session: ToolSession,
	op: "wait" | "cancel",
	jobs: AsyncJob[],
	cancelOutcomes: CancelOutcome[],
	agents: AgentActivitySnapshot[],
	options: JobResultOptions,
	claimed: ReadonlyMap<ResultId, ResultPayload>,
	alreadyConsumed: ReadonlySet<ResultId>,
	watchedByWait: ReadonlySet<ResultId>,
	deliverySuperseded: ReadonlySet<ResultId>,
): AgentToolResult<CoordinationDetails> {
	const jobResults = snapshotJobs(session, jobs, claimed);
	const rows = jobResults.map((snapshot, index) => ({ snapshot, resultId: jobs[index].resultId }));
	const completed = rows.filter(({ snapshot }) => snapshot.status !== "running");
	const running = jobResults.filter(job => job.status === "running");

	const lines: string[] = [];

	if (cancelOutcomes.length > 0) {
		lines.push(`## Cancelled (${cancelOutcomes.length})\n`);
		for (const o of cancelOutcomes) lines.push(`- ${o.message}`);
		lines.push("");
	}

	if (completed.length > 0) {
		lines.push(`## Completed (${completed.length})\n`);
		for (const { snapshot: j, resultId } of completed) {
			const segment = [`### ${j.id} [${j.type}] — ${j.status}`];
			if (j.intent) segment.push(`Intent: ${j.intent}`);
			segment.push(`Label: ${j.label}`);
			const handles = taskAgentHandles(j.id, j, j.agentUrlId);
			if (handles) {
				segment.push(
					handles === "agent"
						? `Agent: agent://${j.agentUrlId}, history://${j.agentUrlId}`
						: `Agent: history://${j.agentUrlId}`,
				);
			}
			if (j.status !== "cancelled") {
				segment.push(
					describeDelivery(
						j,
						op,
						options,
						resultId,
						claimed.has(resultId),
						alreadyConsumed.has(resultId),
						deliverySuperseded.has(resultId),
						watchedByWait.has(resultId),
					),
				);
			}
			if (j.resultText) {
				segment.push("```", j.resultText, "```");
			}
			if (j.errorText) {
				segment.push(`Error: ${j.errorText}`);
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
				segment.push(header);
				if (j.structured.status !== "valid") {
					const block = renderStructuredJson(j.structured);
					if (block) segment.push("```json", block, "```");
				}
			}
			const text = segment.join("\n");
			if (claimed.has(resultId)) options.toolCallReceipt?.present(resultId, text);
			lines.push(text, "");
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
		// A wait where everything is still running carries no new information
		// once a later wait exists — same predicate the TUI uses to displace
		// stale waiting frames.
		...(isWaitingPollDetails(details) ? { useless: true } : {}),
	};
}

/** `cancel`: kill the named jobs; returns immediately with outcomes + snapshots. */
export async function executeCancel(
	session: ToolSession,
	manager: AsyncJobManagerApi,
	owner: ResultOwnerIdentity | undefined,
	targets: readonly { id: string; identity?: ResultIdentity }[],
	options: Pick<JobResultOptions, "startedAtMs" | "settledAtEntry" | "toolCallReceipt" | "detailsKey"> = {},
): Promise<AgentToolResult<CoordinationDetails>> {
	// Same rule as `wait`: a job that settled after this call began is one this
	// call is handing over, not a lost completion push (#16052). The caller may
	// pass its own start time — `write proc://<id>/kill` awaits a broker lookup
	// first, so stamping here would miss a job that settled during that await.
	const callStartedAt = options.startedAtMs ?? Date.now();
	const settledAtEntry = options.settledAtEntry ?? (owner ? settledJobIds(manager, owner) : undefined);
	const cancelOutcomes: CancelOutcome[] = [];
	const jobs: AsyncJob[] = [];
	for (const { id, identity } of targets) {
		if (!owner || !captureJobOwner(session, owner)) break;
		const existing = identity ? manager.getJob(id, { owner, identity }) : undefined;
		if (!identity) {
			cancelOutcomes.push(await cancelAgentRegistration(session, owner.agentId, id));
			continue;
		}
		if (!existing) {
			cancelOutcomes.push({ id, status: "not_found", message: `Background job not found: ${id}` });
			continue;
		}
		jobs.push(existing);
		if (existing.status !== "running") {
			// The job row settled but may still be inside the retention window.
			// The agent registration behind it (job id == agent id for task
			// spawns) can outlive the row as an idle/parked zombie — try the
			// registration kill before reporting the row as already done.
			const regOutcome = await cancelAgentRegistration(session, owner.agentId, existing.agentId ?? id);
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
		// The owner's cancel stops the job's run: a subagent of the job reads its kind from the reason.
		const cancelled = manager.cancel(id, { owner, identity: existing }, plainTurnAbortReason("stop"));
		cancelOutcomes.push(
			cancelled
				? { id, status: "cancelled", message: `Cancelled background job ${id}.` }
				: { id, status: "already_completed", message: `Background job ${id} is already completed.` },
		);
	}
	return buildJobResult(session, manager, "cancel", jobs, cancelOutcomes, [], {
		startedAtMs: callStartedAt,
		settledAtEntry,
		owner,
		toolCallReceipt: options.toolCallReceipt,
		detailsKey: options.detailsKey,
	});
}

/**
 * Kill a non-job-backed agent registration named by `id`: abort any in-flight
 * turn, then release it from the lifecycle (dispose session + unregister). This
 * is the only kill path for a keep-alive subagent that was budget-aborted, went
 * `idle`/`parked`, and outlived its job row — otherwise it is unstoppable short
 * of a broker restart (issue #6315). Scoped to the caller's own descendants so
 * cross-agent kills stay impossible; an unowned caller (no owner id) reaches
 * only parentless subs. Never touches Main, the caller, or advisor transcripts.
 */
export async function cancelAgentRegistration(
	session: ToolSession,
	ownerId: string | undefined,
	id: string,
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
	try {
		if (ref.status === "running" && ref.session) {
			await ref.session.abort({ reason: USER_INTERRUPT_LABEL });
		}
		// A kill: the agent's own jobs stop with it, so their subagents end and `--restore` leaves them.
		if (lifecycle) {
			await lifecycle.release(id, undefined, { dispose: { ownedJobsEnd: "stop" } });
		} else {
			await ref.session?.dispose({ ownedJobsEnd: "stop" });
			registry?.unregister(id);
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
