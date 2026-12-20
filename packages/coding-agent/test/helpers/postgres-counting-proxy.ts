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
 * Use it in process (`startCountingProxy`, then `counts()` / `reset()` around
 * the call to count). A copy of the session store harness's proxy
 * (`scripts/session-store-harness/proxy.ts`), for tests, which import nothing
 * from `scripts/`.
 */
import * as net from "node:net";

/** The protocol code of a StartupMessage (version 3.0), an SSLRequest and a GSSENCRequest. */
const PROTOCOL_V3 = 196608;
const SSL_REQUEST = 80877103;
const GSSENC_REQUEST = 80877104;
/** Longest bound value a statement record keeps; longer values are cut, their length kept. */
const MAX_PARAM_CHARS = 512;

export interface ExecutionIdentity {
	connection: number;
	execution: number;
	reservation: number;
	ordinal: number;
	backendPid: number;
}

export interface ColumnDescription {
	name: string;
	typeOid: number;
	format: number;
}

export interface DataRowField extends ColumnDescription {
	value: string | bigint | number | boolean | Buffer | null;
	wireBytes: number;
}

export interface DataRowRecord extends ExecutionIdentity {
	sql: string;
	params: readonly (string | null)[];
	row: number;
	fields: DataRowField[];
}

export interface ProtocolFailure {
	connection: number;
	code: string;
}

export interface StatementRecord extends ExecutionIdentity {
	sql: string;
	/**
	 * Each bound value in text form: a text value (cut past 512 characters), a binary value of a declared fixed-width
	 * scalar type decoded, and any other binary value as `<binary N bytes>`.
	 */
	params: (string | null)[];
	rows: number;
	/** CommandComplete messages for it: 1 for an execute, one per completed statement of a simple query. */
	completed: number;
	tag?: string;
	error?: string;
	/**
	 * Extended protocol only: the parameter type OIDs its Parse declared (0: the server infers the type), its Bind's
	 * format code for each parameter, and each bound value's length in bytes (-1 for NULL). A text value whose
	 * `params` entry is shorter in bytes than its length was cut.
	 */
	paramTypes?: number[];
	paramFormats?: number[];
	paramBytes?: number[];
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
	/** Called once per statement run, with its bound values: the column of its rows to decode, or undefined for none. */
	rowDecoder?: (sql: string, params: readonly (string | null)[]) => RowDecoding | undefined;
	onExecution?: (execution: StatementRecord) => void;
	onDataRow?: (row: DataRowRecord) => void;
	onProtocolError?: (failure: ProtocolFailure) => void;
	strict?: boolean;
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
			if (length < 4 || total > 128 * 1024 * 1024) throw new Error("invalid-message-length");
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

/**
 * A binary value of a fixed-width scalar type its Parse declared (bool, int2, int4, int8, oid, float4, float8), in
 * PostgreSQL's text form; undefined for any other type, an undeclared one (OID 0) or a length the type does not have.
 */
function binaryScalar(bytes: Buffer, type: number | undefined): string | undefined {
	switch (type) {
		case 16:
			return bytes.length === 1 ? (bytes[0] ? "t" : "f") : undefined;
		case 21:
			return bytes.length === 2 ? String(bytes.readInt16BE(0)) : undefined;
		case 23:
			return bytes.length === 4 ? String(bytes.readInt32BE(0)) : undefined;
		case 20:
			return bytes.length === 8 ? String(bytes.readBigInt64BE(0)) : undefined;
		case 26:
			return bytes.length === 4 ? String(bytes.readUInt32BE(0)) : undefined;
		case 700:
			return bytes.length === 4 ? String(bytes.readFloatBE(0)) : undefined;
		case 701:
			return bytes.length === 8 ? String(bytes.readDoubleBE(0)) : undefined;
	}
	return undefined;
}

/**
 * The bound values of a Bind message: text ones as text, binary ones of a declared fixed-width scalar type in their
 * text form, and any other binary one by its length.
 */
function bindParams(body: Buffer, offset: number, types: readonly number[] = []): (string | null)[] {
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
		params.push(
			format === 0
				? cut(body.toString("utf8", offset, offset + length))
				: (binaryScalar(body.subarray(offset, offset + length), types[i]) ?? `<binary ${length} bytes>`),
		);
		offset += length;
	}
	return params;
}

