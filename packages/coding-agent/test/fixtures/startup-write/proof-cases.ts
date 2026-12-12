import { STARTUP_ADMISSION_CASES, type StartupProbeConfig } from "./inventory";
import { RPC_LIFECYCLE_SCENARIOS, RPC_SCENARIOS, type RpcScenario } from "./rpc-scenarios";

export interface ProofCase {
	row: string;
	stimulus: string;
	route: string;
	rpc?: RpcScenario;
	config?: Partial<StartupProbeConfig>;
}

const HOST_STATES: ProofCase[] = [
	{
		row: "S01",
		stimulus: "sdk",
		route: "session_start sendStartupMessage on a fresh persistent SessionManager",
		config: { fresh: true },
	},
	{
		row: "S03",
		stimulus: "sdk",
		route: "refused append → product recovery timer → original SDK prompt",
		config: { fault: "refuse" },
	},
	{
		row: "S04",
		stimulus: "sdk",
		route: "committed append/lost acknowledgement → authoritative product recovery",
		config: { fault: "lost-ack" },
	},
	{
		row: "S05",
		stimulus: "sdk",
		route: "repeated backing refusal → single-flight capped product recovery",
		config: { fault: "backoff" },
	},
	{
		row: "S08",
		stimulus: "replace-fork",
		route: "AgentSession.fork cancels held input before manager drain",
		config: { endsSession: true },
	},
	{
		row: "S14",
		stimulus: "relocate",
		route: "clean writer close and claim refusal → product sibling relocation → refused startup publication → product recovery and original SDK input",
		config: { fault: "refuse" },
	},
	{
		row: "S14",
		stimulus: "move-same-bucket",
		route: "AgentSession.moveSession(newCwd, current session dir) with input held while the startup write is pending",
	},
	{
		row: "S14",
		stimulus: "move-changed-bucket",
		route: "AgentSession.moveSession(newCwd) to its default bucket with input held while the startup write is pending",
	},
	{
		row: "S14",
		stimulus: "project-adopt",
		route: "project adoption (applyMoveControl/adoptProjectJournal/mv): source surface search; unreachable when every route is absent",
	},
	{
		row: "S15",
		stimulus: "sdk",
		route: "session_start acquires a real receipt independently of the held write and startup send drain",
	},
	{ row: "S16", stimulus: "print-startup", route: "runPrintMode startup extension turn then initial input" },
	{
		row: "S16",
		stimulus: "print-startup-control",
		route: "ordinary runPrintMode startup drain control",
		config: { noBarrier: true, stimulus: "print-startup" },
	},
	{
		row: "S17",
		stimulus: "nonpersistent",
		route: "sendStartupMessage explicit inMemory refusal; pending input aborted",
	},
	{
		row: "S17",
		stimulus: "nonpersistent-control",
		route: "ordinary inMemory public prompt",
		config: { noBarrier: true, stimulus: "nonpersistent" },
	},
];

/** I: primary-turn admission inventory; S: startup write/session states; P: RPC prompt ownership and lifecycle. */
export const PROOF_ROWS = [
	...Array.from({ length: 10 }, (_, index) => `I${String(index + 1).padStart(2, "0")}`),
	...Array.from({ length: 17 }, (_, index) => `S${String(index + 1).padStart(2, "0")}`),
	...Array.from({ length: 9 }, (_, index) => `P${String(index + 1).padStart(2, "0")}`),
];

export function selectProofCases(row: string, legacy: boolean): ProofCase[] {
	if (row !== "all" && !PROOF_ROWS.includes(row))
		throw new Error(`Unknown proof row ${row}; expected all or ${PROOF_ROWS.join(", ")}`);
	if (legacy) {
		if (row !== "S02") throw new Error("The legacy control supports only --case S02");
		return [
			{ row: "S02", stimulus: "rpc", route: "base sendMessage → native input hook timeout → original RPC prompt" },
		];
	}
	const cases: ProofCase[] = [
		...STARTUP_ADMISSION_CASES,
		...STARTUP_ADMISSION_CASES.map(item => ({ ...item, row: "S02" })),
		...HOST_STATES,
		...STARTUP_ADMISSION_CASES.map(item => ({ ...item, row: "S13", config: { noBarrier: true } })),
	];
	for (const scenario of [...RPC_SCENARIOS, ...RPC_LIFECYCLE_SCENARIOS]) {
		for (const proofRow of scenario.rows) {
			const noBarrier =
				(scenario.scenario?.startsWith("no-barrier") ?? false) ||
				(proofRow === "S13" && scenario.rows.includes("P08"));
			cases.push({
				row: proofRow,
				stimulus: scenario.name,
				route: `runRpcMode raw JSONL: ${scenario.name}`,
				rpc: scenario,
				config: {
					// Keep a named no-barrier variant (its hook or setup fault); only the S13 copy of a
					// barrier scenario collapses to the plain no-barrier host.
					scenario: scenario.scenario?.startsWith("no-barrier")
						? scenario.scenario
						: noBarrier
							? "no-barrier"
							: (scenario.scenario ?? "startup"),
					manualRelease: true,
					fault: scenario.scenario?.includes("recover") ? "lost-ack" : "none",
					noBarrier,
					endsSession: scenario.endsSession ?? false,
				},
			});
		}
	}
	return row === "all" ? cases : cases.filter(item => item.row === row);
}
