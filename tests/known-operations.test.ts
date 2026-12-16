import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	builtinWorldAssumptions,
	verifyBuiltinWorldAssumptions,
} from "../src/compiler/shared/builtin-assumptions.ts";
import { directBuiltinOperationIds } from "../src/compiler/shared/builtin-registry.ts";
import {
	COMPILER_VALUE_KIND_NUMBER,
	COMPILER_VALUE_KIND_OBJECT,
	COMPILER_VALUE_KIND_STRING,
	COMPILER_VALUE_KIND_TOP,
	COMPILER_VALUE_KIND_UNDEFINED,
	COMPILER_VALUE_KIND_BOOLEAN,
	COMPILER_VALUE_KIND_NULL,
	COMPILER_VALUE_KIND_BIGINT,
	COMPILER_VALUE_KIND_SYMBOL,
	COMPILER_VALUE_KIND_TO_NUMBER_PRIMITIVE,
} from "../src/compiler/shared/compiler-value-kinds.ts";
import {
	INSTRUCTION_MAY_GC,
	INSTRUCTION_MAY_THROW,
} from "../src/compiler/shared/instruction-facts.ts";
import {
	knownOperationIndex,
	knownOperationCall,
	knownOperationCallProves,
	knownOperations,
	primordialBindings,
} from "../src/compiler/shared/known-operations.ts";
import type { PrimordialBinding } from "../src/compiler/shared/known-operations.ts";
import {
	primordialNode,
	resolvePrimordialProperty,
} from "../src/compiler/shared/primordial-catalog.ts";
import {
	deserializeCompilerArtifact,
	serializeCompilerArtifact,
} from "../src/compiler/target/compiler-artifact-codec.ts";
import { inspectStaticValueFunction } from "./helpers/static-values.ts";

