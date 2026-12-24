import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";

// The store checks expiry against SQLite's clock, which a fake test clock does not move.
const EXPIRES_AT_SEC = Date.UTC(2100, 0, 1) / 1000;

const KEYS = [
	"",
	"usage",
	"usage:",
	"usage:a",
	"usage;",
	"x\u{1F600}",
	"x\u{1F600}a",
	"x\u{1F601}",
	"x\uD7FF",
	"x\uD7FFq",
	"x\uE000",
	"x\uFFFF",
	"x\uFFFFz",
	"x\u{10000}",
	"x\u{10FFFF}",
	"x\u{10FFFF}\u{10FFFF}",
	"x\u{10FFFF}a",
	"y",
	"y\u0000",
	"y\u0000a",
	"y\u0001",
	"\u{10FFFF}",
	"\u{10FFFF}k",
];

// If this regresses, clearing a prefix keeps matching entries or removes neighboring entries.
test("deleteCachePrefix deletes exactly the keys that start with the prefix", () => {
	const store = new SqliteAuthCredentialStore(new Database(":memory:"));
	const deleted = (prefix: string) => {
		for (const key of KEYS) store.setCache(key, "value", EXPIRES_AT_SEC);
		store.deleteCachePrefix(prefix);
		return KEYS.filter(key => store.getCache(key) === null);
	};
	try {
		expect(
			["usage:", "x\u{1F600}", "x\uD7FF", "x\uFFFF", "x\u{10FFFF}", "\u{10FFFF}", "y\u0000", ""].map(prefix => [
				prefix,
				deleted(prefix),
			]),
		).toEqual([
			["usage:", ["usage:", "usage:a"]],
			["x\u{1F600}", ["x\u{1F600}", "x\u{1F600}a"]],
			["x\uD7FF", ["x\uD7FF", "x\uD7FFq"]],
			["x\uFFFF", ["x\uFFFF", "x\uFFFFz"]],
			["x\u{10FFFF}", ["x\u{10FFFF}", "x\u{10FFFF}\u{10FFFF}", "x\u{10FFFF}a"]],
			["\u{10FFFF}", ["\u{10FFFF}", "\u{10FFFF}k"]],
			["y\u0000", ["y\u0000", "y\u0000a"]],
			["", KEYS],
		]);
	} finally {
		store.close();
	}
});
