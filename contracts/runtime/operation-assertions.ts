import { BUILTINS } from "../../src/compiler/builtins.ts";
import {
	HELPER_ROWS,
	operationAssertionFlags,
	RUNTIME,
} from "../../src/compiler/runtime-operations.ts";
import type {
	OperationPath,
	OperationRow,
} from "../../src/compiler/runtime-operations.ts";

function initializer(index: number, name: string, row: OperationRow): string {
	return `[${index}] = {${JSON.stringify(name)}, ${operationAssertionFlags(row)}},`;
}

function runtimeClaims(find: (path: OperationPath) => boolean): string {
	return RUNTIME.flatMap(({ name, paths }, index) => {
		const path = paths.find(find);
		return path === undefined ? [] : [initializer(index, name, path)];
	}).join(" ");
}

/** Generates the debug C claims from the same rows the compiler consumes. */
export function compilerOperationAssertions(): ReadonlyArray<string> {
	return [
		`#define MAL_POC_ASSERT_RUNTIME_ROWS ${runtimeClaims(({ by }) => by === "runtime")}`,
		`#define MAL_POC_ASSERT_SPREAD_ROWS ${runtimeClaims(({ by }) => by === "spread")}`,
		`#define MAL_POC_ASSERT_SPREAD_REST_ROWS ${runtimeClaims(({ by }) => by === "spreadRest")}`,
		`#define MAL_POC_ASSERT_PORTABLE_ROWS ${runtimeClaims(
			({ by }) =>
				by === "evalDeclarations" || by === "registeredNamespace" || by === "assetHandle",
		)}`,
		`#define MAL_POC_ASSERT_BUILTIN_ROWS ${BUILTINS.map((row, index) =>
			initializer(index, `${row.owner}.${row.name}`, row),
		).join(" ")}`,
		...[...HELPER_ROWS].map(
			([role, row]) =>
				`#define MAL_POC_ASSERT_HELPER_${role} ${operationAssertionFlags(row)}`,
		),
	];
}
