import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { FfiCheckReport } from "../src/ffi/check.ts";
import type { FfiInspection } from "../src/ffi/inspect.ts";
import transactionContract from "./fixtures/ffi-result-transactions/resource.ffi.ts";

const repo = resolve(import.meta.dirname, "..");
const temporary: Array<string> = [];
function project(fixture = "ffi-record-shapes", cleanup = temporary): string {
	const directory = mkdtempSync(join(tmpdir(), "mal-ffi-record-shapes-contract-"));
	cleanup.push(directory);
	cpSync(join(repo, "tests/fixtures", fixture), directory, { recursive: true });
	return directory;
}
function cli(directory: string, ...args: Array<string>) {
	return spawnSync(process.execPath, [join(repo, "src/index.ts"), "ffi", ...args], {
		cwd: directory,
		encoding: "utf8",
		timeout: 30000,
	});
}
function inspectFunctions(
	directory: string,
	library: string,
): FfiInspection["functions"] {
	const result = cli(directory, "inspect", library, "--json");
	expect(result.status, result.stderr || result.stdout).toBe(0);
	return (JSON.parse(result.stdout) as FfiInspection).functions;
}

function declarations(directory: string): string {
	const result = cli(directory, "types");
	expect(result.status, result.stderr || result.stdout).toBe(0);
	return readFileSync(join(directory, "maligator-ffi.d.ts"), "utf8");
}
afterEach(() => {
	for (const directory of temporary.splice(0))
		rmSync(directory, { recursive: true, force: true });
});
it("keeps a borrowed pointer with a copied handle companion unbound", () => {
	const directory = project("ffi-result-transactions");
	writeFileSync(
		join(directory, "resource.h"),
		"\ntypedef struct TxCopyCompanion { int value; } TxCopyCompanion;\nTxCopyCompanion tx_copy_companion(void);\nTxBase *tx_borrowed_companion(TxCopyCompanion *other);\n",
		{ flag: "a" },
	);
	writeFileSync(
		join(directory, "resource.ffi.ts"),
		`export default ${JSON.stringify({
			...transactionContract,
			types: { ...transactionContract.types, TxCopyCompanion: { handle: {} } },
			functions: {
				...transactionContract.functions,
				tx_borrowed_companion: {
					returns: { borrowed: true },
					params: { other: { out: true } },
				},
			},
		})};\n`,
	);
	const result = cli(directory, "inspect", "transactions", "--json");
	expect(result.status, result.stderr || result.stdout).toBe(0);
	const report = JSON.parse(result.stdout) as {
		functions: Array<{ name: string; status: string; gaps?: Array<{ reason: string }> }>;
	};
	const entry = report.functions.find((value) => value.name === "tx_borrowed_companion");
	expect(entry?.status).toBe("needs-facts");
	expect(
		entry?.gaps?.some((gap) => gap.reason.includes("complete result transaction")),
	).toBe(true);
});
it.each(["standalone", "count"])(
	"rejects borrowed facts on %s numeric outputs",
	(role) => {
		const directory = project("ffi-result-transactions");
		writeFileSync(
			join(directory, "resource.h"),
			role === "count"
				? "\nvoid tx_numeric_output(int *value, int *rows, size_t capacity);\n"
				: "\nvoid tx_numeric_output(int *value);\n",
			{ flag: "a" },
		);
		writeFileSync(
			join(directory, "resource.ffi.ts"),
			`export default ${JSON.stringify({
				...transactionContract,
				functions: {
					...transactionContract.functions,
					tx_numeric_output: {
						params: {
							value: { out: true, borrowed: true },
							...(role === "count"
								? {
										rows: { out: true, array: { length: "value", capacity: "capacity" } },
									}
								: {}),
						},
					},
				},
			})};\n`,
		);
		const result = cli(directory, "inspect", "transactions", "--json");
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("borrowed: requires a handle output");
	},
);
it("keeps owned pointer tables with incompatible companion results unbound even with outer free", () => {
	const directory = project("ffi-result-transactions");
	const names = ["tx_table_companion", "tx_table_companion_with_free"];
	writeFileSync(
		join(directory, "resource.h"),
		`\ntypedef struct TxCopyCompanion { int value; } TxCopyCompanion;\nTxCopyCompanion tx_copy_companion(void);\n${names.map((name) => `TxResource **${name}(size_t *length, TxCopyCompanion *other);`).join("\n")}\n`,
		{ flag: "a" },
	);
	const params = { other: { out: true } };
	const array = { length: "length" };
	writeFileSync(
		join(directory, "resource.ffi.ts"),
		`export default ${JSON.stringify({
			...transactionContract,
			types: { ...transactionContract.types, TxCopyCompanion: { handle: {} } },
			functions: {
				...transactionContract.functions,
				tx_table_companion: { returns: { array }, params },
				tx_table_companion_with_free: {
					returns: { array, free: "tx_text_free" },
					params,
				},
			},
		})};\n`,
	);
	const functions = inspectFunctions(directory, "transactions");
	expect(functions.find(({ name }) => name === "tx_copy_companion")?.status).toBe(
		"bound",
	);
	for (const name of names) {
		const entry = functions.find((value) => value.name === name);
		expect(entry?.status, name).toBe("needs-facts");
		expect(
			entry?.gaps?.some((gap) => gap.reason.includes("complete result transaction")),
			name,
		).toBe(true);
	}
});
it("rejects owned fields through an alias of a whole-object handle", () => {
	const directory = project("ffi-result-transactions");
	writeFileSync(join(directory, "resource.h"), "\ntypedef TxFields TxFieldsAlias;\n", {
		flag: "a",
	});
	writeFileSync(
		join(directory, "resource.ffi.ts"),
		`export default ${JSON.stringify({ ...transactionContract, types: { ...transactionContract.types, TxFieldsAlias: { handle: {} } } })};\n`,
	);
	const result = cli(directory, "inspect", "transactions", "--json");
	expect(result.status).toBe(1);
	expect(result.stderr).toContain("plain struct");
});
const resourceResults = [
	{
		name: "tx_owned_table",
		status: "bound",
		declaration: "TxRecord *tx_owned_table(size_t *length);",
		types: {},
		facts: { returns: { array: { length: "length" }, free: "tx_text_free" } },
	},
	{
		name: "tx_owned_grid",
		status: "bound",
		declaration:
			"typedef struct TxOwnedGrid { TxFields rows[2]; } TxOwnedGrid; TxOwnedGrid tx_owned_grid(void);",
		types: {},
		facts: {},
	},
	{
		name: "tx_owned_choice_array",
		status: "bound",
		declaration:
			"typedef union TxOwnedChoice { TxFields fields; int number; } TxOwnedChoice; typedef struct TxOwnedChoices { TxOwnedChoice choices[2]; } TxOwnedChoices; TxOwnedChoices tx_owned_choice_array(void);",
		types: { TxOwnedChoice: { shape: { member: "fields" } } },
		facts: {},
	},
	{
		name: "tx_caller_owned_table",
		status: "bound",
		declaration:
			"void tx_caller_owned_table(TxFields *rows, size_t capacity, size_t *length);",
		types: {},
		facts: {
			params: {
				rows: { out: true, array: { length: "length", capacity: "capacity" } },
			},
		},
	},
	{
		name: "tx_caller_pointer_table",
		status: "needs-facts",
		declaration:
			"void tx_caller_pointer_table(TxResource **rows, size_t capacity, size_t *length);",
		types: {},
		facts: {
			params: {
				rows: { out: true, array: { length: "length", capacity: "capacity" } },
			},
		},
	},
	...[false, true].map((borrowed) => ({
		name: `tx_caller_pointer_${borrowed ? "borrowed" : "owned"}`,
		status: "bound",
		declaration: `void tx_caller_pointer_${borrowed ? "borrowed" : "owned"}(TxResource **rows, size_t capacity, size_t *length);`,
		types: {},
		facts: {
			params: {
				rows: {
					out: true,
					borrowed,
					array: { length: "length", capacity: "capacity" },
				},
			},
		},
	})),
	{
		name: "tx_caller_pointer_without_destructor",
		status: "needs-facts",
		declaration:
			"void tx_caller_pointer_without_destructor(TxBase **rows, size_t capacity, size_t *length);",
		types: {},
		facts: {
			params: {
				rows: {
					out: true,
					borrowed: false,
					array: { length: "length", capacity: "capacity" },
				},
			},
		},
	},
	{
		name: "tx_caller_pointer_copy",
		status: "needs-facts",
		declaration:
			"typedef struct TxCopyElement { int value; } TxCopyElement; TxCopyElement tx_copy_element(void); void tx_caller_pointer_copy(TxCopyElement **rows, size_t capacity, size_t *length);",
		types: { TxCopyElement: { handle: {} } },
		facts: {
			params: {
				rows: {
					out: true,
					borrowed: false,
					array: { length: "length", capacity: "capacity" },
				},
			},
		},
	},
	{
		name: "tx_caller_pointer_storage",
		status: "needs-facts",
		declaration:
			"void tx_caller_pointer_storage(TxManaged **rows, size_t capacity, size_t *length);",
		types: {},
		facts: {
			params: {
				rows: {
					out: true,
					borrowed: false,
					array: { length: "length", capacity: "capacity" },
				},
			},
		},
	},
];

