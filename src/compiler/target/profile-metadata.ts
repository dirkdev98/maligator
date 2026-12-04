import type { CoreCompilationContext } from "../core/core-compilation.ts";
import type { CoreProgram } from "../core/core-ir.ts";
import type { CompilerSiteFacts, FactDependency } from "../shared/compiler-facts.ts";
import type { ProgramImage } from "./program-image.ts";
import type { BytecodeInstruction } from "./runtime-image.ts";

/** One frame of an inline caller chain, innermost first. */
export interface ProfileInlineFrame {
	readonly functionIndex: number;
	readonly positionId: number;
}

export interface ProfileSite {
	id: number;
	/** Deliberately non-unique across structurally identical sites: consumers must
	 * report ambiguity rather than silently joining the wrong locations. */
	logicalId: string;
	/** Heuristic residual-operation anchor; not a pre-optimization source identity. */
	originId: string;
	/** Heuristic optimized instance, including its inline caller chain. */
	instanceId: string;
	/** Source expression/statement region used for explicitly coarse attribution. */
	regionId: string;
	functionIndex: number;
	instructionIndex: number;
	positionId: number;
	file: string;
	line: number;
	column: number;
	operation: string;
	/** Innermost first; sites at the same source position may share one chain. */
	inlineChain: ReadonlyArray<ProfileInlineFrame>;
}

export interface CompilerRemark {
	siteId: number;
	phase:
		| "analysis"
		| "optimization"
		| "ir"
		| "lowering"
		| "native-backend"
		| "bytecode-backend";
	operation: string;
	code: string;
	outcome: "applied" | "declined" | "elided" | "guarded" | "retained" | "fallback";
	reason?: string;
	reasonCode?: string;
	details?: Record<string, string | number | boolean>;
	facts?: {
		escape?: string;
		representation?: string;
		shape?: string;
		dependencies: ReadonlyArray<string>;
		obligations: ReadonlyArray<string>;
	};
}

export interface ProfileSiteMatchReport {
	exact: number;
	logical: number;
	ambiguous: number;
	unmatched: number;
	coverage: number;
}

/** Compare build-local tables without ever guessing through duplicate structural
 * identities. A moved unique site is logical; duplicate keys are ambiguous. */
export function matchProfileSites(
	base: ReadonlyArray<ProfileSite>,
	head: ReadonlyArray<ProfileSite>,
): ProfileSiteMatchReport {
	const baseByLogical = new Map<string, Array<ProfileSite>>();
	const headByLogical = new Map<string, Array<ProfileSite>>();
	for (const site of base)
		(
			baseByLogical.get(site.logicalId) ??
			baseByLogical.set(site.logicalId, []).get(site.logicalId)!
		).push(site);
	for (const site of head)
		(
			headByLogical.get(site.logicalId) ??
			headByLogical.set(site.logicalId, []).get(site.logicalId)!
		).push(site);
	let exact = 0;
	let logical = 0;
	let ambiguous = 0;
	let unmatched = 0;
	for (const site of head) {
		const before = baseByLogical.get(site.logicalId) ?? [];
		const after = headByLogical.get(site.logicalId) ?? [];
		if (before.length === 0) {
			unmatched++;
		} else if (before.length !== 1 || after.length !== 1) {
			ambiguous++;
		} else if (
			before[0]!.file === site.file &&
			before[0]!.line === site.line &&
			before[0]!.column === site.column &&
			before[0]!.operation === site.operation
		) {
			exact++;
		} else {
			logical++;
		}
	}
	return {
		exact,
		logical,
		ambiguous,
		unmatched,
		coverage: head.length === 0 ? 1 : (exact + logical) / head.length,
	};
}

function normalizedPath(value: string): string {
	return value.replaceAll("\\", "/");
}

function commonDirectory(paths: Array<string>): string {
	if (paths.length === 0) return "";
	const split = paths.map((value) => normalizedPath(value).split("/"));
	let count = 0;
	while (
		count < split[0]!.length &&
		split.every((parts) => parts[count] === split[0]![count])
	) {
		count++;
	}
	return split[0]!.slice(0, Math.max(0, count - 1)).join("/");
}

