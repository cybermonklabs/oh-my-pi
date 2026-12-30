// Preparation is async by design: outside the commit file, nothing here is read.
interface SelectionWriters {
	readonly records: { appendModelChange(selector: string): void };
}
declare const pending: Promise<void>;

export async function prepareSelection(writers: SelectionWriters): Promise<SelectionWriters["records"]> {
	await pending;
	pending.then(() => undefined);
	setTimeout(() => undefined, 0);
	return writers.records;
}
