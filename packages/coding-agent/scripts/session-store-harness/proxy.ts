/**
 * A counting TCP proxy between a PostgreSQL client and its server. It reads
 * the protocol on both sides and counts, per client connection and in total:
 *
 * - the server's ReadyForQuery messages: one per round trip;
 * - the client's protocol messages, by type (`Q` simple query, `P` parse,
 *   `B` bind, `E` execute, `S` sync, …);
 * - each statement the client ran (one record per execute, one per simple
 *   query), with its bound values and the rows the server returned for it;
 * - the statements the server completed (CommandComplete), which counts each
 *   statement of a multi-statement simple query apart, as `pg_stat_statements`
 *   counts calls;
 * - the backend process id the server reported (BackendKeyData), which the
 *   statement log uses to attribute log lines.
 *
 * With `rowDecoder`, it also hands one column of each row a statement
 * returns to a callback, by the column's name in the RowDescription.
 *
 * `markTurn()` starts the second phase of a measurement: each statement
 * carries the phase it was sent in (0 before the mark, 1 after), taken when
 * the client sent its Query or Execute message.
 *
 * Use it in process (`startCountingProxy`, then `counts()` / `reset()` around
 * the call to count), or standalone through the harness CLI's `proxy` command.
 */
import * as net from "node:net";

/** The protocol code of a StartupMessage (version 3.0), an SSLRequest and a GSSENCRequest. */
const PROTOCOL_V3 = 196608;
const SSL_REQUEST = 80877103;
const GSSENC_REQUEST = 80877104;
/** Longest bound value a statement record keeps; longer values are cut, their length kept. */
const MAX_PARAM_CHARS = 512;

export interface StatementRecord {
	sql: string;
	params: (string | null)[];
	rows: number;
	/** CommandComplete messages for it: 1 for an execute, one per completed statement of a simple query. */
	completed: number;
	/** 0 when the client sent it before `markTurn()`, 1 after. */
	phase: 0 | 1;
	/** The parameter type OIDs its Parse message gave (0: left to the server); empty for a simple query. */
	paramTypes: number[];
	tag?: string;
	error?: string;
}

export interface ConnectionCounts {
	id: number;
	/** The backend process id the server reported, once it did. */
	backendPid?: number;
	database?: string;
	/** Whether the connection was open before the last `reset()`: a warm, pooled connection. */
	openedBeforeReset: boolean;
	closed: boolean;
	readyForQuery: number;
	clientMessages: Record<string, number>;
	clientMessageTotal: number;
	rows: number;
	bytesFromClient: number;
	bytesFromServer: number;
	/** Simple queries (`Q`) and extended-protocol executes (`E`) the server answered. */
	simpleQueries: number;
	executes: number;
	/** CommandComplete messages: every statement the server completed, a simple query's one by one. */
	completedStatements: number;
	/** Statements run on this connection since the last `reset()`: one per execute, one per simple query. */
	statementsSeen: number;
	/** The first of them, as many as `keepStatements` allows. */
	statements: StatementRecord[];
}

export interface ProxyCounts {
	connections: ConnectionCounts[];
	total: {
		connections: number;
		/** Connections opened since the last `reset()`. */
		newConnections: number;
		readyForQuery: number;
		clientMessages: Record<string, number>;
		clientMessageTotal: number;
		rows: number;
		statements: number;
		simpleQueries: number;
		executes: number;
		completedStatements: number;
		bytesFromClient: number;
		bytesFromServer: number;
	};
}

export interface CountingProxy {
	readonly host: string;
	readonly port: number;
	counts(): ProxyCounts;
	reset(): void;
	/** From now on, statements the client sends are in phase 1. */
	markTurn(): void;
	close(): Promise<void>;
}

/** Which column of a statement's rows to decode, and what to do with each value. */
export interface RowDecoding {
	column: string;
	onValue: (value: string | null) => void;
	/** Called for each row of a statement whose rows have no such column (or whose columns were never described). */
	onRowWithoutColumn?: () => void;
}

