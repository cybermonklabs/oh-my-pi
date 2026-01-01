// Outside packages/coding-agent/src: the rule reads no call here.
export async function outside(sessionManager: { newSession(): Promise<void> }): Promise<void> {
	await sessionManager.newSession();
}
