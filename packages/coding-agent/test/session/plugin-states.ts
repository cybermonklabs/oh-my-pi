/**
 * What the tests know of the forms pi-envoy's reducers keep their states in: the key and the rows of
 * `pi-envoy.card-times`, and what `pi-envoy.todo-plan` keeps of a long list. It is written from each reducer's `retains`,
 * not imported, so a plugin that keeps another form or another amount fails the tests that read these.
 */
import { isRecord } from "@oh-my-pi/pi-utils";

const CARD_KEY_BYTES = 10;

/** What a row and a dropped slice of `pi-envoy.card-times` hold a card event by: the start of its id's SHA-256. */
export function cardEventKey(event: string): string {
	return new Bun.CryptoHasher("sha256").update(event).digest().toString("base64url", 0, CARD_KEY_BYTES);
}

/**
 * The keys of a `pi-envoy.card-times` state's rows, each with whether entries before its row may be missing from it:
 * rows as a fold holds them, or by column as a record stores them. Undefined for any other form.
 */
export function cardTimesRows(rows: unknown): Map<string, boolean> | undefined {
	if (Array.isArray(rows)) {
		return new Map(rows.flatMap(row => (Array.isArray(row) ? [[String(row[0]), row[5] === true] as const] : [])));
	}
	if (!isRecord(rows) || typeof rows.keys !== "string" || typeof rows.marks !== "string") return undefined;
	const keys = Buffer.from(rows.keys, "base64");
	return new Map(
		// A row's mark is a digit of base 12 whose lowest bit is that flag.
		Array.from(rows.marks, (mark, row) => [
			keys.toString("base64url", row * CARD_KEY_BYTES, (row + 1) * CARD_KEY_BYTES),
			(Number.parseInt(mark, 12) & 1) !== 0,
		]),
	);
}

const KEPT_TODO_TASKS = 100;
/** The most bytes of JSON `pi-envoy.todo-plan` keeps of a to-do list's tasks, one more counted for each task. */
export const KEPT_TODO_BYTES = 8 * 1024;

/** The first of a to-do list's tasks, as many as `pi-envoy.todo-plan` keeps. */
export function keptTodoTasks<Task>(tasks: readonly Task[]): Task[] {
	let bytes = 0;
	const past = tasks.findIndex((task, index) => {
		bytes += Buffer.byteLength(JSON.stringify(task)) + 1;
		return index === KEPT_TODO_TASKS || bytes > KEPT_TODO_BYTES;
	});
	return past === -1 ? [...tasks] : tasks.slice(0, past);
}
