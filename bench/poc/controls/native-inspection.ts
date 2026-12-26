import { execFile, execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";

const sectionLine = "Section (?:\\(__TEXT, (\\w+)\\)|(\\w+)): (\\d+)";

function inspect(tool: string, args: Array<string>, file: string): string {
	try {
		return execFileSync(tool, [...args, file], {
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
			stdio: ["ignore", "pipe", "pipe"],
		});
	} catch (error) {
		throw new Error(`could not inspect ${file} with ${tool}: ${String(error)}`, {
			cause: error,
		});
	}
}

/** Counts a section across all members of an archive, or in one Mach-O file. */
export function textSection(
	file: string,
	section: string,
	size = "/usr/bin/size",
): number {
	const listing = inspect(size, ["-m"], file);
	let bytes = 0;
	for (const match of listing.matchAll(new RegExp(sectionLine, "g"))) {
		if ((match[1] ?? match[2]) === section) bytes += Number(match[3]);
	}
	return bytes;
}

/** Attributes text bytes to named symbols using one successfully inspected object. */
export function sizeTextSymbols(
	object: string,
	tools = { nm: "/usr/bin/nm", size: "/usr/bin/size" },
) {
	const listing = inspect(tools.nm, ["-n", "-m"], object);
	const sections = inspect(tools.size, ["-m", "-l"], object);
	const text = /Section (?:\(__TEXT, __text\)|__text): (\d+) \(addr 0x([0-9a-f]+)/i.exec(
		sections,
	);
	if (text === null) throw new Error(`${object} has no readable __TEXT,__text section`);
	const textSize = Number(text[1]);
	const textEnd = Number.parseInt(text[2]!, 16) + textSize;
	const starts = listing
		.split("\n")
		.map((line) =>
			/^([0-9a-f]+) \(__TEXT,__text\) (?:non-)?external (?:\[[^\]]+\] )?(\S+)/i.exec(
				line,
			),
		)
		.filter((match) => match !== null && !match[2]!.startsWith("ltmp"))
		.map((match) => ({ address: Number.parseInt(match![1]!, 16), symbol: match![2]! }));
	const symbols = new Map<string, number>();
	starts.forEach(({ address, symbol }, index) => {
		const end = starts[index + 1]?.address ?? textEnd;
		symbols.set(symbol, (symbols.get(symbol) ?? 0) + Math.max(0, end - address));
	});
	return { text: textSize, symbols };
}

const compile = promisify(execFile);

/** A partial set of inspected units cannot establish fixture-wide native sizes. */
export async function inspectCompiledUnits(
	units: ReadonlyArray<{
		readonly id: string;
		readonly sourceChunks: ReadonlyArray<string>;
	}>,
	options: {
		readonly directory: string;
		readonly jobs: number;
		readonly compiler: string;
		readonly flags: ReadonlyArray<string>;
	},
	observe: (sized: ReturnType<typeof sizeTextSymbols>) => void,
): Promise<void> {
	let next = 0;
	const failures: Array<Error> = [];
	const worker = async () => {
		while (next < units.length) {
			const unit = units[next++]!;
			const source = path.join(options.directory, `${unit.id}.c`);
			const object = path.join(options.directory, `${unit.id}.o`);
			try {
				writeFileSync(source, unit.sourceChunks.join(""));
				await compile(
					"/usr/bin/nice",
					[
						"-n",
						"15",
						options.compiler,
						...options.flags,
						"-w",
						"-c",
						source,
						"-o",
						object,
					],
					{ maxBuffer: 4 * 1024 * 1024 },
				);
				observe(sizeTextSymbols(object));
			} catch (error) {
				failures.push(
					new Error(`native unit ${unit.id}: ${String(error)}`, { cause: error }),
				);
			} finally {
				rmSync(source, { force: true });
				rmSync(object, { force: true });
			}
		}
	};
	await Promise.all(Array.from({ length: Math.max(1, options.jobs) }, worker));
	if (failures.length > 0) {
		throw new AggregateError(
			failures.slice(0, 5),
			`native compilation or inspection failed for ${failures.length} of ${units.length} units`,
		);
	}
}
