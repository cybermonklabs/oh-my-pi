// An entry whose top-level await holds its evaluation until the child releases the barrier, so
// that another call starts while this load is still in flight.
import { b, c, probes } from "./probes.mjs";

Reflect.get(globalThis, Symbol.for("omp.test.copy-owner.log")).push({
	file: "held.mjs",
	version: "v1",
	key: import.meta.url,
});
export { b, c, probes };
export const key = import.meta.url;
export default function extension() {}
const gate = Reflect.get(globalThis, Symbol.for("omp.test.copy-owner.gate"));
gate.entered();
await gate.release;
