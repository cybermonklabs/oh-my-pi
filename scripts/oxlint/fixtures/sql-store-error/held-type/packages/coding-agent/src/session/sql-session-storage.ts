// A held error's map declared to hold more than StoreError: its HELD_ERRORS entry is refused, so the held throw is read
// as any other throw. The test writes the declaration and the method each other way the entry refuses or takes.
class StoreError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(`SqlSessionStorage: ${message}`, options);
	}
}
export class Store {
	async #sqliteRollbackFailure(err: unknown, again: unknown): Promise<AggregateError> {
		const message = "a SQLite transaction failed and its ROLLBACK failed too";
		return new AggregateError([err, again], message, { cause: new StoreError(message) });
	}
	#alterRefusal(column: string): StoreError {
		return new StoreError(`the store's login may not add the column ${column}`);
	}
	#grantsRefusal(lacking: string): StoreError {
		return new StoreError(`the store's login lacks ${lacking}`);
	}
	#unmeasured(path: string): StoreError {
		return new StoreError(`the row of ${path} has no byte_len`);
	}
}

export class SqlBlobTier {
	readonly #failed = new Map<string, Error>();

	land(hash: string): void {
		this.#failed.set(hash, new StoreError("a write of the blob failed"));
		throw this.#failed.get(hash) ?? new StoreError(`session image ${hash} is still queued`);
	}
}
