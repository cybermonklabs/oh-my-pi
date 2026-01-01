// The modes move the leaf through the session, whose movers are in the census.
interface Session {
	branch(entryId: string): Promise<void>;
	navigateTree(targetId: string): Promise<void>;
	fork(): Promise<void>;
	rollBackMove(snapshot: unknown): Promise<void>;
}

export async function selectEntry(ctx: { session: Session }, entryId: string): Promise<void> {
	await ctx.session.navigateTree(entryId);
	await ctx.session.branch(entryId);
	await ctx.session.fork();
	await ctx.session.rollBackMove(undefined);
}
