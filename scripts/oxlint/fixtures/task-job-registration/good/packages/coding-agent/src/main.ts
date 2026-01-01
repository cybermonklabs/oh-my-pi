// Not a job manager: its registration's type is not counted.
export function probe(postmortem: Postmortem, name: string): void {
	postmortem.register(name, () => undefined);
}
