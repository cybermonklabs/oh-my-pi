// The rule's documented blind spots: none of these is a finding. A selection awaited in a helper, a bound setter, an
// effort set by a helper after the await, a callback passed by name, a non-literal computed name, and a setter that
// precedes the await in a loop body.
interface Session {
	setModel(model: string): Promise<void>;
	setThinkingLevel(level: string): void;
}
declare const name: "setThinkingLevel";

async function selectFirst(session: Session, model: string): Promise<void> {
	await session.setModel(model);
}

function applyEffort(session: Session): void {
	session.setThinkingLevel("low");
}

export async function unseen(session: Session): Promise<void> {
	const onSelected = () => session.setThinkingLevel("low");
	await selectFirst(session, "a/b");
	session.setThinkingLevel("low");
	const setLevel = session.setThinkingLevel.bind(session);
	await session.setModel("a/b");
	setLevel("high");
	applyEffort(session);
	await session.setModel("a/b").then(onSelected);
	session[name]("low");
}

export async function loop(session: Session, models: string[]): Promise<void> {
	for (const model of models) {
		session.setThinkingLevel("medium");
		await session.setModel(model);
	}
}
