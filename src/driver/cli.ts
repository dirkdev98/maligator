import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { BuildConfigError } from "../build-config-error.ts";
import { compilerStoreDirectory } from "../cache-root.ts";
import { CompilerUnavailableError } from "../compiler-unavailable.ts";
import type { BuildOptions } from "./build.ts";
import { enableDriverCompileCache } from "./compile-cache.ts";
import { PACK_TARGETS } from "./pack.ts";

// Taken before the driver loads, so the trace separates Node startup from module loading.
const cliStartMs = performance.now();
// Parsing and compiling the driver and compiler costs every process and every worker
// thread tens of milliseconds; Node's bytecode cache makes that a one-time cost.
enableDriverCompileCache();

const usage = `usage: node src/driver/cli.ts build <entry> -o <exe> [options]
       node src/driver/cli.ts watch <entry> -o <exe> [options]

  <entry> is a .js, .mjs, .ts or .mts module; TypeScript must be erasable, as in
  Node's type stripping.

  --product <kind>         native (default) links an executable against the runtime
                           pack; portable writes an image that a prebuilt runner
                           executes as \`<runner> <image> [arguments...]\`
                           (\`node src/runtime-pack/runner.ts\` prints one), and
                           reads the pack only for the runtime compiler that an
                           eval-enabled image runs with; build only
  --pack <pack.json>       prepared runtime pack manifest (default: $MALIGATOR_DRIVER_PACK);
                           \`node src/runtime-pack/prepare.ts\` prints one
  --primordials <policy>   locked or mutable; defaults to the native pack policy or
                           locked for a portable image
  --realms                enable realms in portable images; native builds use the pack's
                           realm policy and require a realm-enabled pack with this option
  --target <triple>        aarch64-apple-darwin (Mach-O, linked with Apple ld),
                           aarch64-unknown-linux-gnu or x86_64-unknown-linux-gnu (ELF,
                           linked with ld.lld from PATH);
                           the pack must be prepared for it (default: the pack's target);
                           native only
  --store <dir>            content-addressed record store (default: compiler-store in the
                           Maligator cache, $MALIGATOR_CACHE_DIR/v1 when set)
  --workers <n|auto>       compiler helper threads; 0 compiles on the coordinator thread;
                           auto (default) compiles on the coordinator and starts helpers,
                           up to three on Node and seven natively, once queued work
                           outweighs their startup
  --coordinator-compiles   with --workers <n>, the coordinator also runs jobs while it waits;
                           natively only jobs beyond the full queues of every helper
  --memory <MiB>           memory budget of the build, shared equally by the coordinator
                           and its helpers; a helper that outgrows its share is lost and
                           its jobs run again once (default: half of physical memory)
  --persist <mode>         full (default) keeps records; keys computes and encodes them
                           without writing; off links from scratch and keeps nothing
  --link <mode>            linker (default) links with the pack's linker; standalone
                           writes the executable from the template
                           \`node src/driver/standalone/prepare.ts\` prepared for the
                           pack, runs no linker, and fails on any input outside the
                           template's fixed imports; native only
  --ffi-template <id>      use the FFI bindings prepared by standalone/prepare.ts
                           --ffi-config; requires build --link standalone
  --placement <mode>       production (build's default) links every change, so the
                           executable is byte-identical to a clean build's; development
                           links with free text and patches an edit that only changes
                           code into the previous executable, Mach-O only; watch
                           defaults to development for a Mach-O target and to
                           production for any other
  --trace <file.json>      write the build trace as JSON
  --trace-brief            leave the family list out of the trace; listing reads the
                           record of every reused module
  --trace-transport        measure exact message sizes with Node's V8 serializer; costs
                           CPU, so not for timed runs (Node only)

  testing only:
  --config <file>     read engine, realm and primordial settings from a build configuration
  --precise-roots          publish exact roots at collection points
  --allocation <mode>      linear-scan (default) gives values registers; spill-only keeps
                           every value in its frame slot, the reference allocated code is
                           compared with; native only
  --limits <profile>       standard (default) or wide, which lets the compiler spend twice as
                           much on optimizing each function
  --perturb <seed>         shuffle job order and delay completions; output must not change
  --fault <name>           duplicate-late-reply, kill-worker (the first helper exits in its
                           second job), exhaust-worker-memory (the first helper allocates
                           in its second job until it reaches its heap limit; Node only),
                           stop-in-dispatch (SIGSTOP once the first job is posted to a
                           helper, to cancel the build while helpers hold work),
                           fail-record-write (the first record write fails halfway with
                           ENOSPC), stop-in-record-write (SIGSTOP halfway through the first
                           record write), fail-local-write (the first local record write,
                           after publication, fails halfway with ENOSPC), fail-blob-write
                           (the same for the first blob the store doesn't hold yet),
                           stop-before-publish (SIGSTOP once linked or found
                           unchanged, to race or cancel the build), kill-before-publish,
                           kill-after-publish, refuse-native-output or
                           refuse-portable-output (that output's encoder, pack reader,
                           linker or image writer throws when entered),
                           contradict-entries (no private entry keeps what it was chosen
                           for, so the build does without), contradict-fields (an
                           entry that returns fields also answers calls whose caller
                           keeps the object), forget-callees (a job that finds a family's
                           inputs itself leaves out the callees)

watch keeps workers warm, rebuilds after a change to any observed input, and prints
one JSON report per generation on stdout, or a \`settled\` line for a file event that
changed no input's bytes. While idle it rechecks the observed inputs every second, so
an edit whose file events were lost is still built. It reads commands from stdin:
\`rebuild\`, \`drop-next-event\` (ignore the next file event), \`drop-events\` (ignore
every file event from now on; both test recovery) and \`quit\`.`;

