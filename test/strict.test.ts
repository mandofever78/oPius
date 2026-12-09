import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { makeStrictJsonSchema } from "@earendil-works/pi-ai/api/constrained-sampling";
import { arr, int, lit, map, num, obj, opt, str, union } from "@earendil-works/pi-schema";
import { strictSchema } from "../src/strict.ts";

const root = new URL("../", import.meta.url);

test("shipped code imports pi packages only by their root, the only entry pi supplies to extensions", () => {
	const files = ["index.ts", ...readdirSync(new URL("src/", root)).map((f) => `src/${f}`)];
	for (const file of files) {
		const deep = readFileSync(new URL(file, root), "utf8").match(/from\s+"@earendil-works\/[^/"]+\/[^"]*"/g);
		assert.equal(deep, null, `${file} imports a pi package subpath`);
	}
});

test("strict schemas match pi-ai's constrained sampling", () => {
	const schemas = [
		obj({ command: str(), timeout: opt(num()) }),
		obj({ path: str(), tags: opt(arr(str())), mode: opt(union([lit("a"), lit("b")])) }),
		obj({ nested: obj({ x: opt(int()) }) }),
		obj({ mode: { enum: ["a", "b"] } as any, tag: opt({ type: "string", enum: ["x"] } as any) }),
	];
	for (const parameters of schemas) {
		const tool = { name: "t", description: "", parameters, constrainedSampling: { type: "json_schema", strict: "prefer" } } as const;
		let expected: unknown;
		try {
			expected = makeStrictJsonSchema(parameters);
		} catch {
			expected = undefined; // pi sends the plain schema; so does "prefer"
		}
		assert.deepEqual(strictSchema(tool as any), expected);
	}
});

test("require fails loudly when a schema cannot be strict", () => {
	const parameters = obj({ data: map(str()) });
	assert.throws(() => strictSchema({ name: "t", description: "", parameters, constrainedSampling: { type: "json_schema", strict: "require" } } as any), /requires JSON-schema constrained sampling/);
});
