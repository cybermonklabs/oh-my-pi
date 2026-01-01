// `proc://<id>` shows a settled result through its inspection and leaves its delivery as it was.
export function procView(session: ToolSession, job: AsyncJob): string {
	const inspection = session.asyncJobManager?.inspectResult(
		{ id: job.id, registration: job.registration },
		callerConversation(session),
	);
	const payload = inspection?.visible ? inspection.payload : undefined;
	return [payload?.text, payload?.error && `Error: ${payload.error}`].filter(Boolean).join("\n");
}
