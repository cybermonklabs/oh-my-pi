/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Child of `signal-exit.test.ts`, run under a real pty: a host on the process terminal with OMP's process
 * handlers, whose transcript of `argv[2]` settled blocks retires into terminal history a few blocks per frame
 * (a block takes 4 ms to paint, a frame retires about 32 ms of them, frames are 250 ms apart), as a resumed
 * session's does. The test stops it with SIGTERM while blocks still wait for their frame.
 */
import { createSurface, startHost } from "@oh-my-pi/pi-tui";
import { settle } from "@oh-my-pi/pi-tui/surface";
import { defineRolePainter } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { installProcessHandlers } from "@oh-my-pi/pi-utils/postmortem";

defineRolePainter("rows", "test.slow-block", node => {
	const until = performance.now() + 4;
	while (performance.now() < until) {}
	return { rows: (node.props() as { lines: readonly string[] }).lines };
});

installProcessHandlers();
const theme = loadThemeSync("dark");
const blocks = Array.from({ length: Number(process.argv[2]) }, (_, i) => (
	<rows key={`b${i}`} role="test.slow-block" lines={[`block ${i} start`, `block ${i} body`, `block ${i} end`]} />
));
const surface = createSurface(() => ({ main: blocks }));
for (const node of surface.main()) settle(node);
await startHost({ surface, theme: () => theme, native: false, frameInterval: 250 });
