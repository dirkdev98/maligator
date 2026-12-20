import { execFile } from "node:child_process";
import { on } from "node:events";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { parentPort, workerData } from "node:worker_threads";
import { parseScript } from "meriyah";
import type { ESTree } from "meriyah";
import { runnerForImage } from "../../bench/poc/runner/prepare.ts";
import type { PreparedRunner } from "../../bench/poc/runner/prepare.ts";
import { isCompileError } from "../compiler/diagnostics.ts";
import { portableImageCode } from "../compiler/portable.ts";
import { VerificationError } from "../compiler/verify.ts";
import { build, BuildSession } from "../driver/build.ts";
import type { ProductKind } from "../driver/protocol.ts";
import { Trace } from "../driver/trace.ts";
import { test262LoadInputs } from "./cache.ts";
import {
	test262CompileNegativeVerdict,
	test262MainAgentCanBlock,
	test262RuntimeVerdict,
	test262ScriptStrictness,
} from "./policy.ts";
import type { Test262Variant } from "./policy.ts";
import { planTest262SharedHelpers } from "./shared-helper-plan.ts";
import type { Test262Input, Test262Output, Test262Result } from "./types.ts";

const execute = promisify(execFile);

export interface Test262RunOptions {
	corpus: string;
	directory: string;
	store: string;
	pack: string;
	runner?: PreparedRunner;
	product: ProductKind;
	timeoutMs: number;
}

export interface Test262Work {
	file: Test262Input;
	variant: Test262Variant;
}

export interface Test262Observation {
	result: Test262Result;
	reason?: string;
	diagnostic?: string;
	code?: NonNullable<Test262Output["code"]>;
	runtimeMs?: number;
}

type WorkerReply = { observation: Test262Observation } | { error: string };

function declaredNames(pattern: ESTree.Pattern | ESTree.CallExpression): Array<string> {
	switch (pattern.type) {
		case "Identifier":
			return [pattern.name];
		case "AssignmentPattern":
			return declaredNames(pattern.left);
		case "RestElement":
			return declaredNames(pattern.argument);
		case "ArrayPattern":
			return pattern.elements.flatMap((element) =>
				element ? declaredNames(element) : [],
			);
		case "MemberExpression":
		case "CallExpression":
			return [];
		case "ObjectPattern":
			return pattern.properties.flatMap((property) =>
				declaredNames(
					property.type === "RestElement" ? property.argument : property.value,
				),
			);
	}
}

/**
 * Each helper has its own Script goal and directive prologue. Expose its bindings to
 * later files, since the AOT driver currently allocates top-level bindings per file.
 */
function harnessScript(source: string): string {
	let program: ESTree.Program;
	try {
		program = parseScript(source, { webcompat: true });
	} catch {
		// Let the driver report a source-located error for an unparseable harness.
		return source;
	}
	const names = new Set<string>();
	for (const statement of program.body) {
		switch (statement.type) {
			case "FunctionDeclaration":
			case "ClassDeclaration":
				if (statement.id) names.add(statement.id.name);
				break;
			case "VariableDeclaration":
				for (const declaration of statement.declarations)
					for (const name of declaredNames(declaration.id)) names.add(name);
				break;
		}
	}
	return [
		source,
		...[...names].map((name) => `globalThis[${JSON.stringify(name)}] = ${name};`),
	].join("\n");
}

function stageTest(
	options: Test262RunOptions,
	{ file, variant }: Test262Work,
	harness: Map<string, string>,
) {
	const test = path.join(options.corpus, file.path);
	const [input] = test262LoadInputs(options.corpus, [file]);
	const scriptGoals: Record<string, "sloppy" | "strict"> = {};
	if (!file.frontmatter.flags?.includes("module"))
		scriptGoals[test] = test262ScriptStrictness(file, variant) ? "strict" : "sloppy";
	const negative = file.frontmatter.negative;
	// Early errors belong to the test's own parse or module graph. Building harness
	// scripts here would let an independent harness diagnostic change the verdict.
	if (negative && negative.phase !== "runtime") return { entry: test, scriptGoals };
	const plan = planTest262SharedHelpers(input!, (name) => {
		let source = harness.get(name);
		if (source === undefined) {
			source = harnessScript(
				readFileSync(path.join(options.corpus, "harness", name), "utf8"),
			);
			harness.set(name, source);
		}
		return source;
	});
	const imports = plan.helpers.map(({ source }, index) => {
		const helper = path.join(options.directory, `harness-${index}.js`);
		writeFileSync(helper, source);
		scriptGoals[helper] = "sloppy";
		return `import "./harness-${index}.js";`;
	});
	const entry = path.join(options.directory, "entry.mjs");
	writeFileSync(
		entry,
		[
			...imports,
			'import "./start.mjs";',
			`import ${JSON.stringify(path.relative(options.directory, test))};`,
		].join("\n"),
	);
	return { entry, scriptGoals };
}

