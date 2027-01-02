/**
 * Names the owners of heap growth between two JSC heap snapshots (`Bun.generateHeapSnapshot()`, written as JSON):
 * which object classes grew, and through which chain of fields each grown class is reachable from the GC roots.
 *
 * Each snapshot is read alone, so the comparison needs no node identity across snapshots. In each one a
 * breadth-first walk from the root node gives every reachable node one shortest retainer chain. A node's owner
 * signature is the chain's nearest {@link OWNER_HOPS} links, each written `<holder class>.<field>` (array slots as
 * `[]`). For the classes whose count grew most, the report lists the signatures whose node count or size grew most.
 */

/** JSC's heap snapshot JSON (`Bun.generateHeapSnapshot()`). */
interface RawSnapshot {
	version: number;
	type: string;
	nodes: number[];
	nodeClassNames: string[];
	edges: number[];
	edgeTypes: string[];
	edgeNames: string[];
}

/** Links of each retainer chain kept in an owner signature. */
const OWNER_HOPS = 8;
/** Classes, by count growth, whose nodes the report follows to their owners. */
const GROWN_CLASSES = 8;
/** Owner signatures listed per ranking. */
const LISTED_OWNERS = 25;

class Snapshot {
	readonly classNames: string[];
	readonly edgeNames: string[];
	readonly edgeTypes: string[];
	readonly nodeClass: Int32Array;
	readonly nodeSize: Float64Array;
	/** Shortest-chain parent of each node (`-1`: the root or unreached) and the edge that reaches it. */
	readonly parent: Int32Array;
	readonly parentEdgeType: Int32Array;
	readonly parentEdgeData: Int32Array;
	readonly reached: number;

	constructor(raw: RawSnapshot) {
		const nodeFields = raw.type === "GCDebugging" ? 7 : 4;
		if (raw.nodes.length % nodeFields !== 0 || raw.edges.length % 4 !== 0) {
			throw new Error(
				`heap snapshot of type ${raw.type}: ${raw.nodes.length} node fields, ${raw.edges.length} edge fields`,
			);
		}
		this.classNames = raw.nodeClassNames;
		this.edgeNames = raw.edgeNames;
		this.edgeTypes = raw.edgeTypes;
		const count = raw.nodes.length / nodeFields;
		this.nodeClass = new Int32Array(count);
		this.nodeSize = new Float64Array(count);
		const indexById = new Map<number, number>();
		for (let index = 0; index < count; index++) {
			const base = index * nodeFields;
			indexById.set(raw.nodes[base]!, index);
			this.nodeSize[index] = raw.nodes[base + 1]!;
			this.nodeClass[index] = raw.nodes[base + 2]!;
		}
		const edgeCount = raw.edges.length / 4;
		const start = new Int32Array(count + 1);
		const from = new Int32Array(edgeCount);
		const to = new Int32Array(edgeCount);
		for (let edge = 0; edge < edgeCount; edge++) {
			from[edge] = indexById.get(raw.edges[edge * 4]!) ?? -1;
			to[edge] = indexById.get(raw.edges[edge * 4 + 1]!) ?? -1;
			if (from[edge]! >= 0) start[from[edge]! + 1]!++;
		}
		for (let index = 0; index < count; index++) start[index + 1]! += start[index]!;
		const fill = start.slice(0, count);
		const target = new Int32Array(edgeCount);
		const type = new Int32Array(edgeCount);
		const data = new Int32Array(edgeCount);
		for (let edge = 0; edge < edgeCount; edge++) {
			const source = from[edge]!;
			if (source < 0) continue;
			const slot = fill[source]!++;
			target[slot] = to[edge]!;
			type[slot] = raw.edges[edge * 4 + 2]!;
			data[slot] = raw.edges[edge * 4 + 3]!;
		}
		this.parent = new Int32Array(count).fill(-1);
		this.parentEdgeType = new Int32Array(count);
		this.parentEdgeData = new Int32Array(count);
		const seen = new Uint8Array(count);
		const queue = new Int32Array(count);
		let head = 0;
		let tail = 0;
		// The first node is the root; its edges lead to the GC roots.
		seen[0] = 1;
		queue[tail++] = 0;
		while (head < tail) {
			const node = queue[head++]!;
			for (let slot = start[node]!; slot < start[node + 1]!; slot++) {
				const next = target[slot]!;
				if (next < 0 || seen[next]) continue;
				seen[next] = 1;
				this.parent[next] = node;
				this.parentEdgeType[next] = type[slot]!;
				this.parentEdgeData[next] = data[slot]!;
				queue[tail++] = next;
			}
		}
		this.reached = tail;
	}

	get count(): number {
		return this.nodeClass.length;
	}

	className(node: number): string {
		return this.classNames[this.nodeClass[node]!] ?? "?";
	}

	/** The nearest {@link OWNER_HOPS} links of `node`'s shortest retainer chain, nearest first. */
	owner(node: number): string {
		const links: string[] = [];
		let current = node;
		for (let hop = 0; hop < OWNER_HOPS; hop++) {
			const holder = this.parent[current]!;
			if (holder < 0) {
				links.push(current === 0 ? "<root>" : "<unreached>");
				break;
			}
			const edgeType = this.edgeTypes[this.parentEdgeType[current]!] ?? "?";
			const field =
				edgeType === "Index"
					? "[]"
					: edgeType === "Property" || edgeType === "Variable"
						? `.${this.edgeNames[this.parentEdgeData[current]!] ?? "?"}`
						: `.<${edgeType.toLowerCase()}>`;
			links.push(`${this.className(holder)}${field}`);
			current = holder;
		}
		return links.join(" < ");
	}

