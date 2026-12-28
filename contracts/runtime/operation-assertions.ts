import { BUILTINS } from "../../src/compiler/builtins.ts";
import {
	Effect,
	HELPER_ROWS,
	Operand,
	RUNTIME,
} from "../../src/compiler/runtime-operations.ts";
import type {
	OperandUses,
	OperationPath,
	OperationRow,
} from "../../src/compiler/runtime-operations.ts";

function flags({
	effects,
	exception,
}: Pick<OperationRow, "effects" | "exception">): string {
	const claims: Array<string> = [];
	if ((effects & Effect.collects) === 0) claims.push("MAL_OPERATION_NO_COLLECTION");
	if ((effects & Effect.reenters) === 0) claims.push("MAL_OPERATION_NO_REENTRY");
	if (exception === "never") claims.push("MAL_OPERATION_NO_EXCEPTION");
	if (exception === "always") claims.push("MAL_OPERATION_ALWAYS_THROWS");
	return claims.join(" | ") || "0";
}

function uses({ prefix, repeat = [] }: OperandUses): string {
	const bits = [...prefix, ...repeat].map((mask) => {
		const claims: Array<string> = [];
		if ((mask & Operand.converts) !== 0) claims.push("MAL_OPERATION_CONVERTS");
		if ((mask & Operand.returns) !== 0) claims.push("MAL_OPERATION_RETURNS");
		if ((mask & Operand.calls) !== 0) claims.push("MAL_OPERATION_CALLS");
		return claims.join(" | ") || "0";
	});
	const masks = bits.length === 0 ? "nullptr" : `(const uint8_t[]){${bits.join(", ")}}`;
	return `{${prefix.length}, ${repeat.length}, ${masks}}`;
}

function claim(name: string, row: OperationRow, hasReceiver = false): string {
	const refinement = row.primitive;
	return `{${JSON.stringify(name)}, ${flags(row)}, ${uses(row.use)}, ${row.fresh}, ${hasReceiver}, ${refinement !== undefined}, ${refinement === undefined ? "0, {0}" : `${flags(refinement)}, ${uses(refinement.use)}`}}`;
}

function runtimeClaims(find: (path: OperationPath) => boolean): string {
	return RUNTIME.flatMap(({ name, paths }, index) => {
		const path = paths.find(find);
		return path === undefined ? [] : [`[${index}] = ${claim(name, path)},`];
	}).join(" ");
}

/**
 * Debug scopes can observe collection, reentry, exceptions, conversions, calls
 * and the identity and allocation of a result. Reads and changes have no common
 * runtime boundary, and the GC barrier records the overwritten value, so retention
 * and publication of a new object also depend on auditing the C implementation.
 */
export function compilerOperationAssertions(): ReadonlyArray<string> {
	return [
		`#define MAL_POC_ASSERT_RUNTIME_ROWS ${runtimeClaims(({ by }) => by === "runtime")}`,
		`#define MAL_POC_ASSERT_SPREAD_ROWS ${runtimeClaims(({ by }) => by === "spread")}`,
		`#define MAL_POC_ASSERT_SPREAD_REST_ROWS ${runtimeClaims(({ by }) => by === "spreadRest")}`,
		`#define MAL_POC_ASSERT_PORTABLE_ROWS ${runtimeClaims(
			({ by }) =>
				by === "evalDeclarations" || by === "registeredNamespace" || by === "assetHandle",
		)}`,
		`#define MAL_POC_ASSERT_BUILTIN_ROWS ${BUILTINS.map(
			(row, index) =>
				`[${index}] = ${claim(`${row.owner}.${row.name}`, row, row.owner === "String.prototype")},`,
		).join(" ")}`,
		...Array.from(
			HELPER_ROWS,
			([role, row]) => `#define MAL_POC_ASSERT_HELPER_${role} ${claim(role, row)}`,
		),
		`#define MAL_POC_ASSERT_HELPER_ROWS ${Array.from(
			HELPER_ROWS.keys(),
			(role) =>
				`static const MalOperationClaim operation_claim_${role} = MAL_POC_ASSERT_HELPER_${role};`,
		).join(" ")}`,
	];
}
