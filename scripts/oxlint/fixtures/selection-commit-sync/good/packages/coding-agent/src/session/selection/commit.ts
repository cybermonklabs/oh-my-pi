// The commit as it should be: one synchronous step that calls its writers and returns or stores only what they give
// back. A writer handed to a helper defined elsewhere is not read (by design).
interface SelectionWriters {
	readonly records: { appendModelChange(selector: string): number };
	readonly settings: { write(value: string): void };
	readonly installPrepared: (prepared: object) => void;
}
interface Outcome {
	readonly kind: "committed";
	readonly generation: number;
	readonly entries: readonly number[];
}
declare function writeRoles(settings: SelectionWriters["settings"], roles: readonly string[]): void;

export function validate(dependencies: { generation: number }, generation: number, cancel?: () => boolean): boolean {
	return dependencies.generation === generation && cancel?.() !== true;
}

export function commitSelection(writers: SelectionWriters, prepared: object, generation: number): Outcome {
	const { records, settings } = writers;
	writers.installPrepared(prepared);
	writeRoles(settings, ["default"]);
	const entries = [records.appendModelChange("a/b")];
	let next = generation;
	next += 1;
	return { kind: "committed", generation: next, entries };
}

export class RouteCommit {
	#lastEntry = 0;

	commitRoute(writers: SelectionWriters, prepared: object): () => void {
		writers.installPrepared(prepared);
		this.#lastEntry = writers.records.appendModelChange("a/b");
		return () => undefined;
	}

	get lastEntry(): number {
		return this.#lastEntry;
	}
}

export const record = (writers: SelectionWriters): number => writers.records.appendModelChange("a/b");