describe("known-operation dispatch", () => {
	it.each(["Array", "Number", "Date"])(
		"keeps iterable constructor arguments for %s",
		(operation) => {
			const output = inspectStaticValueFunction(
				`function probe(prefix,tail){return new ${operation}(prefix,...tail);}globalThis.probe=probe;`,
				"probe",
				{ realms: false },
			);
			expect(
				output.fn.instructions.find(
					(op) => op.opcode === "CALL_KNOWN" && op.operation === operation,
				),
			).toMatchObject({
				construct: true,
				argumentMode: "iterable",
				argumentCount: 2,
			});
		},
	);

	it.each(["Math.abs", "String.prototype.includes", "WeakMap.prototype.get"])(
		"preserves a fixed receiver and an iterable tail when unwrapping %s.call",
		(operation) => {
			const output = inspectStaticValueFunction(
				`function probe(receiver,key,tail){return ${operation}.call(receiver,key,...tail);}globalThis.probe=probe;`,
				"probe",
				{ realms: false },
			);
			expect(
				output.fn.instructions.find(
					(op) => op.opcode === "CALL_KNOWN" && op.operation === operation,
				),
			).toMatchObject({ argumentMode: "iterable", argumentCount: 2 });
		},
	);

	it("resolves a borrowed shared method through a locked primordial prototype", () => {
		const output = inspectStaticValueFunction(
			"function probe(r, cb) { return Object.getPrototypeOf(Uint8Array.prototype).findLast.call(r, cb); } globalThis.probe = probe;",
			"probe",
			{ realms: false },
		);
		const method = resolvePrimordialProperty("Uint8Array.prototype", "findLast")?.value;
		expect(method).toBeDefined();
		expect(
			output.fn.instructions.some(
				(op) => op.opcode === "CALL_KNOWN" && op.operation === method![0],
			),
		).toBe(true);
	});

	it("keeps the call adapter when its receiver comes from the iterable", () => {
		const output = inspectStaticValueFunction(
			"function probe(tail){return WeakMap.prototype.get.call(...tail);}globalThis.probe=probe;",
			"probe",
			{ realms: false },
		);
		expect(output.fn.instructions.find((op) => op.opcode === "CALL_KNOWN")).toMatchObject(
			{ operation: "Function.prototype.call", argumentMode: "iterable" },
		);
	});

	it("discards an unused primordial lookup inside an iterator-close handler", () => {
		const output = inspectStaticValueFunction(
			`function probe(records) {
				let checksum = 0;
				for (const point of records) {
					point.y += point.vy;
					checksum += Math.round(point.x - point.y);
				}
				return checksum;
			} globalThis.probe = probe;`,
			"probe",
		);
		expect(output.fn.instructions.some((op) => op.opcode === "LOAD_PRIMORDIAL")).toBe(
			false,
		);
		expect(
			output.fn.instructions.some(
				(op) => op.opcode === "CALL_KNOWN" && op.operation === "Math.round",
			),
		).toBe(true);
	});

	it("keeps an observed primordial reference and its GC effect", () => {
		const output = inspectStaticValueFunction(
			`function probe(observe) {
				try { return observe(Math.round); } catch (error) { return error; }
			} globalThis.probe = probe;`,
			"probe",
		);
		const ip = output.native.body.instructions.findIndex(
			(op) => op.opcode === "LOAD_PRIMORDIAL",
		);
		expect(ip).toBeGreaterThanOrEqual(0);
		const effects = output.native.facts?.[ip]?.effectMask;
		expect(effects).toBeDefined();
		expect(effects! & INSTRUCTION_MAY_THROW).toBe(0);
		expect(effects! & INSTRUCTION_MAY_GC).not.toBe(0);
	});

	it("validates captured operation identities and semantic contracts independently", () => {
		const operation = "Object.prototype.propertyIsEnumerable";
		const call = knownOperationCall(operation, 17);
		expect(knownOperationCallProves(call, operation)).toBe(true);
		expect(knownOperationCallProves(call, "Object.prototype.hasOwnProperty")).toBe(false);
		if (call.identity.kind !== "known" || call.semantics.kind !== "known")
			throw new Error("Expected captured operation proof");
		expect(
			knownOperationCallProves(
				{
					...call,
					identity: { ...call.identity, value: "Object.prototype.hasOwnProperty" },
				},
				operation,
			),
		).toBe(false);
		for (const value of [
			{ ...call.semantics.value, result: "unknown" },
			{ ...call.semantics.value, effects: [] },
			{ ...call.semantics.value, lowerings: [] },
		]) {
			expect(
				knownOperationCallProves(
					{
						...call,
						semantics: { ...call.semantics, value },
					},
					operation,
				),
			).toBe(false);
		}
	});

	it("keeps runtime primordial routes aligned with compiler catalog indices", () => {
		const source = readFileSync("runtime/src/generated/known_primordials.inc", "utf8");
		const keys = new Map<number, string>();
		let offset = 0;
		for (const [, literal] of source.matchAll(/^("(?:[^"\\]|\\.)*") "\\0"$/gm)) {
			const key = JSON.parse(literal!) as string;
			keys.set(offset, key);
			offset += Buffer.byteLength(key) + 1;
		}
		const routes = new Map<number, PrimordialBinding>();
		for (const match of source.matchAll(
			/^MAL_KNOWN_PRIMORDIAL\((\d+), (\d+), (\w+), (\d+), (true|false)\)$/gm,
		)) {
			const [, rawIndex, rawKind, target, rawKey, symbol] = match;
			const kind = Number(rawKind);
			if (kind === 0) continue;
			const routeKind = (
				["intrinsic", "prototype", "value", "getter", "setter"] as const
			)[kind - 1];
			if (routeKind === undefined) throw new Error(`Unknown primordial route ${kind}`);
			const key =
				kind === 1
					? target
					: kind === 2
						? ""
						: symbol === "true"
							? { symbol: Number(rawKey) }
							: keys.get(Number(rawKey));
			if (key === undefined) throw new Error(`Invalid primordial route key ${rawKey}`);
			routes.set(Number(rawIndex), {
				parent: kind === 1 ? -1 : Number(target),
				kind: routeKind,
				key,
			});
		}
		const bindings = primordialBindings();
		expect(Number(/MAL_KNOWN_PRIMORDIAL_COUNT (\d+)/.exec(source)?.[1])).toBe(
			bindings.length,
		);
		expect(
			Array.from({ length: bindings.length }, (_, index) => routes.get(index)),
		).toEqual(bindings);
	});

	it("dispatches known operations and specializations to their current catalog nodes", () => {
		const source = readFileSync("runtime/src/generated/known_primordials.inc", "utf8");
		const operationRoutes = Array.from(
			source.matchAll(/^MAL_KNOWN_OPERATION\((\d+), (\d+)\)$/gm),
			([, index, node]) => [Number(index), Number(node)],
		);
		expect(operationRoutes).toEqual(
			knownOperations().map((operation, index) => [index, operation.node]),
		);
		const specializationRoutes = Array.from(
			source.matchAll(/^MAL_KNOWN_SPECIALIZATION\((\d+), (\d+)\)$/gm),
			([, index, operation]) => [Number(index), Number(operation)],
		);
		expect(specializationRoutes).toEqual(
			directBuiltinOperationIds.map((id, index) => [index, knownOperationIndex(id)]),
		);
	});

	it("has a relocation-safe descriptor route for every admitted callable", () => {
		const bindings = primordialBindings();
		for (const operation of knownOperations()) {
			const seen = new Set<number>();
			let node = operation.node;
			while (node >= 0) {
				expect(seen.has(node), operation.id).toBe(false);
				seen.add(node);
				const binding = bindings[node];
				expect(binding, operation.id).toBeDefined();
				node = binding!.parent;
			}
		}
	});
	it.each([
		["new Date(input).getTime()", "Date.prototype.getTime"],
		["new Map(input).has(input)", "Map.prototype.has"],
		["new WeakSet().has(input)", "WeakSet.prototype.has"],
		["new ArrayBuffer(input).slice(0)", "ArrayBuffer.prototype.slice"],
		// The dynamic byte offset keeps the call: a one-argument temporary view feeding
		// a scalar read fuses into a direct buffer load with no method dispatch.
		["new DataView(input, input).getInt8(0)", "DataView.prototype.getInt8"],
		["new RegExp(input).test(input)", "RegExp.prototype.test"],
		["new Error(input).toString()", "Error.prototype.toString"],
		["new Promise(input).then(input)", "Promise.prototype.then"],
		["new WeakRef(input).deref()", "WeakRef.prototype.deref"],
		[
			"new FinalizationRegistry(input).unregister(input)",
			"FinalizationRegistry.prototype.unregister",
		],
		["new DisposableStack().use(input)", "DisposableStack.prototype.use"],
		["new AsyncDisposableStack().use(input)", "AsyncDisposableStack.prototype.use"],
		[
			"new Uint8Array(input).subarray(1)",
			resolvePrimordialProperty("Uint8Array.prototype", "subarray")!.value![0],
		],
		["new WeakMap().has(input)", "WeakMap.prototype.has"],
		["new Set(input).values()", primordialNode("Set.prototype.values")![0]],
	])("resolves %s with dynamic contents", (expression, operation) => {
		const result = inspectStaticValueFunction(
			`function probe(input) { return ${expression}; } globalThis.probe = probe;`,
			"probe",
		);
		expect(
			result.fn.instructions
				.filter((instruction) => instruction.opcode === "CALL_KNOWN")
				.map((instruction) => instruction.operation),
		).toContain(operation);
		expect(result.structure.genericLookups).toBe(0);
	});
	it.each(["Boolean", "Number", "String"])(
		"keeps an escaping %s wrapper after eliminating its valueOf observation",
		(constructor) => {
			const result = inspectStaticValueFunction(
				`
			function probe(input) {
				const box = new ${constructor}(input);
				const value = box.valueOf();
				return [box, value];
			}
			globalThis.probe = probe;
		`,
				"probe",
			);
			const calls = result.fn.instructions.filter(
				(instruction) => instruction.opcode === "CALL_KNOWN",
			);
			expect(
				calls.some(
					(instruction) => instruction.operation === constructor && instruction.construct,
				),
			).toBe(true);
			expect(
				calls.some(
					(instruction) => instruction.operation === `${constructor}.prototype.valueOf`,
				),
			).toBe(false);
			expect(result.structure.genericLookups).toBe(0);
		},
	);
	it("keeps mutable-world method lookup", () => {
		const result = inspectStaticValueFunction(
			"function probe(input) { return new Date(input).getTime(); } globalThis.probe = probe;",
			"probe",
			{ locked: false },
		);
		expect(result.structure.genericLookups).toBeGreaterThan(0);
		expect(
			result.fn.instructions.some((instruction) => instruction.opcode === "CALL_KNOWN"),
		).toBe(false);
	});
	it("retains unknown Error payload properties while resolving inherited methods", () => {
		const result = inspectStaticValueFunction(
			"function probe(value) { const error = new Error(value, {cause: value}); const text = error.toString(); return [error.message, error.cause, text]; } globalThis.probe = probe;",
			"probe",
		);
		expect(result.structure.genericLookups).toBeGreaterThanOrEqual(2);
		expect(result.fn.instructions).toContainEqual(
			expect.objectContaining({
				opcode: "CALL_KNOWN",
				operation: "Error.prototype.toString",
			}),
		);
	});
	it.each([
		"return Date.prototype.getTime.call(value);",
		"return Date.prototype.getTime.apply(value, []);",
		"return Date.prototype.getTime.apply(value, value.arguments);",
		"return Reflect.apply(Date.prototype.getTime, value, value.arguments);",
		"return Date.prototype.getTime.bind(value)(...value.arguments);",
		"return Reflect.apply(Date.prototype.getTime, value, []);",
		"const read = Date.prototype.getTime.bind(value); return read();",
		"const read = Date.prototype.getTime.bind(value).bind(null, 7); return read();",
	])("normalizes a captured call form: %s", (body) => {
		const result = inspectStaticValueFunction(
			`function probe(value) { ${body} } globalThis.probe = probe;`,
			"probe",
		);
		expect(
			result.fn.instructions.some(
				(instruction) =>
					instruction.opcode === "CALL_KNOWN" &&
					instruction.operation === "Date.prototype.getTime",
			),
		).toBe(true);
		expect(result.structure.genericCalls).toBe(0);
	});
	it("discharges a bounded includes result into boolean IR", () => {
		const result = inspectStaticValueFunction(
			"function probe(input) { return [1, NaN, undefined].includes(input); } globalThis.probe = probe;",
			"probe",
		);
		expect(
			result.fn.instructions.some((instruction) => instruction.opcode === "CALL_KNOWN"),
		).toBe(false);
		expect(
			result.core.some(
				(instruction) =>
					instruction.opcode === "binary" && instruction.attributes.operator === "!==",
			),
		).toBe(true);
	});
	it("removes an unused includes result after its effects are discharged", () => {
		const result = inspectStaticValueFunction(
			"function probe(input) { [1, 2].includes(input); } globalThis.probe = probe;",
			"probe",
		);
		expect(
			result.fn.instructions.some((instruction) => instruction.opcode === "CALL_KNOWN"),
		).toBe(false);
		expect(result.structure.allocations).toBe(0);
	});
	it.each(["map(input)", "toSorted(input)"])(
		"retains observable work in an unused %s result",
		(operation) => {
			const result = inspectStaticValueFunction(
				`function probe(input) { [2, 1].${operation}; } globalThis.probe = probe;`,
				"probe",
			);
			expect(
				result.fn.instructions.some(
					(instruction) =>
						instruction.opcode === "CALL" || instruction.opcode === "CALL_KNOWN",
				),
			).toBe(true);
		},
	);
	it.each([
		"return Math.max.apply(null, value);",
		"return Reflect.apply(Math.max, null, value);",
		"return Math.max.bind(null, 7)(...value);",
		"return new Date(...value);",
		"return Reflect.construct(Date, value);",
		"return Date.prototype;",
	])(
		"preserves operation identity and argument modes through artifact caching: %s",
		(body) => {
			const { image } = inspectStaticValueFunction(
				`function probe(value) { ${body} } globalThis.probe = probe;`,
				"probe",
			);
			const restored = deserializeCompilerArtifact(serializeCompilerArtifact(image));
			expect(restored.runtime.functions).toEqual(image.runtime.functions);
			expect(restored.native.functions).toEqual(image.native.functions);
		},
	);
});

