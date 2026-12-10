import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { isArkSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { repairTaskParams } from "@oh-my-pi/pi-coding-agent/task/repair-args";
import type { TaskItem } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { buildOutputValidator } from "@oh-my-pi/pi-coding-agent/tools/output-schema-validator";

const text = 'line one\n"quoted"';
const encoded = JSON.stringify(text).slice(1, -1);

describe("task prose repair with runtime inputs", () => {
	it("repairs a class-backed call without dropping its selected model or callable schema", () => {
		const schema = type({ key: "string" });
		class Input {
			task = encoded;
			get model() {
				return "mock/pinned";
			}
			get outputSchema() {
				return schema;
			}
		}
		const input = new Input();
		const repaired = repairTaskParams(input);
		expect(repaired.task).toBe(text);
		expect(input.task).toBe(encoded);
		expect(repaired.model).toBe("mock/pinned");
		const output = repaired.outputSchema;
		if (!isArkSchema(output)) throw new Error("Prose repair dropped the callable schema");
		expect(() => output.assert({ key: 42 })).toThrow();
	});

	it("repairs a batch item without dropping hidden schema symbols or inherited model approval inputs", () => {
		const metadata = Symbol("runtime schema callback");
		let calls = 0;
		const schema = {
			type: "object",
			properties: { key: { type: "string" } },
			required: ["key"],
			[metadata]: () => ++calls,
		};
		const item = Object.create({ model: "mock/pinned" }) as TaskItem;
		item.task = encoded;
		Object.defineProperty(item, "outputSchema", { value: schema });
		const repaired = repairTaskParams({ tasks: [item] });
		const restored = repaired.tasks?.[0];
		expect(restored?.task).toBe(text);
		expect(item.task).toBe(encoded);
		expect(restored?.model).toBe("mock/pinned");
		expect(buildOutputValidator(restored?.outputSchema).validator?.validate({ key: 42 }).success).toBe(false);
		if (!restored?.outputSchema || typeof restored.outputSchema !== "object")
			throw new Error("Prose repair dropped the schema");
		const callback: unknown = Reflect.get(restored.outputSchema, metadata);
		if (typeof callback !== "function") throw new Error("Prose repair dropped schema symbol metadata");
		expect(callback()).toBe(1);
	});
});
