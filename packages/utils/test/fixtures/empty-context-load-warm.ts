/**
 * The warm child of async-load-order.test.ts: pi-utils is first loaded by a static import at process start, outside
 * any store, as the CLI and its workers load it; then `empty-context-load-child.ts` runs its probe.
 */
import "@oh-my-pi/pi-utils";
import "./empty-context-load-child";
