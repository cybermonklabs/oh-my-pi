import { logger } from "@oh-my-pi/pi-utils";
import type { RpcEndpoint, RpcFrame } from "./rpc";

/** What {@link subagentWorkerEndpoint} needs from the worker that hosts it. */
export interface SubagentWorkerEndpointOptions {
	/** Send one frame to main. */
	post(frame: RpcFrame): void;
	/** Attach the frame handler; returns a detach function. */
	listen: RpcEndpoint["listen"];
	/** End the worker with `code`. */
	exit(code: number): void;
}

/**
 * A subagent worker's end of its link to main. When the link abandons it (a reply no form of which could be sent,
 * which main would wait for forever), it ends the worker, so that main sees the exit, closes the link and fails every
 * call it waits for here.
 */
export function subagentWorkerEndpoint(options: SubagentWorkerEndpointOptions): RpcEndpoint {
	return {
		send: frame => options.post(frame),
		listen: options.listen,
		abandon: reason => {
			try {
				logger.error("Subagent worker could not reply to main; ending the worker", { reason });
			} finally {
				options.exit(1);
			}
		},
	};
}
