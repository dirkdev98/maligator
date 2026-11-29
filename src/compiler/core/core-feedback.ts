import type { FeedbackSiteValue } from "../../feedback/dump.ts";
import type { SemanticProgram } from "../frontend/semantic-analysis.ts";
import { probeReadKindIsNamed } from "../shared/compiler-instruction.ts";
import type { ProbeReadKind } from "../shared/compiler-instruction.ts";
import { coreInstructionId } from "./core-ir.ts";
import type { CoreFunctionId, CoreInstructionId, CoreValueId } from "./core-ir.ts";
import type { CoreFunctionStore, CoreProgram } from "./core-store.ts";
import type { CoreTransformSiteCountApplications } from "./core-transform-candidates.ts";

/** What a feedback file says about a program, as its source functions name it. */
export interface CoreFeedbackProjection {
	/** Hash of the matched, combined sites; absent when nothing matched. */
	readonly hash: string | undefined;
	/** Matched function origin to its applied site keys (`<offset>:<op>:<key>`). */
	readonly functions: ReadonlyMap<string, ReadonlyMap<string, FeedbackSiteValue>>;
	readonly matched: number;
	/** Recorded at another revision of the function. */
	readonly stale: number;
	/** Recorded for a function this program doesn't have. */
	readonly absent: number;
}

/**
 * Feedback matched to a program before lowering, keyed by source position so it
 * survives inlining and cloning: a Core instruction's position names its source
 * function's file even in an inlined copy, exactly as the recorder attributed it.
 */
export interface CoreFeedback {
	readonly projection: CoreFeedbackProjection;
	/** Every source function of the program with a known identity: origin to revision. */
	readonly identities: ReadonlyMap<string, string>;
	/**
	 * `coreFeedbackPositionKey` to `<op>:<key>` to the combined value. Only target
	 * lowering reads property sites, so a source may build this index on first read.
	 */
	readonly sites: ReadonlyMap<string, ReadonlyMap<string, FeedbackSiteValue>>;
	readonly recordedSites: number;
	readonly calls: CoreFeedbackCalls;
	readonly targets: CoreFeedbackTargets;
	readonly entries: CoreFeedbackEntries;
}

// A call's line and column fold into one number per file, so a lookup allocates
// nothing; both stay below 2^26, which keeps the key a safe integer.
const CALL_POSITION_LIMIT = 2 ** 26;

/**
 * What was recorded at each call or construct, by source file and position: its
 * execution bucket (0 when it never ran, absent when unknown) and, for a plain
 * call that called one current function, that function's target name.
 */
export class CoreFeedbackCalls {
	readonly #counts = new Map<string, Map<number, number>>();
	readonly #targets = new Map<string, Map<number, string>>();
	#size = 0;

	/** Call and construct sites with a recorded count. */
	get size(): number {
		return this.#size;
	}

	setCount(
		sourcePath: string,
		line: number,
		column: number,
		op: "call" | "construct",
		bucket: number,
	): void {
		const key = callPositionKey(line, column, op);
		if (key === undefined) return;
		let file = this.#counts.get(sourcePath);
		if (file === undefined)
			this.#counts.set(sourcePath, (file = new Map<number, number>()));
		if (!file.has(key)) this.#size++;
		file.set(key, bucket);
	}

	count(
		sourcePath: string,
		line: number,
		column: number,
		op: "call" | "construct",
	): number | undefined {
		const key = callPositionKey(line, column, op);
		return key === undefined ? undefined : this.#counts.get(sourcePath)?.get(key);
	}

	setTarget(sourcePath: string, line: number, column: number, name: string): void {
		const key = callPositionKey(line, column, "call");
		if (key === undefined) return;
		let file = this.#targets.get(sourcePath);
		if (file === undefined)
			this.#targets.set(sourcePath, (file = new Map<number, string>()));
		file.set(key, name);
	}

	target(sourcePath: string, line: number, column: number): string | undefined {
		const key = callPositionKey(line, column, "call");
		return key === undefined ? undefined : this.#targets.get(sourcePath)?.get(key);
	}
}

function callPositionKey(
	line: number,
	column: number,
	op: "call" | "construct",
): number | undefined {
	if (line >= CALL_POSITION_LIMIT || column >= CALL_POSITION_LIMIT) return undefined;
	return (line * CALL_POSITION_LIMIT + column) * 2 + (op === "construct" ? 1 : 0);
}

