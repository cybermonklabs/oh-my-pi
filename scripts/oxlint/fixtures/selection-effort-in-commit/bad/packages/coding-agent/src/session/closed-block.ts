// A selection awaited in a block that already closed, before the effort call: each form of the call after it.
interface Session {
	select(intent: { model?: string }): Promise<{ kind: string }>;
	applyRoleModel(role: string): Promise<boolean>;
	cycleRoleModels(roles: string[]): Promise<void>;
	setModelTemporary(model: string): Promise<boolean>;
	setThinkingLevel(level: string): void;
	restoreThinkingLevel(level: string | undefined): void;
}

export async function ifBlock(session: Session, model: string, ready: boolean): Promise<void> {
	if (ready) {
		await session.select({ model });
	}
	session.setThinkingLevel("low");
}

export async function loopBlock(session: Session, roles: string[]): Promise<void> {
	for (const role of roles) await session.applyRoleModel(role);
	session.setThinkingLevel?.("high");
}

// Each command is a case of one function: the case that sets an effort follows a case that awaited a selection.
export async function handle(session: Session, command: { type: string; level: string }): Promise<void> {
	switch (command.type) {
		case "cycle_roles":
			await session.cycleRoleModels(["smol", "slow"]);
			return;
		case "set_thinking_level":
			session["setThinkingLevel"](command.level);
			return;
	}
}

// The call's own argument awaits the selection, which runs before the call.
export async function inArgument(session: Session, model: string): Promise<void> {
	session.restoreThinkingLevel((await session.setModelTemporary(model)) ? "low" : undefined);
}

// Through `.call`, and with the selection behind a type assertion.
export async function indirect(session: Session, model: string): Promise<void> {
	await (session.setModelTemporary(model) as Promise<boolean>);
	session.setThinkingLevel.call(session, "low");
}