function digest(value: string): string {
	let first = 0x811c9dc5;
	let second = 0x9e3779b9;
	for (let index = 0; index < value.length; index++) {
		const unit = value.charCodeAt(index);
		first = Math.imul(first ^ unit, 0x01000193) >>> 0;
		second = Math.imul(second ^ unit, 0x01000193) >>> 0;
	}
	return `${first.toString(16).padStart(8, "0")}${second.toString(16).padStart(8, "0")}`;
}

function logicalId(value: string): string {
	return `site-v2-${digest(value)}`;
}

const PROFILE_ALLOCATION_OPCODES = new Set<BytecodeInstruction["opcode"]>([
	"CREATE_ARGUMENTS_OBJECT",
	"CREATE_ARRAY",
	"CREATE_ARRAY_FROM_ITERABLE",
	"CREATE_FUNCTION",
	"CREATE_MODULE_NAMESPACE",
	"CREATE_OBJECT",
	"CREATE_OBJECT_SHAPED",
	"CREATE_PRIVATE_NAME",
	"CREATE_PRIVATE_NAMES",
	"CREATE_REST_ARGUMENTS",
	"CREATE_TEMPLATE_OBJECT",
]);

export function profileOperationForInstruction(instruction: BytecodeInstruction): string {
	const opcode = instruction.opcode;
	if (instruction.opcode === "QUERY_STATIC_DATA")
		return instruction.queryKind === "has-own" ? "property" : "call";
	if (
		opcode.startsWith("CALL") ||
		opcode === "GUARD_FUNCTION_INDEX" ||
		opcode === "GUARD_BOUND_FUNCTION" ||
		opcode === "GUARD_CLOSURE_ENVIRONMENT" ||
		opcode === "GUARD_BASE_CONSTRUCTOR_LAYOUT"
	)
		return "call";
	if (opcode.startsWith("CONSTRUCT")) return "call";
	if (
		opcode.includes("PROPERTY") ||
		opcode === "LOAD_PROTOTYPE" ||
		opcode === "SET_PROTOTYPE"
	) {
		return "property";
	}
	if (
		PROFILE_ALLOCATION_OPCODES.has(opcode) ||
		opcode === "INSTANTIATE_LITERAL_TEMPLATE" ||
		opcode === "CREATE_BIGINT"
	) {
		return "allocation";
	}
	if (
		opcode === "BINARY" ||
		opcode === "UNARY" ||
		opcode === "TO_PROPERTY_KEY" ||
		opcode === "REQUIRE_COERCIBLE"
	) {
		return "boxing";
	}
	return "execute";
}

function remarkableOperation(operation: string): boolean {
	return (
		operation === "call" ||
		operation === "property" ||
		operation === "allocation" ||
		operation === "boxing"
	);
}

