import { vi } from "bun:test";
import * as os from "node:os";
import { github } from "@oh-my-pi/pi-coding-agent/utils/github";

/**
 * Fixes the two host facts that changed the append-only control snapshots between hosts to
 * the values of the workstation that recorded them: kernel release 4.19.0-gvisor, and no `gh`
 * on PATH. The `<workstation>` block renders `os.release()`, and the `issue://` scheme line
 * appears only when `github.available()` finds `gh`. The inventory test and its restart
 * subprocess both call this, so each process builds requests from the same facts.
 * Call the returned function in a `finally` to restore the real host.
 */
export function pinSnapshotHost(): () => void {
	const spies: Array<{ mockRestore(): void }> = [
		vi.spyOn(os, "release").mockReturnValue("4.19.0-gvisor"),
		vi.spyOn(github, "available").mockReturnValue(false),
	];
	return () => {
		for (const spy of spies) spy.mockRestore();
	};
}
