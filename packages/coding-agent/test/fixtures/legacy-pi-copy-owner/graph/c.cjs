// The CommonJS file every entry shares. An edit row rewrites its version literal to v2 between loads.
const version = "v1";
Reflect.get(globalThis, Symbol.for("omp.test.copy-owner.log")).push({ file: "c.cjs", version, key: __filename });
module.exports = { obj: {}, version };