export interface CountingProxyOptions {
	upstreamHost: string;
	upstreamPort: number;
	listenHost?: string;
	listenPort?: number;
	/** Called with every statement once the server answered it, with the rows it returned. */
	onStatement?: (statement: StatementRecord) => void;
	/** How many statements each connection keeps in its counts (default: all); the rest are only counted. */
	keepStatements?: number;
	/**
	 * Called once per statement run, with its bound values and the phase it was
	 * sent in: the column of its rows to decode, or undefined for none.
	 */
	rowDecoder?: (sql: string, params: readonly (string | null)[], phase: 0 | 1) => RowDecoding | undefined;
}

/**
 * Splits one direction of the stream into protocol messages. Typed messages
 * are a type byte and a 32-bit length; the client's first messages
 * (StartupMessage, SSLRequest, …) have no type byte; the server answers an
 * SSLRequest or GSSENCRequest with one byte.
 */
class MessageSplitter {
	#pending: Buffer | undefined;
	typed: boolean;
	/** Bytes of single-byte answers to read before the next message (the server's reply to an SSLRequest). */
	singleBytes = 0;
	/** Set once the stream is encrypted: nothing more can be read. */
	opaque = false;

	constructor(
		typed: boolean,
		readonly onMessage: (type: string, body: Buffer) => void,
		readonly onSingleByte: (byte: number) => void = () => {},
	) {
		this.typed = typed;
	}

	push(chunk: Buffer): void {
		if (this.opaque) return;
		const buffer = this.#pending ? Buffer.concat([this.#pending, chunk]) : chunk;
		let offset = 0;
		while (!this.opaque) {
			if (this.singleBytes > 0) {
				if (offset >= buffer.length) break;
				this.singleBytes--;
				this.onSingleByte(buffer[offset]);
				offset++;
				continue;
			}
			const header = this.typed ? 5 : 4;
			if (buffer.length - offset < header) break;
			const length = buffer.readInt32BE(offset + (this.typed ? 1 : 0));
			const total = (this.typed ? 1 : 0) + length;
			if (buffer.length - offset < total) break;
			const type = this.typed ? String.fromCharCode(buffer[offset]) : "";
			this.onMessage(type, buffer.subarray(offset + header, offset + total));
			offset += total;
		}
		this.#pending = offset < buffer.length && !this.opaque ? Buffer.from(buffer.subarray(offset)) : undefined;
	}
}

/** The NUL-terminated string at `offset` of `body`, and the offset after its NUL. */
function cString(body: Buffer, offset: number): [string, number] {
	const end = body.indexOf(0, offset);
	const stop = end === -1 ? body.length : end;
	return [body.toString("utf8", offset, stop), stop + 1];
}

function cut(value: string): string {
	return value.length > MAX_PARAM_CHARS ? `${value.slice(0, MAX_PARAM_CHARS)}…(${value.length} chars)` : value;
}

/** The bound values of a Bind message, text ones as text and binary ones by their length. */
function bindParams(body: Buffer, offset: number): (string | null)[] {
	const formatCount = body.readInt16BE(offset);
	offset += 2;
	const formats: number[] = [];
	for (let i = 0; i < formatCount; i++, offset += 2) formats.push(body.readInt16BE(offset));
	const count = body.readInt16BE(offset);
	offset += 2;
	const params: (string | null)[] = [];
	for (let i = 0; i < count; i++) {
		const length = body.readInt32BE(offset);
		offset += 4;
		if (length < 0) {
			params.push(null);
			continue;
		}
		const format = formats.length === 1 ? formats[0] : (formats[i] ?? 0);
		params.push(format === 0 ? cut(body.toString("utf8", offset, offset + length)) : `<binary ${length} bytes>`);
		offset += length;
	}
	return params;
}

/** The column names of a RowDescription message. */
function rowDescription(body: Buffer): string[] {
	const count = body.readInt16BE(0);
	const names: string[] = [];
	let offset = 2;
	for (let i = 0; i < count; i++) {
		const [name, next] = cString(body, offset);
		names.push(name);
		// Table OID, column number, type OID, type size, type modifier, format code.
		offset = next + 18;
	}
	return names;
}

/** Column `index` of a DataRow message, as UTF-8 text (a text column's binary form is the same bytes). */
function dataRowColumn(body: Buffer, index: number): string | null {
	const count = body.readInt16BE(0);
	if (index >= count) return null;
	let offset = 2;
	for (let i = 0; i < index; i++) {
		const length = body.readInt32BE(offset);
		offset += 4 + Math.max(0, length);
	}
	const length = body.readInt32BE(offset);
	return length < 0 ? null : body.toString("utf8", offset + 4, offset + 4 + length);
}

