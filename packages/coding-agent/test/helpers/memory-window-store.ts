import { vi } from "bun:test";
import * as fs from "node:fs/promises";
import {
	RedisSessionStorage,
	type RedisSessionStorageClient,
} from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	SqlSessionStorage,
	type SqlSessionStorageAdapter,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient, SQL } from "bun";
import { byteSize, Longest, recordClient } from "./longest-value";
import { cleanupRedisPrefix } from "./redis-session-fixture";
import { dropSessionStoreTables } from "./sql-session-storage";
import { registerRedisTestPrefix } from "../../../../scripts/test-redis-leftovers";

export interface ReadCounts {
	calls: number;
	bytes: number;
	rows: number;
	perCallBytes: number[];
}

/** Counts the returned strings/buffers at the actual file or database-client boundary, before storage slices them. */
export class MemoryReadCounter {
	enabled = false;
	calls = 0;
	bytes = 0;
	rows = 0;
	perCallBytes: number[] = [];
	rangeOnly = false;

	start(rangeOnly = false): void {
		this.calls = 0;
		this.bytes = 0;
		this.rows = 0;
		this.perCallBytes = [];
		this.rangeOnly = rangeOnly;
		this.enabled = true;
	}

	stop(): ReadCounts {
		this.enabled = false;
		return { calls: this.calls, bytes: this.bytes, rows: this.rows, perCallBytes: [...this.perCallBytes] };
	}

	record(value: unknown, range = false): void {
		if (!this.enabled || (this.rangeOnly && !range)) return;
		const before = this.bytes;
		this.calls++;
		if (Array.isArray(value)) this.rows += value.length;
		this.#note(value);
		this.perCallBytes.push(this.bytes - before);
	}

	recordBytes(bytes: number, range = false): void {
		if (!this.enabled || (this.rangeOnly && !range)) return;
		this.calls++;
		this.bytes += bytes;
		this.perCallBytes.push(bytes);
	}

	#note(value: unknown): void {
		if (typeof value === "string" || value instanceof Uint8Array) {
			this.bytes += byteSize(value);
		} else if (value !== null && typeof value === "object") {
			for (const child of Object.values(value)) this.#note(child);
		}
	}
}

/** Range counts come from FileHandle.read, before the storage can clip a returned buffer in JavaScript. */
export class MemoryWindowFileStorage extends FileSessionStorage {
	constructor(readonly counter: MemoryReadCounter) {
		super();
	}

	override async readText(file: string, _view?: "stored"): Promise<string> {
		const text = await super.readText(file);
		this.counter.record(text);
		return text;
	}

	override async readTextFrom(file: string, offset: number, maxBytes?: number) {
		const read = await super.readTextFrom(file, offset, maxBytes);
		this.counter.record(read.text);
		return read;
	}

	override async readBytesRange(file: string, start: number, bytes: number): Promise<Uint8Array> {
		if (!this.counter.enabled) return super.readBytesRange(file, start, bytes);
		const open = fs.open;
		let returnedBytes = 0;
		const restoreReads: Array<() => void> = [];
		const openSpy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
			const handle = await open(...args);
			if (args[0] === file) {
				// The storage reads a range by positioned reads into its own buffer; count what each one returns.
				const read = handle.read.bind(handle);
				Object.defineProperty(handle, "read", {
					configurable: true,
					value: async (buffer: Uint8Array, offset: number, length: number, position: number) => {
						const result = await read(buffer, offset, length, position);
						returnedBytes += result.bytesRead;
						return result;
					},
				});
				restoreReads.push(() => Reflect.deleteProperty(handle, "read"));
			}
			return handle;
		});
		try {
			return await super.readBytesRange(file, start, bytes);
		} finally {
			for (const restore of restoreReads) restore();
			openSpy.mockRestore();
			this.counter.recordBytes(returnedBytes, true);
		}
	}

	override async readStoredSlices(file: string, prefix: number, suffix: number) {
		const read = await super.readStoredSlices(file, prefix, suffix);
		this.counter.record(read);
		return read;
	}

	override async readTextSlices(file: string, prefix: number, suffix: number, keepBom?: boolean) {
		const read = await super.readTextSlices(file, prefix, suffix, keepBom);
		this.counter.record(read);
		return read;
	}

	override readChunks(file: string, fromByte?: number): AsyncIterable<Uint8Array>;
	override readChunks(file: string, fromByte: number, view: "stored", maxBytes?: number): AsyncIterable<Uint8Array>;
	override async *readChunks(
		file: string,
		fromByte = 0,
		view?: "stored",
		maxBytes?: number,
	): AsyncIterable<Uint8Array> {
		const chunks =
			view === "stored" ? super.readChunks(file, fromByte, view, maxBytes) : super.readChunks(file, fromByte);
		let streamed = 0;
		try {
			for await (const chunk of chunks) {
				streamed += chunk.byteLength;
				yield chunk;
			}
		} finally {
			if (this.counter.enabled && !this.counter.rangeOnly) {
				this.counter.calls++;
				this.counter.bytes += streamed;
				this.counter.perCallBytes.push(streamed);
			}
		}
	}
}

