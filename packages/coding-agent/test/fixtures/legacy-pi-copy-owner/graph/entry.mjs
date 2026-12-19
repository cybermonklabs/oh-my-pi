import { b, c, probes } from "./probes.mjs";

Reflect.get(globalThis, Symbol.for("omp.test.copy-owner.log")).push({
	file: "entry.mjs",
	version: "v1",
	key: import.meta.url,
});
export { b, c, probes };
export const key = import.meta.url;
export default function extension() {}
