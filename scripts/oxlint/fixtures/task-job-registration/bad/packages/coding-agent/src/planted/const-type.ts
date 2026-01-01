// A task job whose type a constant spells, on a receiver not named for a manager: unowned, in a file not listed.
export function plantedRegister(jobs: Jobs, id: string): string {
	const kind = "task" as const;
	return jobs.register(kind, id, async () => "", {});
}
