// The worker wire: main's row in wire form, which carries no result, and a worker's inspection served on main's
// manager.
export function toJobWire(job: AsyncJob): AsyncJobWire {
	return {
		id: job.id,
		status: job.status,
	};
}

export const serve = {
	inspectResult: (manager: Manager, ref: AsyncJobResultRef, viewer: ResultViewer) =>
		manager.inspectResult(ref, { ...viewer, holdsEntry: undefined }),
};
