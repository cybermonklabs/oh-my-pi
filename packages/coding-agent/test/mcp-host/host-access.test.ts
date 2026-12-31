import { afterEach, describe, expect, it, vi } from "bun:test";
import * as daemonClientModule from "@oh-my-pi/pi-coding-agent/daemon/client";
import type { DaemonClient } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { holdSharedMcp, mcpHostAccess } from "@oh-my-pi/pi-coding-agent/mcp/host/access";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";

/** A running daemon whose `mcp` module advertises `version`. */
function daemonAdvertising(version: number): DaemonClient {
	return {
		welcome: { v: 1, daemon: { pid: 1, build: "stub", startedAt: 0 }, caps: { mcp: version } },
	} as unknown as DaemonClient;
}

describe("mcpHostAccess", () => {
	let release: (() => void) | undefined;

	afterEach(async () => {
		release?.();
		release = undefined;
		vi.restoreAllMocks();
		await disposeLocalMcpHost();
	});

	// A version 1 host follows a redirect of a tools/call and reports no requestSent, so a session on it could
	// send a call again that already ran. Versions 2 to 5 belong to other builds.
	it.each([
		[1, false],
		[5, false],
		[6, true],
	] as const)("with sharing on, uses a daemon whose mcp module is version %d: %p", async (version, shared) => {
		release = holdSharedMcp(true).release;
		vi.spyOn(daemonClientModule, "daemonClient").mockResolvedValue(daemonAdvertising(version));

		expect((await mcpHostAccess()).shared).toBe(shared);
	});
});