/**
 * The Core function each recorded target name (`fn:<origin>:<revision>`) names.
 * Matching names a target by its source function node, before lowering creates
 * Core functions; `bind` then trades each node for the function lowering created
 * from it, so Core never holds the syntax tree.
 */
export class CoreFeedbackTargets {
	#nodes: ReadonlyMap<string, object> | undefined;
	readonly #functions = new Map<string, CoreFunctionId>();

	constructor(nodes: ReadonlyMap<string, object>) {
		this.#nodes = nodes;
	}

	get size(): number {
		return this.#functions.size + (this.#nodes?.size ?? 0);
	}

	/** Called once lowering is done; a node lowering never reached names nothing. */
	bind(functionOf: (node: object) => number | undefined): void {
		for (const [name, node] of this.#nodes ?? []) {
			const id = functionOf(node);
			if (id !== undefined) this.#functions.set(name, id as CoreFunctionId);
		}
		this.#nodes = undefined;
	}

	get(name: string): CoreFunctionId | undefined {
		return this.#functions.get(name);
	}
}

/**
 * How often each function was entered while recording, as a log2 bucket, by the
 * Core function lowered from its source function. Matching keys the buckets by
 * function node and `bind` trades each node for its Core function, as
 * `CoreFeedbackTargets` does, so a clone Core creates later has no count.
 */
export class CoreFeedbackEntries {
	#nodes: ReadonlyMap<object, number> | undefined;
	readonly #functions = new Map<CoreFunctionId, number>();

	constructor(nodes: ReadonlyMap<object, number>) {
		this.#nodes = nodes;
	}

	get size(): number {
		return this.#functions.size + (this.#nodes?.size ?? 0);
	}

	bind(functionOf: (node: object) => number | undefined): void {
		for (const [node, bucket] of this.#nodes ?? []) {
			const id = functionOf(node);
			if (id !== undefined) this.#functions.set(id as CoreFunctionId, bucket);
		}
		this.#nodes = undefined;
	}

	/**
	 * At least 1 for a function that was entered; undefined when unknown, which
	 * includes a function a development build inlined everywhere it was called.
	 */
	count(id: CoreFunctionId): number | undefined {
		return this.#functions.get(id);
	}
}

export interface CoreFeedbackSource {
	/**
	 * Match against `semantic` after module linking and before lowering, the point
	 * where source function origins are captured.
	 */
	resolve(semantic: SemanticProgram): CoreFeedback;
}

export function coreFeedbackPositionKey(
	sourcePath: string,
	line: number,
	column: number,
): string {
	return `${sourcePath}\n${line}:${column}`;
}

/** The source position of `instruction`, in the file of the function it was written in. */
function feedbackSourcePositionOf(
	program: CoreProgram,
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
):
	| {
			readonly sourcePath: string;
			readonly line: number;
			readonly column: number;
	  }
	| undefined {
	const positionId = fn.instructionSourcePosition(instruction);
	if (positionId === undefined) return undefined;
	const position = program.sourcePositionAt(positionId);
	if (position === undefined) return undefined;
	const inlined = position.inlinedFunctionIndex as CoreFunctionId | undefined;
	if (inlined !== undefined && !program.hasFunction(inlined)) return undefined;
	const owner = inlined === undefined ? fn : program.function(inlined);
	return {
		sourcePath: owner.metadata.sourcePath,
		line: position.line,
		column: position.column,
	};
}

function feedbackPositionOf(
	program: CoreProgram,
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): string | undefined {
	const position = feedbackSourcePositionOf(program, fn, instruction);
	return position === undefined
		? undefined
		: coreFeedbackPositionKey(position.sourcePath, position.line, position.column);
}

/**
 * The execution bucket recorded for a call or construct instruction: at least 1
 * when it ran, 0 when it never ran, undefined when unknown.
 */
export function coreCallSiteCount(
	feedback: CoreFeedback,
	program: CoreProgram,
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): number | undefined {
	if (feedback.calls.size === 0) return undefined;
	const invocation = fn.registry.byId(fn.instructionOpcode(instruction)).callTransfer
		?.invocation;
	if (invocation === undefined) return undefined;
	const position = feedbackSourcePositionOf(program, fn, instruction);
	return position === undefined
		? undefined
		: feedback.calls.count(
				position.sourcePath,
				position.line,
				position.column,
				invocation,
			);
}

