import * as path from "node:path";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageResult,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { isRecord, parseJsonlLenient } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { HeldFileSessionStorage } from "./file-write-hold";
import type { StartupProbeConfig } from "./inventory";
import { type ProbeRecord, WriteControl } from "./write-control";
import { closeProbeClients, readBackingFile } from "./evidence";

export interface BackingRead {
	file?: string;
	raw: string;
	entries: Record<string, unknown>[];
	others?: Array<{ file?: string; raw: string }>;
}

export interface ProbeStorage {
	storage: SessionStorage;
	control: WriteControl;
	read(file?: string): Promise<BackingRead>;
	close?(): Promise<void>;
}

/** Scope is enforced even for statements made by transaction handles. */
class HeldPostgresClient implements SqlSessionStorageClient {
	readonly options = { adapter: "postgres" };
	constructor(
		readonly client: InstanceType<typeof SQL>,
		readonly table: string,
		readonly control: WriteControl,
		readonly record: ProbeRecord,
	) {}

	unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
		return this.#run(this.client, query, values);
	}

	transaction(callback: (transaction: SqlSessionStorageTransaction) => Promise<void>): Promise<void> {
		return this.client.transaction(transaction =>
			callback({ unsafe: (query, values) => this.#run(transaction, query, values) }),
		);
	}

	#run(
		executor: SqlSessionStorageTransaction,
		query: string,
		values: unknown[] = [],
	): Promise<SqlSessionStorageResult> {
		const table = this.table;
		if (!query.includes(` ${table} `) && !query.endsWith(` ${table}`)) {
			throw new Error("Refusing a SQL statement outside the probe-owned table");
		}
		this.record("sql_statement", { query });
		let form: string | undefined;
		let file: unknown;
		let content: unknown;
		if (query.startsWith(`INSERT INTO ${table} (path, content, mtime_ms)`)) {
			form = "append";
			[file, content] = values;
		} else if (query.startsWith(`INSERT INTO ${table} (path, content, mtime_ms, title`)) {
			form = query.includes("DO NOTHING") ? "create-if-missing" : "full";
			[file, content] = values;
		} else if (query.startsWith(`UPDATE ${table} SET content = `)) {
			form = "size-checked-update";
			content = values[0];
			file = values[5];
		}
		if (form) {
			if (typeof file !== "string" || typeof content !== "string") {
				throw new Error(`Unrecognized ${form} SQL publication arguments`);
			}
			return this.control.publish(file, content, form, () => executor.unsafe(query, values));
		}
		// A newly added content mutation must fail the fixture, not evade its hold.
		if (/^(INSERT|UPDATE|REPLACE|MERGE)/.test(query) && /\bcontent\b/.test(query)) {
			throw new Error("Unsupported SQL content publication; no ordering verdict is valid");
		}
		return executor.unsafe(query, values);
	}
}

export async function createProbeStorage(
	config: StartupProbeConfig,
	record: ProbeRecord,
	marker = config.probeId,
	releaseAfter?: Promise<void>,
): Promise<ProbeStorage> {
	const control = new WriteControl(marker, config.holdMs, record, config.fault, config.manualRelease, releaseAfter);
	if (config.storage !== "postgres") {
		const storage = config.noBarrier
			? new FileSessionStorage()
			: new HeldFileSessionStorage(marker, config.holdMs, record, releaseAfter, control);
		if (storage instanceof HeldFileSessionStorage) await storage.initialize();
		return {
			storage,
			control,
			read: readBackingFile,
		};
	}
	if (!config.dsnFile || !config.table || !/^omp_startup_[a-f0-9]{32}$/.test(config.table)) {
		throw new Error("PostgreSQL proof requires a DSN file and a run-owned omp_startup table");
	}
	const dsn = (await Bun.file(config.dsnFile).text()).trim();
	if (!/^postgres(?:ql)?:\/\//.test(dsn)) throw new Error("Disposable DSN must use the PostgreSQL protocol");
	const client = new SQL(dsn);
	const reader = new SQL(dsn);
	try {
		const storage = await SqlSessionStorage.create({
			client: new HeldPostgresClient(client, config.table, control, record),
			adapter: "postgres",
			table: config.table,
		});
		const identity = await reader.unsafe(
			"SELECT current_database() AS database, current_user AS role, inet_server_addr()::text AS server",
		);
		record("storage_identity", {
			storage: "postgres",
			table: config.table,
			dsnFile: path.resolve(config.dsnFile),
			identity,
		});
		return {
			storage,
			control,
			async read(file) {
				const rows = file ? await reader.unsafe(`SELECT content FROM ${config.table} WHERE path = $1`, [file]) : [];
				const value: unknown = rows[0];
				const raw = isRecord(value) && typeof value.content === "string" ? value.content : "";
				return { file, raw, entries: parseJsonlLenient<unknown>(raw).filter(isRecord) };
			},
			async close() {
				await closeProbeClients(client, reader);
			},
		};
	} catch (error) {
		try {
			await closeProbeClients(client, reader);
		} catch (cleanupError) {
			throw new AggregateError([error, cleanupError], "Probe storage initialization and cleanup failed");
		}
		throw error;
	}
}
