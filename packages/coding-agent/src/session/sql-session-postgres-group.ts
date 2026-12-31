/**
 * The PostgreSQL message form of the SQL session store, as pure helpers: the store's own SQLSTATEs, the rendering
 * of a message's statements and `DO` blocks, and the gate of its staging statements.
 *
 * Every PostgreSQL transaction of the store is ONE simple-query message with no `BEGIN` and no `COMMIT`: the opening
 * (`pgOpening`), then the statements. PostgreSQL runs the statements of one simple query as one implicit
 * transaction and commits it before it answers the last statement, so the last answer arriving proves the commit,
 * and no transaction ever waits for the client. Decisions the client made between statements are `DO` blocks in the
 * message that raise the store's own SQLSTATEs ({@link PG_STORE_CODES}). Values go into the text through the literal
 * renderer (`sql-session-postgres-literal.ts`); transcript content never does: it goes in a staging statement, one
 * bound statement in its own implicit transaction whose first parameter is the gate ({@link pgGateObjects}).
 *
 * This module imports only the literal renderer.
 */
import { type PgLiteralType, type PgLiteralValue, pgDoBlock, renderPgTemplate } from "./sql-session-postgres-literal";

/** The store's own SQLSTATEs, class `OM` (outside PostgreSQL's classes), each raised by a statement of the store. */
export const PG_STORE_CODES = {
	/** A fence refused the write; DETAIL: the fence's session id. */
	fenceRefused: "OM001",
	/** A fence waited past its lock bound; DETAIL: the fence's session id. */
	fenceTimeout: "OM002",
	/** A claim lapsed by the database clock before the fence answered; DETAIL: the session id. */
	claimLapsed: "OM003",
	/** Blobs the write names are gone; DETAIL: their hashes, sorted, comma-separated. */
	blobsGone: "OM004",
	/** The session row is not at the size and tag the write expects; DETAIL: `<size>,<tag>` found, or `absent`. */
	conflict: "OM005",
	/** The path the write needs is not there; DETAIL: the path. */
	notFound: "OM006",
	/** The id rule is left to the store (a header the statement cannot read). */
	idRule: "OM007",
	/** A staged set the adoption needs is missing or short. */
	stagedMissing: "OM008",
	/** Reserved for the durable receipts (a request id decided before); not raised by this version. */
	decided: "OM009",
	/** A staging statement's gate refused: a log setting or a table structure could put content in the server log. */
	unsafe: "OM010",
	/** A staging statement's gate refused: the transaction is not READ COMMITTED. */
	isolation: "OM011",
} as const;

export type PgStoreCode = (typeof PG_STORE_CODES)[keyof typeof PG_STORE_CODES];

/** The fields of a PostgreSQL error, as `Bun.SQL` gives them. */
interface PgErrorFields {
	errno?: unknown;
	detail?: unknown;
	severity?: unknown;
	code?: unknown;
}

/** The SQLSTATE of a server error (Bun's `errno`), or `undefined`. */
export function pgErrorSqlstate(error: unknown): string | undefined {
	if (!(error instanceof Error)) return undefined;
	const errno = (error as PgErrorFields).errno;
	return typeof errno === "string" ? errno : undefined;
}

/** The store's own SQLSTATE of `error`, or `undefined` for any other error. */
export function pgStoreCode(error: unknown): PgStoreCode | undefined {
	const sqlstate = pgErrorSqlstate(error);
	return sqlstate !== undefined && /^OM0[0-9]{2}$/.test(sqlstate) ? (sqlstate as PgStoreCode) : undefined;
}

/** The DETAIL of a server error, or `""`. */
export function pgErrorDetail(error: unknown): string {
	if (!(error instanceof Error)) return "";
	const detail = (error as PgErrorFields).detail;
	return typeof detail === "string" ? detail : "";
}

/** A statement that raises `code` with a constant message and a DETAIL expression, for a `DO` block's body. */
export function pgRaise(code: PgStoreCode, message: string, detailSql = "''"): string {
	if (!/^[\w ,.:()-]*$/.test(message)) throw new Error(`pgRaise: a message the store did not write: ${message}`);
	return `RAISE EXCEPTION USING ERRCODE = '${code}', MESSAGE = 'omp session store: ${message}', DETAIL = ${detailSql};`;
}

/**
 * Render `template` with its declared `types` and `values` (see `renderPgTemplate`). Each statement of a message goes
 * through here or through {@link pgBlock}.
 */
