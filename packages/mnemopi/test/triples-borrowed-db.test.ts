import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { initTriples, TripleStore } from "@oh-my-pi/pi-mnemopi/core/triples";

test("initTriples accepts an existing Bun SQLite connection", () => {
	using conn = new Database(":memory:");
	initTriples(conn);
	expect(conn.query("SELECT count(*) AS n FROM triples").get()).toEqual({ n: 0 });
});

test("TripleStore borrows and does not close an existing Bun SQLite connection", () => {
	using conn = new Database(":memory:");
	const store = new TripleStore(conn);
	try {
		store.add("subject", "predicate", "object");
	} finally {
		store.close();
	}
	expect(conn.query("SELECT object FROM triples").get()).toEqual({ object: "object" });
});
