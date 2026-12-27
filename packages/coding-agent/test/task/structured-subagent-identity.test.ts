/**
 * Which ids a spawn may open as a new transcript: only the one it allocated itself, or one its caller allocated
 * and says so. An id named from outside is not allocated, whatever its spelling, and whatever an allocator of this
 * session handed out earlier, so a spawn under it reads and resumes whatever the store holds there.
 */
import { expect, it } from "bun:test";
import { AgentOutputManager } from "@oh-my-pi/pi-coding-agent/task/output-manager";
import {
	reserveStructuredSubagentId,
	reserveStructuredSubagentIdentity,
} from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";

function toolSession(artifactsDir: string): ToolSession {
	return {
		cwd: artifactsDir,
		getArtifactsDir: () => artifactsDir,
		getSessionFile: () => null,
		agentOutputManager: new AgentOutputManager(() => artifactsDir),
	} as unknown as ToolSession;
}

it("counts only this spawn's own allocation, not the id's history", async () => {
	const dir = TempDir.createSync("@omp-structured-identity-");
	try {
		const session = toolSession(dir.path());

		// This spawn's own allocation, taken through the reserve call itself.
		const allocated = await reserveStructuredSubagentIdentity(session, { label: "Probe" });
		expect(allocated).toEqual({ id: "Probe", allocated: true });

		// A caller that reserved the id up front through the production helper, as a work pool, the eval bridge and
		// cleanse do, and hands it to its spawn: the reservation is still the spawn's to claim.
		const preReserved = await reserveStructuredSubagentId(session, { label: "Pooled" });
		expect(await reserveStructuredSubagentIdentity(session, { id: preReserved })).toEqual({
			id: "Pooled",
			allocated: true,
		});
		// A caller that allocated the id up front and hands it back: the allocator says this spawn owns it, once.
		const reserved = await (session.agentOutputManager as AgentOutputManager).allocate("Worker");
		expect(await reserveStructuredSubagentIdentity(session, { id: reserved })).toEqual({
			id: "Worker",
			allocated: true,
		});
		// The same id a second time: its allocation is spent, so a spawn under it opens as always.
		expect(await reserveStructuredSubagentIdentity(session, { id: reserved })).toEqual({
			id: "Worker",
			allocated: false,
		});
		// An id named from outside, and the id of a transcript this process allocated earlier: neither is this
		// spawn's own allocation, and no word from the caller can make it one.
		expect(await reserveStructuredSubagentIdentity(session, { id: "NamedByItsCaller" })).toEqual({
			id: "NamedByItsCaller",
			allocated: false,
		});
		expect(await reserveStructuredSubagentIdentity(session, { id: allocated.id })).toEqual({
			id: "Probe",
			allocated: false,
		});
	} finally {
		dir.removeSync();
	}
});
