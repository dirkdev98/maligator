import { ScriptDeclaration } from "./abi.ts";
import type { FrontendProfile } from "./frontend-profile.ts";
import {
	COMMONJS_WRAPPER,
	CommonJSParameter,
	MODULE_BODY,
	MODULE_INSTANTIATE,
} from "./graph.ts";
import { moduleCell, NO_SOURCE, Op } from "./ir.ts";
import { parseModuleJson } from "./json-diagnostics.ts";
import { jsonModuleData } from "./json-module-data.ts";
import { locate } from "./lowered-declaration.ts";
import {
	emitGlobalWrite,
	emitModuleCellInitialize,
	emitModuleCellRead,
} from "./module-names.ts";
import type { ModuleCell } from "./module-names.ts";
import { lineStarts } from "./source-locations.ts";
import { emitRuntime } from "./ssa.ts";
import type { SsaBuilder } from "./ssa.ts";
import { emitString } from "./string-emission.ts";

function familyValue(builder: SsaBuilder, family: string, position: number): number {
	return builder.emit(
		Op.FunctionValue,
		position,
		builder.callee({ kind: "local", family }),
	);
}

function nameValue(builder: SsaBuilder, name: string, position: number): number {
	return builder.emit(Op.String, position, builder.propertyName(name));
}

/** The script's resolved declarations in global instantiation order. */
export interface ScriptDeclarationPlan {
	readonly lexical: ReadonlyArray<{
		readonly name: string;
		readonly slot: number;
		readonly constant: boolean;
	}>;
	readonly functions: ReadonlyArray<string>;
	readonly vars: ReadonlyArray<string>;
	readonly blockVars: ReadonlyArray<{ readonly name: string; readonly slot: number }>;
}

/** Runs GlobalDeclarationInstantiation against the global state left by earlier scripts. */
export function emitScriptDeclarations(
	builder: SsaBuilder,
	script: ScriptDeclarationPlan,
	position: number,
): void {
	const operands = [familyValue(builder, MODULE_BODY, position)];
	const declare = (kind: number, name: string, value: number) =>
		appendScriptDeclaration(builder, operands, kind, name, value, position);
	for (const { name, slot, constant } of script.lexical)
		declare(
			constant ? ScriptDeclaration.const : ScriptDeclaration.let,
			name,
			builder.number(slot, position),
		);
	for (const name of script.functions)
		declare(ScriptDeclaration.function, name, familyValue(builder, name, position));
	for (const name of script.vars)
		declare(ScriptDeclaration.var, name, builder.emit(Op.Undefined, position));
	for (const { name, slot } of script.blockVars)
		declare(ScriptDeclaration.blockFunction, name, builder.number(slot, position));
	emitRuntime(builder, "scriptDeclarations", position, operands);
}

export function appendScriptDeclaration(
	builder: SsaBuilder,
	operands: Array<number>,
	kind: number,
	name: string,
	value: number,
	position: number,
): void {
	operands.push(
		builder.number(kind, position),
		nameValue(builder, name, position),
		value,
	);
}

/** Evaluates an Annex B assignment only where instantiation created its global var. */
export function emitScriptBlockFunction(
	builder: SsaBuilder,
	name: string,
	flag: number | undefined,
	readValue: () => number,
	strict: boolean,
	position: number,
): void {
	const bound =
		flag === undefined
			? undefined
			: emitModuleCellRead(builder, flag, { hoisted: true }, position);
	assignBlockFunction(
		builder,
		bound,
		() => {
			emitGlobalWrite(builder, name, position, readValue(), strict);
		},
		position,
	);
}

function assignBlockFunction(
	builder: SsaBuilder,
	bound: number | undefined,
	assign: () => void,
	position: number,
): void {
	if (bound === undefined) {
		assign();
		return;
	}
	const assignBlock = builder.newBlock();
	const join = builder.newBlock();
	builder.branch(bound, assignBlock, join, position);
	builder.seal(assignBlock);
	builder.switchTo(assignBlock);
	assign();
	builder.jump(join, position);
	builder.seal(join);
	builder.switchTo(join);
}

