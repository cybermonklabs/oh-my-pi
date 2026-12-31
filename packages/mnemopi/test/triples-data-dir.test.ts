import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { DEFAULT_DATA_DIR, dataDir, dbPath } from "@oh-my-pi/pi-mnemopi/config";
import { defaultTripleDbPath, TripleStore } from "@oh-my-pi/pi-mnemopi/core/triples";
import { TempDir } from "@oh-my-pi/pi-utils";
import { owned as closing, environment as env } from "./helpers/Umnemopi1";

describe("TripleStore default data-directory handling", () => {
	it.each([true, false])("uses the configured directory, migrating when legacy data exists: %s", withLegacy => {
		using root = TempDir.createSync();
		const legacy = root.join("home", ".hermes", "mnemopi", "data", "triples.db");
		const expected = root.join("configured-data", "triples.db");
		using _settings = env({ HOME: root.join("home"), MNEMOPI_DATA_DIR: root.join("configured-data") });
		if (withLegacy) {
			using store = closing(new TripleStore(legacy));
			store.add("legacy-subject", "legacy-predicate", "legacy-object", { validFrom: "2026-05-08" });
		}
		using store = closing(new TripleStore());
		expect(store.dbPath).toBe(expected);
		expect(defaultTripleDbPath()).toBe(expected);
		expect(fs.existsSync(expected)).toBe(true);
		expect(fs.existsSync(legacy)).toBe(withLegacy);
		expect(store.query({ subject: "legacy-subject" }).map(row => row.object)).toEqual(
			withLegacy ? ["legacy-object"] : [],
		);
	});

	it("keeps its data under <OMP_CONFIG_ROOT>/mnemopi and never reads the legacy home database", () => {
		using root = TempDir.createSync();
		const legacy = root.join("home", ".hermes", "mnemopi", "data", "triples.db");
		using _settings = env({
			HOME: root.join("home"),
			MNEMOPI_DATA_DIR: undefined,
			OMP_CONFIG_ROOT: root.join("config"),
		});
		{
			using store = closing(new TripleStore(legacy));
			store.add("legacy-subject", "legacy-predicate", "legacy-object", { validFrom: "2026-05-08" });
		}
		expect(dataDir()).toBe(root.join("config", "mnemopi", "data"));
		expect(dbPath()).toBe(root.join("config", "mnemopi", "data", "mnemopi.db"));
		using store = closing(new TripleStore());
		expect(store.dbPath).toBe(root.join("config", "mnemopi", "data", "triples.db"));
		expect(defaultTripleDbPath()).toBe(root.join("config", "mnemopi", "data", "triples.db"));
		expect(store.query({ subject: "legacy-subject" })).toEqual([]);
	});

	it("lets MNEMOPI_DATA_DIR outrank OMP_CONFIG_ROOT, and ignores a relative config root", () => {
		using root = TempDir.createSync();
		using _settings = env({
			HOME: root.join("home"),
			MNEMOPI_DATA_DIR: root.join("configured-data"),
			OMP_CONFIG_ROOT: root.join("config"),
		});
		expect(dataDir()).toBe(root.join("configured-data"));
		expect(defaultTripleDbPath()).toBe(root.join("configured-data", "triples.db"));
		delete process.env.MNEMOPI_DATA_DIR;
		process.env.OMP_CONFIG_ROOT = "relative/config";
		expect(dataDir()).toBe(DEFAULT_DATA_DIR);
		expect(defaultTripleDbPath()).toBe(root.join("home", ".hermes", "mnemopi", "data", "triples.db"));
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
