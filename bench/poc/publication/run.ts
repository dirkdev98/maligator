/**
 * PoC section 5: can a resident compiler publish a signed ~134 MB executable within
 * the 20 ms watch allowance for writing, signing and activation?
 *
 *   node bench/poc/publication/run.ts paths  [--case equal] [--image-bytes N]
 *   node bench/poc/publication/run.ts growth [--text-bytes N]
 *   node bench/poc/publication/run.ts sequence [--edits 200]
 *   node bench/poc/publication/run.ts atomic [--generations 6] [--paths p1,p2]
 *
 * Shared flags: --repeats (measured rounds, default 20), --warmups (default 2),
 * --seed, --text-bytes (generated code, default the historical 26,486,112),
 * --image-bytes (default the historical 134,055,688), --durable (fsync file and
 * directory before success), --reclaim deferred|inline (free the replaced
 * generation after or inside the rename, default deferred), --runtime (link the real
 * runtime archives), --keep (retain the scratch directory under
 * .cache/poc/publication).
 *
 * Rounds interleave the compared paths in rotating order. Verification (digests,
 * `codesign -v`, launches against the model), reclaiming retired generations and
 * garbage collection run outside every publication clock.
 */
import { spawn, spawnSync } from "node:child_process";
import {
	closeSync,
	fstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	rmSync,
	statSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import {
	captureRunManifest,
	pairedSummary,
	repositoryRoot,
	writeResult,
} from "../manifest.ts";
import {
	type BaseImage,
	buildBase,
	checkAgainstCleanEncoding,
	darwinToolchain,
	digest,
	type Edit,
	type Generation,
	generationId,
	type ImageOptions,
	linkOrder,
	type NextGeneration,
	nextGeneration,
	readLinkedGeneration,
	type RuntimePack,
	type Toolchain,
	verifyPublished,
	writeGeneratedObject,
} from "./build.ts";
import { CloneService } from "./clone-service.ts";
import { readCodeDirectory, writeSignature } from "./codesign.ts";
import {
	cleanLayout,
	encodeText,
	LayoutCapacityError,
	type LayoutOptions,
	type Packing,
	type Policy,
} from "./layout.ts";
import { parseImage } from "./macho-image.ts";
import { editFunction, fixedBytes, Model, random } from "./program.ts";
import {
	cloneProbe,
	PATHS,
	type PathName,
	publish,
	type PublishResult,
} from "./publish.ts";
import { runtimePack } from "./runtime-pack.ts";

const HISTORICAL_TEXT_BYTES = 26_486_112;
const HISTORICAL_IMAGE_BYTES = 134_055_688;
const WATCH_ALLOWANCE_MS = 20;
const WATCH_FLAG_MS = 50;

const { positionals, values } = parseArgs({
	allowPositionals: true,
	options: {
		repeats: { type: "string", default: "20" },
		warmups: { type: "string", default: "2" },
		seed: { type: "string", default: "1" },
		"text-bytes": { type: "string", default: String(HISTORICAL_TEXT_BYTES) },
		"image-bytes": { type: "string", default: String(HISTORICAL_IMAGE_BYTES) },
		packing: { type: "string", default: "grouped" },
		case: { type: "string", default: "equal" },
		cases: { type: "string", default: "equal,grow32,grow256,grow4k,shrink,overflow" },
		policies: { type: "string", default: "tight,grouped,relocate" },
		paths: { type: "string" },
		edits: { type: "string", default: "200" },
		generations: { type: "string", default: "6" },
		durable: { type: "boolean", default: false },
		reclaim: { type: "string", default: "deferred" },
		runtime: { type: "boolean", default: false },
		keep: { type: "boolean", default: false },
	},
});

const experiment = positionals[0];
const repeats = Number(values.repeats);
const warmups = Number(values.warmups);
const seed = Number(values.seed);
const textBytes = Number(values["text-bytes"]);
const imageBytes = Number(values["image-bytes"]);
if (repeats < 15) throw new Error("--repeats below 15 cannot support a median and p95");
const reclaim = values.reclaim as "inline" | "deferred";
if (reclaim !== "inline" && reclaim !== "deferred")
	throw new Error("--reclaim is inline or deferred");

// A verification read of a 134 MB image leaves external memory that V8 would
// otherwise free in the middle of a later publication.
setFlagsFromString("--expose-gc");
const collectGarbage = runInNewContext("gc") as () => void;
let verificationBuffer = Buffer.alloc(0);

function fileDigest(file: string): string {
	const fd = openSync(file, "r");
	try {
		const size = fstatSync(fd).size;
		if (verificationBuffer.length < size) verificationBuffer = Buffer.alloc(size);
		for (let offset = 0; offset < size;) {
			offset += readSync(fd, verificationBuffer, offset, size - offset, offset);
		}
		return digest(verificationBuffer.subarray(0, size));
	} finally {
		closeSync(fd);
	}
}

const work = path.join(
	repositoryRoot,
	".cache",
	"poc",
	"publication",
	experiment ?? "none",
);

function layoutOptions(packing: Packing): LayoutOptions {
	return {
		packing,
		groupSize: 256,
		groupAlign: 4096,
		freeBytes: 1 << 20,
		// Stubs, and the runtime text when linked, follow the generated section.
		tailBytes: values.runtime ? 32 << 20 : 1 << 20,
	};
}

function imageOptions(
	packing: Packing,
	runtime: RuntimePack | undefined,
	groupSize = 256,
): ImageOptions {
	return {
		seed,
		textBytes,
		imageBytes,
		depth: 2,
		layout: { ...layoutOptions(packing), groupSize },
		...(runtime === undefined ? {} : { runtime }),
	};
}

export interface Stats {
	readonly n: number;
	readonly median: number;
	readonly p95: number;
	readonly max: number;
	readonly min: number;
}

function stats(samples: ReadonlyArray<number>): Stats {
	const sorted = [...samples].sort((left, right) => left - right);
	const n = sorted.length;
	const middle = n >> 1;
	const round = (value: number) => Math.round(value * 1000) / 1000;
	return {
		n,
		median: round(n % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2),
		p95: round(sorted[Math.min(n - 1, Math.ceil(0.95 * n) - 1)]!),
		max: round(sorted[n - 1]!),
		min: round(sorted[0]!),
	};
}

function percentile(sorted: Int32Array, p: number): number {
	return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
}

function describeImage(base: BaseImage) {
	const sizes = base.program.sizes.slice().sort();
	const { layout } = base;
	let code = 0;
	for (const size of base.program.sizes) code += size;
	const text = base.layoutImage.sections.find(
		(s) => s.segment === "__TEXT" && s.name === "__text",
	)!;
	return {
		file: path.relative(repositoryRoot, base.path),
		imageBytes: base.image.length,
		textSectionBytes: text.size,
		generatedSectionBytes: layout.capacity,
		functionBytes: code,
		paddingBytes: layout.end - code - (layout.island?.capacity ?? 0),
		freeBytes: layout.capacity - layout.end,
		packBytes: base.packBytes,
		functions: base.program.count,
		groups:
			layout.options.packing === "grouped"
				? Math.ceil(base.program.count / layout.options.groupSize)
				: 0,
		functionSize: {
			p10: percentile(sizes, 0.1),
			p50: percentile(sizes, 0.5),
			p90: percentile(sizes, 0.9),
			p99: percentile(sizes, 0.99),
			max: sizes[sizes.length - 1]!,
			mean: Math.round(code / base.program.count),
		},
		callSites: base.program.callees.length,
		helperSites: base.program.helperTargets.length,
		helpers: base.program.helperNames.length,
		veneers: layout.veneers.size,
		island: layout.island ?? null,
		codeSignatureBytes: base.layoutImage.codeSignature.size,
		pages: Math.ceil(base.directory.codeLimit / 4096),
		baseLinkMs: Math.round(base.linkMs),
	};
}

/**
 * Functions whose start moves for an edit at every possible location, from the
 * real layout: the distribution behind a single measured edit.
 */
function movementModel(base: BaseImage, policy: Policy) {
	const { program, layout } = base;
	const { groupSize } = layout.options;
	const model: Record<string, Stats> = {};
	for (const delta of [32, 256, 4096]) {
		const moved: Array<number> = [];
		for (let i = 0; i < program.count; i++) {
			if (policy === "tight") {
				moved.push(program.count - 1 - i);
				continue;
			}
			const last =
				Math.min(program.count, (Math.floor(i / groupSize) + 1) * groupSize) - 1;
			const groupEnd = layout.offsets[last]! + program.sizes[last]!;
			const limit = last + 1 < program.count ? layout.offsets[last + 1]! : layout.end;
			if (delta <= limit - groupEnd) moved.push(last - i);
			else moved.push(policy === "relocate" ? 1 : program.count - 1 - i);
		}
		model[`+${delta}`] = stats(moved);
	}
	return model;
}

const CASES = ["equal", "grow32", "grow256", "grow4k", "shrink", "overflow"] as const;
type Case = (typeof CASES)[number];

interface EditTarget {
	readonly index: number;
	readonly size: number;
	/** Free bytes between the end of the function's group and the next group. */
	readonly groupSlack: number;
}

/**
 * A mid-text function of ordinary size whose 256-function group has between 1 and
 * 3.5 KiB of rounding slack: +32 B and +256 B then fit, +4 KiB and `overflow` do not.
 */
function chooseEditTarget(grouped: BaseImage): EditTarget {
	const { program, layout } = grouped;
	const { groupSize } = layout.options;
	for (let index = Math.floor(program.count * 0.4); index < program.count; index++) {
		const size = program.sizes[index]!;
		if (size < 512 || size > 4096) continue;
		const group = Math.floor(index / groupSize);
		const last = Math.min(program.count, (group + 1) * groupSize) - 1;
		if (last === program.count - 1) continue;
		const groupEnd = layout.offsets[last]! + program.sizes[last]!;
		const slack = layout.offsets[last + 1]! - groupEnd;
		if (slack >= 1024 && slack <= 3584) return { index, size, groupSlack: slack };
	}
	throw new Error("no function qualifies as the edit target");
}

function editFor(target: EditTarget, kind: Case, previous: Generation): Edit {
	const deltas: Record<Case, number> = {
		equal: 0,
		grow32: 32,
		grow256: 256,
		grow4k: 4096,
		shrink: -64,
		overflow: target.groupSlack + 4,
	};
	const calls =
		previous.program.callStart[target.index + 1]! -
		previous.program.callStart[target.index]!;
	const helpers =
		previous.program.helperStart[target.index + 1]! -
		previous.program.helperStart[target.index]!;
	const size = Math.max(fixedBytes(calls, helpers), target.size + deltas[kind]);
	const next = random(CASES.indexOf(kind) + 1);
	return { index: target.index, size, seed: next() };
}

function verificationInputs(
	program: { count: number },
	index: number,
): Array<readonly [number, number]> {
	return [
		[0, program.count],
		[Math.max(0, index - 300), 600],
		[(index * 7919) % program.count, 1000],
	];
}

interface Prepared {
	readonly next: NextGeneration;
	readonly expectedDigest: string;
	readonly linkInputs: Partial<Record<PathName, ReadonlyArray<string>>>;
}

/** Everything a publication round needs, prepared and checked before any clock. */
function prepare(
	base: BaseImage,
	next: NextGeneration,
	directory: string,
	withLinks: boolean,
): Prepared {
	const id = next.id;
	checkAgainstCleanEncoding(next);
	const signed = Buffer.from(next.image);
	writeSignature(signed, next.directory);
	const linkInputs: Partial<Record<PathName, ReadonlyArray<string>>> = {};
	if (withLinks) {
		const relocatable = path.join(directory, `${id}.relocatable.o`);
		const prepared = path.join(directory, `${id}.prepared.o`);
		writeGeneratedObject(relocatable, next, "relocatable");
		writeGeneratedObject(prepared, next, "prepared");
		linkInputs["link-relocatable"] = linkOrder(relocatable, base.objects);
		linkInputs["link-prepared"] = linkOrder(prepared, base.objects);
	}
	return { next, expectedDigest: digest(signed), linkInputs };
}

type Sample = PublishResult & { readonly reclaimMs: number };

interface RoundOutcome {
	readonly samples: Record<string, Array<Sample>>;
	readonly verification: Record<string, unknown>;
}

interface Environment {
	readonly toolchain: Toolchain;
	readonly runtime: RuntimePack | undefined;
	readonly clone: CloneService;
}

/** Frees the generation a deferred publication retired; never inside a clock. */
function reclaimRetired(retired: string): number {
	const started = performance.now();
	rmSync(retired, { force: true });
	return performance.now() - started;
}

/**
 * Publishes `prepared` over `destination` with each path, `warmups + repeats`
 * times in rotating order. Every in-process result must match the expected digest;
 * the first measured round of each path is also checked by `codesign -v` and
 * launches.
 */
function rounds(
	paths: ReadonlyArray<PathName>,
	prepared: Prepared,
	previous: string,
	destination: string,
	environment: Environment,
	editIndex: number,
): RoundOutcome {
	const samples: Record<string, Array<Sample>> = {};
	const verification: Record<string, unknown> = {};
	const model = new Model(prepared.next.program);
	const retired = path.join(
		path.dirname(destination),
		`.${path.basename(destination)}.retired`,
	);
	for (let round = -warmups; round < repeats; round++) {
		const order = paths.map((_, i) => paths[(i + round + warmups) % paths.length]!);
		for (const name of order) {
			collectGarbage();
			const result = publish({
				path: name,
				destination,
				previous,
				next: prepared.next,
				dirty: prepared.next.dirty,
				...(prepared.linkInputs[name] === undefined
					? {}
					: { linkInputs: prepared.linkInputs[name] }),
				toolchain: environment.toolchain,
				...(environment.runtime === undefined ? {} : { runtime: environment.runtime }),
				clone: environment.clone,
				durable: values.durable,
				reclaim,
				retired,
			});
			const reclaimMs = reclaim === "deferred" ? reclaimRetired(retired) : 0;
			if (result.inProcessImage && fileDigest(destination) !== prepared.expectedDigest) {
				throw new Error(`${name} published bytes that differ from the expected image`);
			}
			if (round < 0) continue;
			(samples[name] ??= []).push({ ...result, reclaimMs });
			if (round === 0) {
				verification[name] = {
					...verifyPublished(
						destination,
						prepared.next.program,
						prepared.next.id,
						verificationInputs(prepared.next.program, editIndex),
						model,
					),
					secondLaunchMs: launchMs(destination),
				};
			}
		}
	}
	return { samples, verification };
}

function launchMs(file: string): number {
	const started = performance.now();
	const run = spawnSync(file, ["0", "1"]);
	if (run.status !== 0)
		throw new Error(`${file} failed with ${run.status} ${run.signal}`);
	return performance.now() - started;
}

function summarizePaths(samples: Record<string, Array<Sample>>) {
	const summary: Record<string, unknown> = {};
	for (const [name, results] of Object.entries(samples)) {
		const total = stats(results.map((r) => r.totalMs));
		const steps: Record<string, number> = {};
		for (const key of new Set(results.flatMap((r) => Object.keys(r.steps)))) {
			steps[key] = stats(results.map((r) => r.steps[key] ?? 0)).median;
		}
		const first = results[0]!;
		summary[name] = {
			totalMs: total,
			stepMedianMs: steps,
			cpuMs: stats(results.map((r) => r.cpuMicros / 1000)),
			reclaimAfterActivationMs: stats(results.map((r) => r.reclaimMs)),
			bytesWritten: first.bytesWritten,
			bytesCopied: first.bytesCopied,
			bytesHashed: first.bytesHashed,
			signatureBytesWritten: first.signatureBytesWritten,
			writes: first.writes,
			fitsWatchAllowance: total.median <= WATCH_ALLOWANCE_MS,
			exceedsWatchFlag: total.median > WATCH_FLAG_MS,
		};
	}
	return summary;
}

function paired(
	samples: Record<string, Array<Sample>>,
	baseline: PathName,
	candidate: PathName,
) {
	const a = samples[baseline];
	const b = samples[candidate];
	if (a === undefined || b === undefined) return undefined;
	return {
		baseline,
		candidate,
		...pairedSummary(
			a.map((r) => r.totalMs),
			b.map((r) => r.totalMs),
		),
	};
}

function selectedPaths(fallback: ReadonlyArray<PathName>): Array<PathName> {
	const names = values.paths?.split(",") ?? fallback;
	for (const name of names) {
		if (!(PATHS as ReadonlyArray<string>).includes(name))
			throw new Error(`unknown path ${name}`);
	}
	return names as Array<PathName>;
}

function generationStats(next: NextGeneration) {
	const pages = new Set<number>();
	for (const range of next.dirty) {
		for (
			let page = Math.floor(range.offset / 4096);
			page * 4096 < range.offset + range.length;
			page++
		) {
			pages.add(page);
		}
	}
	return {
		movedSymbols: next.patch.moved.length,
		movedBytes: next.patch.movedBytes,
		incomingFixups: next.patch.incomingFixups,
		outgoingFixups: next.patch.outgoingFixups,
		tableFixups: next.patch.moved.length,
		zeroedBytes: next.patch.zeroedBytes,
		rangeExtensions: {
			veneers: next.layout.veneers.size,
			veneersWritten: next.patch.veneersWritten,
			veneersAdded: next.patch.veneersAdded,
			sitesThroughVeneers: next.patch.farSites,
		},
		relocatedToFreeRegion: next.relocated,
		dirtyRanges: next.dirty.length,
		dirtyBytes: next.dirty.reduce((total, range) => total + range.length, 0),
		dirtyPages: pages.size,
	};
}

/** Launch latency of a fresh image, keyed by what is new about it. */
function launchProbe(base: BaseImage, directory: string, rounds: number) {
	const firstNewContent: Array<number> = [];
	const firstSameContent: Array<number> = [];
	const repeat: Array<number> = [];
	for (let round = 0; round < rounds; round++) {
		const image = Buffer.from(base.image);
		image.writeUInt32LE(round + 1, base.uuidOffset);
		writeSignature(image, base.directory);
		const fresh = path.join(directory, `launch-${round}`);
		const copy = path.join(directory, `launch-${round}-copy`);
		writeFileSync(fresh, image, { mode: 0o755 });
		writeFileSync(copy, image, { mode: 0o755 });
		firstNewContent.push(launchMs(fresh));
		repeat.push(launchMs(fresh));
		firstSameContent.push(launchMs(copy));
		rmSync(fresh);
		rmSync(copy);
	}
	return {
		firstLaunchNewContentMs: stats(firstNewContent),
		firstLaunchSameContentNewFileMs: stats(firstSameContent),
		repeatLaunchMs: stats(repeat),
		samples: { firstNewContent, firstSameContent, repeat },
	};
}

function setup(): Environment {
	rmSync(work, { recursive: true, force: true });
	mkdirSync(work, { recursive: true });
	const toolchain = darwinToolchain();
	const runtime = values.runtime ? runtimePack(work) : undefined;
	return { toolchain, runtime, clone: CloneService.start(work, toolchain) };
}

function finish(
	environment: Environment,
	manifestExtra: Record<string, unknown>,
	data: unknown,
) {
	environment.clone.stop();
	const manifest = captureRunManifest(`publication-${experiment}`, {
		...manifestExtra,
		reclaim,
	});
	writeResult(manifest, data);
	if (!values.keep) rmSync(work, { recursive: true, force: true });
}

function pathsExperiment() {
	const environment = setup();
	const { toolchain, runtime } = environment;
	const packing = values.packing as Packing;
	const kind = values.case as Case;
	const base = buildBase(
		path.join(work, "base"),
		toolchain,
		imageOptions(packing, runtime),
		packing,
	);
	const grouped =
		packing === "grouped"
			? base
			: buildBase(
					path.join(work, "grouped"),
					toolchain,
					imageOptions("grouped", runtime),
					"grouped",
				);
	const target = chooseEditTarget(grouped);
	const edit = editFor(target, kind, base);
	const directory = path.join(work, "publish");
	mkdirSync(directory, { recursive: true });
	const paths = selectedPaths(PATHS);
	const prepared = prepare(
		base,
		nextGeneration(base, edit, packing, generationId(kind, 1)),
		directory,
		paths.some((name) => name.startsWith("link")),
	);
	const probe = cloneProbe(base.path, directory, environment.clone);
	const { samples, verification } = rounds(
		paths,
		prepared,
		base.path,
		path.join(directory, "app"),
		environment,
		edit.index,
	);
	const launch = launchProbe(base, directory, repeats);
	const data = {
		config: {
			repeats,
			warmups,
			seed,
			packing,
			case: kind,
			durable: values.durable,
			reclaim,
			runtime: runtime !== undefined,
			paths,
		},
		image: describeImage(base),
		edit: { ...edit, previousSize: target.size, groupSlack: target.groupSlack },
		generation: { ...generationStats(prepared.next), layoutMs: prepared.next.layoutMs },
		cloneProbe: probe,
		summary: summarizePaths(samples),
		paired: [
			paired(samples, "write-reuse", "clone-reuse"),
			paired(samples, "write-full", "write-reuse"),
			paired(samples, "copy-reuse", "clone-reuse"),
			paired(samples, "clone-codesign", "clone-reuse"),
			paired(samples, "link-relocatable", "link-prepared"),
		].filter((entry) => entry !== undefined),
		verification,
		launch,
		samples,
	};
	finish(environment, { textBytes, imageBytes, packing, case: kind }, data);
	printSummary(data.summary);
}

function growthExperiment() {
	const environment = setup();
	const { toolchain, runtime } = environment;
	const policies = values.policies.split(",") as Array<Policy>;
	const cases = values.cases.split(",") as Array<Case>;
	const paths = selectedPaths(["clone-reuse", "write-reuse", "copy-reuse"]);
	const bases: Partial<Record<Packing, BaseImage>> = {};
	const baseFor = (packing: Packing) =>
		(bases[packing] ??= buildBase(
			path.join(work, packing),
			toolchain,
			imageOptions(packing, runtime),
			packing,
		));
	const target = chooseEditTarget(baseFor("grouped"));
	const results: Array<unknown> = [];
	const movement: Record<string, unknown> = {};
	for (const policy of policies) {
		const packing: Packing = policy === "tight" ? "tight" : "grouped";
		const base = baseFor(packing);
		const directory = path.join(work, `publish-${policy}`);
		mkdirSync(directory, { recursive: true });
		movement[policy] = movementModel(base, policy);
		for (const kind of cases) {
			const edit = editFor(target, kind, base);
			const id = generationId(`${policy.slice(0, 4)}${kind}`, 1);
			const layoutMs: Array<number> = [];
			let next: NextGeneration | undefined;
			for (let round = -warmups; round < repeats; round++) {
				next = nextGeneration(base, edit, policy, id);
				if (round >= 0) layoutMs.push(next.layoutMs);
			}
			const prepared = prepare(base, next!, directory, false);
			const outcome = rounds(
				paths,
				prepared,
				base.path,
				path.join(directory, "app"),
				environment,
				edit.index,
			);
			const summary = summarizePaths(outcome.samples);
			results.push({
				policy,
				case: kind,
				edit: { ...edit, previousSize: target.size, groupSlack: target.groupSlack },
				generation: generationStats(prepared.next),
				layoutMs: stats(layoutMs),
				summary,
				paired: [
					paired(outcome.samples, "write-reuse", "clone-reuse"),
					paired(outcome.samples, "copy-reuse", "clone-reuse"),
				].filter((entry) => entry !== undefined),
				verification: outcome.verification,
				samples: { layoutMs, ...outcome.samples },
			});
			process.stdout.write(
				`${policy} ${kind}: moved ${prepared.next.patch.moved.length}, `,
			);
			printSummary(summary);
		}
	}
	const images = Object.fromEntries(
		Object.entries(bases).map(([key, base]) => [key, describeImage(base!)]),
	);
	finish(
		environment,
		{ textBytes, imageBytes },
		{
			config: {
				repeats,
				warmups,
				seed,
				policies,
				cases,
				paths,
				durable: values.durable,
				reclaim,
				runtime: runtime !== undefined,
			},
			images,
			target,
			movedSymbolsOverAllEditLocations: movement,
			results,
		},
	);
}

const LOCATIONS = ["start", "middle", "end", "hot"] as const;

interface SequenceEdit extends Edit {
	readonly kind: Case;
	readonly location: (typeof LOCATIONS)[number];
	readonly previousSize: number;
}

function sequenceEdits(base: Generation, count: number): Array<SequenceEdit> {
	const next = random(seed + 17);
	const program = base.program;
	const sizes = program.sizes.slice();
	// Shuffle a cross product so every block covers both growth sizes and locations.
	const schedule = LOCATIONS.flatMap((location) =>
		CASES.map((kind) => ({ location, kind })),
	);
	const edits: Array<SequenceEdit> = [];
	while (edits.length < count) {
		for (let i = schedule.length - 1; i > 0; i--) {
			const j = next() % (i + 1);
			[schedule[i], schedule[j]] = [schedule[j]!, schedule[i]!];
		}
		for (const { kind, location } of schedule) {
			if (edits.length === count) break;
			const band = Math.max(1, Math.floor(program.count / 20));
			const start = {
				start: 0,
				middle: Math.floor((program.count - band) / 2),
				end: program.count - band,
				hot: Math.floor(program.count / 3),
			}[location];
			const index = start + (next() % (location === "hot" ? Math.min(4, band) : band));
			const previousSize = sizes[index]!;
			const minimum = fixedBytes(
				program.callStart[index + 1]! - program.callStart[index]!,
				program.helperStart[index + 1]! - program.helperStart[index]!,
			);
			// Overflow exceeds a single group's maximum rounding slack on all policies.
			const delta = {
				equal: 0,
				grow32: 32,
				grow256: 256,
				grow4k: 4096,
				shrink: -64,
				overflow: 32768,
			}[kind];
			const size = Math.max(minimum, previousSize + delta);
			sizes[index] = size;
			edits.push({ kind, location, previousSize, index, size, seed: next() });
		}
	}
	return edits;
}

function fragmentation({ program, layout, image }: Generation) {
	let groupCode = 0;
	let relocationCode = 0;
	for (let i = 0; i < program.count; i++) {
		if (layout.offsets[i]! < layout.end) groupCode += program.sizes[i]!;
		else relocationCode += program.sizes[i]!;
	}
	const groupFreeBytes = layout.end - (layout.island?.capacity ?? 0) - groupCode;
	const relocationHolesBytes = layout.freeCursor - layout.end - relocationCode;
	const relocationUnusedBytes = layout.capacity - layout.freeCursor;
	const relocationFreeBytes = relocationHolesBytes + relocationUnusedBytes;
	return {
		groupFreeBytes,
		relocationFreeBytes,
		relocationHolesBytes,
		relocationUnusedBytes,
		groupFreeShare: groupFreeBytes / layout.capacity,
		relocationFreeShare: relocationFreeBytes / layout.capacity,
		textCapacityBytes: layout.capacity,
		functionBytes: groupCode + relocationCode,
		imageBytes: image.length,
	};
}

interface SequenceSpec {
	readonly name: string;
	readonly groupSize: number;
	readonly policy: Policy;
}

interface SequenceState {
	readonly spec: SequenceSpec;
	readonly base: BaseImage;
	readonly destination: string;
	readonly retired: string;
	readonly durable: boolean;
	readonly reclaim: "deferred" | "inline";
	current: Generation;
}

function sequenceState(
	spec: SequenceSpec,
	base: BaseImage,
	name = spec.name,
	durable = false,
	reclamation: SequenceState["reclaim"] = "deferred",
): SequenceState {
	const directory = path.join(work, name);
	mkdirSync(directory, { recursive: true });
	const destination = path.join(directory, "app");
	writeFileSync(destination, base.image, { mode: 0o755 });
	return {
		spec,
		base,
		current: base,
		destination,
		durable,
		retired: path.join(directory, "retired"),
		reclaim: reclamation,
	};
}

function sequenceStep(
	state: SequenceState,
	edit: SequenceEdit,
	ordinal: number,
	environment: Environment,
	verifyLaunch: boolean,
) {
	const { current, destination, retired, spec } = state;
	if (current.program.sizes[edit.index] !== edit.previousSize)
		throw new Error(`edit ${ordinal} starts from the wrong function size`);
	const id = generationId("sequence", ordinal);
	const request = {
		destination,
		previous: destination,
		toolchain: environment.toolchain,
		...(environment.runtime === undefined ? {} : { runtime: environment.runtime }),
		clone: environment.clone,
		durable: state.durable,
		reclaim: state.reclaim,
		retired,
	};
	collectGarbage();
	let next: NextGeneration | undefined;
	let fallback: { reason: string; prepareMs: number; totalMs: number } | null = null;
	let result: PublishResult;
	let counts;
	const attemptStarted = performance.now();
	try {
		next = nextGeneration(current, edit, spec.policy, id);
	} catch (error) {
		if (!(error instanceof LayoutCapacityError)) throw error;
		fallback = {
			reason: error.message,
			prepareMs: 0,
			totalMs: performance.now() - attemptStarted,
		};
	}
	if (next !== undefined) {
		result = publish({ ...request, next, dirty: next.dirty, path: "clone-reuse" });
		state.current = next;
		counts = generationStats(next);
	} else {
		const started = performance.now();
		const program = editFunction(current.program, edit.index, edit.size, edit.seed);
		const layout = cleanLayout(program, current.layout.options);
		const encoded = encodeText(program, layout, undefined);
		const object = path.join(path.dirname(destination), "fallback.o");
		writeGeneratedObject(object, { program, layout, id }, "prepared", encoded);
		fallback!.prepareMs = performance.now() - started;
		result = publish({
			...request,
			next: current,
			dirty: [],
			path: "link-prepared",
			linkInputs: linkOrder(object, state.base.objects),
		});
		fallback!.totalMs += fallback!.prepareMs + result.totalMs;
		state.current = readLinkedGeneration(destination, program, layout, id, encoded);
		rmSync(object);
		let movedSymbols = 0;
		for (let i = 0; i < program.count; i++) {
			if (current.layout.offsets[i] !== layout.offsets[i]) movedSymbols++;
		}
		counts = {
			movedSymbols,
			incomingFixups: 0, // A clean encoding resolves every site in the outgoing pass.
			outgoingFixups: program.callees.length + program.helperTargets.length,
			rangeExtensions: {
				veneers: layout.veneers.size,
				veneersWritten: layout.veneers.size,
			},
		};
		result = {
			...result,
			bytesHashed: state.current.directory.codeLimit,
			signatureBytesWritten: parseImage(state.current.image).codeSignature.size,
		};
	}
	const reclaimMs = state.reclaim === "deferred" ? reclaimRetired(retired) : 0;
	if (next !== undefined) {
		checkAgainstCleanEncoding(next);
		if (fileDigest(destination) !== digest(next.image))
			throw new Error(`generation ${ordinal} published unexpected bytes`);
	}
	const verification = verifyLaunch
		? verifyPublished(
				destination,
				state.current.program,
				id,
				verificationInputs(state.current.program, edit.index),
			)
		: undefined;
	return {
		ordinal,
		edit,
		publication: result,
		publicationMs: fallback?.totalMs ?? result.totalMs,
		layoutMs: next?.layoutMs ?? null,
		reclaimMs,
		fallback,
		...counts,
		...fragmentation(state.current),
		verification,
	};
}

type SequenceSample = ReturnType<typeof sequenceStep>;

function sequenceSummary(samples: ReadonlyArray<SequenceSample>) {
	const fallbacks = samples.filter((sample) => sample.fallback !== null);
	return {
		publicationMs: stats(samples.map((sample) => sample.publicationMs)),
		fallbacks: fallbacks.length,
		fallbackRate: fallbacks.length / samples.length,
		fallbackMs: fallbacks.length
			? stats(fallbacks.map((sample) => sample.publicationMs))
			: null,
		withinWatchAllowance: samples.filter(
			(sample) => sample.publicationMs <= WATCH_ALLOWANCE_MS,
		).length,
		movedSymbols: stats(samples.map((sample) => sample.movedSymbols)),
		incomingFixups: stats(samples.map((sample) => sample.incomingFixups)),
		outgoingFixups: stats(samples.map((sample) => sample.outgoingFixups)),
	};
}

function sequenceExperiment() {
	const count = Number(values.edits);
	if (!Number.isSafeInteger(count) || count < 1)
		throw new Error("--edits must be a positive integer");
	const environment = setup();
	const specs: Array<SequenceSpec> = [
		{ name: "grouped-256", groupSize: 256, policy: "grouped" },
		{ name: "grouped-128", groupSize: 128, policy: "grouped" },
		{ name: "grouped-64", groupSize: 64, policy: "grouped" },
		{ name: "relocate-early", groupSize: 256, policy: "relocate-early" },
	];
	const bases = new Map<number, BaseImage>();
	try {
		const states = specs.map((spec) => {
			let base = bases.get(spec.groupSize);
			if (base === undefined) {
				base = buildBase(
					path.join(work, `base-${spec.groupSize}`),
					environment.toolchain,
					imageOptions("grouped", environment.runtime, spec.groupSize),
					`base-${spec.groupSize}`,
				);
				bases.set(spec.groupSize, base);
			}
			return sequenceState(spec, base);
		});
		const edits = sequenceEdits(states[0]!.base, count);
		const run = (lanes: ReadonlyArray<SequenceState>, phase: string) => {
			const samples = lanes.map((): Array<SequenceSample> => []);
			for (let i = 0; i < edits.length; i++) {
				for (let j = 0; j < lanes.length; j++) {
					const lane = (i + j) % lanes.length;
					samples[lane]!.push(
						sequenceStep(
							lanes[lane]!,
							edits[i]!,
							i + 1,
							environment,
							i === 0 || i === Math.floor(count / 2) || i === count - 1,
						),
					);
				}
				if ((i + 1) % 25 === 0 || i + 1 === count)
					process.stdout.write(`${phase}: ${i + 1}/${count} edits per lane\n`);
			}
			return lanes.map((lane, i) => {
				const log = samples[i]!;
				const summary = sequenceSummary(log);
				const initial = fragmentation(lane.base);
				const final = fragmentation(lane.current);
				return {
					name: lane.spec.name,
					groupSize: lane.spec.groupSize,
					durable: lane.durable,
					reclaim: lane.reclaim,
					summary,
					byKind: Object.fromEntries(
						CASES.flatMap((kind) => {
							const selected = log.filter((sample) => sample.edit.kind === kind);
							return selected.length ? [[kind, sequenceSummary(selected)]] : [];
						}),
					),
					byLocation: Object.fromEntries(
						LOCATIONS.flatMap((location) => {
							const selected = log.filter((sample) => sample.edit.location === location);
							return selected.length ? [[location, sequenceSummary(selected)]] : [];
						}),
					),
					initial,
					final,
					imageDriftBytes: final.imageBytes - initial.imageBytes,
					samples: log,
				};
			});
		};
		const policies = run(states, "policies");
		// Prefer coverage of the publication allowance, with p95 breaking ties.
		const best = [...policies].sort(
			(a, b) =>
				b.summary.withinWatchAllowance - a.summary.withinWatchAllowance ||
				a.summary.publicationMs.p95 - b.summary.publicationMs.p95,
		)[0]!;
		const winner = states.find((state) => state.spec.name === best.name)!;
		const options = run(
			[
				sequenceState(winner.spec, winner.base, "durable", true),
				sequenceState(winner.spec, winner.base, "inline", false, "inline"),
			],
			"publication options",
		);
		const manifest = captureRunManifest(`publication-${experiment}`, {
			textBytes,
			imageBytes,
			edits: count,
			seed,
		});
		writeResult(manifest, {
			config: {
				textBytes,
				imageBytes,
				edits: count,
				seed,
				watchAllowanceMs: WATCH_ALLOWANCE_MS,
			},
			best: best.name,
			policies,
			options,
		});
	} finally {
		environment.clone.stop();
		if (!values.keep) rmSync(work, { recursive: true, force: true });
	}
}

/** Reads one line from a child's stdout. */
function readLine(child: ReturnType<typeof spawn>): Promise<string> {
	return new Promise((resolve, reject) => {
		let buffer = "";
		const onData = (chunk: Buffer) => {
			buffer += chunk.toString("latin1");
			const end = buffer.indexOf("\n");
			if (end >= 0) {
				child.stdout!.off("data", onData);
				child.off("exit", onExit);
				resolve(buffer.slice(0, end));
			}
		};
		const onExit = (code: number | null, signal: string | null) =>
			reject(new Error(`process exited (${code}, ${signal}) before printing a line`));
		child.stdout!.on("data", onData);
		child.once("exit", onExit);
	});
}

function hashThroughDescriptor(fd: number): string {
	const size = fstatSync(fd).size;
	const bytes = Buffer.allocUnsafe(size);
	for (let offset = 0; offset < size;)
		offset += readSync(fd, bytes, offset, size - offset, offset);
	return digest(bytes);
}

async function atomicExperiment() {
	const environment = setup();
	const { toolchain, runtime } = environment;
	const base = buildBase(
		path.join(work, "base"),
		toolchain,
		imageOptions("grouped", runtime),
		"grouped",
	);
	const directory = path.join(work, "publish");
	mkdirSync(directory, { recursive: true });
	const destination = path.join(directory, "app");
	const retired = path.join(directory, ".app.retired");
	writeFileSync(destination, base.image, { mode: 0o755 });
	const count = base.program.count;
	const old = spawn(destination, ["0", String(count), "serve"], {
		stdio: ["pipe", "pipe", "inherit"],
	});
	const oldLine = await readLine(old);
	const expectedOld = `gen=${base.id} sum=${new Model(base.program).checksum(0, count)}`;
	if (oldLine !== expectedOld) throw new Error(`old generation printed ${oldLine}`);
	const oldFd = openSync(destination, "r");
	const oldInode = fstatSync(oldFd).ino;
	const oldDigest = hashThroughDescriptor(oldFd);
	const generations = Number(values.generations);
	// `codesign` writes a signature with more blobs than the in-process signer patches,
	// so it publishes only the last generation of the chain.
	const cycle = selectedPaths([
		"clone-reuse",
		"write-reuse",
		"copy-reuse",
		"write-full",
		"link-prepared",
	]);
	if (cycle.some((name) => name.endsWith("codesign"))) {
		throw new Error("codesign paths publish only the last generation");
	}
	const kinds: Array<Case> = [
		"equal",
		"grow32",
		"grow256",
		"overflow",
		"shrink",
		"grow4k",
	];
	const next = random(seed + 17);
	let current: Generation = base;
	const log: Array<unknown> = [];
	const publishMs = new Map<PathName, Array<number>>();
	for (let g = 1; g <= generations; g++) {
		const pathName =
			g === generations ? "clone-codesign" : cycle[(g - 1) % cycle.length]!;
		const kind = kinds[(g - 1) % kinds.length]!;
		const index = next() % count;
		const calls =
			current.program.callStart[index + 1]! - current.program.callStart[index]!;
		const helpers =
			current.program.helperStart[index + 1]! - current.program.helperStart[index]!;
		const minimum = fixedBytes(calls, helpers);
		const size = current.program.sizes[index]!;
		const delta = {
			equal: 0,
			grow32: 32,
			grow256: 256,
			grow4k: 4096,
			shrink: -64,
			overflow: 8192,
		}[kind];
		const edit: Edit = { index, size: Math.max(minimum, size + delta), seed: next() };
		const id = generationId("atomic", g);
		const prepared = prepare(
			base,
			nextGeneration(current, edit, "relocate", id),
			directory,
			pathName.startsWith("link"),
		);
		const result = publish({
			path: pathName,
			destination,
			previous: destination,
			next: prepared.next,
			dirty: prepared.next.dirty,
			...(prepared.linkInputs[pathName] === undefined
				? {}
				: { linkInputs: prepared.linkInputs[pathName] }),
			toolchain,
			...(runtime === undefined ? {} : { runtime }),
			clone: environment.clone,
			durable: values.durable,
			reclaim,
			retired,
		});
		const reclaimMs = reclaim === "deferred" ? reclaimRetired(retired) : 0;
		publishMs.set(pathName, [...(publishMs.get(pathName) ?? []), result.totalMs]);
		const newInode = statSync(destination).ino;
		old.stdin!.write("\n");
		const oldAgain = await readLine(old);
		const verification = verifyPublished(
			destination,
			prepared.next.program,
			id,
			verificationInputs(prepared.next.program, index),
		);
		const published = readFileSync(destination);
		if (result.inProcessImage && digest(published) !== prepared.expectedDigest) {
			throw new Error(`generation ${g} published unexpected bytes`);
		}
		log.push({
			generation: g,
			path: pathName,
			case: kind,
			edit,
			relocated: prepared.next.relocated,
			publishMs: result.totalMs,
			steps: result.steps,
			reclaimAfterActivationMs: reclaimMs,
			newInode,
			inodeChanged: newInode !== oldInode,
			oldProcessOutput: oldAgain,
			oldProcessUnaffected: oldAgain === oldLine,
			verification,
		});
		if (oldAgain !== oldLine)
			throw new Error(`old process printed ${oldAgain} after generation ${g}`);
		if (newInode === oldInode) throw new Error("destination kept the running inode");
		if (g === generations) break;
		// A link output carries its own signature identity, so the next patch starts
		// from the bytes actually published.
		current = {
			...prepared.next,
			image: published,
			directory: readCodeDirectory(published, parseImage(published).codeSignature),
		};
	}
	const oldDigestAfter = hashThroughDescriptor(oldFd);
	closeSync(oldFd);
	old.stdin!.end();
	const exit = await new Promise<number | null>((resolve) => old.once("exit", resolve));
	const negative = await inPlaceControl(base, directory);
	finish(
		environment,
		{ textBytes, imageBytes },
		{
			config: {
				seed,
				generations,
				paths: cycle,
				durable: values.durable,
				reclaim,
				runtime: runtime !== undefined,
			},
			image: describeImage(base),
			oldGeneration: {
				line: oldLine,
				inode: oldInode,
				digestBefore: oldDigest,
				digestAfter: oldDigestAfter,
				unchanged: oldDigest === oldDigestAfter,
				exitCode: exit,
			},
			publishMs: Object.fromEntries(
				[...publishMs].map(([name, samples]) => [name, stats(samples)]),
			),
			generations: log,
			inPlaceControl: negative,
		},
	);
	process.stdout.write(
		`old process unaffected through ${log.length} generations, exit ${exit}\n`,
	);
	process.stdout.write(`in-place control: ${JSON.stringify(negative)}\n`);
}

/**
 * The hazard atomic publication avoids: patching the inode a process is running
 * from. Writes a changed function into a running copy, then asks it to recompute.
 */
async function inPlaceControl(base: BaseImage, directory: string) {
	const file = path.join(directory, "in-place");
	writeFileSync(file, base.image, { mode: 0o755 });
	const count = base.program.count;
	const child = spawn(file, ["0", String(count), "serve"], {
		stdio: ["pipe", "pipe", "inherit"],
	});
	const before = await readLine(child);
	const target = chooseEditTarget(base);
	const next = nextGeneration(
		base,
		editFor(target, "grow32", base),
		"grouped",
		generationId("inplace", 1),
	);
	const fd = openSync(file, "r+");
	for (const range of next.dirty)
		writeSync(fd, next.image, range.offset, range.length, range.offset);
	closeSync(fd);
	child.stdin!.write("\n");
	let after: string;
	try {
		after = await readLine(child);
	} catch (error) {
		after = String(error instanceof Error ? error.message : error);
	}
	child.stdin!.end();
	const exit = await new Promise<{ code: number | null; signal: string | null }>(
		(resolve) =>
			child.exitCode !== null || child.signalCode !== null
				? resolve({ code: child.exitCode, signal: child.signalCode })
				: child.once("exit", (code, signal) => resolve({ code, signal })),
	);
	// The file now holds new code under the old page hashes.
	const fresh = spawnSync(file, ["0", String(count)], { encoding: "utf8" });
	return {
		runningProcess: { before, after, unchangedOutput: before === after, exit },
		freshLaunch: {
			status: fresh.status,
			signal: fresh.signal,
			output: fresh.stdout.trim(),
		},
		expectedNewChecksum: `sum=${new Model(next.program).checksum(0, count)}`,
	};
}

function printSummary(summary: Record<string, unknown>) {
	const parts = Object.entries(summary).map(([name, entry]) => {
		const total = (entry as { totalMs: Stats }).totalMs;
		return `${name} ${total.median.toFixed(1)}/${total.p95.toFixed(1)}/${total.max.toFixed(1)} ms`;
	});
	process.stdout.write(`${parts.join(", ")}\n`);
}

switch (experiment) {
	case "paths":
		pathsExperiment();
		break;
	case "growth":
		growthExperiment();
		break;
	case "sequence":
		sequenceExperiment();
		break;
	case "atomic":
		await atomicExperiment();
		break;
	default:
		process.stderr.write(
			"usage: node bench/poc/publication/run.ts paths|growth|sequence|atomic [flags]\n",
		);
		process.exitCode = 2;
}
