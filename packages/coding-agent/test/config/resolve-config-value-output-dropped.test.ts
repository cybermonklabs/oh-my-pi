import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as piNatives from "@oh-my-pi/pi-natives";
import { runShellCommand } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";

/** Stubs the embedded shell, which runs a command-backed value on Windows: it writes `secret-value` and ends with `result`. */
function stubShell(result: piNatives.ShellRunResult) {
	return vi.spyOn(piNatives, "executeShell").mockImplementation((_options, onChunk) => {
		onChunk?.(null, "secret-value\n");
		return Promise.resolve(result);
	});
}

describe("a command-backed config value on Windows whose output the shell dropped", () => {
	const platform = Object.getOwnPropertyDescriptor(process, "platform");

	beforeEach(() => {
		if (!platform) throw new Error("process.platform descriptor is unavailable");
		Object.defineProperty(process, "platform", { ...platform, value: "win32" });
	});

	afterEach(() => {
		if (platform) Object.defineProperty(process, "platform", platform);
		vi.restoreAllMocks();
	});

	// Failure mode: a key or token cut short by the dropped output is used as the whole value.
	it("is not resolved", async () => {
		const shell = stubShell({ exitCode: 0, cancelled: false, timedOut: false, outputDropped: true });
		expect(await runShellCommand("print-secret", 5_000, process.cwd())).toBeUndefined();
		expect(shell).toHaveBeenCalled();
	});

	it("resolves to the command's output when the shell dropped nothing", async () => {
		const shell = stubShell({ exitCode: 0, cancelled: false, timedOut: false });
		expect(await runShellCommand("print-secret", 5_000, process.cwd())).toBe("secret-value");
		expect(shell).toHaveBeenCalled();
	});
});
