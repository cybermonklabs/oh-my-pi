/**
 * The welcome card under reduced motion.
 */
import { expect, test } from "bun:test";
import { createRoot, jsx, resolveChildren } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import "../../../src/ui/styles/welcome";
import { Welcome } from "../../../src/ui/welcome/welcome";

test("reduce motion settles the welcome intro and freezes the new-tip rainbow", () => {
	createRoot(dispose => {
		try {
			const env = staticEnvironment(loadThemeSync("dark"), { now: 0, reduceMotion: true });
			const root = resolveChildren(
				jsx(Welcome, {
					version: () => "1.0.0",
					update: () => null,
					tip: () => "A new feature [NEW]",
					keys: () => ({ preset: "unicode", platform: "darwin" }),
					introStart: () => 0,
				}),
			)()[0]!;
			const first = renderBlock(root, 100, { env }).rows;
			env.setNow(750);
			expect(renderBlock(root, 100, { env }).rows).toEqual(first);
			env.setReduceMotion(false);
			expect(renderBlock(root, 100, { env }).rows).not.toEqual(first);
		} finally {
			dispose();
		}
	});
});
