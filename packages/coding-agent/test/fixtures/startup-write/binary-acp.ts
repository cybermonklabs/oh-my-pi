import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SQL } from "bun";
import type { BinaryProbeConfig } from "./binary-host";
import { registerBinaryProbeProviders } from "./binary-models";
import {
	captureManagerStorage,
	instrumentAcpFiles,
	replaceProbeMethod,
	type AcpFileInstrumentation,
} from "./binary-acp-file";
import { closeProbeClients, ProbeEvidence, parseProbeJsonl, probeErrorMessage, readBackingFile } from "./evidence";
import { gateSqlClient, readSqlBacking } from "./sql-hold";
import { WriteControl } from "./write-control";
import note from "./note.md" with { type: "text" };

interface AcpSqlBootstrap {
	storage: SessionStorage;
	client: InstanceType<typeof SQL>;
	reader: InstanceType<typeof SQL>;
	control: WriteControl;
	injections: number;
	injectedManager?: SessionManager;
	restoreFactory: () => void;
}
interface AcpProcessState {
	probeId: string;
	factories: number;
	active: number;
	measurement?: ProbeEvidence;
	measurementFinished: boolean;
	sql?: AcpSqlBootstrap;
	closing?: Promise<void>;
}
// The loader re-evaluates extension modules per ACP session. Host-class patches and
// the SQL hand-off must have one owner across those evaluations.
const processState = globalThis as typeof globalThis & { __ompStartupWriteAcp?: AcpProcessState };

async function closeAcpState(state: AcpProcessState): Promise<void> {
	if (state.active || !state.measurementFinished) return;
	await (state.closing ??= (async () => {
		const sql = state.sql;
		sql?.restoreFactory();
		try {
			await sql?.storage.drain();
		} finally {
			try {
				await state.measurement?.close();
			} finally {
				if (sql) await closeProbeClients(sql.client, sql.reader);
			}
		}
	})());
}

export async function setupBinaryAcp(pi: ExtensionAPI, config: BinaryProbeConfig): Promise<void> {
	let shared = processState.__ompStartupWriteAcp;
	if (!shared) {
		shared = { probeId: config.probeId, factories: 0, active: 0, measurementFinished: false };
		processState.__ompStartupWriteAcp = shared;
	}
	if (shared.probeId !== config.probeId) throw new Error("ACP fixture state belongs to another proof run");
	const state = shared;
	try {
		await initializeBinaryAcp(pi, config, state);
	} catch (error) {
		state.measurementFinished = true;
		try {
			await closeAcpState(state);
		} catch (cleanupError) {
			throw new AggregateError([error, cleanupError], "ACP probe setup and cleanup failed");
		}
		throw error;
	}
}

