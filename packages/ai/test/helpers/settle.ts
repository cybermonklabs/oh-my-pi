const realSetImmediate = globalThis.setImmediate;

/** Lets pending async chains reach their next timer or I/O wait, even while fake timers are installed. */
export async function settle(rounds = 25): Promise<void> {
	for (let round = 0; round < rounds; round++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		realSetImmediate(resolve);
		await promise;
	}
}
