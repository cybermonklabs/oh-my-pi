// The agent defines the methods (no call) and composes its gates through private fields (no census site).
type Gate = (context: unknown, signal: unknown, call: unknown) => unknown;

export class Agent {
	#beforeModelCall?: Gate;
	#additionalBeforeModelCalls = new Set<Gate>();

	setRouteHook(_hook: (() => void) | undefined): void {}

	setBeforeModelCall(fn: Gate | undefined): void {
		this.#beforeModelCall = fn;
	}

	addBeforeModelCall(fn: Gate): () => void {
		this.#additionalBeforeModelCalls.add(fn);
		return () => this.#additionalBeforeModelCalls.delete(fn);
	}

	async gate(context: unknown, signal: unknown, call: unknown): Promise<unknown> {
		const result = await this.#beforeModelCall?.(context, signal, call);
		if (result) return result;
		for (const callback of this.#additionalBeforeModelCalls) await callback(context, signal, call);
		return undefined;
	}
}