async function observe(
	options: Test262RunOptions,
	work: Test262Work,
	harness: Map<string, string>,
	session: BuildSession,
): Promise<Test262Observation> {
	const { file } = work;
	const { entry, scriptGoals } = stageTest(options, work, harness);
	const output = path.join(options.directory, "program");
	const trace = new Trace();
	try {
		await build(
			{
				entry,
				scriptGoals,
				output,
				product: options.product,
				primordials: "mutable",
				...(options.product === "native"
					? { pack: options.pack, listFamilies: true }
					: {}),
				store: options.store,
				persistence: "full",
				schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
			},
			trace,
			session,
		);
	} catch (error) {
		if (error instanceof VerificationError)
			return {
				result: "COMPILE_FAILED",
				reason: "compiler verification failed",
				diagnostic: error.message,
			};
		if (!isCompileError(error)) throw error;
		const [first] = error.diagnostics;
		const earlyError =
			first?.earlyError &&
			error.diagnostics.every(
				({ earlyError }) =>
					earlyError?.phase === first.earlyError?.phase &&
					earlyError?.name === first.earlyError?.name,
			)
				? first.earlyError
				: undefined;
		const verdict = test262CompileNegativeVerdict(file, earlyError);
		if (verdict?.passed) return { result: "PASSED" };
		return {
			result: "COMPILE_FAILED",
			reason: `${verdict ? verdict.reason : "compile"}: ${first?.message ?? error.message}`,
			diagnostic: error.message,
		};
	}
	const image = options.product === "portable" ? readFileSync(output) : undefined;
	const code = {
		compiledFiles: 1,
		...(image !== undefined
			? portableImageCode(image)
			: { instructionCount: 0, functionCount: trace.families.length }),
	};
	const early = test262CompileNegativeVerdict(file, undefined);
	if (early)
		return {
			result: "FAILED",
			reason: `negative(${file.frontmatter.negative?.phase}): expected ${file.frontmatter.negative?.type} but compiled`,
			code,
		};

	const started = performance.now();
	let stdout: string, stderr: string, exitCode: number;
	try {
		const executable =
			options.runner && image ? runnerForImage(options.runner, image) : output;
		({ stdout, stderr } = await execute(executable, image === undefined ? [] : [output], {
			timeout: options.timeoutMs,
			killSignal: "SIGKILL",
			maxBuffer: 1024 * 1024,
			env: {
				...process.env,
				MAL_TEST262_CANNOT_BLOCK: test262MainAgentCanBlock(file) ? undefined : "1",
			},
		}));
		exitCode = 0;
	} catch (error) {
		const failure = error as NodeJS.ErrnoException & {
			code?: number | string;
			signal?: NodeJS.Signals;
			killed?: boolean;
			stdout?: string;
			stderr?: string;
		};
		const runtimeMs = performance.now() - started;
		if (failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
			return {
				result: "FAILED",
				reason: "runtime output exceeded the limit",
				code,
				runtimeMs,
			};
		if (failure.killed)
			return { result: "TIMEOUT", reason: "runtime timed out", code, runtimeMs };
		if (failure.signal)
			return {
				result: "CRASHED",
				reason: `runtime terminated by ${failure.signal}`,
				code,
				runtimeMs,
			};
		if (typeof failure.code !== "number") throw error;
		exitCode = failure.code;
		stdout = failure.stdout ?? "";
		stderr = failure.stderr ?? "";
	}
	const runtimeMs = performance.now() - started;
	const verdict = test262RuntimeVerdict(file, stdout.split(/\r?\n/), exitCode);
	if (verdict.passed) return { result: "PASSED", code, runtimeMs };
	const detail = stderr.trim().split("\n")[0];
	const reason = detail ? `${verdict.reason}: ${detail}` : verdict.reason;
	return { result: "FAILED", reason, code, runtimeMs };
}

if (parentPort) {
	const port = parentPort;
	const options = workerData as Test262RunOptions;
	mkdirSync(options.directory);
	options.directory = realpathSync(options.directory);
	writeFileSync(path.join(options.directory, "package.json"), '{"type":"module"}');
	writeFileSync(path.join(options.directory, "start.mjs"), "__maligatorTest262Start();");
	const harness = new Map<string, string>();
	const session = new BuildSession();
	try {
		for await (const [work] of on(port, "message") as AsyncIterableIterator<
			[Test262Work | null]
		>) {
			if (work === null) break;
			try {
				port.postMessage({
					observation: await observe(options, work, harness, session),
				} satisfies WorkerReply);
			} catch (error) {
				port.postMessage({
					error: error instanceof Error ? (error.stack ?? error.message) : String(error),
				} satisfies WorkerReply);
				break;
			}
		}
	} finally {
		await session.close();
		port.close();
	}
}

export type { WorkerReply as Test262WorkerReply };