/** The format code and the byte length (-1 for NULL) of each bound value of a Bind message. */
function bindParamShapes(body: Buffer, offset: number): { formats: number[]; bytes: number[] } {
	const formatCount = body.readInt16BE(offset);
	offset += 2;
	const declared: number[] = [];
	for (let i = 0; i < formatCount; i++, offset += 2) declared.push(body.readInt16BE(offset));
	const count = body.readInt16BE(offset);
	offset += 2;
	const formats: number[] = [];
	const bytes: number[] = [];
	for (let i = 0; i < count; i++) {
		const length = body.readInt32BE(offset);
		offset += 4 + Math.max(0, length);
		formats.push(declared.length === 1 ? declared[0]! : (declared[i] ?? 0));
		bytes.push(length);
	}
	return { formats, bytes };
}

/** The parameter type OIDs a Parse message declares, after its statement name and query. */
function parseParamTypes(body: Buffer, offset: number): number[] {
	const count = body.readInt16BE(offset);
	const types: number[] = [];
	for (let i = 0; i < count; i++) types.push(body.readInt32BE(offset + 2 + i * 4));
	return types;
}

/** The result-column format codes a Bind asks for, after its parameter formats and values. */
function bindResultFormats(body: Buffer, offset: number): number[] {
	offset += 2 + body.readInt16BE(offset) * 2;
	const count = body.readInt16BE(offset);
	offset += 2;
	for (let i = 0; i < count; i++) offset += 4 + Math.max(0, body.readInt32BE(offset));
	const resultCount = body.readInt16BE(offset);
	offset += 2;
	const formats: number[] = [];
	for (let i = 0; i < resultCount; i++, offset += 2) formats.push(body.readInt16BE(offset));
	return formats;
}

/** `columns` with the formats a Bind asked for: none means all text, one applies to every column. */
function withResultFormats(columns: ColumnDescription[], formats: readonly number[]): ColumnDescription[] {
	if (formats.length > 1 && formats.length !== columns.length) throw new Error("result-format-count-mismatch");
	return columns.map((column, index) => ({
		...column,
		format: formats.length === 0 ? 0 : formats.length === 1 ? formats[0]! : formats[index]!,
	}));
}

/** The column names of a RowDescription message. */
function rowDescription(body: Buffer): ColumnDescription[] {
	const count = body.readInt16BE(0);
	const columns: ColumnDescription[] = [];
	let offset = 2;
	for (let i = 0; i < count; i++) {
		const [name, next] = cString(body, offset);
		if (next + 18 > body.length) throw new Error("incomplete-row-description");
		columns.push({ name, typeOid: body.readInt32BE(next + 6), format: body.readInt16BE(next + 16) });
		offset = next + 18;
	}
	if (offset !== body.length) throw new Error("unparsed-row-description");
	return columns;
}

function decodeField(bytes: Buffer, column: ColumnDescription): DataRowField["value"] {
	if (column.format === 0) {
		const text = bytes.toString("utf8");
		if (column.typeOid === 17) {
			if (!/^\\x(?:[0-9a-fA-F]{2})*$/.test(text)) throw new Error("unsupported-bytea-text");
			return Buffer.from(text.slice(2), "hex");
		}
		return text;
	}
	if (column.format !== 1) throw new Error("unsupported-column-format");
	switch (column.typeOid) {
		case 17:
			return Buffer.from(bytes);
		case 20:
			if (bytes.length === 8) return bytes.readBigInt64BE();
			break;
		case 21:
			if (bytes.length === 2) return bytes.readInt16BE();
			break;
		case 23:
			if (bytes.length === 4) return bytes.readInt32BE();
			break;
		case 26:
			if (bytes.length === 4) return bytes.readUInt32BE();
			break;
		case 16:
			if (bytes.length === 1) return bytes[0] !== 0;
			break;
		case 700:
			if (bytes.length === 4) return bytes.readFloatBE();
			break;
		case 701:
			if (bytes.length === 8) return bytes.readDoubleBE();
			break;
		case 25:
		case 1042:
		case 1043:
		case 19:
		case 114:
			return bytes.toString("utf8");
		case 3802:
			if (bytes[0] === 1) return bytes.subarray(1).toString("utf8");
			break;
		case 2950:
			if (bytes.length === 16) {
				const hex = bytes.toString("hex");
				return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
			}
			break;
	}
	throw new Error("unsupported-binary-column");
}

