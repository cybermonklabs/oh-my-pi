// The ES file every entry shares. An edit row rewrites its version literal to v2 between loads.
const version = "v1";
Reflect.get(globalThis, Symbol.for("omp.test.copy-owner.log")).push({ file: "b.mjs", version, key: import.meta.url });
export const obj = {};
export { version };
