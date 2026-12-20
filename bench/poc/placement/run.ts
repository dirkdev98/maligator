import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { readMachO } from "../../../src/compiler/macho.ts";
import { PatchDeclined, PublishedImage } from "../../../src/driver/image/image.ts";
import type { FamilyChange, PreparedPatch } from "../../../src/driver/image/image.ts";
import type { Placement, TextMarker } from "../../../src/driver/image/placement.ts";
import { Trace } from "../../../src/driver/trace.ts";
import { Store } from "../../../src/store/store.ts";
import { captureRunManifest, writeResult } from "../manifest.ts";
import {
	matchesOracle,
	median,
	oracle,
	resolvePack,
	round,
	scratchDirectory,
} from "../scaling/harness.ts";
import { compareImages } from "./compare.ts";
import type { ImageComparison } from "./compare.ts";
import {
	compile,
	developmentLink,
	familyChanges,
	familyObjects,
	nopFiller,
	timedChild,
} from "./development.ts";
import type { CompiledProgram } from "./development.ts";
import { DEFAULT_FIXTURE, editLeaf, leafSymbol, writeFixture } from "./fixture.ts";
import type { FixtureOptions, LeafShape } from "./fixture.ts";

/**
 * Compact versus grouped development placement under one-family edits: equal size,
 * +32 B, +256 B, +4 KiB, shrinkage and growth past the edited group's slack, then
 * that overflow and +4 KiB again with the reserve beyond BL reach of the program. Each edit is patched into the same base
 * image under both placements, and a patch that declines is measured as the
 * development link that replaces it. Per edit and placement the result records the
 * outcome, bytes written to the staged clone, sites and symbols rewritten, CPU time,
 * whether the executable matches Node, and how it compares with a fresh link of the
 * edited sources.
 *
 * CPU time is the process's user plus system time around `prepare` and `write`, plus
 * the median CPU of the `cp -c` clone `write` launches, measured on its own; `ld`'s
 * is its child process time. Other agents may share the machine, so wall times are
 * indicative only.
 */

const { values } = parseArgs({
	options: {
		pack: { type: "string" },
		repeats: { type: "string", default: "7" },
		"relink-repeats": { type: "string", default: "3" },
		modules: { type: "string", default: String(DEFAULT_FIXTURE.modules) },
		leaves: { type: "string", default: String(DEFAULT_FIXTURE.leaves) },
		"far-mib": { type: "string", default: "130" },
		keep: { type: "boolean", default: false },
	},
});

const pack = resolvePack(values.pack);
const repeats = Number(values.repeats);
const relinkRepeats = Number(values["relink-repeats"]);
const farBytes = Number(values["far-mib"]) * 2 ** 20;
const fixture: FixtureOptions = {
	...DEFAULT_FIXTURE,
	modules: Number(values.modules),
	leaves: Number(values.leaves),
};
const RESERVE = 4 * 2 ** 20;
const INPUTS = [["7"], ["-3"], ["1000"]];
const PLACEMENTS: Record<"compact" | "grouped", Placement> = {
	compact: { kind: "compact" },
	grouped: { kind: "grouped", groupFamilies: 256, granule: 4096 },
};
type PlacementName = keyof typeof PLACEMENTS;

interface Base {
	readonly placement: PlacementName;
	readonly far: boolean;
	readonly output: string;
	readonly digest: string;
	readonly before: ReadonlyArray<TextMarker>;
}

interface Edit {
	readonly name: string;
	readonly far: boolean;
	readonly shape: LeafShape;
	readonly program: CompiledProgram;
	readonly changes: ReadonlyArray<FamilyChange>;
	readonly delta: number;
}

function cpuSince(start: NodeJS.CpuUsage): number {
	const used = process.cpuUsage(start);
	return (used.user + used.system) / 1000;
}

function textSize(object: Uint8Array): number {
	const section = readMachO(object).sections.find(
		(entry) => entry.segment === "__TEXT" && entry.name === "__text",
	);
	if (section === undefined) throw new Error("a family object has no text");
	return section.size;
}

function bytesWritten(prepared: PreparedPatch): number {
	let total = 32 * prepared.slots.length;
	for (const page of prepared.pages.values()) total += page.length;
	return total;
}

