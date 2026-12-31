import { describe, expect, it, vi } from "bun:test";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { inlineExtensionRunner, useSessionHarness } from "./helpers/agent-session-8";

const CARD = { customType: "note", content: "card", display: true, attribution: "agent" } as const;

describe("the promise of pi.sendMessage", () => {
	const harness = useSessionHarness();

	async function start(onLoad: (pi: ExtensionAPI) => void = () => {}) {
		let api: ExtensionAPI | undefined;
		const sessionManager = SessionManager.inMemory(harness.cwd);
		const extensionRunner = await inlineExtensionRunner(harness, sessionManager, pi => {
			api = pi;
			onLoad(pi);
		});
		const { session } = harness.create({ sessionManager, config: { extensionRunner } });
		const reported: string[] = [];
		await initializeExtensions(session, {
			reportSendError: (_action, error) => reported.push(error.message),
			reportRuntimeError: error => reported.push(error.error),
		});
		return { pi: api!, session, reported };
	}

	it("settles with the delivery", async () => {
		const { pi, session } = await start();
		const delivery = Promise.withResolvers<boolean>();
		vi.spyOn(session, "sendCustomMessage").mockReturnValueOnce(delivery.promise);
		let settled = false;
		const sent = Promise.resolve(pi.sendMessage(CARD)).then(() => {
			settled = true;
		});
		await Bun.sleep(5);
		expect(settled).toBe(false);
		delivery.resolve(true);
		await sent;
		expect(settled).toBe(true);
	});

	it("rejects with the failure, which the host reports too", async () => {
		const { pi, session, reported } = await start();
		vi.spyOn(session, "sendCustomMessage").mockRejectedValueOnce(new Error("no route"));
		await expect(Promise.resolve(pi.sendMessage(CARD))).rejects.toThrow("no route");
		expect(reported).toEqual(["no route"]);
	});

	it("lets a session_start handler await a send that waits for the handlers", async () => {
		const order: string[] = [];
		const { session, reported } = await start(pi => {
			pi.on("session_start", async () => {
				await pi.sendMessage(CARD);
				order.push("handler went on");
			});
		});
		expect(order).toEqual(["handler went on"]);
		expect(reported).toEqual([]);
		expect(JSON.stringify(session.agent.state.messages)).toContain("card");
	});
});
