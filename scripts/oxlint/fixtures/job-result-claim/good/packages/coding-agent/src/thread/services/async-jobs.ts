// The worker wire: main's row in wire form, and a worker's inspection served on main's manager.
export function toJobWire(job: AsyncJob): AsyncJobWire {
	return {
		id: job.id,
		status: job.status,
		resultText: job.resultText,
		errorText: job.errorText,
		structured: job.structured,
	};
}

export const serve = {
	inspectResult: (manager: Manager, ref: AsyncJobResultRef, viewer: ResultViewer) =>
		manager.inspectResult(ref, { ...viewer, holdsEntry: undefined }),
};
