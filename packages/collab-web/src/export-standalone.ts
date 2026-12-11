/** React tool cards and session traces included by the hosted export viewer generator. */
import { stringifyJsonIteratively } from "@oh-my-pi/pi-utils/json";
import "./tool-render/standalone";
import "./trace-render/standalone";

declare global {
	var ompJson: { stringifyJsonIteratively: typeof stringifyJsonIteratively };
}

globalThis.ompJson = { stringifyJsonIteratively };
