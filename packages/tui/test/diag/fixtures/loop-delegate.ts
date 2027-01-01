import { beginLoopDelegate, endLoopDelegate } from "@oh-my-pi/pi-utils";

const loopDelegate = beginLoopDelegate();

/** Stands in for a store whose record read blocks the loop for whoever asked for the record. */
export function loadRecordInDelegateProbe(ms: number): number {
	const end = performance.now() + ms;
	let acc = 0;
	while (performance.now() < end) {
		for (let i = 0; i < 1_000; i++) acc += Math.sqrt(i + (acc % 7));
	}
	return acc;
}

endLoopDelegate(loopDelegate);
