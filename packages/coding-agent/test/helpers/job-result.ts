import type { AsyncJob, AsyncJobManagerApi, JobResultPayload } from "@oh-my-pi/pi-coding-agent/async/job-manager";

/**
 * A settled job's result as a view shows it: the job manager's inspection (`inspectResult`, which takes no claim),
 * for a viewer that names no conversation, so the job's binding never hides it. The job row holds no result. A row
 * names its own registration; an id reads the row under it now. Undefined while the job runs, when its row holds no
 * result (an owner's cancel), and once no row of it is left.
 */
export function inspectedResult(
	manager: Pick<AsyncJobManagerApi, "inspectResult">,
	job: string | Pick<AsyncJob, "id" | "registration"> | undefined,
): JobResultPayload | undefined {
	if (job === undefined) return undefined;
	const ref =
		typeof job === "string" ? { id: job, registration: undefined } : { id: job.id, registration: job.registration };
	const inspection = manager.inspectResult(ref, { instanceId: undefined, holdsEntry: undefined });
	return inspection.visible ? inspection.payload : undefined;
}
