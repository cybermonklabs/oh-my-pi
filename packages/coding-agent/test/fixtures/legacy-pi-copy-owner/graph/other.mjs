// A second canonical entry with the same shared files as entry.mjs.
import { b, c, probes } from "./probes.mjs";

Reflect.get(globalThis, Symbol.for("omp.test.copy-owner.log")).push({
	file: "other.mjs",
	version: "v1",
	key: import.meta.url,
});
export { b, c, probes };
export const key = import.meta.url;
export default function extension() {}