export function pgRender(
	template: string,
	types: Readonly<Record<string, PgLiteralType>>,
	values: Readonly<Record<string, PgLiteralValue>>,
): string {
	return renderPgTemplate(template, types, values);
}

/** A `DO` block whose body is `template` rendered with `types` and `values`. */
export function pgBlock(
	template: string,
	types: Readonly<Record<string, PgLiteralType>> = {},
	values: Readonly<Record<string, PgLiteralValue>> = {},
): string {
	return pgDoBlock(renderPgTemplate(template, types, values));
}

/**
 * The type each marker family of the store's PostgreSQL statements is rendered as: a family is a marker's name with
 * its trailing digits made `#` (`p0`, `p1` are `p#`). Built from the census (`sql-session-postgres-markers.test.ts`),
 * which prepares every statement on a server, reads the types the server infers for its parameters, and prepares
 * each statement again rendered with this map, so no entry rests on reading the SQL by hand.
 *
 * `len` and `take` are `int8` though some statements take them as `integer`: there the marker stands inside an
 * explicit cast (`CAST(@take AS integer)`), which takes an `int8` literal; the census's rendered prepare proves it.
 * `content` has no entry: transcript text and blob bytes are never rendered, only staged bound (design 14.5, 14.6).
 */
export const PG_MARKER_TYPES: Readonly<Record<string, PgLiteralType>> = {
	anchor: "int8",
	anchor_id: "text",
	"c#": "text",
	cut: "int8",
	dir: "text",
	dir_end: "text",
	dst: "text",
	end: "int8",
	expected: "int8",
	from: "int8",
	grace: "int8",
	"h#": "text",
	hashes: "text[]",
	high: "text",
	holder: "text",
	host: "text",
	len: "int8",
	low: "text",
	marker: "text",
	mime: "text",
	most: "int8",
	mtime: "int8",
	next: "int8",
	"o#": "int8",
	offset: "int8",
	"p#": "text",
	path: "text",
	pattern: "text",
	pid: "int8",
	prefix: "int4",
	row_from: "int4",
	row_id: "text",
	"s#": "text",
	"sha#": "text",
	shift: "int8",
	sid: "text",
	"sid#": "text",
	source_from: "int4",
	source_take: "int4",
	src: "text",
	start: "int8",
	stem: "text",
	suffix: "int4",
	table: "text",
	take: "int8",
	time_from: "int4",
	time_take: "int4",
	title: "text",
	title_from: "int4",
	title_source: "text",
	title_take: "int4",
	title_updated_at: "text",
	titled_end: "int8",
	titled_offset: "int8",
	titled_row_from: "int4",
	titled_take: "int4",
};

/** The family of marker `name`: its trailing digits made `#` (see {@link PG_MARKER_TYPES}). */
export function pgMarkerFamily(name: string): string {
	return name.replace(/\d+$/, "#");
}

/**
 * Render one of the store's statements (its `template`, with `@name` markers) with `values`, each marker as
 * {@link PG_MARKER_TYPES} declares its family. A marker whose family has no entry (`content`) has no type, so the
 * renderer refuses it (`SqlLiteralError`).
 */
export function pgRenderStatement(
	statement: { readonly template: string },
	values: Readonly<Record<string, PgLiteralValue>>,
): string {
	const types: Record<string, PgLiteralType> = {};
	for (const [, name] of statement.template.matchAll(/@(\w+)/g)) {
		const type = name === undefined ? undefined : PG_MARKER_TYPES[pgMarkerFamily(name)];
		if (name !== undefined && type !== undefined) types[name] = type;
	}
	return renderPgTemplate(statement.template, types, values);
}

// ---------------------------------------------------------------------------------------------------------------
// The staging gate
// ---------------------------------------------------------------------------------------------------------------

/** One column of a content table as the store's DDL makes it. */
export interface PgGateColumn {
	readonly name: string;
	/** As `format_type` spells it: `text`, `bigint`, `bytea`. */
	readonly type: string;
	readonly notNull: boolean;
}

/** One index shape the store's DDL makes (or an owner may make in its place, under any name). */
export interface PgGateIndex {
	/** The column numbers it covers, as `pg_index.indkey` prints them (`"1 2"`). */
	readonly keys: string;
	readonly unique: boolean;
	readonly primary: boolean;
	/** `"C"` for an index on `path COLLATE "C"`; `undefined` for the columns' own collations. */
	readonly collation?: "C";
}

