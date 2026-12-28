/**
 * Ends the current task. A WeakRef target stays alive until the current task ends: a zero-length
 * sleep yields one task so the next collection can clear it (no wall-clock wait; fake timers cannot
 * end a task).
 */
function endTask(): Promise<void> {
	return Bun.sleep(0);
}

/**
 * Collects across at most 20 event-loop turns, once the VM let go of what its compiles hold (see `collectGarbage` in
 * heap-snapshot.ts), until `done` holds. Finalizers run as tasks after a collection, so a `done` that waits for one
 * holds a turn later.
 * Bun's conservative stack scan can pin the most recently dropped object in a stale native stack slot
 * (deterministically so on Windows): a later turn can overwrite the slot.
 */
export async function collectUntil(done: () => boolean): Promise<void> {
	Bun.shrink();
	for (let turn = 0; turn < 20; turn++) {
		await endTask();
		Bun.gc(true);
		if (done()) return;
	}
}

/**
 * Collects ({@link collectUntil}) and returns how many of `refs`' targets are still reachable. Callers settle several
 * targets and tolerate one survivor, which a stale stack slot can pin.
 * A caller must keep whatever should hold the targets (an owner signal, a transcript) live until this
 * returns, by reading it afterwards: a dead local lets the runtime collect what it alone reached.
 */
export async function liveAfterGc(refs: WeakRef<object>[]): Promise<number> {
	let live = refs.length;
	await collectUntil(() => {
		live = refs.filter(ref => ref.deref() !== undefined).length;
		return live === 0;
	});
	return live;
}

/** Whether `ref`'s target is collected within {@link liveAfterGc}'s turns, which a stale stack slot does not outlast. */
export async function collected(ref: WeakRef<object>): Promise<boolean> {
	return (await liveAfterGc([ref])) === 0;
}
