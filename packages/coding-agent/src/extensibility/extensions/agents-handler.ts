import * as path from "node:path";
import { sendOperatorMessage } from "../../registry/agent-chat";
import { AgentLifecycleManager } from "../../registry/agent-lifecycle";
import {
	type AgentRef,
	AgentRegistry,
	bareAgentId,
	collectAgentFamily,
	MAIN_AGENT_ID,
} from "../../registry/agent-registry";
import { isSessionTreeRef, registerPersistedSubagents } from "../../registry/persisted-agents";
import type { AgentSession } from "../../session/agent-session";
import type { ExtensionActions, ExtensionAgentInfo } from "./types";

function toExtensionAgentInfo(ref: AgentRef): ExtensionAgentInfo {
	return {
		id: ref.id,
		status: ref.status,
		kind: ref.kind,
		...(ref.sessionFile === null ? {} : { sessionFile: ref.sessionFile }),
	};
}

/**
 * The `pi.agents` actions of `session`, limited to its own agent and that agent's registry descendants: a subagent's
 * name is unique only within its session's tree, and a host can run several top-level sessions in one process (ACP).
 *
 * The actions stay installed across `/new` and a session switch, so they read the session's transcript on each call.
 */
export function createExtensionAgentActions(
	session: Pick<AgentSession, "getAgentId" | "sessionManager">,
): Required<Pick<ExtensionActions, "agentsList" | "agentsGet" | "agentsEnsureLive" | "agentsPrompt">> {
	const registry = AgentRegistry.global();
	const ownAgentId = (): string => session.getAgentId() ?? MAIN_AGENT_ID;
	const isOwnSessionFile = (file: string): boolean => {
		const own = session.sessionManager.getSessionFile();
		return own !== undefined && path.resolve(file) === path.resolve(own);
	};
	const familyRefs = (): AgentRef[] => {
		const family = collectAgentFamily(registry, ownAgentId());
		return registry.list().filter(ref => family.has(ref.id));
	};
	/**
	 * The agent `id` names. An agent of an earlier transcript stays in the family after `/new` or a switch and can hold
	 * the bare name, so an agent of that name in the current transcript's tree comes first.
	 */
	const resolve = (id: string): AgentRef | undefined => {
		const refs = familyRefs();
		const named = refs.filter(ref => bareAgentId(ref.id, ref.parentId) === id);
		const sessionFile = session.sessionManager.getSessionFile();
		return (
			(sessionFile === undefined ? undefined : named.find(ref => isSessionTreeRef(ref, sessionFile))) ??
			refs.find(ref => ref.id === id) ??
			named[0]
		);
	};
	const notVisible = (id: string): Error => new Error(`Agent "${id}" is not visible to this session.`);
	return {
		agentsList: () => familyRefs().map(toExtensionAgentInfo),
		agentsGet: id => {
			const ref = resolve(id);
			return ref && toExtensionAgentInfo(ref);
		},
		agentsEnsureLive: async (id, options) => {
			const parentSessionFile = options?.parentSessionFile;
			// Only this session's own transcript: a scan of any other would add that session's agents to this family.
			if (parentSessionFile !== undefined && isOwnSessionFile(parentSessionFile)) {
				const known = resolve(id);
				if (!known || !isSessionTreeRef(known, parentSessionFile)) {
					await registerPersistedSubagents(registry, parentSessionFile, {
						rootParentId: ownAgentId(),
						shouldContinue: () => isOwnSessionFile(parentSessionFile),
						storage: session.sessionManager.getStorage(),
					});
					// The session moved on during the scan: the reviver reads the live session, so it would reopen an
					// agent the caller named by the transcript that was left in the next session's directory and settings.
					if (!isOwnSessionFile(parentSessionFile)) throw notVisible(id);
				}
			}
			const target = resolve(id);
			if (!target) throw notVisible(id);
			await AgentLifecycleManager.global().ensureLive(target.id);
			const live = registry.get(target.id);
			if (!live) throw new Error(`agent ${id} not in registry after revive`);
			return toExtensionAgentInfo(live);
		},
		agentsPrompt: async (id, text, options) => {
			const target = resolve(id);
			if (!target) throw notVisible(id);
			await sendOperatorMessage(target.id, text, {
				lifecycle: AgentLifecycleManager.global(),
				prompt: (live, body) =>
					live.prompt(body, { streamingBehavior: options?.deliverAs ?? "steer", throwOnDrop: true }),
			});
		},
	};
}
