/** WIP only, not for the pull request: makes `process.stdin.isTTY` true, as a `bun test` run from a terminal sees it. */
import * as fs from "node:fs";

Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
let fd0 = "(unreadable)";
try {
	fd0 = fs.readlinkSync("/proc/self/fd/0");
} catch {}
console.log(`force-stdin-tty: process.stdin.isTTY is true; fd 0 is ${fd0}`);
