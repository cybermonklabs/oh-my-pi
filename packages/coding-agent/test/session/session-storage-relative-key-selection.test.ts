import { expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { configs, fixture, transcript, X, Y } from "./session-storage-identity-fixture";
const ways = ["open", "closed", "set", "claim", "agent"] as const;
for (const [kind, url] of configs)
	for (const way of ways)
		for (const shape of ["collision", "abs-only", "missing", "cwd-relative", "cwd-absolute"] as const) {
			if (kind === "file" && shape === "collision") continue;
			it.skipIf(!url)(
				`relative-key KEY ${kind} ${way} ${shape}`,
				async () => {
					await using scope = new AsyncDisposableStack();
					const { tmp, storage, a, b, raw } = await fixture(scope, kind, url!);
					const originalCwd = process.cwd();
					scope.defer(() => process.chdir(originalCwd));
					process.chdir(a);
					const rel = "target.jsonl",
						absA = path.join(a, rel),
						absB = path.join(b, rel),
						start = tmp.join("start.jsonl");
					await storage.writeText(start, transcript(Y, originalCwd));
					let target: string, expected: string | undefined;
					if (shape === "collision") {
						await storage.writeText(rel, transcript(X, originalCwd));
						await storage.writeText(absA, transcript(Y, originalCwd));
						target = rel;
						expected = X;
					} else if (shape === "abs-only") {
						await storage.writeText(absA, transcript(X, originalCwd));
						target = absA;
						expected = X;
					} else if (shape === "missing") {
						target = absA;
						expected = undefined;
					} else {
						await storage.writeText(
							shape === "cwd-relative" && kind !== "file" ? rel : absA,
							transcript(X, originalCwd),
						);
						await storage.writeText(absB, transcript(Y, originalCwd));
						process.chdir(b);
						target = shape === "cwd-relative" && kind !== "file" ? rel : absB;
						expected = target === rel ? X : Y;
					}
					await storage.drain();
					let manager: SessionManager | undefined;
					const auth = createInMemoryAuthStorage();
					let error: string | undefined;
					try {
						if (way === "open" || way === "closed")
							manager = await SessionManager.open(rel, tmp.path(), storage, {
								suppressBreadcrumb: true,
								throwIfMissing: way === "closed",
							});
						else {
							manager = await SessionManager.open(start, tmp.path(), storage, { suppressBreadcrumb: true });
							if (way === "agent") {
								auth.keys.setRuntime("anthropic", "test-key");
								const model = getBundledModel("anthropic", "claude-sonnet-4-5");
								if (!model) throw Error("bundled model absent");
								const session = new AgentSession({
									agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [] } }),
									sessionManager: manager,
									settings: Settings.isolated(),
									modelRegistry: new ModelRegistry(auth, tmp.join("models.yml")),
									agentId: "Main",
								});
								expect(await session.switchSession(rel)).toBe(true);
							} else await manager.setSessionFile(rel, way === "claim" ? { claim: { waitMs: 0 } } : undefined);
						}
						if (shape === "missing" && way === "closed") throw Error("fail-closed open unexpectedly succeeded");
						const got = { id: manager.getSessionId(), file: manager.getSessionFile() };
						console.log("RELATIVE_KEY_KEY", JSON.stringify({ kind, way, shape, ...got, target, expected }));
						if (expected) expect(got.id).toBe(expected);
						else expect([X, Y]).not.toContain(got.id);
						expect(got.file).toBe(target);
						manager.appendMessage({ role: "user", content: "relative-key appended", timestamp: 2 });
						await manager.flush();
						console.log(
							"RELATIVE_KEY_KEY_AFTER",
							JSON.stringify({
								kind,
								way,
								shape,
								id: manager.getSessionId(),
								file: manager.getSessionFile(),
								targetAppended: (await raw(target))?.includes("relative-key appended"),
							}),
						);
						expect(await raw(target)).toContain("relative-key appended");
						if (kind !== "file" && target !== rel) expect(await raw(rel)).toBeUndefined();
						if (shape === "collision") {
							expect(await raw(absA)).not.toContain("relative-key appended");
							const absolute = await SessionManager.open(absA, tmp.path(), storage, {
								suppressBreadcrumb: true,
							});
							try {
								expect(absolute.getSessionId()).toBe(Y);
							} finally {
								await absolute.close();
							}
						}
						if (shape.startsWith("cwd-")) expect((await raw(absA)) ?? "").not.toContain("relative-key appended");
					} catch (e) {
						error = String(e);
						console.log("RELATIVE_KEY_KEY_ERROR", JSON.stringify({ kind, way, shape, error }));
						if (!(shape === "missing" && way === "closed" && /ENOENT|missing|empty|not found/i.test(error)))
							throw e;
						expect(await raw(absA)).toBeUndefined();
						if (kind !== "file") expect(await raw(rel)).toBeUndefined();
					} finally {
						await manager?.close();
						auth.close();
						AsyncJobManager.resetForTests();
					}
				},
				60000,
			);
		}