function remarkForInstruction(
	instruction: BytecodeInstruction,
): Omit<CompilerRemark, "siteId"> | undefined {
	const operation = profileOperationForInstruction(instruction);
	switch (instruction.opcode) {
		case "CALL":
		case "CALL_SPREAD":
		case "CALL_REST_ARGUMENTS":
		case "CONSTRUCT_REST_ARGUMENTS":
		case "CALL_SPREAD_ITERABLE":
			return {
				phase: "lowering",
				operation,
				code: "call.generic",
				outcome: "retained",
			};
		case "GUARD_FUNCTION_INDEX":
		case "GUARD_BOUND_FUNCTION":
		case "GUARD_CLOSURE_ENVIRONMENT":
		case "GUARD_BASE_CONSTRUCTOR_LAYOUT":
			return {
				phase: "lowering",
				operation,
				code: "call.guarded",
				outcome: "applied",
			};
		case "LOAD_PROPERTY":
			return {
				phase: "lowering",
				operation,
				code: "property.dynamic-load",
				outcome: "retained",
			};
		case "LOAD_PROPERTY_STATIC":
			return {
				phase: "lowering",
				operation,
				code: "property.static-load",
				outcome: "applied",
			};
		case "LOAD_PROPERTY_STATIC_ARRAY_LENGTH":
			return {
				phase: "bytecode-backend",
				operation,
				code: "property.exact-array-length",
				outcome: "guarded",
			};
		case "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT":
		case "STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT": {
			const firstCandidate = instruction.candidates[0]!;
			return {
				phase: "lowering",
				operation,
				code:
					instruction.opcode === "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT"
						? "property.known-own-slot"
						: "property.known-own-slot-store",
				outcome: "guarded",
				details: {
					candidateCount: instruction.candidates.length,
					shapeFunctionIndex: firstCandidate.shapeFunctionIndex,
					shapeCacheIndex: firstCandidate.shapeCacheIndex,
					slot: firstCandidate.slot,
				},
			};
		}
		case "SELECT_SHAPE_CASE":
			return {
				phase: "lowering",
				operation,
				code: "property.shape-case",
				outcome: "guarded",
				details: { candidateCount: instruction.candidates.length },
			};
		case "LOAD_PROPERTY_STATIC_SHAPE_CASE":
			return {
				phase: "lowering",
				operation,
				code: "property.shape-case-load",
				outcome: "guarded",
				details: { candidateCount: instruction.slots.length },
			};
		case "STORE_PROPERTY":
			return {
				phase: "lowering",
				operation,
				code: "property.dynamic-store",
				outcome: "retained",
			};
		case "STORE_PROPERTY_STATIC":
			return {
				phase: "lowering",
				operation,
				code: "property.static-store",
				outcome: "applied",
			};
		case "CREATE_OBJECT":
			return {
				phase: "lowering",
				operation,
				code: "object.heap",
				outcome: "retained",
			};
		case "CREATE_OBJECT_SHAPED":
			return {
				phase: "lowering",
				operation,
				code: "object.shaped",
				outcome: "applied",
			};
		default:
			switch (operation) {
				case "allocation":
					return {
						phase: "lowering",
						operation,
						code: "allocation.heap",
						outcome: "retained",
					};
				case "call":
					return {
						phase: "lowering",
						operation,
						code: "call.generic",
						outcome: "retained",
					};
				case "property":
					return {
						phase: "lowering",
						operation,
						code: "property.dynamic-load",
						outcome: "retained",
					};
				case "boxing":
					return {
						phase: "lowering",
						operation,
						code: "boxing.generic",
						outcome: "retained",
					};
				default:
					return undefined;
			}
	}
}

function dependencyLabel(dependency: FactDependency): string {
	switch (dependency.kind) {
		case "world":
			return `world:${dependency.fact}`;
		case "epoch":
			return `epoch:${dependency.family}`;
		case "guard":
			return `guard:${dependency.id}`;
		case "summary":
			return `summary:${dependency.id}`;
	}
}

