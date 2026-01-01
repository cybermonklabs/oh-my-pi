/**
 * Child of test/task/native-trim-return.test.ts, started with test/fixtures/native-trim-delay.c preloaded: takes one
 * trimmed reading with the deadline OMP_TRIM_PROBE_DEADLINE_MS names and prints it beside the marks the interposer left
 * in OMP_TRIM_PROBE_MARKER by then ("entered" when a trim call started, "returned" when it returned).
 */
import { existsSync, readFileSync } from "node:fs";
import { trimmedReading } from "./native-trim-witness";

const reading = await trimmedReading(Number(process.env.OMP_TRIM_PROBE_DEADLINE_MS));
const marker = process.env.OMP_TRIM_PROBE_MARKER;
const marks = marker && existsSync(marker) ? readFileSync(marker, "utf8").trim().split("\n") : [];
process.stdout.write(JSON.stringify({ reading, marks }));
