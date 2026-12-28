import { Database } from "bun:sqlite";
import { deepStrictEqual, notStrictEqual, strictEqual, throws } from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { assertNotHeldOpen, assertSqliteRawReadSafe } from "@oh-my-pi/pi-utils/held-file";
import { observeLinuxRecordLocks } from "./linux-record-locks";

const dir = process.argv[2];
if (!dir) throw new Error("expected a temporary directory");
const file = path.join(dir, "headerless");
using db = new Database(file);
db.run("BEGIN EXCLUSIVE");
strictEqual(fs.statSync(file).size, 0);
const before = await observeLinuxRecordLocks(file);
notStrictEqual(before.filter(lock => lock.ownerPid === process.pid).length, 0);
throws(() => assertSqliteRawReadSafe(file), /outside the SQLite lock guard/);
throws(() => assertNotHeldOpen(file), /held open by a file lock/);
deepStrictEqual(await observeLinuxRecordLocks(file), before);
