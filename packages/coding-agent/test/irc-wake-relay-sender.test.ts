/**
 * The wake relay binds its sender once (`wakeRelaySender()` in task/executor.ts) and sends only through it, while a
 * worker installs its bus at boot (`IrcBus.installGlobal` in thread/services/agents.ts), which may come after the
 * bind. Each send goes to the bus installed when it is sent, not to the one installed when the sender was bound.
 */
import { afterEach, expect, test, vi } from "bun:test";
import { IrcBus, wakeRelaySender } from "@oh-my-pi/pi-coding-agent/irc/bus";

afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
});

test("a bound wake sender sends on the bus installed at each send, after a replacement too", async () => {
	const first = new IrcBus();
	const next = new IrcBus();
	const sentFirst = vi.spyOn(first, "send").mockResolvedValue({ to: "Peer", outcome: "injected" });
	const sentNext = vi.spyOn(next, "send").mockResolvedValue({ to: "Peer", outcome: "injected" });
	IrcBus.installGlobal(first);
	const sender = wakeRelaySender();
	await sender({ from: "Worker", to: "Peer", body: "before the replacement" });
	expect(sentFirst).toHaveBeenCalledTimes(1);
	expect(sentNext).toHaveBeenCalledTimes(0);
	IrcBus.installGlobal(next);
	await sender({ from: "Worker", to: "Peer", body: "after the replacement" });
	expect(sentFirst).toHaveBeenCalledTimes(1);
	expect(sentNext).toHaveBeenCalledTimes(1);
});
