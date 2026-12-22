import { strictEqual } from "node:assert/strict";
import { open } from "node:fs/promises";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assertNotHeldOpen, assertSqliteRawReadSafe } from "@oh-my-pi/pi-utils/held-file";
import { Database } from "@oh-my-pi/pi-utils/sqlite-database";

// Run with the fault injector denying fork. The fast path must not call it
// just because a session writer holds an ordinary file open for append.
using _db = new Database();
using dir = TempDir.createSync("@sqlite-open-ordinary-");
const file = dir.join("session.jsonl");
await using writer = await open(file, "a");
await writer.write("record\n");
assertSqliteRawReadSafe(file);
assertNotHeldOpen(file);
strictEqual(await Bun.file(file).text(), "record\n");
console.log("Ordinary append-open session file passed both checks without fork");
