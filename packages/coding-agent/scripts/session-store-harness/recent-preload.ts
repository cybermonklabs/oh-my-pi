export {};

const endpoint = process.env.OMP_STORE_HARNESS_RECENT_URL;
if (!endpoint) throw new Error("The recent-session observer requires OMP_STORE_HARNESS_RECENT_URL");

async function mark(event: string, detail: unknown): Promise<void> {
	const globals = globalThis as unknown as Record<symbol, unknown>;
	const counters = globals[Symbol.for("omp.session-store-harness")];
	if (!counters || typeof counters !== "object" || !("dump" in counters) || typeof counters.dump !== "function")
		throw new Error("The session-store counters were not installed");
	const response = await fetch(endpoint!, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ event, detail, pid: process.pid, counters: counters.dump() }),
	});
	if (!response.ok) throw new Error(`The recent-session marker refused ${event}: ${response.status}`);
}

Object.assign(globalThis, { __ompRecentSurfaceMark: mark });

function observe(source: string, name: string, begin: boolean, end: boolean): string {
	const declaration = `export async function ${name}(`;
	if (source.split(declaration).length !== 2) throw new Error(`Expected one declaration of ${name}`);
	const original = `__omp_recent_${name}`;
	return `${source.replace(declaration, `async function ${original}(`)}
export async function ${name}(...args: Parameters<typeof ${original}>) {
	${begin ? `await globalThis.__ompRecentSurfaceMark("begin", { name: ${JSON.stringify(name)}, args: args.map(value => typeof value === "string" ? value : typeof value) });` : ""}
	try {
		const value = await ${original}(...args);
		${end ? `await globalThis.__ompRecentSurfaceMark("end", { name: ${JSON.stringify(name)}, value });` : ""}
		return value;
	} catch (error) {
		await globalThis.__ompRecentSurfaceMark("error", { name: ${JSON.stringify(name)}, error: { name: error instanceof Error ? error.name : "Error", message: error instanceof Error ? error.message : String(error) } });
		throw error;
	}
}
`;
}

Bun.plugin({
	name: "session-store-recent-boundaries",
	setup(build) {
		build.onLoad({ filter: /[\\/]coding-agent[\\/]src[\\/]session[\\/]session-listing\.ts$/ }, async args => {
			let source = await Bun.file(args.path).text();
			if (source.includes("export async function findMostRecentSessionWithContinuation(")) {
				source = observe(source, "findMostRecentSessionWithContinuation", true, true);
			} else {
				source = observe(source, "findMostRecentNonEmptySession", true, false);
				source = observe(source, "findRecentSessionContinuation", false, true);
			}
			return { contents: source, loader: "ts" };
		});
	},
});