interface PendingExecution {
	sql: string;
	params: (string | null)[];
	rows: number;
	completed: number;
	phase: 0 | 1;
	paramTypes: number[];
	/** A simple query: one record for all its statements, written at ReadyForQuery. */
	simple: boolean;
	/** The prepared statement it executes (extended protocol). */
	statement?: string;
	decoding?: RowDecoding;
	/** The decoded column's index in its rows, once a RowDescription gave it. */
	decodeIndex?: number;
	tag?: string;
	error?: string;
}

class ConnectionState {
	readonly counts: ConnectionCounts;
	readonly #statements = new Map<string, string>();
	readonly #paramTypes = new Map<string, number[]>();
	readonly #columns = new Map<string, string[]>();
	readonly #portals = new Map<string, { statement: string; sql: string; params: (string | null)[] }>();
	readonly #pending: PendingExecution[] = [];
	/** Describe messages the server has not answered yet: a statement (`S`) or a portal (`P`), by name. */
	readonly #describes: Array<{ kind: string; name: string }> = [];

	constructor(
		id: number,
		readonly options: Pick<CountingProxyOptions, "onStatement" | "keepStatements" | "rowDecoder">,
		readonly phase: () => 0 | 1,
	) {
		this.counts = {
			id,
			openedBeforeReset: false,
			closed: false,
			readyForQuery: 0,
			clientMessages: {},
			clientMessageTotal: 0,
			rows: 0,
			bytesFromClient: 0,
			bytesFromServer: 0,
			simpleQueries: 0,
			executes: 0,
			completedStatements: 0,
			statementsSeen: 0,
			statements: [],
		};
	}

	reset(): void {
		const counts = this.counts;
		counts.openedBeforeReset = true;
		counts.readyForQuery = 0;
		counts.clientMessages = {};
		counts.clientMessageTotal = 0;
		counts.rows = 0;
		counts.bytesFromClient = 0;
		counts.bytesFromServer = 0;
		counts.simpleQueries = 0;
		counts.executes = 0;
		counts.completedStatements = 0;
		counts.statementsSeen = 0;
		counts.statements = [];
	}

