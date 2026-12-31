/**
 * A child process of async-load-order.test.ts. It loads pi-utils' async module inside a store of a first host
 * caller's, through Bun's synchronous loader, as a host that requires it lazily would. Run as is, that is the module's
 * first load (the cold child); `empty-context-load-warm.ts` loads pi-utils by a static import at process start first
 * (the warm child), and the load here then returns that module. Then a later caller, inside its own store, arms one
 * timer through `inEmptyContext`, as the idle-park timer is armed, and one directly (the control). It prints one JSON
 * line: the store each timer's callback ran in.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import * as url from "node:url";
import type * as AsyncModule from "@oh-my-pi/pi-utils/async";

const storage = new AsyncLocalStorage<{ id: string }>();
// The module's own file: the package's exports name no `require` condition.
const asyncModule = url.fileURLToPath(import.meta.resolve("@oh-my-pi/pi-utils/async"));
const { inEmptyContext } = storage.run({ id: "first-host-caller" }, () => require(asyncModule) as typeof AsyncModule);

const timer = Promise.withResolvers<string | null>();
const control = Promise.withResolvers<string | null>();
storage.run({ id: "arming-caller" }, () => {
	inEmptyContext(() => setTimeout(() => timer.resolve(storage.getStore()?.id ?? null), 1));
	setTimeout(() => control.resolve(storage.getStore()?.id ?? null), 1);
});
const seen = { timer: await timer.promise, control: await control.promise };
await Bun.write(Bun.stdout, JSON.stringify(seen));
process.exit(0);