function calleeDefinition(
	fn: CoreFunctionStore,
	value: CoreValueId,
): CoreInstructionId | undefined {
	for (let depth = 0; depth < 16; depth++) {
		if (fn.kernel.valueDefinitionKind(value) !== 1) return undefined;
		const instruction = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
		if (fn.instructionOpcodeName(instruction) !== "move") return instruction;
		value = fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction));
	}
	return undefined;
}

/**
 * The one function a plain call or method call called while recording: a method
 * call's from the property load that produced its callee, a plain call's from its
 * own site. Undefined when the site called several functions, a builtin, a function
 * that changed since, or one this program doesn't lower.
 */
export function coreCallSiteTarget(
	feedback: CoreFeedback,
	program: CoreProgram,
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): CoreFunctionId | undefined {
	if (feedback.targets.size === 0) return undefined;
	const transfer = fn.registry.byId(fn.instructionOpcode(instruction)).callTransfer;
	if (transfer?.invocation !== "call") return undefined;
	const callee = calleeDefinition(
		fn,
		fn.kernel.operandAt(
			fn.kernel.instructionOperandStart(instruction) + transfer.calleeOperand,
		),
	);
	let name: string | undefined;
	// A call site's targets belong to the plain call written there, and other calls can
	// share its position: the outer call of `make().method()` starts where `make()`
	// does, and an iteration's protocol calls take its iterable's call position.
	if (
		callee !== undefined &&
		corePropertyFeedbackSite(program, fn, callee) !== undefined
	) {
		const targets = corePropertyFeedback(feedback, program, fn, callee)?.targets;
		name = targets?.length === 1 ? targets[0] : undefined;
	} else if (
		callee === undefined ||
		fn.instructionOpcodeName(callee) !== "loadIntrinsic"
	) {
		const position = feedbackSourcePositionOf(program, fn, instruction);
		name =
			position === undefined
				? undefined
				: feedback.calls.target(position.sourcePath, position.line, position.column);
	}
	const target = name === undefined ? undefined : feedback.targets.get(name);
	return target !== undefined && program.hasFunction(target) ? target : undefined;
}

/** The recorder's op and key for a Core instruction that owns a property inline cache. */
export function corePropertyFeedbackSite(
	program: CoreProgram,
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): { readonly op: "get" | "set"; readonly key: string } | undefined {
	const decode = (index: unknown) => {
		const units = typeof index === "number" ? program.stringConstants[index] : undefined;
		return units === undefined ? undefined : String.fromCodePoint(...units);
	};
	const named = () => decode(fn.instructionAttributes(instruction).stringIndex);
	// Construction lowers `a.b` to a computed access with a constant key, which
	// optimization later makes static; the recorder saw the static form.
	const constantKey = () => {
		const key = fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction) + 1);
		if (fn.kernel.valueDefinitionKind(key) !== 1) return "*";
		const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(key));
		return fn.instructionOpcodeName(definition) === "createString"
			? (decode(fn.instructionAttributes(definition).stringIndex) ?? "*")
			: "*";
	};
	switch (fn.instructionOpcodeName(instruction)) {
		case "loadProperty":
			return { op: "get", key: constantKey() };
		case "storeProperty":
			return { op: "set", key: constantKey() };
		case "loadPropertyStatic":
		case "loadPropertyStaticShapeCase": {
			const key = named();
			return key === undefined ? undefined : { op: "get", key };
		}
		case "storePropertyStatic": {
			const key = named();
			return key === undefined ? undefined : { op: "set", key };
		}
		case "probeRead": {
			const kind = fn.instructionAttributes(instruction).readKind as ProbeReadKind;
			const key = probeReadKindIsNamed(kind) ? named() : undefined;
			return key === undefined ? undefined : { op: "get", key };
		}
		default:
			return undefined;
	}
}

function propertyFeedbackAt(
	feedback: CoreFeedback,
	program: CoreProgram,
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): { readonly position: string; readonly site: string } | undefined {
	if (feedback.sites.size === 0) return undefined;
	const site = corePropertyFeedbackSite(program, fn, instruction);
	if (site === undefined) return undefined;
	const position = feedbackPositionOf(program, fn, instruction);
	return position === undefined
		? undefined
		: { position, site: `${site.op}:${site.key}` };
}

