// The census's session, its return gate returning the stop from inside a `try` that has a `finally`: a `finally`
// that throws, or awaits a rejected promise, replaces the return, and a `catch` of the callback then returns no
// stop; cleanup that cannot throw out of the `finally`, or a jump inside it, still holds the return in the `try`.
interface Agent {
	setRouteHook(hook: (() => void) | undefined, onRouteChange?: () => void): void;
	addBeforeModelCall(gate: (context: unknown, signal: unknown, call: unknown) => unknown): () => void;
}

export class AgentSession {
	constructor(readonly agent: Agent) {}

	install(): void {
		this.agent.addBeforeModelCall(() => undefined);
		this.agent.addBeforeModelCall(async (_context, signal, call) => {
			const stop = await this.#returnToRequestedModel(call, signal);
			switch (signal) {
				case 0:
					try {
						try {
							return stop;
						} finally {
							throw new Error("cleanup failed");
						}
					} catch {}
					return undefined;
				case 1:
					try {
						try {
							return stop;
						} finally {
							await Promise.reject(new Error("cleanup failed"));
						}
					} catch {}
					return undefined;
				case 2:
					try {
						return await this.#returnToRequestedModel(call, signal);
					} finally {
						try {
							throw new Error("cleanup");
						} catch {}
					}
				case 3:
					try {
						return await this.#returnToRequestedModel(call, signal);
					} finally {
						cleanup: {
							break cleanup;
						}
					}
				case 4:
					try {
						await this.#log();
					} catch {
						return stop;
					} finally {
						this.#log();
					}
					return undefined;
				default:
					return undefined;
			}
		});
		this.agent.setRouteHook(
			() => undefined,
			() => undefined,
		);
		this.agent.setRouteHook(undefined);
	}

	async #log(): Promise<void> {}

	async #returnToRequestedModel(_call: unknown, _signal: unknown): Promise<{ stop: true } | undefined> {
		return undefined;
	}
}
