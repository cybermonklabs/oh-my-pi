export function plantedInspect(manager: Manager, ref: AsyncJobResultRef, viewer: ResultViewer): unknown[] {
	const first = manager.inspectResult(ref, viewer);
	const second = manager?.inspectResult(ref, viewer);
	return [first, second, manager["inspectResult"](ref, viewer)];
}
