import { expect, it } from "bun:test";
import { renderInputsSnapshot, sameRenderInputs } from "@oh-my-pi/pi-coding-agent/tools/render-inputs";

it("invalidates cached tool text when an own __proto__ input changes without replacing the snapshot's prototype", () => {
	const inputs: { roles: Record<string, { description: string }> } = {
		roles: JSON.parse('{"__proto__":{"description":"before"}}'),
	};
	const snapshot = renderInputsSnapshot(inputs);
	expect(sameRenderInputs(snapshot, inputs)).toBe(true);
	inputs.roles.__proto__.description = "after";
	expect(sameRenderInputs(snapshot, inputs)).toBe(false);
	expect(Object.getPrototypeOf(snapshot.roles)).toBe(Object.prototype);
	expect(Object.hasOwn(snapshot.roles, "__proto__")).toBe(true);
	expect(snapshot.roles.__proto__.description).toBe("before");
});
