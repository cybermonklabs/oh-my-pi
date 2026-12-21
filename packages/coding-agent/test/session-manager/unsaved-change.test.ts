import { describe, expect, it, spyOn } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "./helpers";

describe("SessionManager.holdsUnsavedChange", () => {
	it("holds a fork of a saved session as unsaved from the step that made it until its whole write lands", async () => {
		using tempDir = TempDir.createSync("@pi-unsaved-fork-");
		const session = SessionManager.create(tempDir.path(), tempDir.path());
		session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		const unsavedBefore = session.holdsUnsavedChange();

		const writeLinesAtomic = FileSessionStorage.prototype.writeLinesAtomic;
		const reached = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		const held = spyOn(FileSessionStorage.prototype, "writeLinesAtomic").mockImplementation(async function (
			this: FileSessionStorage,
			...args
		) {
			reached.resolve();
			await released.promise;
			return writeLinesAtomic.apply(this, args);
		});
		try {
			const forking = session.fork();
			await reached.promise;
			const unsavedWhileHeld = session.holdsUnsavedChange();
			released.resolve();
			const forked = await forking;

			expect({
				unsavedBefore,
				unsavedWhileHeld,
				forked: forked !== undefined && forked.newSessionFile !== forked.oldSessionFile,
				unsavedAfter: session.holdsUnsavedChange(),
			}).toEqual({ unsavedBefore: false, unsavedWhileHeld: true, forked: true, unsavedAfter: false });
		} finally {
			held.mockRestore();
		}
	});
});
