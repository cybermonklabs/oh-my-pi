// Another class's `#journal`, in another file: the rule reads only AgentSession and TurnRecovery in their files.
export class DateCwdReminder {
	readonly #journal = new Map<string, string>();

	snapshot(): Map<string, string> {
		return this.#journal;
	}
}