/** A table a staging statement writes, and the structure the gate requires of it. */
export interface PgGateTarget {
	/** The name the gate value carries (`parts`, `blobs`). */
	readonly name: string;
	/** The table as the store's statements name it (schema-qualified). */
	readonly relation: string;
	readonly columns: readonly PgGateColumn[];
	/** The index shapes the table may hold; the primary one must be there. */
	readonly indexes: readonly PgGateIndex[];
}

/** What the gate function needs. */
export interface PgGateSpec {
	/** The schema the store's objects live in, quoted as an identifier. */
	readonly schema: string;
	/** The store's table name (the base of every object name). */
	readonly table: string;
	/** `pgGateSettings` of this server. */
	readonly settings: readonly string[];
	/** Whether the gate checks the server's log settings (off only with `serverLogMayHoldContent`). */
	readonly logCheck: boolean;
	readonly targets: readonly PgGateTarget[];
}

/** The log settings the gate checks, each with its `ALTER ROLE` fix, as PL/pgSQL. */
function gateLogCheck(): string {
	const fix = (text: string) => text.replace(/'/g, "''");
	return [
		"IF pg_catalog.current_setting('log_parameter_max_length') OPERATOR(pg_catalog.<>) '0' AND (",
		"     pg_catalog.current_setting('log_statement') NOT IN ('none', 'ddl')",
		"  OR pg_catalog.current_setting('log_min_duration_statement') OPERATOR(pg_catalog.<>) '-1'",
		"  OR (pg_catalog.current_setting('log_min_duration_sample') OPERATOR(pg_catalog.<>) '-1'",
		"      AND CAST(pg_catalog.current_setting('log_statement_sample_rate') AS pg_catalog.float8) OPERATOR(pg_catalog.>) 0)",
		"  OR CAST(pg_catalog.current_setting('log_transaction_sample_rate') AS pg_catalog.float8) OPERATOR(pg_catalog.>) 0) THEN",
		`  ${pgRaise(
			PG_STORE_CODES.unsafe,
			"statement logging would print bound session content",
			`'${fix(
				"log_statement is mod or all, log_min_duration_statement, log_min_duration_sample or " +
					"log_transaction_sample_rate is on, and log_parameter_max_length is not 0. Fix: ALTER ROLE <login> " +
					"SET log_parameter_max_length = 0, or turn those settings off, or open the store with " +
					"serverLogMayHoldContent: true",
			)}'`,
		)}`,
		"END IF;",
		"IF COALESCE(pg_catalog.current_setting('auto_explain.log_min_duration', true), '-1') OPERATOR(pg_catalog.<>) '-1'",
		"   AND COALESCE(pg_catalog.current_setting('auto_explain.log_parameter_max_length', true), '-1') OPERATOR(pg_catalog.<>) '0' THEN",
		`  ${pgRaise(
			PG_STORE_CODES.unsafe,
			"auto_explain would print bound session content",
			`'${fix(
				"auto_explain.log_min_duration is on and auto_explain.log_parameter_max_length is not 0. Fix: ALTER ROLE " +
					"<login> SET auto_explain.log_parameter_max_length = 0, or open the store with serverLogMayHoldContent: true",
			)}'`,
		)}`,
		"END IF;",
		"IF pg_catalog.current_setting('pgaudit.log_parameter', true) OPERATOR(pg_catalog.=) 'on' THEN",
		`  ${pgRaise(
			PG_STORE_CODES.unsafe,
			"pgaudit would print bound session content",
			`'${fix(
				"pgaudit.log_parameter is on. Fix: ALTER ROLE <login> SET pgaudit.log_parameter = off, or open the store " +
					"with serverLogMayHoldContent: true",
			)}'`,
		)}`,
		"END IF;",
	].join("\n");
}

/**
 * The structure check of `target`, by name, as PL/pgSQL: `LOCK TABLE` resolves the name now and holds the relation to
 * the commit, and the variable `rel` takes that relation's oid at run time (no constant a cached plan could keep).
 */
function gateStructureCheck(target: PgGateTarget): string {
	const rel = "rel";
	const columns = target.columns
		.map(column => `${column.name}:${column.type}:${column.notNull ? "true" : "false"}`)
		.join(",");
	// The collations an index's keys must have: the columns' own, or the `C` collation for an index on `path COLLATE "C"`.
	const ownCollations =
		"(SELECT pg_catalog.string_agg(CAST(a.attcollation AS pg_catalog.text), ' ' ORDER BY k.n) " +
		"FROM pg_catalog.unnest(pg_catalog.string_to_array(CAST(i.indkey AS pg_catalog.text), ' ')) WITH ORDINALITY AS k (att, n) " +
		"JOIN pg_catalog.pg_attribute a ON a.attrelid OPERATOR(pg_catalog.=) i.indrelid " +
		"AND a.attnum OPERATOR(pg_catalog.=) CAST(k.att AS pg_catalog.int2))";
	const cCollation =
		"(SELECT CAST(c.oid AS pg_catalog.text) FROM pg_catalog.pg_collation c WHERE c.collname OPERATOR(pg_catalog.=) 'C' " +
		"AND c.collnamespace OPERATOR(pg_catalog.=) CAST('pg_catalog' AS pg_catalog.regnamespace))";
	const shape = (index: PgGateIndex) =>
		`(CAST(i.indkey AS pg_catalog.text) OPERATOR(pg_catalog.=) '${index.keys}' AND i.indisunique OPERATOR(pg_catalog.=) ${index.unique} ` +
		`AND i.indisprimary OPERATOR(pg_catalog.=) ${index.primary} AND CAST(i.indcollation AS pg_catalog.text) ` +
		`OPERATOR(pg_catalog.=) ${index.collation === "C" ? cCollation : ownCollations})`;
	const primary = target.indexes.find(index => index.primary);
	if (!primary) throw new Error(`pgGateObjects: target ${target.name} has no primary key shape`);
	return [
		`LOCK TABLE ${target.relation} IN ROW EXCLUSIVE MODE;`,
		`rel := CAST(pg_catalog.to_regclass('${target.relation.replace(/'/g, "''")}') AS pg_catalog.oid);`,
		`IF ${rel} IS NULL OR (SELECT c.relkind FROM pg_catalog.pg_class c WHERE c.oid OPERATOR(pg_catalog.=) ${rel}) IS DISTINCT FROM 'r'`,
		`   OR (SELECT c.relispartition FROM pg_catalog.pg_class c WHERE c.oid OPERATOR(pg_catalog.=) ${rel})`,
		"   OR (SELECT pg_catalog.string_agg(pg_catalog.concat(a.attname, ':', pg_catalog.format_type(a.atttypid, a.atttypmod), ':', CAST(a.attnotnull AS pg_catalog.text)), ',' ORDER BY a.attnum)",
		`       FROM pg_catalog.pg_attribute a WHERE a.attrelid OPERATOR(pg_catalog.=) ${rel} AND a.attnum OPERATOR(pg_catalog.>) 0 AND NOT a.attisdropped)`,
		`      IS DISTINCT FROM '${columns}'`,
		`   OR EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conrelid OPERATOR(pg_catalog.=) ${rel} AND k.contype NOT IN ('p', 'n'))`,
		// Every pg_index entry counts, valid and ready or not: each must be one of the store's shapes, btree, with no
		// expression and no predicate, and the primary key must be there.
		"   OR EXISTS (SELECT 1 FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class ic ON ic.oid OPERATOR(pg_catalog.=) i.indexrelid",
		"              JOIN pg_catalog.pg_am am ON am.oid OPERATOR(pg_catalog.=) ic.relam",
		`              WHERE i.indrelid OPERATOR(pg_catalog.=) ${rel} AND NOT (am.amname OPERATOR(pg_catalog.=) 'btree'`,
		"                AND i.indpred IS NULL AND i.indexprs IS NULL",
		`                AND (${target.indexes.map(shape).join(" OR ")})))`,
		`   OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_index i WHERE i.indrelid OPERATOR(pg_catalog.=) ${rel} AND ${shape(primary)})`,
		`   OR EXISTS (SELECT 1 FROM pg_catalog.pg_trigger g WHERE g.tgrelid OPERATOR(pg_catalog.=) ${rel})`,
		`   OR EXISTS (SELECT 1 FROM pg_catalog.pg_rewrite rw WHERE rw.ev_class OPERATOR(pg_catalog.=) ${rel})`,
		`   OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy y WHERE y.polrelid OPERATOR(pg_catalog.=) ${rel})`,
		`   OR (SELECT c.relrowsecurity FROM pg_catalog.pg_class c WHERE c.oid OPERATOR(pg_catalog.=) ${rel}) THEN`,
		`  ${pgRaise(
			PG_STORE_CODES.unsafe,
			"a content table is not the structure the store made",
			`'${target.relation.replace(/'/g, "''")} has a column, constraint, index, trigger, rule or policy the store does not make, whose errors could print session content in the server log'`,
		)}`,
		"END IF;",
	].join("\n");
}

/** A 16-hex-digit hash of `text` (FNV-1a 64), for the gate's object names. */
function hash64(text: string): string {
	let h = 0xcbf29ce484222325n;
	for (const byte of Buffer.from(text, "utf8")) {
		h ^= BigInt(byte);
		h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
	}
	return h.toString(16).padStart(16, "0");
}

/** The gate's objects: the domain a staging statement casts its first parameter to, and their DDL. */
export interface PgGateObjects {
	/** The domain, qualified, as a staging statement names it. */
	readonly domain: string;
	/** The function the domain's CHECK calls, qualified. */
	readonly fn: string;
	/** The hash of the function's body, in both names. */
	readonly hash: string;
	/** The DDL: `CREATE OR REPLACE FUNCTION`, then a `DO` that makes the domain unless it is there. */
	readonly ddl: readonly string[];
}

/**
 * The gate of a store's staging statements (design 14.6): a domain over text whose CHECK runs a PL/pgSQL function
 * when PostgreSQL converts the statement's first parameter, at Bind, before the content parameters, the plan and
 * Execute. The function, in order:
 * 1. requires READ COMMITTED ({@link PG_STORE_CODES.isolation}): at that level each of its statements after the
 *    lock wait reads a new snapshot of the catalog;
 * 2. sets the opening's settings, the cap and `plan_cache_mode` (`pgGateSettings`);
 * 3. checks the server's log settings ({@link PG_STORE_CODES.unsafe}), unless `logCheck` is off;
 * 4. locks the target named by the value's first field in ROW EXCLUSIVE mode, which resolves its name now and holds
 *    it to the commit, then checks its structure against the allowlist ({@link PG_STORE_CODES.unsafe});
 * Its names carry a hash of its body, so two versions of omp on one database never replace each other's gate.
 */
export function pgGateObjects(spec: PgGateSpec): PgGateObjects {
	const targets = spec.targets
		.map(
			(target, index) =>
				`${index === 0 ? "IF" : "ELSIF"} t OPERATOR(pg_catalog.=) '${target.name}' THEN\n${gateStructureCheck(target)}`,
		)
		.join("\n");
	const body = [
		"DECLARE",
		"  t pg_catalog.text := pg_catalog.split_part(v, ':', 1);",
		"  rel pg_catalog.oid;",
		"BEGIN",
		"IF pg_catalog.current_setting('transaction_isolation') OPERATOR(pg_catalog.<>) 'read committed' THEN",
		`  ${pgRaise(
			PG_STORE_CODES.isolation,
			"a staging statement needs READ COMMITTED",
			"'Fix: ALTER ROLE <login> SET default_transaction_isolation = ''read committed'''",
		)}`,
		"END IF;",
		...spec.settings,
		spec.logCheck ? gateLogCheck() : "",
		`${targets}\nELSE\n  ${pgRaise(PG_STORE_CODES.unsafe, "a staging statement names no table the gate knows")}\nEND IF;`,
		"RETURN true;",
		"END",
	]
		.filter(line => line !== "")
		.join("\n");
	const hash = hash64(body);
	const fn = `${spec.schema}.${spec.table}_gate_ok_${hash}`;
	const domain = `${spec.schema}.${spec.table}_gate_${hash}`;
	const tag = `omp_${hash}`;
	return {
		domain,
		fn,
		hash,
		ddl: [
			`CREATE OR REPLACE FUNCTION ${fn}(v pg_catalog.text) RETURNS pg_catalog.bool LANGUAGE plpgsql VOLATILE ` +
				`AS $${tag}$\n#variable_conflict error\n#print_strict_params on\n${body}\n$${tag}$`,
			pgDoBlock(
				`BEGIN\nCREATE DOMAIN ${domain} AS pg_catalog.text CHECK (${fn}(VALUE));\n` +
					"EXCEPTION WHEN duplicate_object THEN NULL;\nEND",
			),
		],
	};
}

/** The gate value of a staging statement into `target`. */
export function pgGateValue(target: string): string {
	if (!/^[a-z]+$/.test(target)) throw new Error("pgGateValue: a target the store did not name");
	return target;
}