const root = scratchDirectory("placement");
try {
	const source = path.join(root, "src");
	const store = path.join(root, "store");
	const entry = writeFixture(source, fixture);
	const program = compile(entry, store, pack, path.join(root, "compile"));
	const objects = familyObjects(program.archives);
	process.stderr.write(`fixture: ${program.order.length} families\n`);

	const far = nopFiller(pack, farBytes);
	const bases = new Map<string, Base>();
	const indexCosts: Array<Record<string, unknown>> = [];
	for (const farVariant of [false, true]) {
		for (const placement of Object.keys(PLACEMENTS) as Array<PlacementName>) {
			const key = `${placement}${farVariant ? "-far" : ""}`;
			const output = path.join(root, "base", key, "app");
			const before = farVariant ? [far] : [];
			const link = developmentLink(program, {
				pack,
				placement: PLACEMENTS[placement],
				reserve: RESERVE,
				output,
				before,
			});
			bases.set(key, { placement, far: farVariant, output, digest: link.digest, before });
			// Index costs, medians of `repeats` after a warm-up open: decoded by an open
			// without a stored index, persisted into an empty store, read back by an open.
			const computed = PublishedImage.open(output, link.digest);
			const computeCpu: Array<number> = [];
			const persistCpu: Array<number> = [];
			const loadCpu: Array<number> = [];
			let indexBytes = 0;
			let loadedKind = "";
			for (let run = 0; run < repeats; run++) {
				const indexStore = new Store(path.join(root, "index-store", `${key}-${run}`));
				let started = process.cpuUsage();
				const opened = PublishedImage.open(output, link.digest, { store: indexStore });
				computeCpu.push(cpuSince(started));
				started = process.cpuUsage();
				indexBytes = opened.persistIndex(indexStore);
				persistCpu.push(cpuSince(started));
				started = process.cpuUsage();
				const loaded = PublishedImage.open(output, link.digest, {
					store: new Store(indexStore.root),
				});
				loadCpu.push(cpuSince(started));
				loadedKind = loaded.indexSource.kind;
			}
			const sites = program.order.reduce(
				(total, symbol) => total + (computed.sites(symbol)?.length ?? 0),
				0,
			);
			indexCosts.push({
				image: key,
				imageBytes: readFileSync(output).length,
				linkCpuMs: link.cpuMs,
				families: program.order.length,
				sites,
				indexBytes,
				openDecodingIndexCpuMs: round(median(computeCpu), 2),
				persistCpuMs: round(median(persistCpu), 2),
				openWithStoredIndexCpuMs: round(median(loadCpu), 2),
				loaded: loadedKind,
			});
		}
	}

	// The edited leaf sits mid-group under grouped placement, in a group whose slack
	// holds +256 B and leaves room below 4 KiB to overflow it.
	const grouped = bases.get("grouped")!;
	const groupedImage = PublishedImage.open(grouped.output, grouped.digest);
	const leaf = Math.floor(fixture.leaves / 2);
	let target: { module: number; slack: number } | undefined;
	for (let step = 0; step < fixture.modules && target === undefined; step++) {
		const module = (Math.floor(fixture.modules / 2) + step) % fixture.modules;
		const slack = groupedImage.group(leafSymbol(module, leaf))!.slack;
		if (slack >= 640 && slack <= 3456) target = { module, slack };
	}
	if (target === undefined)
		throw new Error("no group has slack between 640 and 3456 bytes");
	const symbol = leafSymbol(target.module, leaf);
	const baseSize = textSize(objects.get(symbol)!);
	process.stderr.write(
		`target ${symbol}: ${baseSize} B, group slack ${target.slack} B\n`,
	);

	// Each edit grows or shrinks the target by the least the fixture's statements allow
	// at or past its goal: heavy statements first, light ones to close the gap.
	const edits: Array<Edit> = [];
	const base = fixture.shape;
	const editTo = (name: string, goal: number | "equal", farVariant = false): Edit => {
		let shape: LeafShape =
			goal === "equal"
				? { ...base, seed: base.seed + 1 }
				: goal < 0
					? { ...base, heavy: Math.max(0, base.heavy + Math.round(goal / 216)) }
					: {
							...base,
							heavy: base.heavy + Math.floor(goal / 216),
							light: base.light + Math.ceil((goal % 216) / 16),
						};
		for (let attempt = 0; attempt < 8; attempt++) {
			editLeaf(source, fixture, target!.module, leaf, shape);
			const edited = compile(entry, store, pack, path.join(root, "compile"));
			const changes = familyChanges(objects, familyObjects(edited.archives));
			const change = changes.find((entry) => entry.symbol === symbol);
			const delta = change ? textSize(change.next) - baseSize : 0;
			const done = goal === "equal" ? delta === 0 : goal < 0 ? delta < 0 : delta >= goal;
			if (done) {
				const edit = {
					name,
					far: farVariant,
					shape,
					program: edited,
					changes,
					delta,
				};
				editLeaf(source, fixture, target!.module, leaf, base);
				return edit;
			}
			process.stderr.write(`${name}: ${JSON.stringify(shape)} grew ${delta} B\n`);
			// Constants can change how many instructions a statement takes, so an equal
			// size edit tries the next seed; growth adds light statements for the gap.
			shape =
				goal === "equal"
					? { ...shape, seed: shape.seed + 1 }
					: goal < 0
						? { ...shape, heavy: Math.max(0, shape.heavy - 1) }
						: {
								...shape,
								light: shape.light + Math.max(1, Math.ceil((goal - delta) / 16)),
							};
		}
		throw new Error(`no edit reached ${String(goal)} bytes of growth for ${name}`);
	};
	edits.push(editTo("equal size", "equal"));
	edits.push(editTo("+32 B", 32));
	edits.push(editTo("+256 B", 256));
	edits.push(editTo("+4 KiB", 4096));
	edits.push(editTo("shrink", -400));
	edits.push(editTo("overflow", target.slack + 4));
	edits.push({ ...edits[5]!, name: "far overflow", far: true });
	edits.push({ ...edits[3]!, name: "far +4 KiB", far: true });

	const rows: Array<Record<string, unknown>> = [];
	const cloneScratch = path.join(root, "clone");
	mkdirSync(cloneScratch, { recursive: true });
	for (const edit of edits) {
		// The oracle runs the edited sources, so the module is rewritten for it.
		editLeaf(source, fixture, target.module, leaf, edit.shape);
		const expected = oracle(entry, INPUTS);
		editLeaf(source, fixture, target.module, leaf, base);
		for (const placement of Object.keys(PLACEMENTS) as Array<PlacementName>) {
			const key = `${placement}${edit.far ? "-far" : ""}`;
			const baseImage = bases.get(key)!;
			const fresh = path.join(
				root,
				"fresh",
				`${edit.name}-${key}`.replace(/[^\w+-]/g, "_"),
				"app",
			);
			developmentLink(edit.program, {
				pack,
				placement: PLACEMENTS[placement],
				reserve: RESERVE,
				output: fresh,
				before: baseImage.before,
			});
			const model = PublishedImage.open(baseImage.output, baseImage.digest);
			let prepared: PreparedPatch | undefined;
			let declined: string | undefined;
			try {
				prepared = model.prepare({ changes: edit.changes });
			} catch (error) {
				if (!(error instanceof PatchDeclined)) throw error;
				declined = error.message;
			}
			const row: Record<string, unknown> = {
				edit: edit.name,
				placement,
				growthBytes: edit.delta,
				...(placement === "grouped"
					? { groupSlackBytes: model.group(symbol)?.slack }
					: {}),
			};
			if (prepared !== undefined) {
				const staged = path.join(
					root,
					"patched",
					`${edit.name}-${key}`.replace(/[^\w+-]/g, "_"),
					"app",
				);
				mkdirSync(path.dirname(staged), { recursive: true });
				const prepareCpu: Array<number> = [];
				const writeCpu: Array<number> = [];
				const wall: Array<number> = [];
				for (let run = 0; run <= repeats; run++) {
					rmSync(staged, { force: true });
					const startedWall = performance.now();
					let started = process.cpuUsage();
					const plan = model.prepare({ changes: edit.changes });
					const planned = cpuSince(started);
					started = process.cpuUsage();
					model.write(new Trace(), plan, staged);
					const written = cpuSince(started);
					// The first run warms the JIT and the page cache.
					if (run === 0) continue;
					prepareCpu.push(planned);
					writeCpu.push(written);
					wall.push(performance.now() - startedWall);
				}
				const cloneCpu: Array<number> = [];
				for (let run = 0; run < 3; run++) {
					const copy = path.join(cloneScratch, `copy-${run}`);
					rmSync(copy, { force: true });
					cloneCpu.push(timedChild("/bin/cp", ["-c", baseImage.output, copy]));
					rmSync(copy, { force: true });
				}
				const comparison: ImageComparison = compareImages(
					readFileSync(staged),
					readFileSync(fresh),
				);
				const run = matchesOracle(staged, expected);
				const { stats } = prepared;
				Object.assign(row, {
					outcome: stats.outcome,
					moved: stats.moved.length,
					shifted: stats.shifted,
					bytesWritten: bytesWritten(prepared),
					pages: stats.pages,
					sitesRewritten: stats.incomingFixups + stats.outgoingFixups + stats.rows,
					incomingFixups: stats.incomingFixups,
					outgoingFixups: stats.outgoingFixups,
					rows: stats.rows,
					symbolsRewritten: stats.moved.length + stats.shifted,
					cpuMs: round(median(prepareCpu) + median(writeCpu) + median(cloneCpu), 2),
					prepareCpuMs: round(median(prepareCpu), 2),
					writeCpuMs: round(median(writeCpu), 2),
					cloneCpuMs: median(cloneCpu),
					wallMs: round(median(wall), 2),
					samples: {
						prepareCpuMs: prepareCpu.map((value) => round(value, 3)),
						writeCpuMs: writeCpu.map((value) => round(value, 3)),
					},
					freshRebuild: comparison,
					matchesNode: run.ok,
					signatureValid: spawnSync("codesign", ["-v", staged]).status === 0,
				});
			} else {
				const linkCpu: Array<number> = [];
				const openCpu: Array<number> = [];
				const relinked = path.join(
					root,
					"relink",
					`${edit.name}-${key}`.replace(/[^\w+-]/g, "_"),
					"app",
				);
				for (let run = 0; run < relinkRepeats; run++) {
					const link = developmentLink(edit.program, {
						pack,
						placement: PLACEMENTS[placement],
						reserve: RESERVE,
						output: relinked,
						before: baseImage.before,
					});
					linkCpu.push(link.cpuMs);
					const started = process.cpuUsage();
					PublishedImage.open(relinked, link.digest);
					openCpu.push(cpuSince(started));
				}
				const run = matchesOracle(relinked, expected);
				Object.assign(row, {
					outcome: "relink",
					declined,
					bytesWritten: readFileSync(relinked).length,
					cpuMs: round(median(linkCpu) + median(openCpu), 2),
					linkCpuMs: median(linkCpu),
					modelCpuMs: round(median(openCpu), 2),
					freshRebuild: compareImages(readFileSync(relinked), readFileSync(fresh)),
					matchesNode: run.ok,
				});
			}
			rows.push(row);
			process.stderr.write(
				`${edit.name.padEnd(12)} ${placement.padEnd(8)} ${String(row.outcome).padEnd(9)} ${String(row.bytesWritten).padStart(10)} B ${String(row.sitesRewritten ?? "-").padStart(5)} sites ${String(row.cpuMs).padStart(8)} ms CPU fresh=${(row.freshRebuild as ImageComparison).match} node=${String(row.matchesNode)}\n`,
			);
		}
	}

	const manifest = captureRunManifest(
		"placement",
		{
			fixture,
			families: program.order.length,
			reserveBytes: RESERVE,
			farFillerBytes: farBytes,
			repeats,
			relinkRepeats,
			target: { symbol, textBytes: baseSize, groupSlackBytes: target.slack },
			placements: PLACEMENTS,
		},
		{ pack },
	);
	writeResult(manifest, { index: indexCosts, edits: rows });
} finally {
	if (values.keep) process.stderr.write(`kept ${root}\n`);
	else rmSync(root, { recursive: true, force: true });
}
