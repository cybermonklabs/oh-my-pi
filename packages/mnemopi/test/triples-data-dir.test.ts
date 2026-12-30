import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { defaultTripleDbPath, TripleStore } from "@oh-my-pi/pi-mnemopi/core/triples";
import { TempDir } from "@oh-my-pi/pi-utils";
import { owned as closing, environment as env } from "./helpers/Umnemopi1";

/** Build real legacy bytes without paying WAL setup and checkpoint syncs for fixture data. */
function writeLegacyDb(file: string): void {
	using store = closing(new TripleStore(":memory:"));
	store.add("legacy-subject", "legacy-predicate", "legacy-object", { validFrom: "2026-05-08" });
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, store.conn.serialize());
}

describe("TripleStore default data-directory handling", () => {
	it.each([true, false])("uses the configured directory, migrating when legacy data exists: %s", withLegacy => {
		using root = TempDir.createSync();
		const legacy = root.join("home", ".hermes", "mnemopi", "data", "triples.db");
		const expected = root.join("configured-data", "triples.db");
		using _settings = env({
			HOME: root.join("home"),
			MNEMOPI_DATA_DIR: root.join("configured-data"),
			OMP_CONFIG_ROOT: undefined,
		});
		if (withLegacy) writeLegacyDb(legacy);
		using store = closing(new TripleStore());
		expect(store.dbPath).toBe(expected);
		expect(defaultTripleDbPath()).toBe(expected);
		expect(fs.existsSync(expected)).toBe(true);
		expect(fs.existsSync(legacy)).toBe(withLegacy);
		expect(store.query({ subject: "legacy-subject" }).map(row => row.object)).toEqual(
			withLegacy ? ["legacy-object"] : [],
		);
	});

	it("never reads the legacy home database under a relocated omp config root", () => {
		using root = TempDir.createSync();
		const home = root.join("home");
		const configRoot = root.join("config");
		const legacyDb = root.join("home", ".hermes", "mnemopi", "data", "triples.db");
		using _settings = env({ HOME: home, MNEMOPI_DATA_DIR: undefined, OMP_CONFIG_ROOT: configRoot });
		writeLegacyDb(legacyDb);
		using store = closing(new TripleStore());
		expect(store.dbPath).toBe(root.join("config", "mnemopi", "data", "triples.db"));
		expect(store.query({ subject: "legacy-subject" })).toEqual([]);
	});

	it("supports single-current-truth CRUD and historical queries", () => {
		using root = TempDir.createSync();
		using store = closing(new TripleStore(root.join("triples.db")));
		const first = store.add("Maya", "assigned_to", "auth-migration", {
			validFrom: "2026-01-15",
			source: "stated",
		});
		const second = store.add("Maya", "assigned_to", "billing", {
			validFrom: "2026-03-01",
			source: "stated",
			confidence: 0.9,
		});
		expect(second).toBeGreaterThan(first);
		expect(
			store.query({ subject: "Maya", predicate: "assigned_to", asOf: "2026-02-01" }).map(row => row.object),
		).toEqual(["auth-migration"]);
		expect(store.query("Maya", "assigned_to", null, "2026-04-01").map(row => row.object)).toEqual(["billing"]);
	});
});