	/** Count and self size of each class's nodes. */
	classTotals(): Map<string, { count: number; size: number }> {
		const totals = new Map<string, { count: number; size: number }>();
		for (let node = 0; node < this.count; node++) {
			const name = this.className(node);
			const total = totals.get(name) ?? { count: 0, size: 0 };
			total.count++;
			total.size += this.nodeSize[node]!;
			totals.set(name, total);
		}
		return totals;
	}

	/** Count and self size of the nodes of `classes`, by owner signature (`<class> @ <owner>`). */
	ownerTotals(classes: ReadonlySet<string>): Map<string, { count: number; size: number }> {
		const totals = new Map<string, { count: number; size: number }>();
		for (let node = 0; node < this.count; node++) {
			const name = this.className(node);
			if (!classes.has(name)) continue;
			const key = `${name} @ ${this.owner(node)}`;
			const total = totals.get(key) ?? { count: 0, size: 0 };
			total.count++;
			total.size += this.nodeSize[node]!;
			totals.set(key, total);
		}
		return totals;
	}

	/** Count and self size of the nodes whose owner signature ({@link owner}) contains `chain`. */
	heldUnder(chain: string): { count: number; size: number } {
		let count = 0;
		let size = 0;
		for (let node = 0; node < this.count; node++) {
			if (!this.owner(node).includes(chain)) continue;
			count++;
			size += this.nodeSize[node]!;
		}
		return { count, size };
	}
}

export async function readSnapshot(file: string): Promise<Snapshot> {
	return new Snapshot((await Bun.file(file).json()) as RawSnapshot);
}

interface Growth {
	key: string;
	count: number;
	size: number;
	countAfter: number;
	sizeAfter: number;
}

function growth(
	before: Map<string, { count: number; size: number }>,
	after: Map<string, { count: number; size: number }>,
): Growth[] {
	const keys = new Set([...before.keys(), ...after.keys()]);
	return [...keys].map(key => {
		const b = before.get(key) ?? { count: 0, size: 0 };
		const a = after.get(key) ?? { count: 0, size: 0 };
		return { key, count: a.count - b.count, size: a.size - b.size, countAfter: a.count, sizeAfter: a.size };
	});
}

/**
 * Report lines for the growth from `before` to `after`, `per` being the divisor the caller states growth by (for
 * example subagent-turns): the classes that grew most, and for those and `follow` the owner signatures that grew most.
 */
export function ownerReport(
	before: Snapshot,
	after: Snapshot,
	per: number,
	perLabel: string,
	follow: readonly string[] = [],
): string[] {
	const lines: string[] = [
		`snapshots: ${before.count} nodes (${before.reached} reached from the root) -> ${after.count} nodes (${after.reached} reached)`,
	];
	if (before.reached < before.count / 2 || after.reached < after.count / 2) {
		lines.push(
			"UNKNOWN owners: the walk from the first node reached under half the nodes, so it is not the root here",
		);
	}
	const classes = growth(before.classTotals(), after.classTotals()).sort((a, b) => b.count - a.count);
	lines.push(`classes by count growth (per ${perLabel}: count, bytes):`);
	for (const row of classes.slice(0, 20)) {
		lines.push(
			`  ${row.key}: +${row.count} (${(row.count / per).toFixed(1)}), +${row.size} B (${Math.round(row.size / per)}); now ${row.countAfter}, ${row.sizeAfter} B`,
		);
	}
	const bySize = [...classes].sort((a, b) => b.size - a.size).slice(0, 10);
	lines.push(`classes by size growth: ${bySize.map(row => `${row.key} +${row.size} B`).join(", ")}`);
	const followed = new Set([
		...[...classes.slice(0, GROWN_CLASSES), ...bySize.slice(0, 3)].filter(row => row.count > 0).map(row => row.key),
		...follow,
	]);
	if (follow.length > 0) {
		const owned = growth(before.ownerTotals(new Set(follow)), after.ownerTotals(new Set(follow)));
		lines.push(`owners of ${follow.join(", ")} (followed by request), by count growth:`);
		for (const row of [...owned].sort((a, b) => b.count - a.count).slice(0, LISTED_OWNERS)) {
			lines.push(`  +${row.count} (now ${row.countAfter}), +${row.size} B: ${row.key}`);
		}
	}
	const owners = growth(before.ownerTotals(followed), after.ownerTotals(followed));
	lines.push(`owners of ${[...followed].join(", ")} by count growth:`);
	for (const row of [...owners].sort((a, b) => b.count - a.count).slice(0, LISTED_OWNERS)) {
		lines.push(`  +${row.count} (${(row.count / per).toFixed(1)}/${perLabel}), +${row.size} B: ${row.key}`);
	}
	lines.push("owners by size growth:");
	for (const row of [...owners].sort((a, b) => b.size - a.size).slice(0, LISTED_OWNERS)) {
		lines.push(`  +${row.size} B (${Math.round(row.size / per)}/${perLabel}), +${row.count}: ${row.key}`);
	}
	return lines;
}
