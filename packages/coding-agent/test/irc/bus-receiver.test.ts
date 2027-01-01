import { describe, expect, it } from "bun:test";
import { IrcBus } from "../../src/irc/bus";
import { AgentRegistry } from "../../src/registry/agent-registry";

describe("IrcBus receivers", () => {
	function busWithRemoteAgent(): IrcBus {
		return new IrcBus(registryWithRemoteAgent());
	}

	function registryWithRemoteAgent(): AgentRegistry {
		const registry = new AgentRegistry();
		registry.register({ id: "Remote", displayName: "Remote", kind: "sub", session: null, status: "running" });
		return registry;
	}

	it("allows one receiver per agent, and a stale detach leaves its successor attached", async () => {
		const bus = busWithRemoteAgent();
		const taken: string[] = [];
		const detachFirst = bus.attachReceiver("Remote", message => {
			taken.push(`first:${message.body}`);
		});
		expect(() => bus.attachReceiver("Remote", () => {})).toThrow("already has a message receiver");

		detachFirst();
		bus.attachReceiver("Remote", message => {
			taken.push(`second:${message.body}`);
		});
		detachFirst();
		expect(bus.hasReceiver("Remote")).toBe(true);
		expect((await bus.send({ from: "Main", to: "Remote", body: "hi" })).outcome).toBe("injected");
		expect(taken).toEqual(["second:hi"]);
	});

	it("hands an operator message to the receiver without mail, send marks or relay", async () => {
		const registry = registryWithRemoteAgent();
		const bus = new IrcBus(registry);
		const taken: { from: string; to: string; body: string }[] = [];
		bus.attachReceiver("Remote", message => {
			if (message.body === "no") throw new Error("refused");
			taken.push({ from: message.from, to: message.to, body: message.body });
		});

		await bus.handToReceiver("Remote", { from: "@user", body: "hello" });
		await expect(bus.handToReceiver("Remote", { from: "@user", body: "no" })).rejects.toThrow("refused");
		await expect(bus.handToReceiver("Nobody", { from: "@user", body: "x" })).rejects.toThrow("no message receiver");

		expect(taken).toEqual([{ from: "@user", to: "Remote", body: "hello" }]);
		expect(bus.take("Remote", undefined, registry.get("Remote")?.address)).toBeUndefined();
		expect(bus.lastMessageAt("@user", "Remote")).toBeUndefined();
	});

	it("gives the agent that took the id after the receiver's agent registered nothing through that receiver", async () => {
		const registry = new AgentRegistry();
		const first = registry.register({
			id: "Remote",
			displayName: "Remote",
			kind: "sub",
			session: null,
			status: "running",
		});
		registry.unregister("Remote");
		registry.register({ id: "Remote", displayName: "Remote", kind: "sub", session: null, status: "running" });
		const bus = new IrcBus(registry);
		const taken: string[] = [];
		bus.attachReceiver("Remote", message => void taken.push(message.body), first.address);

		expect(await bus.send({ from: "Main", to: "Remote", body: "for the new agent" })).toMatchObject({
			outcome: "failed",
			error: expect.stringContaining("now names another agent"),
		});
		expect(taken).toEqual([]);
	});

	it("reads for the agent that holds the id as the receiver attaches when no reader is given", async () => {
		const registry = new AgentRegistry();
		registry.register({ id: "Remote", displayName: "Remote", kind: "sub", session: null, status: "running" });
		registry.unregister("Remote");
		registry.register({ id: "Remote", displayName: "Remote", kind: "sub", session: null, status: "running" });
		const bus = new IrcBus(registry);
		const taken: string[] = [];
		bus.attachReceiver("Remote", message => void taken.push(message.body));

		expect((await bus.send({ from: "Main", to: "Remote", body: "hi" })).outcome).toBe("injected");
		expect(taken).toEqual(["hi"]);
	});

	it("falls back to session delivery once detached", async () => {
		const bus = busWithRemoteAgent();
		bus.attachReceiver("Remote", () => {})();
		expect(bus.hasReceiver("Remote")).toBe(false);
		expect(await bus.send({ from: "Main", to: "Remote", body: "hi" })).toMatchObject({
			outcome: "failed",
			error: 'Agent "Remote" has no live session.',
		});
	});
});
