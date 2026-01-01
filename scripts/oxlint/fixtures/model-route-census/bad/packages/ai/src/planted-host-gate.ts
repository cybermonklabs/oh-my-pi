// Planted: a caller of the host's single gate, which the census says has none.
declare const agent: { setBeforeModelCall(gate: (() => unknown) | undefined): void };

agent.setBeforeModelCall(() => undefined);
