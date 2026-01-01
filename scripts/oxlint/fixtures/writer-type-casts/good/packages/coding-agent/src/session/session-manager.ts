// The session manager's own file: the rule reads no cast here.
export class SessionManager {
	branch(_id: string): void {}

	clone(): SessionManager {
		return Object.create(this) as SessionManager;
	}
}
