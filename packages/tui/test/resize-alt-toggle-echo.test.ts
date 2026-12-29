import { describe, expect, it } from "bun:test";
import { Vt } from "./driver-output/vt";

describe("stopping during Warp's in-place resize", () => {
	it("places the shell prompt below the final content even when the drag moved the real cursor", () => {
		const vt = new Vt({ columns: 40, rows: 12, warp: () => true, inPlaceResize: () => true });
		const frame = {
			viewport: Array.from({ length: 8 }, (_, i) => `row-${i}`),
			cursor: { row: 7, col: 4 },
		};
		vt.present(frame);
		vt.resize(40, 20);
		// Host.stop() holds its transcript-flush frame while a resize is quiet.
		vt.writer.hold(frame);
		vt.term.write("\x1b[3;5H");
		vt.writer.stop();
		expect(vt.term.cursor).toMatchObject({ x: 0, y: 8, visible: true });
		expect(vt.screen().slice(0, 8)).toEqual(frame.viewport);
	});
});