function dataRow(body: Buffer, columns: readonly ColumnDescription[]): DataRowField[] {
	if (body.readInt16BE(0) !== columns.length) throw new Error("undescribed-data-row");
	let offset = 2;
	const fields = columns.map(column => {
		const length = body.readInt32BE(offset);
		offset += 4;
		if (length < -1 || offset + Math.max(0, length) > body.length) throw new Error("incomplete-data-row");
		const value = length === -1 ? null : decodeField(body.subarray(offset, offset + length), column);
		offset += Math.max(0, length);
		return { ...column, value, wireBytes: Math.max(0, length) };
	});
	if (offset !== body.length) throw new Error("unparsed-data-row");
	return fields;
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

interface PendingExecution extends ExecutionIdentity {
	sql: string;
	params: (string | null)[];
	rows: number;
	completed: number;
	/** A simple query: one record for all its statements, written at ReadyForQuery. */
	simple: boolean;
	/** The prepared statement it executes (extended protocol). */
	statement?: string;
	decoding?: RowDecoding;
	/** The decoded column's index in its rows, once a RowDescription gave it. */
	decodeIndex?: number;
	tag?: string;
	error?: string;
	columns?: ColumnDescription[];
	/**
	 * The result formats its Bind asked for (extended protocol). A statement Describe reports every
	 * column as text whatever the Bind asks, so these, not the RowDescription's, say how a DataRow is encoded.
	 */
	resultFormats?: number[];
	paramTypes?: number[];
	paramFormats?: number[];
	paramBytes?: number[];
}

class ConnectionState {
	readonly counts: ConnectionCounts;
	readonly #statements = new Map<string, string>();
	readonly #paramTypes = new Map<string, number[]>();
	readonly #columns = new Map<string, ColumnDescription[]>();
	readonly #portals = new Map<
		string,
		{
			statement: string;
			sql: string;
			params: (string | null)[];
			resultFormats: number[];
			paramTypes: number[];
			paramFormats: number[];
			paramBytes: number[];
		}
	>();
	readonly #pending: PendingExecution[] = [];
	/** Describe messages the server has not answered yet: a statement (`S`) or a portal (`P`), by name. */
	readonly #describes: Array<{ kind: string; name: string }> = [];
	#execution = 0;
	#reservation = 0;
	#ordinal = 0;

	constructor(
		id: number,
		readonly options: CountingProxyOptions,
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
		const reservation = /\/\*\s*replay-reservation:(\d+)\s*\*\//.exec(sql);
		if (reservation) {
			this.#reservation = Number(reservation[1]);
			this.#ordinal = 0;
		} else if (/^\s*BEGIN\b/i.test(sql)) {
			this.#reservation = 0;
			this.#ordinal = 0;
		}
		const entry: PendingExecution = {
			sql,
			params,
			rows: 0,
			completed: 0,
			simple,
			statement,
			connection: this.counts.id,
			execution: ++this.#execution,
			reservation: this.#reservation,
			ordinal: ++this.#ordinal,
			backendPid: this.counts.backendPid ?? 0,
			columns: statement === undefined ? undefined : this.#columns.get(statement),
		};
		this.options.onExecution?.({ ...entry });
		entry.decoding = this.options.rowDecoder?.(sql, params);
		if (entry.decoding && statement !== undefined) {
			const index = this.#columns.get(statement)?.findIndex(column => column.name === entry.decoding?.column);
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
				this.#paramTypes.set(name, parseParamTypes(body, after));
				this.#columns.delete(name);
				break;
			}
			case "B": {
				const [portal, next] = cString(body, 0);
				const [statement, after] = cString(body, next);
				const shapes = bindParamShapes(body, after);
				const paramTypes = this.#paramTypes.get(statement) ?? [];
				this.#portals.set(portal, {
					statement,
					sql: this.#statements.get(statement) ?? `<statement ${statement}>`,
					params: bindParams(body, after, paramTypes),
					resultFormats: bindResultFormats(body, after),
					paramTypes,
					paramFormats: shapes.formats,
					paramBytes: shapes.bytes,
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
				const bound = this.#portals.get(portal) ?? {
					statement: "",
					sql: `<portal ${portal}>`,
					params: [],
					resultFormats: [],
					paramTypes: [],
					paramFormats: [],
					paramBytes: [],
				};
				const entry = this.#pendingFor(bound.sql, bound.params, false, bound.statement);
				entry.resultFormats = bound.resultFormats;
				entry.paramTypes = bound.paramTypes;
				entry.paramFormats = bound.paramFormats;
				entry.paramBytes = bound.paramBytes;
				this.#pending.push(entry);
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
			connection: head.connection,
			execution: head.execution,
			reservation: head.reservation,
			ordinal: head.ordinal,
			backendPid: head.backendPid,
			sql: head.sql,
			params: head.params,
			rows: head.rows,
			completed: head.completed,
			tag: head.tag,
			error: head.error,
			paramTypes: head.paramTypes,
			paramFormats: head.paramFormats,
			paramBytes: head.paramBytes,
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
	#describe(columns: ColumnDescription[]): void {
		const describe = this.#describes.shift();
		if (!describe) {
			const head = this.#pending[0];
			if (head) head.columns = columns;
			if (head?.decoding) {
				const index = columns.findIndex(column => column.name === head.decoding?.column);
				head.decodeIndex = index >= 0 ? index : undefined;
			}
			return;
		}
		this.#columns.set(describe.name, columns);
		for (const entry of this.#pending) {
			if (entry.statement !== describe.name) continue;
			entry.columns = columns;
			if (!entry.decoding || entry.decodeIndex !== undefined) continue;
			const index = columns.findIndex(column => column.name === entry.decoding?.column);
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
				if (!head) {
					if (this.options.strict) throw new Error("unattributed-data-row");
					break;
				}
				head.rows++;
				if (this.options.onDataRow) {
					if (!head.columns) throw new Error("undescribed-data-row");
					this.options.onDataRow({
						connection: head.connection,
						execution: head.execution,
						reservation: head.reservation,
						ordinal: head.ordinal,
						backendPid: head.backendPid,
						sql: head.sql,
						params: head.params,
						row: head.rows,
						fields: dataRow(
							body,
							head.resultFormats ? withResultFormats(head.columns, head.resultFormats) : head.columns,
						),
					});
				}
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
	const server = net.createServer(client => {
		const state = new ConnectionState(nextId++, options);
		connections.push(state);
		const upstream = net.connect(options.upstreamPort, options.upstreamHost);
		sockets.add(client);
		sockets.add(upstream);
		const protocolError = (error: unknown) => {
			options.onProtocolError?.({
				connection: state.counts.id,
				code: error instanceof Error ? error.message : "protocol-error",
			});
			client.destroy();
			upstream.destroy();
		};
		const fromServer = new MessageSplitter(
			true,
			(type, body) => state.server(type, body),
			byte => {
				// 'S' (or 'G'): the rest of the stream is encrypted and cannot be counted.
				if (byte !== "N".charCodeAt(0)) {
					if (options.strict) protocolError(new Error("encrypted-connection"));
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
			try {
				fromClient.push(chunk);
			} catch (error) {
				protocolError(error);
				return;
			}
			upstream.write(chunk);
		});
		upstream.on("data", data => {
			const chunk = typeof data === "string" ? Buffer.from(data) : data;
			state.counts.bytesFromServer += chunk.length;
			try {
				fromServer.push(chunk);
			} catch (error) {
				protocolError(error);
				return;
			}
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
		close(): Promise<void> {
			for (const socket of sockets) socket.destroy();
			const closed = Promise.withResolvers<void>();
			server.close(() => closed.resolve());
			return closed.promise;
		},
	};
}
