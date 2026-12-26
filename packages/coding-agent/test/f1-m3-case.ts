import { it } from "bun:test";
import cases from "./f1-m3-cases.json";

interface M3CaseIdentity {
	row: string;
	original: string;
}

const identityByName: Record<string, M3CaseIdentity> = cases;

export function m3CaseIt(name: string, body: () => void | Promise<void>, timeout?: number) {
	const identity = identityByName[name];
	if (!identity) throw new Error(`No frozen M3 row identity for ${name}`);
	return it(`${identity.row} [${identity.original}] ${name}`, body, timeout);
}
