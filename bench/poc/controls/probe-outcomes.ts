import type { CommandRecord } from "./command.ts";

type ProbeCommand = Pick<CommandRecord, "status" | "stdout" | "stderr">;

type Stage = "executed" | "failed" | "unsupported-host" | "not-applicable";

function lines(record: ProbeCommand): Array<string> {
	return record.stdout.split("\n").filter((line) => line.length > 0);
}

export function machOStages(record: ProbeCommand, host: "darwin" | "linux") {
	const output = lines(record);
	const executions = output
		.map((line) => /^PASS (\d+) (\d+) \(exit (\d+)\)$/.exec(line))
		.filter((match) => match !== null)
		.map((match) => ({
			left: Number(match[1]),
			right: Number(match[2]),
			exit: Number(match[3]),
		}));
	const formatPassed = output.some((line) =>
		line.startsWith("PASS  Four Mach-O objects"),
	);
	const skipped = output.some((line) => line.startsWith("SKIP  Linking and execution"));
	const format: Stage = record.status === 0 && formatPassed ? "executed" : "failed";
	const linked: Stage =
		record.status !== 0
			? "failed"
			: host === "linux" && skipped
				? "unsupported-host"
				: host === "darwin" && executions.length === 2
					? "executed"
					: "failed";
	return {
		objectEmission: format,
		formatInspection: format,
		link: linked,
		execution: linked,
		executions,
		expectedExecutions: [
			{ left: 8, right: 14, exit: 142 },
			{ left: 10, right: 14, exit: 174 },
		],
	} as const;
}

interface ElfRow {
	readonly label: string;
	readonly emitted: ReadonlyArray<string>;
	readonly location: string;
	readonly rightOffset?: number;
	readonly displacement?: number;
	readonly output: string;
}

export function elfStages(record: ProbeCommand, supported: boolean) {
	const rows: Array<ElfRow> = [];
	for (const line of lines(record)) {
		const fields = line.split(" | ");
		if (fields.length !== 4) continue;
		const [label, emitted, location, output] = fields as [string, string, string, string];
		const placed = /right at (\d+), rel32 \+(\d+)/.exec(location);
		rows.push({
			label,
			emitted:
				emitted === "emitted none" ? [] : emitted.replace(/^emitted /, "").split(" + "),
			location,
			...(placed
				? { rightOffset: Number(placed[1]), displacement: Number(placed[2]) }
				: {}),
			output,
		});
	}
	const passed = lines(record).some((line) => line.startsWith("PASS  5 builds"));
	const unsupported =
		!supported &&
		record.status === 1 &&
		/AssertionError[^\n]*: Requires Linux x86-64/.test(record.stderr);
	const ran: Stage = unsupported
		? "unsupported-host"
		: supported && record.status === 0 && rows.length === 5 && passed
			? "executed"
			: "failed";
	return {
		functionEmission: ran,
		// The probe writes a complete static PIE itself; no object file or linker exists.
		imageWriting: ran,
		link: "not-applicable" as Stage,
		execution: ran,
		reuseChecks: ran,
		rows,
		reference: {
			host: "Linux x86-64, Node 24.24.0, empty PATH",
			rightOffset: { cold: 329, edit: 330 },
			displacement: { cold: 102, edit: 103 },
			outputs: { cold: "8 14", edit: "10 14" },
		},
	};
}

export function independentInspectionStage(
	inspection:
		| {
				readonly status: number | null;
				readonly instructionCount: number;
				readonly signatures: ReadonlyArray<{ readonly status: number | null }>;
		  }
		| undefined,
): Stage {
	return inspection?.status === 0 &&
		inspection.instructionCount > 0 &&
		inspection.signatures.length > 0 &&
		inspection.signatures.every(({ status }) => status === 0)
		? "executed"
		: "failed";
}
