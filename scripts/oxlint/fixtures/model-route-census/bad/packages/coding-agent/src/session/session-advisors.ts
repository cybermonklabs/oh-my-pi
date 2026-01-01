// Planted: the advisor keeps its one route hook and adds a gate the census does not list.
declare const advisorAgent: {
	setRouteHook(hook: () => void): void;
	addBeforeModelCall(gate: () => unknown): () => void;
};

advisorAgent.setRouteHook(() => undefined);
advisorAgent.addBeforeModelCall(() => undefined);
