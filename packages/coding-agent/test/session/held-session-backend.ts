import type {
	SessionStorageBackend,
	SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { reserveWrapped } from "./sql-session-lease-fixture";

/**
 * A map-backed store whose writes that `holds` picks (by default, a body that carries `holds` when it is a string)
 * wait, unsent, until `release()`.
 */
export class HeldBackend implements SessionStorageBackend {
	readonly files = new Map<string, string>();
	/** Resolves when a held write reaches the backend. */
	readonly issued = Promise.withResolvers<void>();
	readonly #released = Promise.withResolvers<void>();
	readonly #holds: (file: string, body: string) => boolean;

	constructor(holds: string | ((file: string, body: string) => boolean)) {
		this.#holds = typeof holds === "string" ? (_file, body) => body.includes(holds) : holds;
	}

	release(): void {
		this.#released.resolve();
	}
	async #hold(file: string, body: string): Promise<void> {
		if (!this.#holds(file, body)) return;
		this.issued.resolve();
		await this.#released.promise;
	}
	async init(): Promise<void> {}
	async loadIndex(): Promise<Iterable<SessionStorageIndexEntry>> {
		return Array.from(this.files, ([file, text]) => ({
			path: file,
			size: Buffer.byteLength(text),
			mtimeMs: Date.now(),
		}));
	}
	async readFull(file: string): Promise<{ text: string; title: undefined } | null> {
		const text = this.files.get(file);
		return text === undefined ? null : { text, title: undefined };
	}
	async readSlices(file: string, prefix: number, suffix: number): Promise<[string, string, undefined]> {
		const bytes = Buffer.from(this.files.get(file) ?? "");
		return [bytes.subarray(0, prefix).toString(), suffix > 0 ? bytes.subarray(-suffix).toString() : "", undefined];
	}
	async writeFull(file: string, content: string): Promise<void> {
		await this.#hold(file, content);
		this.files.set(file, content);
	}
	async append(file: string, line: string): Promise<void> {
		await this.#hold(file, line);
		this.files.set(file, (this.files.get(file) ?? "") + line);
	}
	async updateSessionTitle(): Promise<void> {}
	async truncate(): Promise<void> {}
	async remove(files: string[], prefix?: string): Promise<void> {
		for (const file of files) this.files.delete(file);
		if (prefix === undefined) return;
		for (const file of this.files.keys()) if (file.startsWith(prefix)) this.files.delete(file);
	}
	async move(from: string, to: string): Promise<void> {
		const text = this.files.get(from);
		if (text !== undefined) this.files.set(to, text);
		this.files.delete(from);
	}
}

/**
 * Whether `step` ends within half a second. A real wait: what is checked is that a write is not issued and a close does
 * not end while a write is held, and no event marks something that does not happen.
 */
export function endsMeanwhile(step: Promise<unknown>): Promise<boolean> {
	return Promise.race([step.then(() => true), Bun.sleep(500).then(() => false)]);
}

/** A SQL statement whose values carry `text` waits at {@link heldClient}, unsent, until `open()`. */
export interface Hold {
	readonly met: Promise<void>;
	open(): void;
	/** Wait until `open()` when a statement's `values` carry the text. */
	pass(values: unknown[] | undefined): Promise<void>;
}

export function holdOn(text: string): Hold {
	const met = Promise.withResolvers<void>();
	const opened = Promise.withResolvers<void>();
	let open = false;
	return {
		met: met.promise,
		open() {
			open = true;
			opened.resolve();
		},
		async pass(values) {
			if (open || !JSON.stringify(values ?? []).includes(text)) return;
			met.resolve();
			await opened.promise;
		},
	};
}

/** `client`, whose statements wait at `hold`. */
export function heldClient(client: SqlSessionStorageClient, hold: Hold): SqlSessionStorageClient {
	const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			await hold.pass(values);
			return connection.unsafe(query, values);
		},
	});
	return {
		options: client.options,
		unsafe: wrap(client).unsafe,
		transaction: callback => client.transaction(transaction => callback(wrap(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, wrap),
	};
}
