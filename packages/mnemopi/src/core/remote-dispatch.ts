import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { dispatchWhenOpen } from "@oh-my-pi/pi-ai/utils/dispatch-hold";
import { FetchRefusedError } from "@oh-my-pi/pi-utils";
import { activeDispatchHold } from "./runtime-options";

/** The wait and the send of a request the instance makes with `fetch`, behind the host's hold. */
export interface RemoteDispatch {
	/** Waits until the host lets a request go. Await it before the request's time limit starts. */
	opened(): Promise<void>;
	/** `send` behind the hold: each attempt of a retry loop waits again, and goes out in the step the hold opens. */
	fetch: FetchImpl;
}

/**
 * Binds `send` to the active instance's hold. A hold that rejects fails the request with {@link FetchRefusedError},
 * which no retry repeats and which is no failure of the endpoint.
 */
export function remoteDispatch(send: FetchImpl): RemoteDispatch {
	const ask = activeDispatchHold();
	const hold =
		ask &&
		(() =>
			ask()?.catch((cause: unknown) => {
				throw new FetchRefusedError("The host's dispatch hold refused the request", { cause });
			}));
	return {
		opened: async () => hold?.(),
		fetch: (input, init) => dispatchWhenOpen(hold, init?.signal, () => send(input, init)),
	};
}