describe("resource-bearing results", () => {
	const projects: Array<string> = [];
	let functions: FfiInspection["functions"];
	beforeAll(() => {
		const directory = project("ffi-result-transactions", projects);
		const header = resourceResults.map(({ declaration }) => declaration).join("\n");
		const types = { ...transactionContract.types };
		for (const result of resourceResults) Object.assign(types, result.types);
		writeFileSync(join(directory, "resource.h"), `\n${header}\n`, { flag: "a" });
		writeFileSync(
			join(directory, "resource.ffi.ts"),
			`export default ${JSON.stringify({
				...transactionContract,
				types,
				functions: {
					...transactionContract.functions,
					...Object.fromEntries(resourceResults.map(({ name, facts }) => [name, facts])),
				},
			})};\n`,
		);
		functions = inspectFunctions(directory, "transactions");
	});
	afterAll(() => {
		for (const directory of projects) rmSync(directory, { recursive: true, force: true });
	});
	it.each(resourceResults)(
		"maps resource-bearing result $name as $status",
		({ name, status }) => {
			expect(functions.find((entry) => entry.name === name)?.status).toBe(status);
		},
	);
});

it("rejects ownership transfer from a global record getter", () => {
	const directory = project("ffi-result-transactions");
	writeFileSync(join(directory, "resource.h"), "\nextern TxRecord tx_record_global;\n", {
		flag: "a",
	});
	writeFileSync(
		join(directory, "resource.ffi.ts"),
		`export default ${JSON.stringify({ ...transactionContract, globals: { tx_record_global: { get: "readGlobal" } } })};\n`,
	);
	const result = cli(directory, "inspect", "transactions", "--json");
	expect(result.status).toBe(1);
	expect(result.stderr).toContain("global getter cannot transfer");
});
it("keeps resource-bearing record constants outside ownership transfer", () => {
	const directory = project("ffi-result-transactions");
	writeFileSync(
		join(directory, "resource.h"),
		"\n#define TX_OWNED_FIELDS ((TxFields){0})\n",
		{ flag: "a" },
	);
	const result = cli(directory, "inspect", "transactions", "--json");
	expect(result.status, result.stderr || result.stdout).toBe(0);
	const report = JSON.parse(result.stdout) as {
		skippedConstants: Array<{ name: string; reason: string }>;
	};
	expect(
		report.skippedConstants.some(
			(entry) =>
				entry.name === "TX_OWNED_FIELDS" && entry.reason.includes("cannot transfer"),
		),
	).toBe(true);
});
describe("const-member bindings", () => {
	const projects: Array<string> = [];
	let functions: FfiInspection["functions"];
	beforeAll(() => {
		functions = inspectFunctions(project("ffi-const-results", projects), "const_values");
	});
	afterAll(() => {
		for (const directory of projects) rmSync(directory, { recursive: true, force: true });
	});
	it("binds const-member inputs and results in declaration order", () => {
		for (const name of [
			"a_make",
			"a_take_before",
			"z_take",
			"immutable_bits_take",
			"immutable_out",
			"immutable_inout",
			"immutable_token_out",
			"immutable_array",
			"immutable_token_array",
			"immutable_array_out",
			"immutable_pair_out",
			"immutable_pair_inout",
			"immutable_pair_many",
			"immutable_numbers_out",
			"immutable_grid_out",
			"immutable_grid_inout",
			"immutable_choice_int",
			"immutable_choice_take_int",
			"immutable_choice_record",
			"immutable_choice_take_record",
			"immutable_choice_array",
			"immutable_choice_take_array",
			"immutable_choice_out",
			"immutable_choice_inout",
			"immutable_choice_sum",
			"immutable_envelope_take",
			"z_make_before",
			"immutable_visit",
			"immutable_notify",
			"immutable_callback_result",
			"immutable_callback_check",
			"immutable_callback_parallel",
			"immutable_choice_callback",
			"immutable_token_make",
			"immutable_token_borrow",
			"immutable_token_visit",
			"immutable_token_consume",
			"immutable_token_destroy",
			"immutable_token_with_callback",
		])
			expect(functions.find((fn) => fn.name === name)?.status).toBe("bound");
	});
	it.each([
		["immutable_token_inout", "duplicate ownership"],
		["immutable_token_array_out", "element ownership"],
	])("rejects unsafe resource or array storage through %s", (name, reason) => {
		const entry = functions.find((fn) => fn.name === name);
		expect(entry?.status).toBe("needs-facts");
		expect(entry?.gaps?.some((gap) => gap.reason.includes(reason))).toBe(true);
	});
});
it("rejects all unsupported const tagged storage layouts", () => {
	const functions = inspectFunctions(project("ffi-const-tagged"), "const_tagged");
	for (const name of [
		"tagged_bad_overlap",
		"tagged_bad_promoted_overlap",
		"tagged_bad_prefix",
		"tagged_bad_offset",
		"tagged_bad_width",
	]) {
		const entry = functions.find((fn) => fn.name === name);
		expect(entry?.status, name).toBe("needs-facts");
		expect(
			entry?.gaps?.some(({ reason }) =>
				reason.includes("compatible discriminator storage"),
			),
			name,
		).toBe(true);
	}
});
it("preserves anonymous field declarations when the project moves", () => {
	const first = project(),
		second = project();
	const sdk = declarations(first);
	const shape = /interface ShapeEnvelope \{([^}]+)/.exec(sdk)?.[1];
	expect(shape).toMatch(/\bx: number;/);
	const detail = /\bdetail: (\w+);/.exec(shape ?? "")?.[1];
	expect(detail).toBeDefined();
	expect(sdk).toMatch(new RegExp(`interface ${detail} \\{[^}]*\\bcode: number;`));
	expect(declarations(second)).toBe(sdk);
	expect(sdk).not.toContain(first);
	expect(sdk).not.toContain(second);
});
it.each([false, true])("maps const anonymous inputs with a handle fact %s", (handles) => {
	const directory = project();
	if (handles)
		writeFileSync(
			join(directory, "records.ffi.ts"),
			`export default ${JSON.stringify({
				headers: ["records.h"],
				find: [{ includeDirs: ["."], sources: ["records.c"] }],
				types: {
					ConstShapePacket: { handle: {} },
					ConstPromotedPacket: { handle: {} },
				},
			})};\n`,
		);
	const inspected = cli(directory, "inspect", "records", "--json");
	expect(inspected.status, inspected.stderr || inspected.stdout).toBe(0);
	const report = JSON.parse(inspected.stdout) as {
		functions: Array<{
			name: string;
			status: string;
			gaps?: Array<{ reason: string }>;
		}>;
	};
	for (const name of ["shapes_const_copy", "shapes_const_promoted"]) {
		const entry = report.functions.find((candidate) => candidate.name === name);
		expect(entry?.status).toBe("bound");
	}
});
it("detects anonymous member ABI changes that preserve the JavaScript types", () => {
	const directory = project();
	const accepted = cli(directory, "check", "--update", "--json");
	expect(accepted.status, accepted.stderr || accepted.stdout).toBe(0);
	const sdk = declarations(directory);
	const header = join(directory, "records.h");
	writeFileSync(
		header,
		readFileSync(header, "utf8").replace("int code;", "double code;"),
	);
	expect(declarations(directory)).toBe(sdk);
	const checked = cli(directory, "check", "--json");
	expect(checked.status, checked.stderr || checked.stdout).toBe(1);
	const report = JSON.parse(checked.stdout) as FfiCheckReport;
	expect(
		report.libraries[0]?.changes.some(
			(change) => change.path.includes("detail") && change.kind === "changed",
		),
	).toBe(true);
});
