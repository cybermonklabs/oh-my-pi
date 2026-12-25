/** React tool cards and session traces included by the hosted export viewer generator. */
import { stringifyJsonIteratively } from "@oh-my-pi/pi-utils/json";
import "./tool-render/standalone";
import "./trace-render/standalone";
import { shortenEmbeddedPaths } from "./tool-render/util";

declare global {
	var ompJson: { stringifyJsonIteratively: typeof stringifyJsonIteratively };
	var ompShortenEmbeddedPaths: typeof shortenEmbeddedPaths;
}

globalThis.ompJson = { stringifyJsonIteratively };
globalThis.ompShortenEmbeddedPaths = shortenEmbeddedPaths;
