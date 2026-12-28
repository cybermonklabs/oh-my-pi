// Another file of the session: the rule reads only AgentSession in agent-session.ts.
export class AgentSession {
	#cancelOwnAsyncJobs(): void {}

	#stop(): void {
		this.#cancelOwnAsyncJobs();
	}
}