const FAULTS = [
	"duplicate-late-reply",
	"kill-worker",
	"exhaust-worker-memory",
	"stop-in-dispatch",
	"fail-record-write",
	"stop-in-record-write",
	"fail-local-write",
	"fail-blob-write",
	"stop-before-publish",
	"kill-before-publish",
	"kill-after-publish",
	"refuse-native-output",
	"refuse-portable-output",
	"contradict-entries",
	"contradict-fields",
	"forget-callees",
] as const;
const PRODUCTS = ["native", "portable"] as const;
const PERSISTENCE = ["full", "keys", "off"] as const;
const PLACEMENTS = ["production", "development"] as const;
const ALLOCATIONS = ["linear-scan", "spill-only"] as const;
const LIMIT_PROFILES = ["standard", "wide"] as const;
const LINK_MODES = ["linker", "standalone"] as const;

async function main(): Promise<number> {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			output: { type: "string", short: "o" },
			product: { type: "string", default: "native" },
			primordials: { type: "string" },
			realms: { type: "boolean" },
			pack: { type: "string" },
			config: { type: "string" },
			target: { type: "string" },
			store: { type: "string" },
			workers: { type: "string", default: "auto" },
			"coordinator-compiles": { type: "boolean", default: false },
			memory: { type: "string" },
			persist: { type: "string", default: "full" },
			placement: { type: "string" },
			trace: { type: "string" },
			"trace-brief": { type: "boolean", default: false },
			"trace-transport": { type: "boolean", default: false },
			allocation: { type: "string" },
			limits: { type: "string" },
			"precise-roots": { type: "boolean", default: false },
			link: { type: "string" },
			"ffi-template": { type: "string" },
			perturb: { type: "string" },
			fault: { type: "string" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.help) {
		process.stdout.write(`${usage}\n`);
		return 0;
	}
	const [command, entry, ...extra] = positionals;
	const pack = values.pack ?? process.env.MALIGATOR_DRIVER_PACK;
	const workers = values.workers === "auto" ? "auto" : Number(values.workers);
	const memoryMb = values.memory === undefined ? undefined : Number(values.memory);
	const persistence = PERSISTENCE.find((mode) => mode === values.persist);
	const product = PRODUCTS.find((kind) => kind === values.product);
	const { primordials } = values;
	if (primordials !== undefined && primordials !== "locked" && primordials !== "mutable")
		throw new Error(`unsupported primordials policy: ${primordials}`);
	const fault = FAULTS.find((name) => name === values.fault);
	// Watch leaves the choice to the build, which knows the target once it read the pack.
	const placement: (typeof PLACEMENTS)[number] | "auto" | undefined =
		values.placement === undefined
			? command === "watch"
				? "auto"
				: "production"
			: PLACEMENTS.find((mode) => mode === values.placement);
	const allocation = ALLOCATIONS.find((mode) => mode === values.allocation);
	const limits = LIMIT_PROFILES.find((profile) => profile === values.limits);
	const link = LINK_MODES.find((mode) => mode === values.link);
	const target = PACK_TARGETS.find((triple) => triple === values.target);
	const perturb = values.perturb === undefined ? undefined : Number(values.perturb);
	if (
		(command !== "build" && command !== "watch") ||
		!entry ||
		extra.length > 0 ||
		!values.output ||
		(workers !== "auto" && (!Number.isInteger(workers) || workers < 0)) ||
		(values["coordinator-compiles"] && workers === "auto") ||
		(memoryMb !== undefined && (!Number.isInteger(memoryMb) || memoryMb <= 0)) ||
		persistence === undefined ||
		product === undefined ||
		(product === "portable" &&
			(command === "watch" ||
				values.placement !== undefined ||
				values.allocation !== undefined ||
				values.target !== undefined ||
				values.link !== undefined)) ||
		(values.link !== undefined && link === undefined) ||
		(values["ffi-template"] !== undefined &&
			(command !== "build" || link !== "standalone" || !pack)) ||
		(values.allocation !== undefined && allocation === undefined) ||
		(values.limits !== undefined && limits === undefined) ||
		(values.target !== undefined && target === undefined) ||
		placement === undefined ||
		(values.fault !== undefined && fault === undefined) ||
		(perturb !== undefined && !Number.isInteger(perturb))
	) {
		process.stderr.write(`${usage}\n`);
		return 2;
	}
	if (
		product === "native" &&
		!pack &&
		values.config === undefined &&
		target !== "aarch64-unknown-linux-gnu"
	) {
		process.stderr.write(
			"no runtime pack: pass --pack <pack.json> or set MALIGATOR_DRIVER_PACK\n",
		);
		return 2;
	}

	const loadStartMs = performance.now();
	const [
		{ build, BuildSession },
		{ Trace },
		{ formatDiagnostic, isCompileError },
		pool,
		{ isStandaloneRejection },
		{ LinkerUnavailable, Superseded },
		{ StoreFullError },
	] = await Promise.all([
		import("./build.ts"),
		import("./trace.ts"),
		import("../compiler/diagnostics.ts"),
		import("./pool.ts"),
		import("./standalone/writer.ts"),
		import("./link.ts"),
		import("../store/store.ts"),
	]);
	const unsupported = pool.unsupportedOnHost({
		measureTransport: values["trace-transport"],
		...(fault === undefined ? {} : { fault }),
	});
	if (unsupported !== undefined) {
		process.stderr.write(`${unsupported}\n`);
		return 2;
	}
	const budget = memoryMb === undefined ? {} : { memoryMb };
	const schedule =
		workers === "auto"
			? { ...pool.automaticPolicy(), ...budget }
			: {
					helpers: workers,
					coordinatorCompiles: workers === 0 || values["coordinator-compiles"],
					spawn: "eager" as const,
					...budget,
				};
	const configPath = values.config;
	const options: BuildOptions = {
		entry,
		...(configPath === undefined ? {} : { config: path.resolve(configPath) }),
		output: values.output,
		product,
		...(primordials === undefined ? {} : { primordials }),
		...(values.realms === undefined ? {} : { realms: values.realms }),
		...(pack === undefined ? {} : { pack }),
		...(target === undefined ? {} : { target }),
		store: values.store ?? compilerStoreDirectory(),
		schedule,
		persistence,
		listFamilies: values.trace !== undefined && !values["trace-brief"],
		...(values["trace-transport"] ? { measureTransport: true } : {}),
		...(perturb === undefined ? {} : { perturb }),
		...(fault === undefined ? {} : { fault }),
		...(placement === "production" ? {} : { placement }),
		...(allocation === undefined ? {} : { allocation }),
		...(limits === undefined ? {} : { limits }),
		...(values["precise-roots"] ? { preciseRoots: true } : {}),
		...(link === undefined ? {} : { link }),
	};

	const traceDocument = (
		trace: InstanceType<typeof Trace>,
		extra: Record<string, unknown>,
	) => {
		const { marks } = trace;
		return {
			schema: 2,
			argv: process.argv.slice(1),
			workers,
			...extra,
			timings: {
				timeOrigin: performance.timeOrigin,
				...marks,
				throughRecordsMs: marks.records,
				throughPublicationMs: marks.published,
				buildThroughRecordsMs:
					marks.records === undefined ? undefined : marks.records - marks.buildStart!,
				buildThroughPublicationMs:
					marks.published === undefined ? undefined : marks.published - marks.buildStart!,
			},
			cpu: trace.cpu,
			coordinatorCpu: trace.coordinatorCpu,
			resources: process.resourceUsage(),
			stages: trace.stages,
			counters: trace.counters,
			launches: trace.launches,
			workerThreads: trace.workers,
			jobs: trace.jobs,
			families: trace.families,
			details: trace.details,
		};
	};
	const describe = (error: unknown): Record<string, unknown> =>
		isCompileError(error)
			? { ok: false, diagnostics: error.diagnostics }
			: {
					ok: false,
					error: error instanceof Error ? error.message : String(error),
					...(error instanceof Superseded ? { superseded: true } : {}),
				};

	if (command === "watch") {
		const { watch } = await import("./watch.ts");
		return await watch({
			options,
			build,
			session: new BuildSession(),
			newTrace: () => new Trace(),
			report: (trace, extra) => {
				trace.mark("exit");
				const document = traceDocument(trace, extra);
				process.stdout.write(
					`${JSON.stringify({
						...extra,
						timings: document.timings,
						counters: document.counters,
						stages: document.stages,
						changedInputs: trace.details.changedInputs,
						rejectedReplies: trace.details.rejectedReplies,
						publication: trace.details.publication,
						patchDeclined: trace.details.patchDeclined,
						evalPolicy: trace.details.evalPolicy,
						runtimePack: trace.details.runtimePack,
						jobs: configPath === undefined ? undefined : trace.jobs,
					})}\n`,
				);
				if (values.trace) writeDocument(values.trace, document);
			},
			describe,
			formatDiagnostic,
		});
	}

	const trace = new Trace();
	trace.marks.cliStart = cliStartMs;
	trace.marks.loadStart = loadStartMs;
	const writeTrace = (extra: Record<string, unknown>) => {
		if (!values.trace) return;
		trace.mark("exit");
		writeDocument(values.trace, traceDocument(trace, extra));
	};
	try {
		const ffiId = values["ffi-template"];
		const ffi =
			ffiId === undefined
				? undefined
				: (await import("./standalone/ffi.ts")).readStandaloneFfi(pack!, ffiId);
		const outcome = await build(ffi === undefined ? options : { ...options, ffi }, trace);
		writeTrace({ ok: true, mode: outcome.mode, product: outcome.product });
		const { counters } = trace;
		const work =
			product === "portable"
				? `${counters.portableEmissions} emitted, ${counters.imageWrites} written`
				: `${counters.emissions} emitted, ${counters.linkJobs} linked`;
		process.stderr.write(
			`${outcome.mode}: ${outcome.product.path} (${work}) in ${Math.round(performance.now())} ms\n`,
		);
		return 0;
	} catch (error) {
		writeTrace(describe(error));
		if (isCompileError(error)) {
			for (const diagnostic of error.diagnostics) {
				process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
			}
			return 1;
		}
		// The input is outside what standalone output supports, not a driver failure.
		if (isStandaloneRejection(error)) {
			process.stderr.write(`standalone output rejected the build: ${error.message}\n`);
			return 1;
		}
		// A newer build took over the destination, the store is full or no linker is
		// installed: outcomes the user acts on, not driver failures with a stack trace.
		if (
			error instanceof Superseded ||
			error instanceof CompilerUnavailableError ||
			error instanceof BuildConfigError ||
			error instanceof StoreFullError ||
			error instanceof LinkerUnavailable
		) {
			process.stderr.write(`${error.message}\n`);
			return 1;
		}
		throw error;
	}
}

function writeDocument(file: string, document: unknown): void {
	const absolute = path.resolve(file);
	mkdirSync(path.dirname(absolute), { recursive: true });
	writeFileSync(absolute, `${JSON.stringify(document, null, "\t")}\n`);
}

process.exitCode = await main();
