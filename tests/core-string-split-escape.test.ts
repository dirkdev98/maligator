import { describe, expect, it } from "vitest";
import {
	inspectStaticValueFunction,
	inspectStaticValueFunctions,
} from "./helpers/static-values.ts";

it("selects a projection for a dynamic split with only a length consumer", () => {
	const out = inspectStaticValueFunction(
		`function fields(value) { return value.split(",").length; }
		globalThis.fields = fields;`,
		"fields",
		{ locked: true },
	);
	expect(
		out.native.specializations.flatMap((plan) =>
			plan.kind === "string-split-projection" ? plan.loads.map(({ kind }) => kind) : [],
		),
	).toEqual(["length"]);
});

it.each([true, false])(
	"projects every reachable length read with locked primordials %s",
	(locked) => {
		const results = inspectStaticValueFunctions(
			`globalThis.same = function same(value) {
			const parts = value.split(",");
			return parts.length + parts.length;
		};
		globalThis.branch = function branch(value, extra) {
			const parts = value.split(",");
			return extra ? parts.length + 1 : parts.length;
		};`,
			["same", "branch"],
			{ locked },
		);
		for (const { native } of results.values()) {
			expect(
				native.specializations.flatMap((plan) =>
					plan.kind === "string-split-projection"
						? plan.loads.map(({ kind }) => kind)
						: [],
				),
			).toEqual(["length", "length"]);
		}
	},
);

it.each([
	["escapes", "observe(parts); return parts.length;"],
	["is written", "parts.length = 1; return parts.length;"],
	[
		"is read in an exception handler",
		"try { observe(); return parts.length; } catch { return parts.length; }",
	],
])("keeps split materialized when the result %s", (_reason, use) => {
	const out = inspectStaticValueFunction(
		`globalThis.fields = function fields(value, observe) {
			const parts = value.split(",");
			${use}
		};`,
		"fields",
		{ locked: true },
	);
	expect(
		out.native.specializations.some((plan) => plan.kind === "string-split-projection"),
	).toBe(false);
});

describe("split cursor escape proof", () => {
	it("keeps cursor lowering when only the checksum escapes", () => {
		const out = inspectStaticValueFunction(
			`function consume(value) {
				const parts = value.split("|");
				let total = 0;
				for (let index = 0; index < parts.length; index++) {
					const part = parts[index].trim();
					total += part.length;
				}
				return total;
			} globalThis.consume = consume;`,
			"consume",
			{ locked: true },
		);
		expect(
			out.native.specializations.some((plan) => plan.kind === "string-split-cursor"),
		).toBe(true);
	});

	it.each(["return parts;", "throw parts;", "return flag ? parts : undefined;"])(
		"retains materialization for %s",
		(completion) => {
			const out = inspectStaticValueFunction(
				`function consume(value, flag) {
					const parts = value.split("|");
					let total = 0;
					for (let index = 0; index < parts.length; index++) {
						const part = parts[index].trim();
						total += part.length;
					}
					${completion}
				} globalThis.consume = consume;`,
				"consume",
				{ locked: true },
			);
			expect(
				out.native.specializations.some((plan) => plan.kind === "string-split-cursor"),
			).toBe(false);
		},
	);
});