/** The empty dictionary used for eval's variable and declaration records. */
export function emitEvalRecord(builder: SsaBuilder, position: number): number {
	return builder.emit(
		Op.Object,
		position,
		builder.literal([{ kind: "prototype", name: "" }]),
		builder.operandList([builder.emit(Op.Null, position)]),
		1,
	);
}

/** Declares one sloppy eval var in an existing dynamic variable record. */
export function emitEvalRecordDeclaration(
	builder: SsaBuilder,
	record: number,
	name: string,
	position: number,
): void {
	const key = nameValue(builder, name, position);
	const found = emitRuntime(builder, "hasProperty", position, [key, record]);
	const create = builder.newBlock();
	const done = builder.newBlock();
	builder.branch(found, done, create, position);
	builder.seal(create);
	builder.switchTo(create);
	emitRuntime(builder, "defineField", position, [
		record,
		key,
		builder.emit(Op.Undefined, position),
	]);
	builder.jump(done, position);
	builder.seal(done);
	builder.switchTo(done);
}

/** Instantiates global sloppy eval after its function closures have been created. */
export function emitGlobalEvalDeclarations(
	builder: SsaBuilder,
	operands: Array<number>,
	vars: ReadonlyArray<string>,
	blockFunctions: ReadonlySet<string>,
	position: number,
): number | undefined {
	const absent = builder.emit(Op.Undefined, position);
	for (const name of vars)
		appendScriptDeclaration(
			builder,
			operands,
			ScriptDeclaration.var,
			name,
			absent,
			position,
		);
	for (const name of blockFunctions)
		appendScriptDeclaration(
			builder,
			operands,
			ScriptDeclaration.blockFunction,
			name,
			absent,
			position,
		);
	const flags = blockFunctions.size > 0 ? emitEvalRecord(builder, position) : undefined;
	if (operands.length > 0)
		emitRuntime(builder, "evalDeclarations", position, [flags ?? absent, ...operands]);
	return flags;
}

export function emitEvalBlockFunction(
	builder: SsaBuilder,
	name: string,
	flags: number | undefined,
	namePosition: number,
	assign: () => void,
	position: number,
): void {
	const bound =
		flags === undefined
			? undefined
			: emitRuntime(builder, "hasProperty", position, [
					emitString(builder, name, namePosition),
					flags,
				]);
	assignBlockFunction(builder, bound, assign, position);
}

export function emitScriptCompletion(
	builder: SsaBuilder,
	completion: number | undefined,
): void {
	if (completion !== undefined && !builder.terminated)
		builder.emit(Op.Return, NO_SOURCE, builder.read(completion, NO_SOURCE));
}

/** Evaluates the wrapper and fills the synthetic ES module namespace in slot order. */
export function emitCommonJSBody(
	builder: SsaBuilder,
	file: string,
	entry: boolean,
	exported: ReadonlyArray<string>,
): void {
	const wrapper = familyValue(builder, COMMONJS_WRAPPER, NO_SOURCE);
	const value = emitRuntime(builder, "requireCommonJS", NO_SOURCE, [wrapper]);
	let done: number | undefined;
	if (entry) {
		// Running a CommonJS entry by itself does not read its own exported properties.
		const path = nameValue(builder, file, NO_SOURCE);
		const requested = emitRuntime(builder, "hasModuleNamespace", NO_SOURCE, [path]);
		const snapshot = builder.newBlock();
		done = builder.newBlock();
		builder.branch(requested, snapshot, done, NO_SOURCE);
		builder.seal(snapshot);
		builder.switchTo(snapshot);
	}
	for (const [slot, name] of exported.entries()) {
		const result =
			name === "default" || name === "module.exports"
				? value
				: emitRuntime(builder, "snapshotCommonJSExport", NO_SOURCE, [
						value,
						nameValue(builder, name, NO_SOURCE),
					]);
		emitModuleCellInitialize(
			builder,
			{ kind: "state", slot, hoisted: false, mutable: false },
			NO_SOURCE,
			result,
		);
	}
	if (done !== undefined) {
		builder.jump(done, NO_SOURCE);
		builder.seal(done);
		builder.switchTo(done);
	}
}