function factRemarks(
	site: CompilerSiteFacts | undefined,
	operation: string,
): Array<Omit<CompilerRemark, "siteId">> {
	if (site === undefined) return [];
	const remarks: Array<Omit<CompilerRemark, "siteId">> = [];
	const details = (
		fact:
			| CompilerSiteFacts["shape"]
			| CompilerSiteFacts["escape"]
			| CompilerSiteFacts["representation"]
			| CompilerSiteFacts["builtinIdentity"]
			| CompilerSiteFacts["immutableBinding"],
	): NonNullable<CompilerRemark["facts"]> | undefined => {
		if (fact?.kind !== "known") return undefined;
		return {
			...(site.escape?.kind === "known" ? { escape: site.escape.value } : {}),
			...(site.representation?.kind === "known"
				? { representation: site.representation.value }
				: {}),
			...(site.shape?.kind === "known"
				? { shape: JSON.stringify(site.shape.value) }
				: {}),
			dependencies: fact.proof.dependencies.map(dependencyLabel),
			obligations: fact.proof.obligations.map(
				(obligation) => `${obligation.kind}:${obligation.id}`,
			),
		};
	};
	if (site.shape?.kind === "known") {
		remarks.push({
			phase: "analysis",
			operation,
			code: "optimization.applied.known-shape",
			outcome: "applied",
			facts: details(site.shape),
		});
	}
	if (site.representation?.kind === "known" && site.representation.value === "stack") {
		remarks.push({
			phase: "optimization",
			operation,
			code: "optimization.applied.stack-representation",
			outcome: "applied",
			facts: details(site.representation),
		});
		if (
			site.representation.proof.obligations.some(
				(obligation) => obligation.kind === "materialize",
			)
		) {
			remarks.push({
				phase: "optimization",
				operation,
				code: "optimization.applied.partial-escape-materialization",
				outcome: "applied",
				facts: details(site.representation),
			});
		}
	}
	if (site.builtinIdentity?.kind === "known") {
		remarks.push({
			phase: "analysis",
			operation,
			code: "optimization.applied.known-builtin",
			outcome: "applied",
			facts: details(site.builtinIdentity),
		});
	}
	if (site.immutableBinding?.kind === "known") {
		remarks.push({
			phase: "analysis",
			operation,
			code: "optimization.applied.immutable-binding",
			outcome: "applied",
			facts: details(site.immutableBinding),
		});
	}
	return remarks;
}

interface FinalCompiledFunction {
	profileDecisions: Array<{
		instructionIndex: number;
		operation: string;
		code: string;
		outcome: CompilerRemark["outcome"];
		reasonCode?: string;
		details?: Record<string, string | number | boolean>;
	}>;
}

/** Publish remarks only after the backend has selected its final emitted variant. */
export function finalizeCompilerRemarks(
	image: ProgramImage,
	compiled: ReadonlyArray<FinalCompiledFunction | null>,
): void {
	const sites = image.profiling?.sites;
	if (sites === undefined) return;
	const remarks: Array<CompilerRemark> = [...(image.diagnostics.profileRemarks ?? [])];
	for (const [functionIndex, native] of image.native.functions.entries()) {
		const fn =
			compiled[functionIndex] === null || compiled[functionIndex] === undefined
				? image.runtime.functions[functionIndex]!
				: native.body;
		const emitted = compiled[functionIndex];
		if (emitted === null || emitted === undefined) {
			for (const siteId of fn.profileSiteIds ?? []) {
				if (siteId < 0) continue;
				const site = sites[siteId];
				if (site === undefined || !remarkableOperation(site.operation)) continue;
				remarks.push({
					siteId,
					phase: "bytecode-backend",
					operation: site.operation,
					code: `${site.operation}.bytecode`,
					outcome: "fallback",
					reasonCode: "native-backend-not-selected",
				});
			}
			continue;
		}
		for (const decision of emitted.profileDecisions) {
			const siteId = fn.profileSiteIds?.[decision.instructionIndex] ?? -1;
			if (siteId < 0) continue;
			remarks.push({
				siteId,
				phase: "native-backend",
				operation: decision.operation,
				code: decision.code,
				outcome: decision.outcome,
				...(decision.reasonCode === undefined ? {} : { reasonCode: decision.reasonCode }),
				...(decision.details === undefined ? {} : { details: decision.details }),
			});
		}
	}
	image.diagnostics.profileRemarks = remarks;
}

/** Derive dense runtime IDs plus conservative cross-build keys from the final
 * optimized program. Normalized source text, not line number, anchors identity so
 * unrelated insertions do not churn a site. */
