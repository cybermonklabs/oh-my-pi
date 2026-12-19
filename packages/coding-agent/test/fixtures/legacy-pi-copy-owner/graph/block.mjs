// Only a.mjs imports this file, so the child's preparation gate on its read holds a.mjs's walk alone.
Reflect.get(globalThis, Symbol.for("omp.test.copy-owner.log")).push({
	file: "block.mjs",
	version: "v1",
	key: import.meta.url,
});
