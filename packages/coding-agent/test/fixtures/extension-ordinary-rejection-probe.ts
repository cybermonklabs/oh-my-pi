/**
 * Runs extension code that rejects with an ordinary error through the extension boundary, and prints as JSON what
 * became of the rejection: the error records the logger took and the unhandled rejections the process saw. It runs in
 * a process of its own: Bun's test runner fails a test on any unhandled rejection, and one route must keep its
 * rejection unhandled.
 *
 * `listener`: a loaded extension's async `pi.events` listener rejects. `bound`: a bound extension function rejects for
 * a caller that drops its promise, then for one that awaits it.
 */
import { bindExtensionFunction } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/boundary";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { logger } from "@oh-my-pi/pi-utils";

const route = process.argv[2];
if (route !== "listener" && route !== "bound")
	throw new Error("usage: extension-ordinary-rejection-probe <listener|bound>");

const failure = new Error("the extension's own failure");
const named = (reason: unknown): string => (reason === failure ? "the extension's error" : String(reason));
const unhandled: unknown[] = [];
process.on("unhandledRejection", reason => {
	unhandled.push(reason);
});
const logged: Array<{ message: string; error: unknown }> = [];
logger.registerLogSink(event => {
	if (event.level === "error") logged.push({ message: event.message, error: event.context?.error });
});
// Each route waits this long after its last call, so a dropped rejection is reported as unhandled first.
const SETTLE_MS = 20;

if (route === "listener") {
	const bus = new EventBus();
	await loadExtensionFromFactory(
		pi => {
			pi.events.on("probe", async () => {
				throw failure;
			});
		},
		process.cwd(),
		bus,
		new ExtensionRuntime(),
		"<inline-probe>",
	);
	bus.emit("probe", {});
	await Bun.sleep(SETTLE_MS);
	console.log(JSON.stringify({ logged, unhandled: unhandled.map(named) }));
} else {
	const bound = bindExtensionFunction(
		async () => {
			throw failure;
		},
		{ recordExtensionFailure: () => {} },
	);
	void bound();
	const awaited = await bound().then(() => "resolved", named);
	await Bun.sleep(SETTLE_MS);
	console.log(JSON.stringify({ unhandled: unhandled.map(named), awaited }));
}