export type MemoryStoreKind = "file" | "redis" | "sqlite" | "postgres" | "mysql";
export const MEMORY_STORES: ReadonlyArray<{ kind: MemoryStoreKind; url?: string }> = [
	{ kind: "file" },
	{ kind: "sqlite", url: "sqlite" },
	{ kind: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ kind: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
	{ kind: "redis", url: process.env.OMP_TEST_REDIS_URL },
];

export interface MemoryWindowStore {
	storage: SessionStorage;
	counter: MemoryReadCounter;
	target: string;
	close(): Promise<void>;
}

/** A real disposable store; PostgreSQL, MySQL and Redis are supplied by the test job, never started by a test. */
export async function memoryWindowStore(
	kind: MemoryStoreKind,
	url?: string,
	options?: { claims?: boolean },
): Promise<MemoryWindowStore> {
	const counter = new MemoryReadCounter();
	const name = `omp_mw_${process.pid}_${crypto.randomUUID().replaceAll("-", "")}`;
	if (kind === "file") {
		const dir = TempDir.createSync("@omp-memory-window-file-");
		return {
			storage: new MemoryWindowFileStorage(counter),
			counter,
			target: dir.join("session.jsonl"),
			close: () => dir.remove(),
		};
	}
	const target = `/sessions/${name}/session.jsonl`;
	if (kind === "redis") {
		if (!url) throw new Error("A disposable Redis URL is required");
		const client = new RedisClient(url);
		const observed = new Proxy(client, {
			get(object, property) {
				const method: unknown = Reflect.get(object, property);
				if (typeof method !== "function") return method;
				return async (...args: unknown[]) => {
					const answer: unknown = await Reflect.apply(method, object, args);
					counter.record(answer);
					return answer;
				};
			},
		}) as RedisSessionStorageClient;
		const prefix = await registerRedisTestPrefix(`${name}:`, url);
		const storage = await RedisSessionStorage.create({ client: observed, prefix });
		return {
			storage,
			counter,
			target,
			close: async () => {
				await storage.drain();
				await cleanupRedisPrefix(client, prefix);
			},
		};
	}
	const dir = kind === "sqlite" ? TempDir.createSync("@omp-memory-window-sqlite-") : undefined;
	if (!dir && !url) throw new Error(`A disposable ${kind === "mysql" ? "MySQL" : "PostgreSQL"} URL is required`);
	const client = new SQL(dir ? `sqlite:${dir.join("sessions.sqlite")}` : url!);
	// Only the rows' values: a result array also carries its command tag ("SELECT"), which is no returned payload.
	const wrapped = recordClient(client, new Longest(), undefined, (query, rows) =>
		counter.record([...rows], query.includes("range_bytes")),
	);
	const leaseTable = `${name}_leases`;
	const storage = await SqlSessionStorage.create({
		client: wrapped,
		adapter: kind as SqlSessionStorageAdapter,
		table: name,
		leaseTable,
		...(options?.claims ? { claims: true } : {}),
	});
	return {
		storage,
		counter,
		target,
		close: async () => {
			await storage.drain();
			await dropSessionStoreTables(client, name, leaseTable);
			await client.end();
			await dir?.remove();
		},
	};
}

/** Preserve actual append parts, including parts that are larger than the requested memory window. */
export async function installMemoryTranscript(store: MemoryWindowStore, bytes: Uint8Array): Promise<void> {
	let head = 0;
	for (let lines = 0; lines < 2; lines++) head = bytes.indexOf(0x0a, head) + 1;
	await store.storage.writeText(store.target, Buffer.from(bytes.subarray(0, head)).toString("utf8"));
	const writer = store.storage.openWriter(store.target);
	for (let at = head; at < bytes.length;) {
		const newline = bytes.indexOf(0x0a, Math.min(at + 64 * 1024, bytes.length) - 1);
		const end = newline === -1 ? bytes.length : newline + 1;
		await writer.append(Buffer.from(bytes.subarray(at, end)).toString("utf8"));
		at = end;
	}
	await writer.close();
	if ("drain" in store.storage && typeof store.storage.drain === "function") await store.storage.drain();
}
