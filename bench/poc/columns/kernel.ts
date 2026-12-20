export const columnTypes = [
	{ name: "Uint8Array", bytes: 1, value: "" },
	{ name: "Int32Array", bytes: 4, value: " - 1024" },
	{ name: "Float64Array", bytes: 8, value: " - 0.25" },
] as const;
export const operations = ["read", "write"] as const;
export const accesses = ["local", "field", "parameter"] as const;

export type ColumnType = (typeof columnTypes)[number];
export type Operation = (typeof operations)[number];
export type Access = (typeof accesses)[number];

/** Separate entries keep each indexed expression visible to both compilers and JITs. */
export function columnSource(
	type: ColumnType,
	operation: Operation,
	access: Access,
): string {
	const constructor = `new ${type.name}(length)`;
	const column = access === "field" ? "owner.column" : "column";
	const make =
		access === "field"
			? `const owner = { column: ${constructor} }; seed(owner.column);`
			: access === "local"
				? `const column = ${constructor}; seed(column);`
				: "";
	const signature = access === "parameter" ? ", column" : "";
	const argument = access === "parameter" ? ", makeColumn(length)" : "";
	const index =
		operation === "read"
			? `sum += ${column}[i];`
			: `${column}[i] = ((i + pass) & 255)${type.value};`;
	const oracle =
		operation === "read"
			? "sum"
			: `createHash("sha256").update(new Uint8Array(${column}.buffer)).digest("hex")`;
	const warmValue = operation === "read" ? "sum" : `${column}[length - 1]`;
	return `${operation === "write" ? 'import { createHash } from "node:crypto";' : ""}

function seed(column) {
	${
		operation === "read"
			? `
	column.fill(3${type.value}, 0, column.length >> 1);
	column.fill(17${type.value}, column.length >> 1);
	`
			: ""
	}
}

function makeColumn(length) {
	const column = ${constructor};
	seed(column);
	return column;
}

function kernel(length, passes, check${signature}) {
	${make}
	let sum = 0;
	const start = performance.now();
	const cpuStart = process.cpuUsage();
	for (let pass = 0; pass < passes; pass++) {
		for (let i = 0; i < length; i++) {
			${index}
		}
	}
	const cpu = process.cpuUsage(cpuStart);
	const wallMs = performance.now() - start;
	if (check) {
		return { value: ${oracle}, cpuUs: cpu.user + cpu.system, wallMs };
	}
	return ${warmValue};
}

function run(length, passes, check) {
	return kernel(length, passes, check${argument});
}

const length = Number(process.argv[2]);
const passes = Number(process.argv[3]);
const warmups = Number(process.argv[4]);
let warmChecksum = 0;
for (let i = 0; i < warmups; i++) warmChecksum += run(4096, 1, false);
const result = run(length, passes, true);
result.warmChecksum = warmChecksum;
console.log(JSON.stringify(result));
`;
}
