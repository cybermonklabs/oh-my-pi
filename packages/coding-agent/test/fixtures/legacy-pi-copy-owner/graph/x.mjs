// The entry of a load whose preparation the child holds at its read of xblock.mjs.
import "./xblock.mjs";
import { b, c, probes } from "./probes.mjs";

Reflect.get(globalThis, Symbol.for("omp.test.copy-owner.log")).push({
	file: "x.mjs",
	version: "v1",
	key: import.meta.url,
});
export { b, c, probes };
export const key = import.meta.url;
export default function extension() {}
