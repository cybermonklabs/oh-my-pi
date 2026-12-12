import type { WireFrame } from "./raw-rpc";

/** Every original ticket has received its terminal frame. */
export function terminal(frames: readonly WireFrame[], ids: readonly string[]): boolean {
	return ids.every(id => frames.some(frame => frame.type === "prompt_result" && frame.id === id));
}
