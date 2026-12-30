// Planted: each way the selection commit yields, schedules work past its step, or lets a writer go, one per line.
interface SelectionWriters {
	readonly records: { appendModelChange(selector: string): void };
	readonly settings: { write(value: string): void };
	readonly installPrepared: (prepared: object) => void;
}
declare const pending: Promise<void>;
declare const reports: AsyncIterable<string>;
declare function claim(): SelectionWriters;
declare namespace selection {
	type SelectionWriters = { readonly records: object };
}
let lastRecords: unknown;

export class Commit {
	#kept: unknown;

	commitSelection(writers: SelectionWriters, prepared: object): unknown {
		writers.installPrepared(prepared);
		pending.then(() => undefined);
		pending.catch(() => undefined);
		pending["finally"](() => undefined);
		queueMicrotask(() => undefined);
		setTimeout(() => undefined, 0);
		setInterval(() => undefined, 1);
		setImmediate(() => undefined);
		process.nextTick(() => undefined);
		globalThis.setTimeout(() => undefined, 0);
		void new Promise(resolve => resolve(undefined));
		this.#kept = writers.settings;
		lastRecords = writers.records;
		return writers.records;
	}

	async commitRoute(): Promise<void> {
		await pending;
		for await (const report of reports) void report;
	}
}

export function destructured({ records }: SelectionWriters): unknown {
	return records;
}

export function aliases(writers: SelectionWriters, flag: boolean): unknown {
	const { settings } = writers;
	const install = writers.installPrepared;
	let held: unknown;
	held = writers.records;
	const get = () => install;
	if (flag) return held;
	return { settings, get };
}

export function branches(writers: SelectionWriters, flag: boolean): unknown {
	if (flag) return flag ? [writers.records] : undefined;
	return (flag, writers.settings) ?? undefined;
}

export function typed(qualified: selection.SelectionWriters): unknown {
	const claimed: SelectionWriters = claim();
	if (qualified.records) return claimed;
	return qualified;
}

export class Held {
	constructor(private readonly writers: SelectionWriters) {}
}

export const late = async (): Promise<void> => undefined;
