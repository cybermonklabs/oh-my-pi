import { formatCoarseDuration } from "../modes/view-model/chrome/format";
import { parseSubcommand } from "../slash-commands/helpers/parse";
import type { GoalModeState } from "./state";

type GoalSubcommand = "set" | "show" | "pause" | "resume" | "drop" | "budget";

const GOAL_SUBCOMMANDS: Record<GoalSubcommand, true> = {
	set: true,
	show: true,
	pause: true,
	resume: true,
	drop: true,
	budget: true,
};
export const GOAL_ALREADY_ACTIVE = "Goal mode is already active. Use /goal to manage it, or /goal drop to start over.";
export const GOAL_RESUME_FIRST = "Resume the current goal first, or drop it before setting a new objective.";

export function parseGoalSubcommand(args: string): { sub: GoalSubcommand | undefined; rest: string } {
	const { verb, rest } = parseSubcommand(args);
	if (Object.hasOwn(GOAL_SUBCOMMANDS, verb)) return { sub: verb as GoalSubcommand, rest };
	return { sub: undefined, rest: args.trim() };
}

export function parseGoalBudget(raw: string): number | undefined | { error: string } {
	const trimmed = raw.trim().toLowerCase();
	if (trimmed === "off") return undefined;
	const parsed = Number.parseInt(trimmed, 10);
	if (!Number.isInteger(parsed) || parsed <= 0) return { error: "Goal budget must be a positive integer or `off`." };
	return parsed;
}

export function formatGoalDetails(state: GoalModeState): string {
	const { goal } = state;
	const used = goal.tokensUsed.toLocaleString();
	const budgetLine =
		goal.tokenBudget !== undefined
			? `${used} / ${goal.tokenBudget.toLocaleString()} (${Math.max(0, goal.tokenBudget - goal.tokensUsed).toLocaleString()} left)`
			: `${used} (no budget)`;
	return [
		`Objective: ${goal.objective}`,
		`Status: ${goal.status}${state.enabled ? "" : " (paused)"}`,
		`Tokens: ${budgetLine}`,
		`Time spent: ${formatCoarseDuration(goal.timeUsedSeconds * 1000)}`,
	].join("\n");
}
