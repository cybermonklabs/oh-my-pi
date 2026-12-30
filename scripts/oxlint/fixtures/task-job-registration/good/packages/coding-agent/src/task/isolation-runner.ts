// A postmortem exit hook starts no job: listed in CALLER_TYPED with why.
export function holdRelease(agentId: string, releasing: Promise<void>): () => void {
	return postmortem.register(`isolation-release:${agentId}`, () => releasing, { exitOnly: true });
}