async function initializeBinaryAcp(pi: ExtensionAPI, config: BinaryProbeConfig, state: AcpProcessState): Promise<void> {
	registerBinaryProbeProviders(pi, config);
	const sdk = pi.pi;
	const ordinal = ++state.factories;
	const measuredOrdinal = config.storage === "postgres" ? 2 : 1;
	if (ordinal > measuredOrdinal) throw new Error("Unexpected ACP session beyond the measured session selection");
	const measured = ordinal === measuredOrdinal;
	const bootstrap = (event: string, fields: Record<string, unknown> = {}) => {
		fs.appendFileSync(
			path.join(config.out, "acp-bootstrap.jsonl"),
			`${JSON.stringify({ event, at: Date.now(), ordinal, measured, ...fields })}\n`,
		);
	};
	bootstrap("factory_loaded", { measuredOrdinal });
	if (config.storage === "postgres" && ordinal === 1) {
		if (!config.dsnFile || !config.table)
			throw new Error("ACP SQL requires a disposable DSN file and a run-owned table");
		const dsn = (await Bun.file(config.dsnFile).text()).trim();
		const client = new SQL(dsn);
		const reader = new SQL(dsn);
		const record = (event: string, fields?: Record<string, unknown>) => state.measurement?.record(event, fields);
		const control = new WriteControl(config.probeId, config.holdMs, record);
		// Optional lease options keep prior binary targets run-owned; this fork does not implement them.
		const options = {
			client: gateSqlClient(client, config.table, control, record),
			adapter: "postgres" as const,
			table: config.table,
			claims: true,
			leaseTable: `${config.table}_leases`,
		};
		let storage: SessionStorage;
		try {
			storage = await sdk.SqlSessionStorage.create(options);
		} catch (error) {
			try {
				await closeProbeClients(client, reader);
			} catch (cleanupError) {
				throw new AggregateError([error, cleanupError], "ACP probe storage setup and cleanup failed");
			}
			throw error;
		}
		const sql: AcpSqlBootstrap = { storage, client, reader, control, injections: 0, restoreFactory: () => {} };
		state.sql = sql;
		const create = sdk.SessionManager.create;
		sql.restoreFactory = replaceProbeMethod(
			sdk.SessionManager,
			"create",
			function (this: typeof sdk.SessionManager, ...args: Parameters<typeof create>) {
				sql.restoreFactory();
				sql.injections++;
				// Only the storage argument changes. The ACP factory still creates the manager.
				args[2] = storage;
				const manager = create.apply(this, args);
				sql.injectedManager = manager;
				bootstrap("sql_storage_injected", { sessionId: manager.getSessionId(), injections: sql.injections });
				return manager;
			},
		);
		bootstrap("sql_warmup_armed", {
			table: config.table,
			label: "excluded file-backed warm-up; next ACP factory receives fixture-built native SqlSessionStorage",
		});
	}
	const evidence = measured ? new ProbeEvidence(config) : undefined;
	if (evidence) state.measurement = evidence;
	const record = evidence?.record ?? bootstrap;
	const control = state.sql?.control ?? new WriteControl(config.probeId, config.holdMs, record);
	let captured: AgentSession | undefined;
	let fileHooks: AcpFileInstrumentation | undefined;
	let unsubscribe = () => {};
	let acquiredObservation: Promise<unknown> | undefined;
	let retainedObservation: Promise<void> | undefined;
	const timers: { heartbeat?: Timer } = {};
	let restoreCapture = () => {};
	const register = sdk.AgentSession.prototype.registerSessionChangeCallback;
	restoreCapture = replaceProbeMethod(
		sdk.AgentSession.prototype,
		"registerSessionChangeCallback",
		function (this: AgentSession, callback) {
			if (!captured) {
				captured = this;
				restoreCapture();
				instrumentDisposal(this);
				bootstrap("session_captured", { sessionId: this.sessionId });
			}
			return register.call(this, callback);
		},
	);
	const closeSharedSql = async () => {
		if (state.active || !state.measurementFinished) return;
		await closeAcpState(state);
		if (state.sql) bootstrap("sql_fixture_connections_closed");
	};
	function instrumentDisposal(session: AgentSession): void {
		state.active++;
		if (evidence) {
			const manager = session.sessionManager;
			evidence.manager = manager;
			evidence.targetFile = manager.getSessionFile();
		}
		let disposing: Promise<void> | undefined;
		const dispose = session.dispose;
		let restoreDispose = () => {};
		restoreDispose = replaceProbeMethod(session, "dispose", function (this: AgentSession, options) {
			return (disposing ??= (async () => {
				try {
					if (evidence)
						await evidence.dispose(() => dispose.call(this, options), fileHooks?.drain.bind(fileHooks));
					else {
						await dispose.call(this, options);
						await fileHooks?.drain();
					}
				} finally {
					clearInterval(timers.heartbeat);
					unsubscribe();
					restoreCapture();
					restoreDispose();
					try {
						try {
							await fileHooks?.drain();
						} finally {
							await acquiredObservation;
							await retainedObservation;
						}
					} finally {
						try {
							fileHooks?.restore();
						} finally {
							if (evidence) state.measurementFinished = true;
							state.active--;
							await closeSharedSql();
						}
					}
				}
			})());
		});
	}
	pi.on("session_start", async (_event, ctx) => {
		let readyError: string | undefined;
		try {
			if (!captured || captured.sessionManager !== ctx.sessionManager)
				throw new Error("ACP capture failed strict captured.sessionManager === ctx.sessionManager identity");
			const session = captured;
			const manager = session.sessionManager;
			const storage = await captureManagerStorage([sdk.FileSessionStorage, sdk.IndexedSessionStorage], manager);
			if (evidence)
				evidence.store = {
					storage,
					control,
					async read(file) {
						if (!file || !state.sql || !config.table) return readBackingFile(file);
						const raw = await readSqlBacking(state.sql.reader, config.table, file);
						return { file, raw, entries: parseProbeJsonl(raw) };
					},
				};
			bootstrap("context_identity", {
				strictManagerIdentity: true,
				sessionId: session.sessionId,
				table: "table" in storage ? storage.table : undefined,
			});
			if (measured && config.storage !== "postgres" && !config.noBarrier) {
				fileHooks = await instrumentAcpFiles(
					sdk.FileSessionStorage,
					sdk.IndexedSessionStorage,
					() => ({ storage, file: manager.getSessionFile() }),
					control,
					record,
				);
			}
			if (config.storage === "postgres") {
				if (measured) {
					if (!("table" in storage) || storage.table !== config.table)
						throw new Error("Measured ACP host store does not use the configured native SQL table");
					if (
						state.sql?.injections !== 1 ||
						state.sql.injectedManager !== manager ||
						state.sql.storage !== storage
					)
						throw new Error(
							"Measured ACP session did not consume exactly the warm-up's storage-only factory injection",
						);
				} else {
					if (state.sql?.injections !== 0)
						throw new Error("Warm-up unexpectedly consumed the storage-only factory injection");
					if (storage === state.sql.storage)
						throw new Error("Warm-up unexpectedly used the fixture-built SQL store");
				}
			}
			if (!evidence) return;
			evidence.targetFile = manager.getSessionFile();
			evidence.instrumentRecovery(manager);
			record("storage_identity", {
				storage: config.storage ?? "file",
				table: config.table,
				measuredOrdinal,
				excludedWarmupSessions: measuredOrdinal - 1,
				label: state.sql
					? "fixture-selected native SQL store through the ACP factory's existing storage parameter"
					: config.noBarrier
						? "unwrapped native ACP file store"
						: "native ACP file store under the binary's IndexedSessionStorage; deferred confirmation over real files",
			});
			await evidence.recordNow("materialized", {
				sessionId: session.sessionId,
				sessionFile: evidence.targetFile,
				label: "new ACP session after its own ensureOnDisk; not a resumed-journal claim",
			});
			record("acp_measured_session", {
				ordinal,
				sessionId: session.sessionId,
				strictManagerIdentity: true,
				injectedManagerIdentity: state.sql ? state.sql.injectedManager === manager : undefined,
			});
			unsubscribe = session.subscribe(event => {
				if (event.type === "agent_start")
					record("agent_start", {
						purpose: "primary",
						sessionId: session.sessionId,
						barrierInstalled: !config.noBarrier,
					});
			});
			timers.heartbeat = setInterval(() => {
				evidence.sample();
				record("heartbeat", {
					holding: control.holding,
					barrierOpen: session.isStartupMessageBarrierOpen,
					sessionId: session.sessionId,
				});
			}, 250);
			if (config.noBarrier) record("no_barrier");
			else {
				if (config.interface === "startup" && typeof pi.sendStartupMessage !== "function")
					throw new Error("This binary has no pi.sendStartupMessage; the ACP startup interface cannot run");
				control.arm();
				record("barrier_installed", { sessionId: session.sessionId });
				const payload = {
					customType: "startup-write-probe",
					content: note,
					display: true,
					details: { marker: config.probeId },
				};
				// ACP holds extension sends around session_start. Never await the held send,
				// receipt acquisition or backing hold inside this 30-second handler.
				const acquired =
					config.interface === "startup"
						? pi.sendStartupMessage(payload).then(receipt => {
								evidence.observe(receipt);
								return receipt;
							})
						: Promise.resolve(pi.sendMessage(payload)).then(() => {
								record("legacy_send_returned");
								return undefined;
							});
				acquiredObservation = acquired.catch(error => {
					record("fixture_error", { error: probeErrorMessage(error) });
					fs.writeFileSync(
						path.join(config.work, "acp-startup-held.json"),
						JSON.stringify({ error: probeErrorMessage(error) }),
					);
				});
				void control.started.promise.then(() => {
					retainedObservation = (async () => {
						await acquired;
						const entries = manager
							.getEntries()
							.filter(entry => entry.type === "custom_message" && entry.customType === "startup-write-probe");
						if (entries.length !== 1)
							throw new Error(`ACP host retained ${entries.length} startup notes, expected exactly one`);
						if (fileHooks && fileHooks.adaptedWriters === 0 && fileHooks.heldFullWrites === 0)
							throw new Error(
								"ACP file hold did not reach the path-filtered native writer or async full publication",
							);
						await evidence.recordNow("note_retained", { entryId: entries[0].id, entry: entries[0] });
						fs.writeFileSync(
							path.join(config.work, "acp-startup-held.json"),
							JSON.stringify({ sessionId: session.sessionId, entryId: entries[0].id }),
						);
					})().catch(error => {
						record("fixture_error", { error: probeErrorMessage(error) });
						fs.writeFileSync(
							path.join(config.work, "acp-startup-held.json"),
							JSON.stringify({ error: probeErrorMessage(error) }),
						);
					});
				});
			}
			record("session_start_returned", { holdsAwaitedInHandler: false });
		} catch (error) {
			readyError = probeErrorMessage(error);
			record("fixture_error", { error: readyError });
			throw error;
		} finally {
			fs.writeFileSync(
				path.join(config.work, measured ? "acp-measured-ready.json" : "acp-warmup-ready.json"),
				JSON.stringify({
					ordinal,
					measured,
					sessionId: captured?.sessionId,
					strictManagerIdentity: captured?.sessionManager === ctx.sessionManager,
					error: readyError,
				}),
			);
		}
	});
}