	#count(type: string): void {
		this.counts.clientMessages[type] = (this.counts.clientMessages[type] ?? 0) + 1;
		this.counts.clientMessageTotal++;
	}

	/** A message the client sent before its StartupMessage, or the StartupMessage itself. */
	clientStartup(body: Buffer, splitter: MessageSplitter, server: MessageSplitter): void {
		const code = body.readInt32BE(0);
		if (code === SSL_REQUEST || code === GSSENC_REQUEST) {
			this.#count(code === SSL_REQUEST ? "SSLRequest" : "GSSENCRequest");
			server.singleBytes++;
			return;
		}
		this.#count(code === PROTOCOL_V3 ? "StartupMessage" : `startup:${code}`);
		if (code !== PROTOCOL_V3) return;
		splitter.typed = true;
		let offset = 4;
		while (offset < body.length && body[offset] !== 0) {
			const [key, next] = cString(body, offset);
			const [value, after] = cString(body, next);
			if (key === "database") this.counts.database = value;
			offset = after;
		}
	}

	#pendingFor(sql: string, params: (string | null)[], simple: boolean, statement?: string): PendingExecution {
		const phase = this.phase();
		const paramTypes = statement === undefined ? [] : (this.#paramTypes.get(statement) ?? []);
		const entry: PendingExecution = { sql, params, rows: 0, completed: 0, phase, paramTypes, simple, statement };
		entry.decoding = this.options.rowDecoder?.(sql, params, phase);
		if (entry.decoding && statement !== undefined) {
			const index = this.#columns.get(statement)?.indexOf(entry.decoding.column);
			if (index !== undefined && index >= 0) entry.decodeIndex = index;
		}
		return entry;
	}

	client(type: string, body: Buffer): void {
		this.#count(type);
		switch (type) {
			case "Q": {
				const [sql] = cString(body, 0);
				this.#pending.push(this.#pendingFor(sql, [], true));
				break;
			}
			case "P": {
				const [name, next] = cString(body, 0);
				const [sql, after] = cString(body, next);
				this.#statements.set(name, sql);
				const types: number[] = [];
				const count = after + 2 <= body.length ? body.readInt16BE(after) : 0;
				for (let i = 0; i < count; i++) types.push(body.readUInt32BE(after + 2 + i * 4));
				this.#paramTypes.set(name, types);
				this.#columns.delete(name);
				break;
			}
			case "B": {
				const [portal, next] = cString(body, 0);
				const [statement, after] = cString(body, next);
				this.#portals.set(portal, {
					statement,
					sql: this.#statements.get(statement) ?? `<statement ${statement}>`,
					params: bindParams(body, after),
				});
				break;
			}
			case "D": {
				const kind = String.fromCharCode(body[0]);
				const [name] = cString(body, 1);
				this.#describes.push({ kind, name: kind === "P" ? (this.#portals.get(name)?.statement ?? name) : name });
				break;
			}
			case "E": {
				const [portal] = cString(body, 0);
				const bound = this.#portals.get(portal) ?? { statement: "", sql: `<portal ${portal}>`, params: [] };
				this.#pending.push(this.#pendingFor(bound.sql, bound.params, false, bound.statement));
				break;
			}
			case "C": {
				// Close of a prepared statement ('S') or a portal ('P').
				const [name] = cString(body, 1);
				if (String.fromCharCode(body[0]) === "S") {
					this.#statements.delete(name);
					this.#paramTypes.delete(name);
					this.#columns.delete(name);
				} else this.#portals.delete(name);
				break;
			}
		}
	}

	#record(head: PendingExecution): void {
		const record: StatementRecord = {
			sql: head.sql,
			params: head.params,
			rows: head.rows,
			completed: head.completed,
			phase: head.phase,
			paramTypes: head.paramTypes,
			tag: head.tag,
			error: head.error,
		};
		this.counts.statementsSeen++;
		if (head.simple) this.counts.simpleQueries++;
		else this.counts.executes++;
		if (this.counts.statements.length < (this.options.keepStatements ?? Number.POSITIVE_INFINITY)) {
			this.counts.statements.push(record);
		}
		this.options.onStatement?.(record);
	}

	/** The server finished the statement at the head of the queue (or one statement of a simple query). */
	#finish(tag: string | undefined, error: string | undefined): void {
		const head = this.#pending[0];
		if (!head) return;
		head.tag = tag ?? head.tag;
		head.error ??= error;
		if (head.simple) return;
		this.#record(head);
		this.#pending.shift();
	}

	/** A RowDescription: for the oldest unanswered Describe, else for the running simple query. */
	#describe(columns: string[]): void {
		const describe = this.#describes.shift();
		if (!describe) {
			const head = this.#pending[0];
			if (head?.decoding) {
				const index = columns.indexOf(head.decoding.column);
				head.decodeIndex = index >= 0 ? index : undefined;
			}
			return;
		}
		this.#columns.set(describe.name, columns);
		for (const entry of this.#pending) {
			if (entry.statement !== describe.name || !entry.decoding || entry.decodeIndex !== undefined) continue;
			const index = columns.indexOf(entry.decoding.column);
			if (index >= 0) entry.decodeIndex = index;
		}
	}

	server(type: string, body: Buffer): void {
		switch (type) {
			case "Z": {
				this.counts.readyForQuery++;
				const head = this.#pending[0];
				if (head?.simple) this.#record(head);
				// Executes and describes after an error, up to the Sync, never ran.
				this.#pending.length = 0;
				this.#describes.length = 0;
				break;
			}
			case "K":
				this.counts.backendPid = body.readInt32BE(0);
				break;
			case "T":
				this.#describe(rowDescription(body));
				break;
			case "n":
				this.#describes.shift();
				break;
			case "D": {
				this.counts.rows++;
				const head = this.#pending[0];
				if (!head) break;
				head.rows++;
				if (head.decoding) {
					if (head.decodeIndex !== undefined) head.decoding.onValue(dataRowColumn(body, head.decodeIndex));
					else head.decoding.onRowWithoutColumn?.();
				}
				break;
			}
			case "C":
				this.counts.completedStatements++;
				if (this.#pending[0]) this.#pending[0].completed++;
				this.#finish(cString(body, 0)[0], undefined);
				break;
			case "I":
			case "s":
				this.#finish(type === "I" ? "EMPTY" : "SUSPENDED", undefined);
				break;
			case "E": {
				// ErrorResponse: fields of a type byte and a string; 'M' is the message.
				let offset = 0;
				let message = "error";
				while (offset < body.length && body[offset] !== 0) {
					const field = String.fromCharCode(body[offset]);
					const [value, next] = cString(body, offset + 1);
					if (field === "M") message = value;
					offset = next;
				}
				this.#finish(undefined, message);
				break;
			}
		}
	}
}

