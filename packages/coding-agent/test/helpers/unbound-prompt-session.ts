/**
 * The session members a memory startup reads before it adopts its summary, for a session whose prompt nothing binds
 * yet: its registry mutation queue runs the adoption at once, no request has answered the prompt, no prompt runs and
 * the prompt withholds no change.
 */
export function unboundPromptSession() {
	return {
		runToolRegistryMutation: <T>(mutation: () => Promise<T>): Promise<T> => mutation(),
		promptUnanswered: (): boolean => true,
		isStreaming: false,
		withholdsPromptChange: false,
	};
}
