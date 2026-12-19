/**
 * NULL-EXACT native side for `plugin-extensions-discovery.test.ts`: imports one extension file with
 * native Bun, with no loader import, and prints how the import settled (on a refusal: the thrown
 * value's class, name, code and message, its string form, and whether it is an `Error`) and what the
 * fixture's excluded-file sensor logged in this process.
 */
const RECORD = "NULL_EXACT_NATIVE ";
const [target, sensor] = process.argv.slice(2);
if (!target || !sensor) throw new Error("usage: native-import <file> <sensor key>");

const read = (value: unknown, key: string): unknown =>
	typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

let outcome: Record<string, unknown>;
try {
	await import(target);
	outcome = { settled: "loaded" };
} catch (error) {
	outcome = {
		settled: "threw",
		class:
			typeof error === "object" && error !== null
				? (Object.getPrototypeOf(error)?.constructor?.name ?? null)
				: typeof error,
		name: read(error, "name") ?? null,
		code: read(error, "code") ?? null,
		message: read(error, "message") ?? null,
		text: String(error),
		isError: error instanceof Error,
	};
}
const logged = Reflect.get(globalThis, Symbol.for(sensor));
process.stdout.write(`${RECORD}${JSON.stringify({ ...outcome, evaluations: Array.isArray(logged) ? logged : [] })}\n`);
