// Escape (a): the preset sets its effort after the live switch's try/catch, whether the switch committed or not.
interface ModelPresetSession {
	setModel(model: string, role: string, options?: { persist?: boolean }): Promise<{ switched: boolean }>;
	setThinkingLevel(level: string): void;
}

export async function applyModelPresetLocked(
	session: ModelPresetSession,
	live: { model: string; thinkingLevel?: string },
): Promise<{ kind: string; reason?: string }> {
	try {
		await session.setModel(live.model, "default", { persist: false });
	} catch (error) {
		return { kind: "failed", reason: String(error) };
	}
	if (live.thinkingLevel !== undefined && live.thinkingLevel !== "inherit") {
		session.setThinkingLevel(live.thinkingLevel);
	}
	return { kind: "switched" };
}