/** The combined feedback recorded at a property get or set site, if any. */
export function corePropertyFeedback(
	feedback: CoreFeedback | undefined,
	program: CoreProgram,
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): FeedbackSiteValue | undefined {
	if (feedback === undefined) return undefined;
	const at = propertyFeedbackAt(feedback, program, fn, instruction);
	return at === undefined ? undefined : feedback.sites.get(at.position)?.get(at.site);
}

/** Recorded sites that some Core instruction names, and how many instructions do. */
export function attachedCoreFeedbackSites(
	feedback: CoreFeedback,
	program: CoreProgram,
): {
	readonly sites: ReadonlyMap<string, FeedbackSiteValue>;
	readonly instructions: number;
} {
	const sites = new Map<string, FeedbackSiteValue>();
	let instructions = 0;
	for (const functionId of program.functionIds()) {
		const fn = program.function(functionId);
		for (const block of fn.blockIds()) {
			for (const instruction of fn.bodyInstructionIds(block)) {
				const at = propertyFeedbackAt(feedback, program, fn, instruction);
				if (at === undefined) continue;
				const value = feedback.sites.get(at.position)?.get(at.site);
				if (value === undefined) continue;
				instructions++;
				sites.set(`${at.position}\n${at.site}`, value);
			}
		}
	}
	return { sites, instructions };
}

export interface CoreFeedbackReport {
	readonly matched: number;
	readonly stale: number;
	readonly absent: number;
	readonly recordedSites: number;
	/** Recorded sites with an instruction after construction. */
	readonly constructed: number;
	/** Recorded sites with an instruction after optimization. */
	readonly attached: number;
	readonly instructions: number;
	/** Attached sites per value class: shapes, dictionary, megamorphic or `mode <name>`. */
	readonly classes: Readonly<Record<string, number>>;
	/** Call and construct sites with a recorded count, 0 included. */
	readonly recordedCalls: number;
	/** Core functions with a recorded entry count. */
	readonly recordedEntries: number;
	/** Applied cross-call transforms by how often their sites ran, when counts ordered them. */
	readonly crossCall?: CoreTransformSiteCountApplications;
}

function valueClass(value: FeedbackSiteValue): string {
	if ("megamorphic" in value) return "megamorphic";
	if ("dictionary" in value) return "dictionary";
	if ("mode" in value) return `mode ${value.mode}`;
	return "shapes";
}

export function coreFeedbackReport(
	feedback: CoreFeedback,
	constructed: number,
	optimized: ReturnType<typeof attachedCoreFeedbackSites>,
	crossCall?: CoreTransformSiteCountApplications,
): CoreFeedbackReport {
	const classes = new Map<string, number>();
	for (const value of optimized.sites.values()) {
		const name = valueClass(value);
		classes.set(name, (classes.get(name) ?? 0) + 1);
	}
	return {
		matched: feedback.projection.matched,
		stale: feedback.projection.stale,
		absent: feedback.projection.absent,
		recordedSites: feedback.recordedSites,
		constructed,
		attached: optimized.sites.size,
		instructions: optimized.instructions,
		classes: Object.fromEntries(
			[...classes].sort(([left], [right]) => (left < right ? -1 : 1)),
		),
		recordedCalls: feedback.calls.size,
		recordedEntries: feedback.entries.size,
		...(crossCall === undefined ? {} : { crossCall }),
	};
}

export function formatCoreFeedbackReport(report: CoreFeedbackReport): string {
	const classes =
		Object.entries(report.classes)
			.map(([name, count]) => `${name}=${count}`)
			.join(", ") || "none";
	const crossCall =
		report.crossCall === undefined
			? ""
			: `, cross-call transforms at sites that ran ${report.crossCall.ran}/unknown ${report.crossCall.unknown}/never ran ${report.crossCall.neverRan}`;
	return `${report.matched} functions matched/${report.stale} stale/${report.absent} absent, ${report.recordedSites} recorded sites, ${report.constructed} attached after construction, ${report.attached} after optimization on ${report.instructions} instructions (${classes}), ${report.recordedCalls} recorded calls, ${report.recordedEntries} recorded entries${crossCall}`;
}