it("restricts current-realm mutable assumptions to consumers without realm-owned results", () => {
	for (const operation of [
		"Number.isNaN",
		"Number.isFinite",
		"Number.isInteger",
		"Number.isSafeInteger",
		"Date.now",
		"Boolean",
	]) {
		expect(() =>
			verifyBuiltinWorldAssumptions(
				builtinWorldAssumptions(operation, "exact-builtin-proof", false, "guarded"),
				operation,
			),
		).not.toThrow();
	}
	for (const operation of ["Object.create", "Math.abs", "Math.min", "Math.sumPrecise"]) {
		expect(() =>
			verifyBuiltinWorldAssumptions(
				builtinWorldAssumptions(operation, "exact-builtin-proof", false, "guarded"),
				operation,
			),
		).toThrow("Unsupported current-realm guarded operation");
	}
});

it.each([undefined, [0], [COMPILER_VALUE_KIND_OBJECT], [COMPILER_VALUE_KIND_TOP]])(
	"requires consumed Number facts for current-realm UTC: %j",
	(kinds) => {
		expect(() =>
			verifyBuiltinWorldAssumptions(
				builtinWorldAssumptions("Date.UTC", "exact-builtin-proof", false, "guarded"),
				"Date.UTC",
				undefined,
				kinds,
			),
		).toThrow("Unsupported current-realm guarded operation");
	},
);
it.each([
	{ kinds: undefined, allowed: false },
	{ kinds: [], allowed: false },
	{ kinds: [COMPILER_VALUE_KIND_NUMBER], allowed: false },
	{ kinds: [COMPILER_VALUE_KIND_OBJECT], allowed: false },
	{ kinds: [COMPILER_VALUE_KIND_STRING | COMPILER_VALUE_KIND_OBJECT], allowed: false },
	{ kinds: [COMPILER_VALUE_KIND_STRING], allowed: true },
	{ kinds: [COMPILER_VALUE_KIND_STRING, COMPILER_VALUE_KIND_STRING], allowed: false },
])(
	"requires one consumed String fact for current-realm parsing: %j",
	({ kinds, allowed }) => {
		const verify = () =>
			verifyBuiltinWorldAssumptions(
				builtinWorldAssumptions("Date.parse", "exact-builtin-proof", false, "guarded"),
				"Date.parse",
				undefined,
				kinds,
			);
		if (allowed) expect(verify).not.toThrow();
		else expect(verify).toThrow("Unsupported current-realm guarded operation Date.parse");
	},
);
it.each([
	{ operation: "String", kinds: [COMPILER_VALUE_KIND_NUMBER], allowed: true },
	{ operation: "String", kinds: undefined, allowed: false },
	{ operation: "String", kinds: [], allowed: true },
	{ operation: "String", kinds: [COMPILER_VALUE_KIND_STRING], allowed: true },
	{ operation: "String", kinds: [COMPILER_VALUE_KIND_OBJECT], allowed: false },
	{
		operation: "String",
		kinds: [COMPILER_VALUE_KIND_NUMBER | COMPILER_VALUE_KIND_OBJECT],
		allowed: false,
	},
	{ operation: "Number", kinds: [COMPILER_VALUE_KIND_STRING], allowed: true },
	{ operation: "Number", kinds: [COMPILER_VALUE_KIND_OBJECT], allowed: false },
	{ operation: "Number", kinds: [], allowed: true },
	{ operation: "parseFloat", kinds: [COMPILER_VALUE_KIND_STRING], allowed: true },
	{ operation: "parseFloat", kinds: [], allowed: false },
	{ operation: "parseFloat", kinds: [COMPILER_VALUE_KIND_OBJECT], allowed: false },
	{ operation: "parseInt", kinds: [COMPILER_VALUE_KIND_STRING], allowed: true },
	{
		operation: "parseInt",
		kinds: [COMPILER_VALUE_KIND_STRING, COMPILER_VALUE_KIND_NUMBER],
		allowed: true,
	},
	{
		operation: "parseInt",
		kinds: [COMPILER_VALUE_KIND_STRING, COMPILER_VALUE_KIND_UNDEFINED],
		allowed: true,
	},
	{
		operation: "parseInt",
		kinds: [COMPILER_VALUE_KIND_STRING, COMPILER_VALUE_KIND_OBJECT],
		allowed: false,
	},
	{
		operation: "parseInt",
		kinds: [
			COMPILER_VALUE_KIND_STRING,
			COMPILER_VALUE_KIND_NUMBER | COMPILER_VALUE_KIND_UNDEFINED,
		],
		allowed: false,
	},
	{
		operation: "parseInt",
		kinds: [COMPILER_VALUE_KIND_OBJECT, COMPILER_VALUE_KIND_NUMBER],
		allowed: false,
	},
	{ operation: "parseInt", kinds: [], allowed: false },
])(
	"requires noncoercing primitive conversion inputs: %j",
	({ operation, kinds, allowed }) => {
		const verify = () =>
			verifyBuiltinWorldAssumptions(
				builtinWorldAssumptions(operation, "exact-builtin-proof", false, "guarded"),
				operation,
				undefined,
				kinds,
			);
		if (allowed) expect(verify).not.toThrow();
		else expect(verify).toThrow("Unsupported current-realm guarded operation");
	},
);
it.each(
	["Number", "String"].flatMap((operation) => [
		...[
			COMPILER_VALUE_KIND_UNDEFINED,
			COMPILER_VALUE_KIND_NULL,
			COMPILER_VALUE_KIND_BOOLEAN,
			COMPILER_VALUE_KIND_NUMBER,
			COMPILER_VALUE_KIND_STRING,
			COMPILER_VALUE_KIND_TO_NUMBER_PRIMITIVE,
		].map((kind) => ({ operation, kind, allowed: true })),
		...[
			0,
			-1,
			1.5,
			NaN,
			COMPILER_VALUE_KIND_TOP,
			COMPILER_VALUE_KIND_BIGINT,
			COMPILER_VALUE_KIND_SYMBOL,
			COMPILER_VALUE_KIND_STRING | COMPILER_VALUE_KIND_OBJECT,
		].map((kind) => ({ operation, kind, allowed: false })),
	]),
)("validates replayable conversion kind masks: %j", ({ operation, kind, allowed }) => {
	const verify = () =>
		verifyBuiltinWorldAssumptions(
			builtinWorldAssumptions(operation, "exact-builtin-proof", false, "guarded"),
			operation,
			undefined,
			[kind],
		);
	if (allowed) expect(verify).not.toThrow();
	else expect(verify).toThrow("Unsupported current-realm guarded operation");
});
it.each(
	[[], [COMPILER_VALUE_KIND_NUMBER], Array(7).fill(COMPILER_VALUE_KIND_NUMBER)].map(
		(kinds) => ({ kinds }),
	),
)("allows current-realm UTC with consumed Number facts: %j", ({ kinds }) => {
	expect(() =>
		verifyBuiltinWorldAssumptions(
			builtinWorldAssumptions("Date.UTC", "exact-builtin-proof", false, "guarded"),
			"Date.UTC",
			undefined,
			kinds,
		),
	).not.toThrow();
});
