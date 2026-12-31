import { vi } from "bun:test";
import * as natives from "@oh-my-pi/pi-natives";

/**
 * U+0378, an unassigned scalar, as a glyph no font covers. Whether an installed font maps it depends on the
 * machine (GNU Unifont maps it), so a test that needs a glyph no face covers calls {@link hideUncoveredGlyph}
 * first. `packages/coding-agent/test/helpers/uncovered-glyph.ts` holds a copy for that package's tests.
 */
export const UNCOVERED_GLYPH = "\u{378}";

/**
 * Make each snapcompact face lookup that includes {@link UNCOVERED_GLYPH} find no face, as on a machine whose
 * fonts map it nowhere. Every other lookup still reads the installed fonts. `vi.restoreAllMocks()` undoes it.
 */
export function hideUncoveredGlyph(): void {
	const resolve = natives.resolveSnapcompactFont;
	vi.spyOn(natives, "resolveSnapcompactFont").mockImplementation(chars =>
		chars.includes(UNCOVERED_GLYPH) ? Promise.resolve(null) : resolve(chars),
	);
}
