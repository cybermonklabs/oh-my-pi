// Throwaway probe for INFRA-8609: can an extension give a subagent an earlier session's conversation?
import { readdirSync } from "node:fs";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const SOURCE = /^sourceSession:\s*(\S+)/m;

export default function seance(pi: ExtensionAPI) {
	const omp = pi.pi;
	const calls = new Map<string, { task?: string }[]>();
	const loaded = new Map<string, Promise<any>>();

	const load = async (task: string) => {
		const path = SOURCE.exec(task)?.[1];
		if (!path) throw new Error("the task names no `sourceSession: <path>`");
		const entries = await omp.loadEntriesFromFile(path, undefined, { throwIfMissing: true });
		if (entries.length === 0) throw new Error(`no session in ${path}`);
		omp.migrateToCurrentVersion(entries);
		omp.applyToolResultPrunes(entries);
		omp.applyEntryPatches(entries);
		const { messages, models } = omp.buildSessionContext(entries.filter((e: any) => e.type !== "session") as any);
		return { messages, model: models.default, artifacts: path.replace(/\.jsonl$/, "") };
	};

	pi.on("tool_call", async (event, ctx) => {
		if (ctx.agent?.name === "seance") {
			// An address of a stored output in the old conversation means the source's file: `artifact://N` up to 18.18, `local://<name>` since.
			const input = event.input as any;
			const at = /^(artifact|local):\/\/([^:]+)(.*)$/.exec(input.path ?? "");
			const source = at && (await loaded.get(ctx.sessionManager.getSessionId()));
			if (!source) return;
			const file = at[1] === "local" ? `local/${at[2]}` : readdirSync(source.artifacts).find(name => name.startsWith(`${at[2]}.`));
			return file ? { input: { ...input, path: `${source.artifacts}/${file}${at[3]}` } } : { block: true, reason: `the source has no artifact ${at[2]}` };
		}
		if (event.toolName !== "task") return;
		const input = event.input as any;
		calls.set(event.toolCallId, input.tasks ?? [input]);
	});
	pi.on("before_subagent_spawn", async event => {
		if (event.agent !== "seance") return;
		try {
			const item = calls.get(event.parentToolCallId ?? "")?.[event.itemIndex ?? 0];
			const model = (await load(item?.task ?? "")).model;
			return model ? { model, note: "the source session's model" } : { block: true, reason: "the source names no model" };
		} catch (error) {
			return { block: true, reason: String(error) };
		}
	});
	pi.on("context", async (event, ctx) => {
		if (ctx.agent?.name !== "seance") return;
		const id = ctx.sessionManager.getSessionId();
		if (!loaded.has(id)) {
			const task = event.messages.map((m: any) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((c: any) => c.text ?? "").join(""))).find(t => SOURCE.test(t));
			loaded.set(id, load(task ?? ""));
		}
		return { messages: [...(await loaded.get(id)!).messages, ...event.messages] };
	});
}
