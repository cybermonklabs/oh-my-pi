// /session delete ends the file through the session, whose `dropActiveSession` is the listed keep.
export async function deleteSession(session: { dropActiveSession(): Promise<void> }): Promise<void> {
	await session.dropActiveSession();
}