/** Start a proxy on `listenHost` that forwards each connection to the PostgreSQL server at `upstream`. */
export async function startCountingProxy(options: CountingProxyOptions): Promise<CountingProxy> {
	const listenHost = options.listenHost ?? "127.0.0.1";
	const connections: ConnectionState[] = [];
	const sockets = new Set<net.Socket>();
	let nextId = 1;
	let phase: 0 | 1 = 0;
	const server = net.createServer(client => {
		const state = new ConnectionState(nextId++, options, () => phase);
		connections.push(state);
		const upstream = net.connect(options.upstreamPort, options.upstreamHost);
		sockets.add(client);
		sockets.add(upstream);
		const fromServer = new MessageSplitter(
			true,
			(type, body) => state.server(type, body),
			byte => {
				// 'S' (or 'G'): the rest of the stream is encrypted and cannot be counted.
				if (byte !== "N".charCodeAt(0)) {
					fromServer.opaque = true;
					fromClient.opaque = true;
				}
			},
		);
		const fromClient: MessageSplitter = new MessageSplitter(false, (type, body) => {
			if (type === "") state.clientStartup(body, fromClient, fromServer);
			else state.client(type, body);
		});
		// No encoding is set on either socket, so each chunk is a Buffer.
		client.on("data", data => {
			const chunk = typeof data === "string" ? Buffer.from(data) : data;
			state.counts.bytesFromClient += chunk.length;
			fromClient.push(chunk);
			upstream.write(chunk);
		});
		upstream.on("data", data => {
			const chunk = typeof data === "string" ? Buffer.from(data) : data;
			state.counts.bytesFromServer += chunk.length;
			fromServer.push(chunk);
			client.write(chunk);
		});
		const end = () => {
			state.counts.closed = true;
			client.destroy();
			upstream.destroy();
			sockets.delete(client);
			sockets.delete(upstream);
		};
		client.on("close", end);
		upstream.on("close", end);
		client.on("error", end);
		upstream.on("error", end);
	});
	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	server.listen(options.listenPort ?? 0, listenHost, () => listening.resolve());
	await listening.promise;
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	let resetAt = 0;
	return {
		host: listenHost,
		port,
		counts(): ProxyCounts {
			const list = connections.map(state => structuredClone(state.counts));
			const clientMessages: Record<string, number> = {};
			for (const connection of list) {
				for (const [type, count] of Object.entries(connection.clientMessages)) {
					clientMessages[type] = (clientMessages[type] ?? 0) + count;
				}
			}
			const sum = (pick: (connection: ConnectionCounts) => number) =>
				list.reduce((total, connection) => total + pick(connection), 0);
			return {
				connections: list,
				total: {
					connections: list.length,
					newConnections: list.filter(connection => connection.id > resetAt).length,
					readyForQuery: sum(connection => connection.readyForQuery),
					clientMessages,
					clientMessageTotal: sum(connection => connection.clientMessageTotal),
					rows: sum(connection => connection.rows),
					statements: sum(connection => connection.statementsSeen),
					simpleQueries: sum(connection => connection.simpleQueries),
					executes: sum(connection => connection.executes),
					completedStatements: sum(connection => connection.completedStatements),
					bytesFromClient: sum(connection => connection.bytesFromClient),
					bytesFromServer: sum(connection => connection.bytesFromServer),
				},
			};
		},
		reset(): void {
			resetAt = nextId - 1;
			for (const state of connections) state.reset();
			// Closed connections no longer count toward anything after a reset.
			for (let i = connections.length - 1; i >= 0; i--) if (connections[i].counts.closed) connections.splice(i, 1);
		},
		markTurn(): void {
			phase = 1;
		},
		close(): Promise<void> {
			for (const socket of sockets) socket.destroy();
			const closed = Promise.withResolvers<void>();
			server.close(() => closed.resolve());
			return closed.promise;
		},
	};
}
