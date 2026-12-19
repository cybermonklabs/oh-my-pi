/**
 * The planted reads and parses of the startup-route controls. Each control runs one of them where a real route
 * must run none, and its row requires the observer to record it: a control the observer misses is a blind
 * observer, not a clean route.
 */
import { mark } from "./observer.cjs";
import * as fs from "node:fs";
import * as path from "node:path";
import { PLANTED_ARM_MESSAGE, PLANTED_PARSE_INPUT } from "./names";

/** The `parentPort` surface the planted listeners need. */
interface PlantPort {
	on(event: "message", listener: (value: unknown) => void): unknown;
	once(event: "message", listener: (value: unknown) => void): unknown;
}

/** The configuration file every planted read reads: a `bunfig.toml` that no Bun process starts beside. */
export const PLANTED_CONFIG = path.join(import.meta.dir, "planted", "bunfig.toml");

/** A configuration read through the `node:fs` namespace import, as the startup reader reads `bunfig.toml`. */
export function plantedConfigRead(): void {
	fs.readFileSync(PLANTED_CONFIG, "utf8");
}

/** A TOML parse through the realm's `Bun.TOML.parse`, as the startup reader parses `bunfig.toml`. */
export function plantedTomlParse(): void {
	Bun.TOML.parse(PLANTED_PARSE_INPUT);
}

/**
 * Run `plant` once the vehicle sets the flag it hands over in a {@link PLANTED_ARM_MESSAGE}, then set the flag
 * to 2. The vehicle sets it only after it marked the start of the link-closed window; the worker's own port is
 * closed by then, so shared memory is the only signal that can still reach this realm.
 */
export function plantAfterTransportCloses(port: PlantPort, plant: () => void): void {
	port.on("message", value => {
		if (typeof value !== "object" || value === null || Reflect.get(value, "type") !== PLANTED_ARM_MESSAGE) return;
		const flag: unknown = Reflect.get(value, "flag");
		if (!(flag instanceof Int32Array)) return;
		const timer = setInterval(() => {
			if (Atomics.load(flag, 0) !== 1) return;
			clearInterval(timer);
			plant();
			Atomics.store(flag, 0, 2);
		}, 5);
	});
}

/**
 * Mark, in this realm's record file, the arrival of the first message and the names of its fields, then run
 * `plant`. Registered before the subagent worker entry binds its own listener, so the mark precedes everything
 * the entry does with that message.
 */
export function markFirstMessage(port: PlantPort, plant?: () => void): void {
	port.once("message", value => {
		mark("init-received", { keys: typeof value === "object" && value !== null ? Object.keys(value).sort() : [] });
		plant?.();
	});
}
