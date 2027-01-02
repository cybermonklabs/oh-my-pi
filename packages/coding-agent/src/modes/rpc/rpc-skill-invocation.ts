/**
 * The `/skill:<name>` invocation RPC prompts use, shared with extension
 * `sendUserInput`. A leaf module: the extension action builders import it, and
 * importing `rpc-mode` from there would load the slash-command registry
 * while it is still initializing.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import {
	type BuiltSkillPromptMessage,
	loadSkillPrompt,
	parseSkillInvocation,
	type Skill,
	type SkillPromptInput,
	type SkillRediscoverySource,
} from "../../extensibility/skills";
import type { AgentSession } from "../../session/agent-session";
import type { InputOrigin, PromptOptions, QueuedInputAdmission } from "../../session/agent-session-types";
import { bindInputLifetime, inputLifetimeFor } from "../../session/input-lifetime";
import { createSkillPromptMessage } from "../skill-command";

export type RpcSkillCommandSession = Pick<
	AgentSession,
	"buildUserSkillPrompt" | "renderUserSkillPrompt" | "promptCustomMessage" | "skills" | "skillsSettings"
> &
	SkillRediscoverySource;

export interface RpcSkillInvocation extends SkillPromptInput {
	skill: Skill;
}

/**
 * Fast in-memory pre-check for a skill invocation: settings gate, text shape,
 * and skill lookup. Returns null when the message is not a runnable skill
 * command. Performs no I/O — safe to run on the RPC serial queue.
 */
export function resolveRpcSkillInvocation(session: RpcSkillCommandSession, text: string): RpcSkillInvocation | null {
	if (!session.skillsSettings?.enableSkillCommands) return null;
	const parsed = parseSkillInvocation(text, [text]);
	if (!parsed) return null;
	const { name, ...input } = parsed;
	const skill = session.skills.find(candidate => candidate.name === name);
	return skill ? { skill, ...input } : null;
}

/** Options for {@link runRpcSkillCommand}. */
export interface RpcSkillCommandOptions {
	/** How the skill prompt queues while the agent is streaming (default: steer). */
	streamingBehavior?: "steer" | "followUp" | "aside";
	/** The skill prompt message, when the caller has already built it. */
	prebuilt?: BuiltSkillPromptMessage;
	/** Called once the session admits the prompt. */
	onPromptAdmitted?: () => void;
	/** Called before each claim of the skill prompt's own run (see `PromptOptions.onRunClaim`). */
	onRunClaim?: () => void;
	/** Called with the messages admitted to a pending queue. */
	onPromptQueued?: (queued: readonly AgentMessage[]) => void;
	/** Images sent after the skill prompt text. */
	images?: ImageContent[];
	/** Caller correlation id recorded as `tag` on the skill prompt message. */
	tag?: string;
	/** Owns this input's effects until the skill opens a run or enters a queue. */
	inputAdmission?: QueuedInputAdmission;
	/** Track a tagged invocation that started its file read without a competing run. */
	prepareInput?: PromptOptions["prepareInput"];
	/** Marks input from a person or a client. */
	origin?: InputOrigin;
	/** Reject with `PromptDroppedError` on a drop other than an input withdrawal (default: true). */
	throwOnDrop?: boolean;
	/** See {@link PromptOptions.assertInputCurrent}. Also checked before the skill renders its arguments. */
	assertInputCurrent?: PromptOptions["assertInputCurrent"];
}

/**
 * Slow half of a skill invocation: builds the skill prompt message (file I/O)
 * and dispatches it through the full prompt pipeline (usage preflight,
 * compaction checks, provider calls). Resolves once the turn is scheduled.
 * Must not run on the RPC serial queue's response path — register it with
 * watchAndReportPromptResult and answer the command once it is admitted.
 */
export async function runRpcSkillCommand(
	session: RpcSkillCommandSession,
	invocation: RpcSkillInvocation,
	options: RpcSkillCommandOptions = {},
): Promise<boolean> {
	const {
		streamingBehavior = "steer",
		prebuilt,
		onPromptAdmitted,
		onRunClaim,
		onPromptQueued,
		images,
		tag,
		origin,
		prepareInput,
		throwOnDrop = true,
		assertInputCurrent,
	} = options;
	const lifetime = inputLifetimeFor(options);
	let inputAdmission = options.inputAdmission;
	if (inputAdmission?.withdrawn) return false;
	let built = prebuilt;
	if (!built && (inputAdmission || prepareInput || assertInputCurrent || lifetime)) {
		inputAdmission ??= prepareInput?.(false);
		const finishSkillRead = options.inputAdmission ? undefined : inputAdmission?.trackSkillRead();
		const isCurrent = () => !inputAdmission?.withdrawn && lifetime?.isCurrent() !== false;
		const loaded = await loadSkillPrompt(invocation.skill, session, isCurrent)
			.catch(async error => {
				if (lifetime) await lifetime.waitForSelection();
				if (isCurrent()) throw error;
			})
			.finally(() => finishSkillRead?.());
		if (lifetime) await lifetime.waitForSelection();
		if (!loaded || !isCurrent()) return false;
		// Rendering authorizes the arguments' model tags in the session: never in one that replaced the input's.
		assertInputCurrent?.();
		built = await session.renderUserSkillPrompt(loaded.skill, invocation, loaded.body, inputAdmission, lifetime);
	}
	built ??= await session.buildUserSkillPrompt(invocation.skill, invocation);
	if (lifetime) await lifetime.waitForSelection();
	if (inputAdmission?.withdrawn || lifetime?.isCurrent() === false) return false;
	const message = createSkillPromptMessage(built, images);
	return session.promptCustomMessage(
		tag === undefined ? message : { ...message, tag },
		bindInputLifetime(
			{
				streamingBehavior,
				queueChipText: built.details.prompt,
				onPromptAdmitted,
				onRunClaim,
				onPromptQueued,
				throwOnDrop,
				origin,
				inputAdmission,
				assertInputCurrent,
			},
			lifetime,
		),
	);
}
