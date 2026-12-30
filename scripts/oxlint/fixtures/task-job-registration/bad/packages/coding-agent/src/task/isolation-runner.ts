// A second hook where CALLER_TYPED lists one.
export function holdRelease(agentId: string, releasing: Promise<void>): void {
	postmortem.register(`isolation-release:${agentId}`, () => releasing, { exitOnly: true });
	postmortem.register(`isolation-capture:${agentId}`, () => releasing, { exitOnly: true });
}
