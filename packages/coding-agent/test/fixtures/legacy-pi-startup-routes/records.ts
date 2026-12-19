/** The lines of a realm's record file, as observer.cjs writes them. */

/** First line of a realm's record file. */
export interface RealmRecord {
	readonly type: "realm";
	readonly pid: number;
	readonly isMainThread: boolean;
	/** `Bun.main`: the realm's entry module. */
	readonly main: string;
	/** The realm's arguments after the entry; a CLI-host worker realm's first one is its selector. */
	readonly argv: readonly string[];
	readonly execArgv: readonly string[];
	/** Whether the dev launcher's preload (`scripts/omp.ts`) had been evaluated in this realm before the observer. */
	readonly preloadBeforeObserver: boolean;
	/** Whether `startup-tsconfig.ts` had been evaluated in this realm before the observer: its reads went unseen. */
	readonly readerBeforeObserver: boolean;
}

/** A read of a configuration file, recorded before the read runs. */
export interface ReadRecord {
	readonly type: "read";
	readonly api: string;
	readonly path: string;
	/** Whether a module's top-level code was on the stack: the read ran as part of a module's evaluation. */
	readonly moduleEvaluation: boolean;
	/** The innermost stack frame outside the observer. */
	readonly caller: string;
}

/** A call of `Bun.TOML.parse`, recorded before the parse runs. */
export interface ParseRecord {
	readonly type: "parse";
	readonly api: "Bun.TOML.parse";
	/** The first 80 characters of a string input, or the input's type. */
	readonly input: string;
	readonly moduleEvaluation: boolean;
	readonly caller: string;
}

/** A barrier that fixture code running in the realm wrote, in order with the realm's reads and parses. */
export interface MarkRecord {
	readonly type: "mark";
	readonly label: string;
	readonly data: unknown;
}

/** The main thread's working directory when its process exited, or why it could not be read. */
export interface ExitRecord {
	readonly type: "exit";
	readonly cwd?: string;
	readonly cwdError?: string;
}

/** Whether the realm's `node:fs` and `node:fs/promises` namespaces hold the observer's wrappers. */
export interface ArmedRecord {
	readonly type: "armed";
	readonly fs: boolean;
	readonly fsPromises: boolean;
	readonly error?: string;
}

export type ObserverRecord = RealmRecord | ReadRecord | ParseRecord | MarkRecord | ExitRecord | ArmedRecord;