export function buildProfileMetadata(
	program: CoreProgram,
	context: CoreCompilationContext,
	image: ProgramImage,
): ProgramImage {
	const runtime = image.runtime;
	const sourcePaths = context.data.sourceFiles.map((file) => normalizedPath(file.path));
	const root = commonDirectory(sourcePaths);
	const fileByPath = new Map(
		context.data.sourceFiles.map((file) => [normalizedPath(file.path), file] as const),
	);
	const sites: Array<ProfileSite> = [];
	const siteByInstance = new Map<string, number>();
	const remarks: Array<CompilerRemark> = [];
	const remarkKeys = new Set<string>();
	const addRemark = (siteId: number, remark: Omit<CompilerRemark, "siteId">): void => {
		const remarkKey = `${siteId}:${remark.code}:${remark.reason ?? ""}`;
		if (remarkKeys.has(remarkKey)) return;
		remarkKeys.add(remarkKey);
		remarks.push({ siteId, ...remark });
	};
	const relativeFile = (file: string): string =>
		root !== "" && file.startsWith(`${root}/`) ? file.slice(root.length + 1) : file;
	const functionNames = new Map<number, string>();
	const functionName = (functionIndex: number): string => {
		let name = functionNames.get(functionIndex);
		if (name !== undefined) return name;
		const candidate = runtime.functions[functionIndex];
		const units =
			candidate === undefined
				? undefined
				: runtime.stringConstants[candidate.nameStringIndex];
		name =
			units === undefined
				? "<anonymous>"
				: String.fromCodePoint(...units) || "<anonymous>";
		functionNames.set(functionIndex, name);
		return name;
	};
	// A bundle can hold megabytes on a few lines, so each file is split once and each
	// line contributes the digest of its whitespace-normalized text, not the text.
	const anchorLines = new Map<
		string,
		{ lines: Array<string>; digests: Map<number, string> }
	>();
	const anchorDigest = (file: string, line: number): string => {
		let entry = anchorLines.get(file);
		if (entry === undefined) {
			entry = {
				lines: (fileByPath.get(file)?.contents ?? "").split("\n"),
				digests: new Map(),
			};
			anchorLines.set(file, entry);
		}
		let lineDigest = entry.digests.get(line);
		if (lineDigest === undefined) {
			lineDigest = digest((entry.lines[line - 1] ?? "").trim().replaceAll(/\s+/g, " "));
			entry.digests.set(line, lineDigest);
		}
		return lineDigest;
	};
	const functionFile = (functionIndex: number): string => {
		const candidate = runtime.functions[functionIndex];
		return normalizedPath(
			candidate === undefined
				? "<unknown>"
				: (runtime.files[candidate.fileIndex] ?? "<unknown>"),
		);
	};
	type PositionIdentity = {
		file: string;
		originPrefix: string;
		chainKey: string;
		regionId: string;
		inlineChain: ProfileSite["inlineChain"];
	};
	const sourcePositionIdentity = (
		positions: Map<number, PositionIdentity>,
		positionId: number,
		functionIndex: number,
		physicalFile: string,
	): PositionIdentity => {
		const position = runtime.sourcePositions[positionId]!;
		let identity = positions.get(positionId);
		if (identity === undefined) {
			const leafFunctionIndex = position.inlinedFunctionIndex ?? functionIndex;
			const leafFile = functionFile(leafFunctionIndex);
			const anchor = anchorDigest(leafFile, position.line);
			const inlineChain: Array<ProfileInlineFrame> = [];
			let chainPositionId = positionId;
			let guard = 0;
			while (chainPositionId >= 0 && guard++ < 1024) {
				const chainPosition = runtime.sourcePositions[chainPositionId];
				if (chainPosition === undefined) break;
				inlineChain.push(
					Object.freeze({
						functionIndex: chainPosition.inlinedFunctionIndex ?? functionIndex,
						positionId: chainPositionId,
					}),
				);
				chainPositionId = chainPosition.callerPosId ?? -1;
			}
			const chainKey = inlineChain
				.map((entry) => {
					const chainPosition = runtime.sourcePositions[entry.positionId]!;
					const chainFile = functionFile(entry.functionIndex);
					const chainAnchor = anchorDigest(chainFile, chainPosition.line);
					return `${relativeFile(chainFile)}:${functionName(entry.functionIndex)}:${chainAnchor}:${chainPosition.column}`;
				})
				.join("<-");
			identity = {
				file: relativeFile(leafFile),
				originPrefix: `${relativeFile(leafFile)}\u0000${functionName(leafFunctionIndex)}\u0000${anchor}\u0000${position.column}\u0000`,
				chainKey,
				regionId: logicalId(
					`${relativeFile(physicalFile)}\u0000${functionName(functionIndex)}\u0000${chainKey}`,
				),
				inlineChain: Object.freeze(inlineChain),
			};
			positions.set(positionId, identity);
		}
		return identity;
	};
	for (const table of [runtime.functions, image.native.functions.map((fn) => fn.body)]) {
		for (const [functionIndex, fn] of table.entries()) {
			const physicalFile = normalizedPath(runtime.files[fn.fileIndex] ?? "<unknown>");
			const positionIdentities = new Map<number, PositionIdentity>();
			const runtimeSites =
				table === runtime.functions ? undefined : new Map<string, number>();
			const reference = runtime.functions[functionIndex];
			// Runtime site IDs are assigned first. Source positions and function identities
			// stay fixed while the native table reuses matching occurrence coordinates.
			if (runtimeSites !== undefined && reference?.fileIndex === fn.fileIndex) {
				const occurrences = new Map<string, number>();
				for (const [index, instruction] of reference.instructions.entries()) {
					const id = reference.profileSiteIds?.[index] ?? -1;
					if (id < 0) continue;
					const key = `${reference.positions[index]}:${profileOperationForInstruction(instruction)}`;
					const occurrence = occurrences.get(key) ?? 0;
					occurrences.set(key, occurrence + 1);
					runtimeSites.set(`${key}:${occurrence}`, id);
				}
			}
			const siteIds = new Array<number>(fn.instructions.length).fill(-1);
			const occurrenceByOrigin = new Map<string, number>();

			for (const [instructionIndex, instruction] of fn.instructions.entries()) {
				const positionId = fn.positions[instructionIndex] ?? -1;
				if (positionId < 0) continue;
				const position = runtime.sourcePositions[positionId];
				if (position === undefined) continue;
				const operation = profileOperationForInstruction(instruction);
				const occurrenceKey = `${positionId}:${operation}`;
				const occurrence = occurrenceByOrigin.get(occurrenceKey) ?? 0;
				occurrenceByOrigin.set(occurrenceKey, occurrence + 1);
				const coordinate = `${occurrenceKey}:${occurrence}`;
				let siteId = runtimeSites?.get(coordinate);
				if (siteId === undefined) {
					const identity = sourcePositionIdentity(
						positionIdentities,
						positionId,
						functionIndex,
						physicalFile,
					);
					const originKey = `${identity.originPrefix}${operation}\u0000${occurrence}`;
					const instanceId = logicalId(`${originKey}\u0000${identity.chainKey}`);
					siteId = siteByInstance.get(instanceId);
					if (siteId === undefined) {
						siteId = sites.length;
						siteByInstance.set(instanceId, siteId);
						sites.push({
							id: siteId,
							logicalId: instanceId,
							originId: logicalId(originKey),
							instanceId,
							regionId: identity.regionId,
							functionIndex,
							instructionIndex,
							positionId,
							file: identity.file,
							line: position.line,
							column: position.column,
							operation,
							inlineChain: identity.inlineChain,
						});
					}
					runtimeSites?.set(coordinate, siteId);
				}
				siteIds[instructionIndex] = siteId;
				const compilerSiteId =
					table === runtime.functions
						? undefined
						: image.native.functions[functionIndex]?.compilerSiteIds?.[instructionIndex];
				const compilerSite =
					compilerSiteId === undefined
						? undefined
						: context.facts.sites.get(compilerSiteId);
				for (const remark of [
					remarkForInstruction(instruction),
					...factRemarks(compilerSite, operation),
				]) {
					if (remark !== undefined) addRemark(siteId, remark);
				}
			}
			fn.profileSiteIds = siteIds;
		}
	}

	image.diagnostics.profileRemarks = remarks;
	return { ...image, profiling: { sites } };
}
