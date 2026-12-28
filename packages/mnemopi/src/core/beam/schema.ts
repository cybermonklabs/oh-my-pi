import type { Database } from "bun:sqlite";
import { createIndexesIfUnlocked, logger, writeIfUnlocked } from "@oh-my-pi/pi-utils";
import { sha256Hex16 } from "../../util/ids";

type PragmaTableInfoRow = {
	name: string;
};

type ContentRow = {
	row_id: string;
	content: unknown;
};

/** Rows one background step of the `working_memory.content_hash` backfill hashes. */
const CONTENT_HASH_BACKFILL_BATCH = 500;

/** The partial index of the text rows of `working_memory` that hold no `content_hash`. */
const UNHASHED_INDEX = "idx_wm_unhashed";

function columnExists(db: Database, table: string, column: string): boolean {
	const rows = db.query(`PRAGMA table_info(${table})`).all() as PragmaTableInfoRow[];
	return rows.some(row => row.name === column);
}

function addColumnIfMissing(db: Database, table: string, column: string, definition: string): boolean {
	if (columnExists(db, table, column)) return false;
	db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
	return true;
}

function tableExists(db: Database, table: string): boolean {
	return db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== null;
}

function indexExists(db: Database, index: string): boolean {
	return db.query("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(index) !== null;
}

function schemaObjectsExist(db: Database, names: readonly string[]): boolean {
	return names.every(name => db.query("SELECT 1 FROM sqlite_master WHERE name = ?").get(name) !== null);
}

function runAll(db: Database, statements: readonly string[]): void {
	for (const statement of statements) {
		db.run(statement);
	}
}

/**
 * The `working_memory.content_hash` of a content value: the first 64 bits of the SHA-256 of a text,
 * or NULL for a value that is not text. Duplicates are looked up by `(session_id, content_hash)`.
 */
export function workingContentHash(content: unknown): string | null {
	return typeof content === "string" ? sha256Hex16(content) : null;
}

/**
 * Whether `working_memory` holds a text row with no `content_hash`, read from {@link UNHASHED_INDEX} alone. A store
 * without that index (an open skipped it while another process held the write lock) has its rows hashed after a
 * later open makes it; until then `findDuplicate` compares the content of NULL-hash rows.
 */
export function hasUnhashedContent(db: Database): boolean {
	return (
		indexExists(db, UNHASHED_INDEX) &&
		db.query("SELECT 1 FROM working_memory WHERE content_hash IS NULL AND typeof(content) = 'text' LIMIT 1").get() !==
			null
	);
}

/**
 * Hash up to {@link CONTENT_HASH_BACKFILL_BATCH} text rows of `working_memory` that hold no `content_hash`, found
 * through {@link UNHASHED_INDEX}, and return how many it hashed. `BeamMemory` runs it inside the write transaction of
 * a background step, so a store made before `content_hash` existed gets its rows hashed after it opens. A hashed row
 * leaves the partial index, so each step reads only rows still to hash. Rowids travel as decimal text: a rowid is a
 * signed 64-bit integer, which a JS number rounds past 2^53.
 */
export function hashUnhashedContent(db: Database): number {
	const rows = db
		.query(
			"SELECT CAST(rowid AS TEXT) AS row_id, content FROM working_memory WHERE content_hash IS NULL AND typeof(content) = 'text' LIMIT ?",
		)
		.all(CONTENT_HASH_BACKFILL_BATCH) as ContentRow[];
	if (rows.length === 0) return 0;
	db.query(`
		UPDATE working_memory SET content_hash = json_extract(item.value, '$[1]')
		FROM json_each(?) AS item
		WHERE working_memory.rowid = CAST(json_extract(item.value, '$[0]') AS INTEGER)
	`).run(JSON.stringify(rows.map(row => [row.row_id, workingContentHash(row.content)])));
	return rows.length;
}

/**
 * The entries of a comma-separated `episodic_memory.summary_of` value, as a `json_each` table
 * whose `value` column is each entry. `json_quote` turns the text into one JSON string, in which
 * every comma is a literal one, so replacing each comma with `","` makes a JSON array of the
 * entries. A NULL value quotes to `null` and yields one NULL entry.
 */
function summaryEntries(summaryOf: string): string {
	return `json_each('[' || replace(json_quote(CAST(${summaryOf} AS TEXT)), ',', '","') || ']')`;
}

/**
 * The trigram index of facts. It is never ranked, so it keeps no per-row sizes (`columnsize=0`). An index stored with
 * another definition can hold postings of rows that `INSERT OR REPLACE`, which runs no delete trigger, removed, so a
 * store holding one gets the index made again.
 */
const FACTS_TRIGRAM_DDL = `CREATE VIRTUAL TABLE fts_facts_trigram USING fts5(
	subject, predicate, object, content='facts', tokenize='trigram case_sensitive 0', columnsize=0
)`;

function storedFactsTrigramDdl(db: Database): string | undefined {
	return db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name = 'fts_facts_trigram'").get()?.sql;
}

/**
 * Substring search over facts: a trigram index finds the rows whose subject, predicate or object contains a string of
 * three or more characters. It folds case, as the `LIKE` it serves does for ASCII. The triggers keep it in step with
 * `facts`; a store made before it, or holding it with another definition ({@link FACTS_TRIGRAM_DDL}), gets the
 * existing facts indexed in the same transaction that makes it. The index is optional, and is made without waiting
 * for the write lock: while another process holds it, or when the step fails (a SQLite built without the trigram
 * tokenizer, a full disk), the store goes on as it was, `factRecall` reads facts with `LIKE`, and the next open tries
 * again.
 *
 * @internal Exported for tests.
 */
export function makeFactsTrigramIndex(db: Database): void {
	if (storedFactsTrigramDdl(db) === FACTS_TRIGRAM_DDL) return;
	try {
		writeIfUnlocked(db, () => {
			const stored = storedFactsTrigramDdl(db);
			if (stored === FACTS_TRIGRAM_DDL) return;
			if (stored !== undefined) db.run("DROP TABLE fts_facts_trigram");
			runAll(db, [
				FACTS_TRIGRAM_DDL,
				`CREATE TRIGGER IF NOT EXISTS facts_trigram_ai AFTER INSERT ON facts BEGIN
					INSERT INTO fts_facts_trigram(rowid, subject, predicate, object)
					VALUES (new.rowid, new.subject, new.predicate, new.object);
				END`,
				`CREATE TRIGGER IF NOT EXISTS facts_trigram_ad AFTER DELETE ON facts BEGIN
					INSERT INTO fts_facts_trigram(fts_facts_trigram, rowid, subject, predicate, object)
					VALUES ('delete', old.rowid, old.subject, old.predicate, old.object);
				END`,
				`CREATE TRIGGER IF NOT EXISTS facts_trigram_au AFTER UPDATE OF subject, predicate, object ON facts BEGIN
					INSERT INTO fts_facts_trigram(fts_facts_trigram, rowid, subject, predicate, object)
					VALUES ('delete', old.rowid, old.subject, old.predicate, old.object);
					INSERT INTO fts_facts_trigram(rowid, subject, predicate, object)
					VALUES (new.rowid, new.subject, new.predicate, new.object);
				END`,
				"INSERT INTO fts_facts_trigram(fts_facts_trigram) VALUES ('rebuild')",
			]);
		});
	} catch (error) {
		logger.warn("mnemopi: fact trigram index unavailable; fact substring recall reads facts with LIKE", {
			error: String(error),
		});
	}
}

export function initBeam(db: Database): void {
	db.run(`
		CREATE TABLE IF NOT EXISTS working_memory (
			id TEXT PRIMARY KEY,
			content TEXT NOT NULL,
			embed_text TEXT DEFAULT NULL,
			source TEXT,
			timestamp TEXT,
			session_id TEXT DEFAULT 'default',
			importance REAL DEFAULT 0.5,
			metadata_json TEXT,
			veracity TEXT DEFAULT 'unknown',
			memory_type TEXT DEFAULT 'unknown',
			consolidated_at TEXT,
			recall_count INTEGER DEFAULT 0,
			last_recalled TIMESTAMP DEFAULT NULL,
			valid_until TIMESTAMP DEFAULT NULL,
			superseded_by TEXT DEFAULT NULL,
			scope TEXT DEFAULT 'global',
			author_id TEXT DEFAULT NULL,
			author_type TEXT DEFAULT NULL,
			channel_id TEXT DEFAULT NULL,
			trust_tier TEXT DEFAULT 'STATED',
			validator TEXT DEFAULT NULL,
			validated_at TIMESTAMP DEFAULT NULL,
			validation_count INTEGER DEFAULT 0,
			event_date TEXT DEFAULT NULL,
			event_date_precision TEXT DEFAULT 'unknown',
			temporal_tags TEXT DEFAULT '[]',
			corrected_by INTEGER DEFAULT NULL,
			created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
			content_hash TEXT DEFAULT NULL
		)
	`);

	db.run(`
		CREATE TABLE IF NOT EXISTS episodic_memory (
			rowid INTEGER PRIMARY KEY AUTOINCREMENT,
			id TEXT UNIQUE NOT NULL,
			content TEXT NOT NULL,
			source TEXT,
			timestamp TEXT,
			session_id TEXT DEFAULT 'default',
			importance REAL DEFAULT 0.5,
			metadata_json TEXT,
			summary_of TEXT DEFAULT '',
			veracity TEXT DEFAULT 'unknown',
			tier INTEGER DEFAULT 1,
			degraded_at TEXT,
			memory_type TEXT DEFAULT 'unknown',
			binary_vector BLOB,
			recall_count INTEGER DEFAULT 0,
			last_recalled TIMESTAMP DEFAULT NULL,
			valid_until TIMESTAMP DEFAULT NULL,
			superseded_by TEXT DEFAULT NULL,
			scope TEXT DEFAULT 'global',
			author_id TEXT DEFAULT NULL,
			author_type TEXT DEFAULT NULL,
			channel_id TEXT DEFAULT NULL,
			trust_tier TEXT DEFAULT 'STATED',
			validator TEXT DEFAULT NULL,
			validated_at TIMESTAMP DEFAULT NULL,
			validation_count INTEGER DEFAULT 0,
			event_date TEXT DEFAULT NULL,
			event_date_precision TEXT DEFAULT 'unknown',
			temporal_tags TEXT DEFAULT '[]',
			corrected_by INTEGER DEFAULT NULL,
			created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
		)
	`);

	runAll(db, [
		"CREATE INDEX IF NOT EXISTS idx_wm_session ON working_memory(session_id)",
		"CREATE INDEX IF NOT EXISTS idx_wm_timestamp ON working_memory(timestamp)",
		"CREATE INDEX IF NOT EXISTS idx_wm_source ON working_memory(source)",
		"CREATE INDEX IF NOT EXISTS idx_em_session ON episodic_memory(session_id)",
		"CREATE INDEX IF NOT EXISTS idx_em_timestamp ON episodic_memory(timestamp)",
		"CREATE INDEX IF NOT EXISTS idx_em_source ON episodic_memory(source)",
	]);

	addColumnIfMissing(db, "episodic_memory", "tier", "INTEGER DEFAULT 1");
	addColumnIfMissing(db, "episodic_memory", "degraded_at", "TEXT");
	db.run("CREATE INDEX IF NOT EXISTS idx_em_tier ON episodic_memory(tier)");
	addColumnIfMissing(db, "working_memory", "veracity", "TEXT DEFAULT 'unknown'");
	addColumnIfMissing(db, "episodic_memory", "veracity", "TEXT DEFAULT 'unknown'");
	addColumnIfMissing(db, "working_memory", "memory_type", "TEXT DEFAULT 'unknown'");
	addColumnIfMissing(db, "working_memory", "embed_text", "TEXT DEFAULT NULL");
	addColumnIfMissing(db, "episodic_memory", "memory_type", "TEXT DEFAULT 'unknown'");
	addColumnIfMissing(db, "episodic_memory", "binary_vector", "BLOB");
	const consolidatedAtAdded = addColumnIfMissing(db, "working_memory", "consolidated_at", "TEXT");
	if (consolidatedAtAdded) {
		db.run("UPDATE working_memory SET consolidated_at = ? WHERE consolidated_at IS NULL", [new Date().toISOString()]);
	}
	db.run(
		"CREATE INDEX IF NOT EXISTS idx_wm_unconsolidated ON working_memory(session_id, timestamp) WHERE consolidated_at IS NULL",
	);
	// Duplicates are found by `(session_id, content_hash)`. An older store gets the column with every hash NULL, and
	// `BeamMemory` hashes its rows in the background (`hashUnhashedContent`). The column is added under the write lock
	// (`immediate`), taken only when a read finds the column missing, so a migrated store's open takes no lock for it:
	// a second process opening the same store waits for the first to commit and then finds the column there, where a
	// deferred transaction that had read the old schema would fail to upgrade its lock.
	if (!columnExists(db, "working_memory", "content_hash")) {
		db.transaction(() => {
			addColumnIfMissing(db, "working_memory", "content_hash", "TEXT DEFAULT NULL");
		}).immediate();
	}
	// A writer that changes `content` without `content_hash` (such as an older release sharing the file) leaves the
	// hash NULL rather than stale; `findDuplicate` still compares NULL-hash rows.
	db.run(`CREATE TRIGGER IF NOT EXISTS wm_content_hash_au AFTER UPDATE OF content ON working_memory
		WHEN new.content IS NOT old.content AND new.content_hash IS old.content_hash BEGIN
			UPDATE working_memory SET content_hash = NULL WHERE rowid = new.rowid;
		END`);
	createIndexesIfUnlocked(db, [
		[
			"idx_wm_session_content_hash",
			"CREATE INDEX IF NOT EXISTS idx_wm_session_content_hash ON working_memory(session_id, content_hash)",
		],
		[
			UNHASHED_INDEX,
			`CREATE INDEX IF NOT EXISTS ${UNHASHED_INDEX} ON working_memory(session_id) WHERE content_hash IS NULL AND typeof(content) = 'text'`,
		],
	]);

	db.run(`
		CREATE TABLE IF NOT EXISTS scratchpad (
			id TEXT PRIMARY KEY,
			content TEXT NOT NULL,
			session_id TEXT DEFAULT 'default',
			created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
			updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
		)
	`);
	db.run("CREATE INDEX IF NOT EXISTS idx_sp_session ON scratchpad(session_id)");

	db.run(`
		CREATE VIRTUAL TABLE IF NOT EXISTS fts_episodes USING fts5(
			content,
			content='episodic_memory',
			content_rowid='rowid'
		)
	`);
	db.run(`
		CREATE VIRTUAL TABLE IF NOT EXISTS fts_working USING fts5(
			id UNINDEXED,
			content
		)
	`);
	runAll(db, [
		`CREATE TRIGGER IF NOT EXISTS em_ai AFTER INSERT ON episodic_memory BEGIN
			INSERT INTO fts_episodes(rowid, content) VALUES (new.rowid, new.content);
		END`,
		`CREATE TRIGGER IF NOT EXISTS em_ad AFTER DELETE ON episodic_memory BEGIN
			INSERT INTO fts_episodes(fts_episodes, rowid, content) VALUES ('delete', old.rowid, old.content);
		END`,
		`CREATE TRIGGER IF NOT EXISTS em_au AFTER UPDATE ON episodic_memory BEGIN
			INSERT INTO fts_episodes(fts_episodes, rowid, content) VALUES ('delete', old.rowid, old.content);
			INSERT INTO fts_episodes(rowid, content) VALUES (new.rowid, new.content);
		END`,
		`CREATE TRIGGER IF NOT EXISTS wm_ad AFTER DELETE ON working_memory BEGIN
			DELETE FROM fts_working WHERE id = old.id;
		END`,
	]);
	replaceTrigger(
		db,
		"wm_ai",
		`CREATE TRIGGER wm_ai AFTER INSERT ON working_memory BEGIN
			INSERT INTO fts_working(id, content) VALUES (new.id, COALESCE(new.embed_text, new.content));
		END`,
	);
	replaceTrigger(
		db,
		"wm_au",
		`CREATE TRIGGER wm_au AFTER UPDATE OF content, embed_text ON working_memory BEGIN
			DELETE FROM fts_working WHERE id = old.id;
			INSERT INTO fts_working(id, content) VALUES (new.id, COALESCE(new.embed_text, new.content));
		END`,
	);

	// One row per (episodic summary, entry of its comma-separated `summary_of`), so a memory finds
	// its summaries through an index instead of a search inside every `summary_of`. Empty entries are
	// kept too, since an id with no non-empty entry (such as "" or ",") matches a summary by them.
	// Triggers keep it in step with every write of `summary_of`; a store made before the table existed
	// gets its rows from the existing summaries in the same transaction that makes the table, under the
	// write lock taken only when a read finds the table, its index or a trigger missing.
	const linkNewSummary = `INSERT OR IGNORE INTO episodic_summary_sources(summary_id, source_id)
		SELECT new.id, value FROM ${summaryEntries("new.summary_of")} WHERE value IS NOT NULL;`;
	const linkObjects = [
		"episodic_summary_sources",
		"idx_summary_sources_source",
		"em_summary_ai",
		"em_summary_au",
		"em_summary_ad",
	] as const;
	if (!schemaObjectsExist(db, linkObjects)) {
		db.transaction(() => {
			const linksExisted = tableExists(db, "episodic_summary_sources");
			runAll(db, [
				`CREATE TABLE IF NOT EXISTS episodic_summary_sources (
				summary_id TEXT NOT NULL,
				source_id TEXT NOT NULL,
				PRIMARY KEY (summary_id, source_id)
			) WITHOUT ROWID`,
				"CREATE INDEX IF NOT EXISTS idx_summary_sources_source ON episodic_summary_sources(source_id)",
				// The DELETE also drops the links of a row that INSERT OR REPLACE removed, which fires no
				// delete trigger.
				`CREATE TRIGGER IF NOT EXISTS em_summary_ai AFTER INSERT ON episodic_memory BEGIN
				DELETE FROM episodic_summary_sources WHERE summary_id = new.id;
				${linkNewSummary}
			END`,
				`CREATE TRIGGER IF NOT EXISTS em_summary_au AFTER UPDATE OF id, summary_of ON episodic_memory BEGIN
				DELETE FROM episodic_summary_sources WHERE summary_id = old.id;
				${linkNewSummary}
			END`,
				`CREATE TRIGGER IF NOT EXISTS em_summary_ad AFTER DELETE ON episodic_memory BEGIN
				DELETE FROM episodic_summary_sources WHERE summary_id = old.id;
			END`,
			]);
			if (!linksExisted) {
				db.run(`
				INSERT OR IGNORE INTO episodic_summary_sources(summary_id, source_id)
				SELECT e.id, entry.value FROM episodic_memory AS e, ${summaryEntries("e.summary_of")} AS entry
				WHERE entry.value IS NOT NULL
			`);
			}
		}).immediate();
	}

	db.run(`
		CREATE TABLE IF NOT EXISTS memoria_facts (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			session_id TEXT DEFAULT 'default',
			message_idx INTEGER,
			fact_type TEXT,
			key TEXT,
			value TEXT,
			context_snippet TEXT,
			importance REAL DEFAULT 0.5,
			timestamp TEXT,
			version_id INTEGER DEFAULT 0,
			previous_value TEXT,
			updated_msg_idx INTEGER,
			valid_from_msg_idx INTEGER,
			valid_to_msg_idx INTEGER,
			source_memory_id TEXT
		)
	`);
	runAll(db, [
		"CREATE INDEX IF NOT EXISTS idx_facts_key ON memoria_facts(key)",
		"CREATE INDEX IF NOT EXISTS idx_facts_type ON memoria_facts(fact_type)",
		"CREATE INDEX IF NOT EXISTS idx_facts_session ON memoria_facts(session_id)",
	]);
	addColumnIfMissing(db, "memoria_facts", "version_id", "INTEGER DEFAULT 0");
	addColumnIfMissing(db, "memoria_facts", "previous_value", "TEXT");
	addColumnIfMissing(db, "memoria_facts", "updated_msg_idx", "INTEGER");
	addColumnIfMissing(db, "memoria_facts", "valid_from_msg_idx", "INTEGER");
	addColumnIfMissing(db, "memoria_facts", "valid_to_msg_idx", "INTEGER");
	addColumnIfMissing(db, "memoria_facts", "source_memory_id", "TEXT");

	db.run(`
		CREATE TABLE IF NOT EXISTS memoria_timelines (
			event_id INTEGER PRIMARY KEY AUTOINCREMENT,
			session_id TEXT DEFAULT 'default',
			date TEXT,
			message_idx INTEGER,
			description TEXT,
			source TEXT,
			source_memory_id TEXT
		)
	`);
	runAll(db, [
		"CREATE INDEX IF NOT EXISTS idx_timelines_date ON memoria_timelines(date)",
		"CREATE INDEX IF NOT EXISTS idx_timelines_session ON memoria_timelines(session_id)",
	]);
	db.run(`
		CREATE TABLE IF NOT EXISTS memoria_instructions (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			session_id TEXT DEFAULT 'default',
			message_idx INTEGER,
			instruction TEXT,
			active INTEGER DEFAULT 1,
			topic TEXT,
			context_snippet TEXT,
			source_memory_id TEXT
		)
	`);
	runAll(db, [
		"CREATE INDEX IF NOT EXISTS idx_instr_session ON memoria_instructions(session_id)",
		"CREATE INDEX IF NOT EXISTS idx_instr_active ON memoria_instructions(active)",
	]);
	db.run(`
		CREATE TABLE IF NOT EXISTS memoria_preferences (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			session_id TEXT DEFAULT 'default',
			message_idx INTEGER,
			preference TEXT,
			topic TEXT,
			evolution TEXT,
			context_snippet TEXT,
			source_memory_id TEXT
		)
	`);
	db.run("CREATE INDEX IF NOT EXISTS idx_pref_session ON memoria_preferences(session_id)");
	db.run(`
		CREATE TABLE IF NOT EXISTS memoria_kg (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			session_id TEXT DEFAULT 'default',
			subject TEXT,
			predicate TEXT,
			object TEXT,
			message_idx INTEGER,
			confidence REAL DEFAULT 0.7,
			source_memory_id TEXT
		)
	`);
	runAll(db, [
		"CREATE INDEX IF NOT EXISTS idx_kg_subject ON memoria_kg(subject)",
		"CREATE INDEX IF NOT EXISTS idx_kg_predicate ON memoria_kg(predicate)",
		"CREATE INDEX IF NOT EXISTS idx_kg_session ON memoria_kg(session_id)",
	]);
	for (const table of ["memoria_timelines", "memoria_instructions", "memoria_preferences", "memoria_kg"] as const) {
		addColumnIfMissing(db, table, "source_memory_id", "TEXT");
	}
	// Deleting a working memory deletes the memoria rows extracted from it by `source_memory_id`.
	createIndexesIfUnlocked(db, [
		[
			"idx_memoria_facts_source",
			"CREATE INDEX IF NOT EXISTS idx_memoria_facts_source ON memoria_facts(source_memory_id)",
		],
		[
			"idx_memoria_timelines_source",
			"CREATE INDEX IF NOT EXISTS idx_memoria_timelines_source ON memoria_timelines(source_memory_id)",
		],
		[
			"idx_memoria_instructions_source",
			"CREATE INDEX IF NOT EXISTS idx_memoria_instructions_source ON memoria_instructions(source_memory_id)",
		],
		[
			"idx_memoria_preferences_source",
			"CREATE INDEX IF NOT EXISTS idx_memoria_preferences_source ON memoria_preferences(source_memory_id)",
		],
		["idx_memoria_kg_source", "CREATE INDEX IF NOT EXISTS idx_memoria_kg_source ON memoria_kg(source_memory_id)"],
	]);

	db.run(`
		CREATE TABLE IF NOT EXISTS consolidation_log (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			session_id TEXT,
			items_consolidated INTEGER,
			summary_preview TEXT,
			created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
		)
	`);
	db.run(`
		CREATE TABLE IF NOT EXISTS memory_embeddings (
			memory_id TEXT PRIMARY KEY,
			embedding_json TEXT NOT NULL,
			model TEXT,
			created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
		)
	`);

	addColumnIfMissing(db, "working_memory", "recall_count", "INTEGER DEFAULT 0");
	addColumnIfMissing(db, "working_memory", "last_recalled", "TIMESTAMP DEFAULT NULL");
	addColumnIfMissing(db, "episodic_memory", "recall_count", "INTEGER DEFAULT 0");
	addColumnIfMissing(db, "episodic_memory", "last_recalled", "TIMESTAMP DEFAULT NULL");
	addColumnIfMissing(db, "working_memory", "valid_until", "TIMESTAMP DEFAULT NULL");
	addColumnIfMissing(db, "working_memory", "superseded_by", "TEXT DEFAULT NULL");
	addColumnIfMissing(db, "working_memory", "scope", "TEXT DEFAULT 'global'");
	addColumnIfMissing(db, "episodic_memory", "valid_until", "TIMESTAMP DEFAULT NULL");
	addColumnIfMissing(db, "episodic_memory", "superseded_by", "TEXT DEFAULT NULL");
	addColumnIfMissing(db, "episodic_memory", "scope", "TEXT DEFAULT 'global'");
	runAll(db, [
		"CREATE INDEX IF NOT EXISTS idx_em_scope_imp ON episodic_memory(scope, importance) WHERE superseded_by IS NULL",
		"CREATE INDEX IF NOT EXISTS idx_wm_session_recall ON working_memory(session_id, last_recalled) WHERE valid_until IS NULL",
		"CREATE INDEX IF NOT EXISTS idx_mem_emb_type ON memory_embeddings(memory_id, model)",
	]);
	createIndexesIfUnlocked(db, [
		["idx_mem_emb_model", "CREATE INDEX IF NOT EXISTS idx_mem_emb_model ON memory_embeddings(model)"],
	]);

	for (const table of ["working_memory", "episodic_memory"] as const) {
		addColumnIfMissing(db, table, "author_id", "TEXT DEFAULT NULL");
		addColumnIfMissing(db, table, "author_type", "TEXT DEFAULT NULL");
		addColumnIfMissing(db, table, "channel_id", "TEXT DEFAULT NULL");
		addColumnIfMissing(db, table, "trust_tier", "TEXT DEFAULT 'STATED'");
		addColumnIfMissing(db, table, "validator", "TEXT DEFAULT NULL");
		addColumnIfMissing(db, table, "validated_at", "TIMESTAMP DEFAULT NULL");
		addColumnIfMissing(db, table, "validation_count", "INTEGER DEFAULT 0");
	}
	runAll(db, [
		"CREATE INDEX IF NOT EXISTS idx_wm_author ON working_memory(author_id)",
		"CREATE INDEX IF NOT EXISTS idx_wm_channel ON working_memory(channel_id)",
		"CREATE INDEX IF NOT EXISTS idx_em_author ON episodic_memory(author_id)",
		"CREATE INDEX IF NOT EXISTS idx_em_channel ON episodic_memory(channel_id)",
		"CREATE INDEX IF NOT EXISTS idx_wm_validator ON working_memory(validator)",
		"CREATE INDEX IF NOT EXISTS idx_wm_validated_at ON working_memory(validated_at)",
	]);

	db.run(`
		CREATE TABLE IF NOT EXISTS memory_validations (
			validation_id INTEGER PRIMARY KEY AUTOINCREMENT,
			memory_id TEXT NOT NULL,
			validator TEXT NOT NULL,
			validated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
			action TEXT NOT NULL,
			new_content TEXT,
			note TEXT
		)
	`);
	runAll(db, [
		"CREATE INDEX IF NOT EXISTS idx_validations_memory ON memory_validations(memory_id)",
		"CREATE INDEX IF NOT EXISTS idx_validations_validator ON memory_validations(validator)",
		`CREATE TRIGGER IF NOT EXISTS trim_validations_to_3
		AFTER INSERT ON memory_validations
		BEGIN
			DELETE FROM memory_validations
			WHERE memory_id = NEW.memory_id
			  AND validation_id NOT IN (
				SELECT validation_id FROM memory_validations
				WHERE memory_id = NEW.memory_id
				ORDER BY validation_id DESC
				LIMIT 3
			  );
		END`,
	]);

	db.run(`
		CREATE TABLE IF NOT EXISTS facts (
			fact_id TEXT PRIMARY KEY,
			session_id TEXT NOT NULL,
			subject TEXT NOT NULL,
			predicate TEXT NOT NULL,
			object TEXT NOT NULL,
			timestamp TEXT,
			source_msg_id TEXT,
			confidence REAL DEFAULT 1.0,
			created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
		)
	`);
	runAll(db, [
		"CREATE INDEX IF NOT EXISTS idx_facts_subject ON facts(subject)",
		"CREATE INDEX IF NOT EXISTS idx_facts_source ON facts(source_msg_id)",
	]);
	// `idx_facts_session` names memoria_facts' index, so facts' session index takes a name of its own.
	// Fact recall reads a session's facts, and the global ones where a bank has `scope`, by these.
	const factColumns = db.query("PRAGMA table_info(facts)").all() as PragmaTableInfoRow[];
	createIndexesIfUnlocked(db, [
		["idx_facts_session_id", "CREATE INDEX IF NOT EXISTS idx_facts_session_id ON facts(session_id)"],
		...(factColumns.some(column => column.name === "scope")
			? [["idx_facts_scope", "CREATE INDEX IF NOT EXISTS idx_facts_scope ON facts(scope)"] as const]
			: []),
	]);
	db.run(`
		CREATE VIRTUAL TABLE IF NOT EXISTS fts_facts USING fts5(
			subject, predicate, object, content='facts'
		)
	`);
	runAll(db, [
		`CREATE TRIGGER IF NOT EXISTS facts_ai AFTER INSERT ON facts BEGIN
			INSERT INTO fts_facts(rowid, subject, predicate, object)
			VALUES (new.rowid, new.subject, new.predicate, new.object);
		END`,
		`CREATE TRIGGER IF NOT EXISTS facts_ad AFTER DELETE ON facts BEGIN
			INSERT INTO fts_facts(fts_facts, rowid, subject, predicate, object)
			VALUES ('delete', old.rowid, old.subject, old.predicate, old.object);
		END`,
	]);
	makeFactsTrigramIndex(db);

	for (const table of ["working_memory", "episodic_memory"] as const) {
		addColumnIfMissing(db, table, "event_date", "TEXT DEFAULT NULL");
		addColumnIfMissing(db, table, "event_date_precision", "TEXT DEFAULT 'unknown'");
		addColumnIfMissing(db, table, "temporal_tags", "TEXT DEFAULT '[]'");
		addColumnIfMissing(db, table, "corrected_by", "INTEGER DEFAULT NULL");
	}
	runAll(db, [
		"CREATE INDEX IF NOT EXISTS idx_wm_event_date ON working_memory(event_date)",
		"CREATE INDEX IF NOT EXISTS idx_em_event_date ON episodic_memory(event_date)",
	]);

	db.run(`
		CREATE TABLE IF NOT EXISTS annotations (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			memory_id TEXT NOT NULL,
			kind TEXT NOT NULL,
			value TEXT NOT NULL,
			source TEXT,
			confidence REAL DEFAULT 1.0,
			created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
		)
	`);
	runAll(db, [
		"CREATE INDEX IF NOT EXISTS idx_annot_memory_kind ON annotations(memory_id, kind)",
		"CREATE INDEX IF NOT EXISTS idx_annot_kind_value ON annotations(kind, value)",
		"CREATE UNIQUE INDEX IF NOT EXISTS idx_annot_unique ON annotations(memory_id, kind, value)",
	]);

	db.run(`
		CREATE TABLE IF NOT EXISTS triples (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			subject TEXT NOT NULL,
			predicate TEXT NOT NULL,
			object TEXT NOT NULL,
			valid_from TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
			valid_until TEXT,
			source TEXT,
			confidence REAL DEFAULT 1.0,
			created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
		)
	`);
	runAll(db, [
		"CREATE INDEX IF NOT EXISTS idx_triples_subject ON triples(subject)",
		"CREATE INDEX IF NOT EXISTS idx_triples_predicate ON triples(predicate)",
		"CREATE INDEX IF NOT EXISTS idx_triples_object ON triples(object)",
		"CREATE INDEX IF NOT EXISTS idx_triples_valid_from ON triples(valid_from)",
	]);
}

/**
 * Installs trigger `name` from `sql` (`CREATE TRIGGER name ...`, without `IF NOT EXISTS`), replacing an
 * older definition. SQLite stores that exact text, so a current trigger is only read: an unconditional
 * `DROP TRIGGER` + `CREATE` takes the write lock on every open. A bank that the previous version made
 * reads as current, since SQLite stores `CREATE TRIGGER IF NOT EXISTS` without the `IF NOT EXISTS`.
 * An outdated trigger is replaced in one transaction that reads it again under the write lock: a peer
 * that replaced it first leaves nothing to do, and a failure after the drop rolls back to the old
 * trigger, so no memory goes unindexed. On its own it takes the lock with `BEGIN IMMEDIATE`; inside a
 * caller's transaction it runs in a savepoint, so a failure there also leaves the old trigger, even if
 * the caller catches the error and commits.
 */
function replaceTrigger(db: Database, name: string, sql: string): void {
	const stored = (): string | undefined =>
		db.query<{ sql: string }, [string]>("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name)
			?.sql;
	if (stored() === sql) return;
	const nested = db.inTransaction;
	db.run(nested ? "SAVEPOINT mnemopi_replace_trigger" : "BEGIN IMMEDIATE");
	try {
		const current = stored();
		if (current !== sql) {
			if (current !== undefined) db.run(`DROP TRIGGER ${name}`);
			db.run(sql);
		}
		db.run(nested ? "RELEASE mnemopi_replace_trigger" : "COMMIT");
	} catch (error) {
		// Some errors (SQLITE_FULL, SQLITE_IOERR, ...) already rolled the whole transaction back.
		if (db.inTransaction) {
			if (nested) {
				db.run("ROLLBACK TO mnemopi_replace_trigger");
				db.run("RELEASE mnemopi_replace_trigger");
			} else {
				db.run("ROLLBACK");
			}
		}
		throw error;
	}
}