/** CommonJS JSON reports parse failure when its wrapper is evaluated. */
export function emitCommonJSJson(
	builder: SsaBuilder,
	input: string,
	position: number,
	profile?: FrontendProfile,
): void {
	const module = builder.emit(Op.Param, NO_SOURCE, CommonJSParameter.module);
	const text = input.replace(/^\uFEFF/u, "");
	const parsed = parseModuleJson(text, profile);
	if (!parsed.ok) {
		const { line, column } = locate(lineStarts(text), parsed.error);
		emitRuntime(builder, "syntaxError", NO_SOURCE, [
			builder.emit(
				Op.Add,
				NO_SOURCE,
				builder.emit(Op.GetNamed, NO_SOURCE, module, builder.propertyName("filename")),
				emitString(
					builder,
					`: invalid JSON at line ${line}, column ${column + 1}`,
					position,
				),
			),
		]);
	}
	const data =
		parsed.ok && text.length >= 2048
			? jsonModuleData(parsed.value, text.length)
			: undefined;
	const operands = [emitString(builder, data ?? text, position)];
	if (data !== undefined) operands.push(builder.emit(Op.Boolean, NO_SOURCE, 1));
	const value = emitRuntime(builder, "jsonModule", NO_SOURCE, operands);
	builder.emit(Op.SetNamed, NO_SOURCE, module, builder.propertyName("exports"), value);
}

/** Instantiates a hoisted function's cell before any evaluation in its import cycle. */
export function emitHoistedModuleFunction(
	builder: SsaBuilder,
	family: string,
	cell: ModuleCell,
	position: number,
): void {
	const value = familyValue(builder, family, position);
	emitModuleCellInitialize(builder, cell, NO_SOURCE, value);
}

/** A linked reader can cause evaluation of a deferred module before its read. */
export function moduleExportSlot(cell: ModuleCell): number {
	return moduleCell(
		cell.slot,
		cell.hoisted && cell.filled !== true ? { ...cell, settled: false } : cell,
	);
}

interface LoadedExport {
	readonly family: string;
	readonly slot?: number;
}

/** The runtime loader links a CommonJS wrapper or the ES module's live export locations. */
export function emitLoadedModule(
	builder: SsaBuilder,
	commonJS: boolean,
	instantiates: boolean,
	exports: ReadonlyArray<LoadedExport>,
): void {
	if (commonJS) {
		builder.emit(Op.Return, NO_SOURCE, familyValue(builder, COMMONJS_WRAPPER, NO_SOURCE));
		return;
	}
	const values = [
		familyValue(builder, MODULE_BODY, NO_SOURCE),
		instantiates
			? familyValue(builder, MODULE_INSTANTIATE, NO_SOURCE)
			: builder.emit(Op.Undefined, NO_SOURCE),
	];
	for (const { family, slot } of exports)
		values.push(
			familyValue(builder, family, NO_SOURCE),
			slot === undefined
				? builder.emit(Op.Undefined, NO_SOURCE)
				: builder.number(slot, NO_SOURCE),
		);
	builder.emit(
		Op.Return,
		NO_SOURCE,
		builder.emit(Op.Array, NO_SOURCE, 0, builder.operandList(values), values.length),
	);
}

export function emitModuleLauncher(
	builder: SsaBuilder,
	evalEnvironment: boolean,
	returnCompletion: boolean,
): void {
	const values = evalEnvironment ? [builder.emit(Op.Param, NO_SOURCE, 0)] : [];
	const value = builder.emit(
		Op.Call,
		NO_SOURCE,
		builder.callee({ kind: "local", family: MODULE_BODY }),
		builder.operandList(values),
		values.length,
	);
	if (returnCompletion) builder.emit(Op.Return, NO_SOURCE, value);
}

export function emitSourceBuiltinPublication(
	builder: SsaBuilder,
	id: string,
	readExport: () => number,
): void {
	const name = nameValue(builder, id, NO_SOURCE);
	emitRuntime(builder, "publishSourceBuiltin", NO_SOURCE, [name, readExport()]);
}
