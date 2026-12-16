import {
	ffiIntoSymbol,
	ffiScalarCType,
	ffiScalarSymbol,
} from "../build-config-values.ts";
import type {
	FfiDirectEntry,
	FfiDirectResult,
	FfiScalarEntry,
	FfiScalarParameter,
	FfiScalarValue,
} from "../build-config-values.ts";
import { bindingEffects } from "./binding-effects.ts";
import {
	hasOwnedRecordFields,
	hasResultHandles,
	independentHandle,
	keptCallback,
	registrationOwner,
	supportsResultTransaction,
} from "./binding-plan.ts";
import type {
	BindingPlan,
	BoundFunction,
	Argument,
	HandleType,
	JsResult,
	JsValue,
	MappedConstant,
	MappedField,
	MappedParameter,
	MappedRecord,
} from "./binding-plan.ts";
import type { CModel } from "./c-model.ts";
import { cRecordHasConstMembers, resolveCType } from "./c-model.ts";
import { formatCDeclaration } from "./c-type.ts";
import type { CType } from "./c-type.ts";

type ResourceIndex = {
	readonly kind: "index";
	readonly count: string;
	readonly nullable: boolean;
};
type ResourceCase = {
	readonly kind: "case";
	readonly tag: string;
	readonly expression: string;
};
type ResourceScope = ResourceIndex | ResourceCase;
type ResourceStep = { readonly kind: "field"; readonly name: string } | ResourceScope;
interface ResultResource {
	readonly value: Extract<JsResult, { kind: "handle" }>;
	readonly expression: string;
	readonly steps: ReadonlyArray<ResourceStep>;
}

function resourceIndexes(resource: ResultResource): ReadonlyArray<ResourceIndex> {
	return resource.steps.filter((step) => step.kind === "index");
}

/** The generated C that implements `maligator:ffi/<library>`. */
export interface BindingUnit {
	readonly library: string;
	readonly specifier: string;
	/** The host installer symbol the program image references. */
	readonly installer: string;
	/** Export names in byte order, matching the installer's table. */
	readonly exports: ReadonlyArray<string>;
	/** The direct entry of each function export, by export name. */
	readonly direct: Readonly<Record<string, FfiDirectEntry>>;
	readonly source: string;
}

export function ffiModuleSpecifier(library: string): string {
	return `maligator:ffi/${library}`;
}

export function ffiInstallerSymbol(library: string): string {
	return `mal_ffi_install_${library}`;
}

/** The library name's length keeps `a` + `b_c` apart from `a_b` + `c`. */
function directSymbol(library: string, name: string): string {
	return `mal_ffi_direct${String(library.length)}_${library}_${name}`;
}

function globalArrayStorage(binding: BoundFunction): string {
	return `mal_ffi_global_value_${binding.global!.declaration.name}`;
}

function countValue(
	binding: BoundFunction,
	index: number | undefined,
	context = "",
): string | undefined {
	if (index === undefined) return undefined;
	const entry = binding.arguments[index];
	if (entry?.kind === "result-count") return `${context}mal_count`;
	if (entry?.kind === "count" && entry.output !== undefined)
		return `${context}mal_output_${String(entry.output)}`;
	return `${context}mal_argument_${String(index)}`;
}

/** A binding's primitive normal result, which refines compiled caller facts. */
function directResult(binding: BoundFunction): FfiDirectResult | undefined {
	if (binding.outputs.length > 0) return undefined;
	const value = binding.returns;
	switch (value.kind) {
		case "integer":
			return value.signed
				? {
						kind: "integer",
						minimum: -(2 ** (value.bits - 1)),
						maximum: 2 ** (value.bits - 1) - 1,
					}
				: { kind: "integer", minimum: 0, maximum: 2 ** value.bits - 1 };
		case "float":
			return { kind: "number" };
		case "boolean":
		case "bigint":
		case "undefined":
			return { kind: value.kind };
		default:
			return undefined;
	}
}

function scalarValue(value: JsValue): FfiScalarValue | undefined {
	switch (value.kind) {
		case "integer":
			return value.bits <= 32
				? { kind: "integer", bits: value.bits, signed: value.signed }
				: undefined;
		case "float":
			return value.bits <= 64 ? { kind: "number" } : undefined;
		case "boolean":
			return { kind: "boolean" };
		default:
			return undefined;
	}
}

function scalarParameter(param: MappedParameter): FfiScalarParameter | undefined {
	return param.view !== undefined && param.value.kind === "sequence"
		? { kind: "view", array: param.view, writable: param.writable === true }
		: scalarValue(param.value);
}

/**
 * The typed entry compiled callers take once they have proven each scalar argument
 * and checked each view they lend. A count C derives from views reaches C as their
 * shared length, so views sharing one must match and the count's integer must hold
 * any lent length.
 */
function scalarEntry(
	library: string,
	plan: BindingPlan,
	binding: BoundFunction,
): FfiScalarEntry | undefined {
	if (
		binding.global !== undefined ||
		binding.closes !== undefined ||
		binding.initializes !== undefined ||
		binding.outputs.length !== 0 ||
		binding.params.some((parameter) => parameter.extent !== undefined)
	)
		return undefined;
	// Only arrays the checked entry copies run JavaScript while arguments convert.
	const effects = bindingEffects(plan, binding);
	if (effects.native || effects.cleanup) return undefined;
	const parameters: Array<FfiScalarParameter> = [];
	for (const parameter of binding.params) {
		const type = scalarParameter(parameter);
		if (type === undefined) return undefined;
		parameters.push(type);
	}
	for (const entry of binding.arguments) {
		if (entry.kind === "input") continue;
		if (entry.kind === "constant" && entry.sizeLimit === undefined) continue;
		if (entry.kind !== "count" || entry.output !== undefined || entry.bits < 32)
			return undefined;
		const views = entry.of
			.flatMap((argument) => {
				const source = binding.arguments[argument];
				return source?.kind === "input" && parameters[source.param]?.kind === "view"
					? [source.param]
					: [];
			})
			.sort((a, b) => a - b);
		if (views.length === 0 || views.length !== entry.of.length) return undefined;
		for (const param of views.slice(1)) {
			const view = parameters[param]!;
			if (view.kind === "view") parameters[param] = { ...view, sameLength: views[0]! };
		}
	}
	const result =
		binding.returns.kind === "undefined" ? binding.returns : scalarValue(binding.returns);
	return result === undefined
		? undefined
		: {
				symbol: ffiScalarSymbol(directSymbol(library, binding.name)),
				parameters,
				result,
			};
}

function scalarFunction(binding: BoundFunction, entry: FfiScalarEntry): Array<string> {
	const anchor = (param: number): number => {
		const parameter = entry.parameters[param]!;
		return parameter.kind === "view" ? (parameter.sameLength ?? param) : param;
	};
	const arguments_ = binding.arguments.map((argument, index) => {
		const type = localDeclaration(binding.declaration.params[index]!.type, "");
		switch (argument.kind) {
			case "input": {
				const parameter = entry.parameters[argument.param]!;
				const value = `mal_a${argument.param}`;
				return `(${type}) (${parameter.kind === "number" ? `mal_ffi_scalar_number(${value})` : value})`;
			}
			case "count": {
				const source = binding.arguments[argument.of[0]!]!;
				if (source.kind !== "input")
					throw new Error("a scalar count counts a view input");
				return `(${type}) (mal_n${anchor(source.param)})`;
			}
			case "constant":
				return argument.expression;
			default:
				throw new Error(`a scalar entry has no ${argument.kind} argument`);
		}
	});
	const parameters = entry.parameters.flatMap((type, index) =>
		type.kind === "view"
			? [`${type.writable ? "" : "const "}void *mal_a${index}`, `int32_t mal_n${index}`]
			: [`${ffiScalarCType(type)} mal_a${index}`],
	);
	const call = `${binding.declaration.name}(${arguments_.join(", ")})`;
	return [
		`${ffiScalarCType(entry.result)} ${entry.symbol}(${parameters.length === 0 ? "void" : parameters.join(", ")}) {`,
		...entry.parameters.flatMap((type, index) =>
			type.kind === "view" && type.sameLength !== undefined
				? [`\t(void) mal_n${index};`]
				: [],
		),
		entry.result.kind === "undefined"
			? `\t${call};`
			: `\treturn ${entry.result.kind === "number" ? `mal_ffi_scalar_number((double) (${call}))` : call};`,
		"}",
	];
}

/**
 * Statements that build a struct argument carrying a callback: zeroed, then its
 * function pointer, routing data and fixed members.
 */
function callbackRecord(
	local: string,
	record: NonNullable<Extract<JsValue, { kind: "callback" }>["record"]>,
	functionPointer: string,
	data: string,
): Array<string> {
	return [
		`__builtin_memset(&${local}, 0, sizeof(${local}));`,
		`${local}.${record.field} = ${functionPointer};`,
		...(record.data === undefined ? [] : [`${local}.${record.data} = ${data};`]),
		...record.constants.map(
			({ member, expression }) => `${local}.${member} = ${expression};`,
		),
	];
}

/**
 * Statements that point each `end` argument at the terminator of the converted text it
 * closes, once every argument has converted. `argument` spells C argument `index`'s
 * converted value. Input text has no embedded NUL, so its terminator marks the end.
 */
function endPointers(
	binding: BoundFunction,
	argument: (index: number) => string,
): Array<string> {
	return binding.arguments.flatMap((entry, index) => {
		if (entry.kind !== "end") return [];
		const start = `(const char *) (${argument(entry.of)})`;
		return [
			`${argument(index)} = (${localDeclaration(binding.declaration.params[index]!.type, "")}) (${argument(entry.of)} == nullptr ? nullptr : ${start} + __builtin_strlen(${start}));`,
		];
	});
}

/**
 * Statements that reject a buffer or array shorter than the product its `extent`
 * names, once every argument has converted. `argument` spells C argument `index`'s
 * converted value and `length` the converted length of the buffer at that index.
 */
function extentChecks(
	binding: BoundFunction,
	argument: (index: number) => string,
	length: (index: number) => string,
	failure: string,
): Array<string> {
	return binding.arguments.flatMap((entry, index) => {
		if (entry.kind !== "input") return [];
		const parameter = binding.params[entry.param]!;
		if (parameter.extent === undefined) return [];
		const factors = parameter.extent.factors.map((factor) => {
			const source = binding.arguments[factor]!;
			const value =
				source.kind === "input" ? binding.params[source.param]!.value : undefined;
			if (value?.kind !== "integer" && value?.kind !== "bigint")
				throw new Error("an extent factor is an integer input");
			const converted = argument(factor);
			return `mal_extent_valid = mal_extent_valid && ${value.signed ? `(${converted}) >= 0 && ` : ""}!__builtin_mul_overflow(mal_extent, (uint64_t) (${converted}), &mal_extent);`;
		});
		return [
			"{",
			`	uint64_t mal_extent = UINT64_C(${parameter.extent.scale.toString()});`,
			"	bool mal_extent_valid = true;",
			...factors.map((line) => `	${line}`),
			`	if (!mal_ffi_check_extent(vm, (uint64_t) (${length(index)}), mal_extent, mal_extent_valid, ${cString(parameter.value.kind === "bytes" ? "bytes" : "elements")}, &mal_site_${String(entry.param)})) ${failure}`,
			"}",
		];
	});
}

/**
 * The runtime kind that copies C numbers into a dense Array in one call, boxed as
 * `write` boxes each scalar. 64-bit integers keep element conversion: each allocates.
 */
function numericArrayKind(of: JsValue): { kind: string; width: number } | undefined {
	if (of.kind === "integer" && [8, 16, 32].includes(of.bits))
		return {
			kind: `MAL_FFI_NUMERIC_${of.signed ? "" : "U"}INT${String(of.bits)}`,
			width: of.bits / 8,
		};
	if (of.kind === "float" && (of.bits === 32 || of.bits === 64))
		return { kind: `MAL_FFI_NUMERIC_FLOAT${String(of.bits)}`, width: of.bits / 8 };
	return undefined;
}

/** Statements that store a new Array of `count` C numbers from `expression` in `target`. */
function numericArray(
	numeric: { kind: string; width: number },
	expression: string,
	count: string,
	target: string,
): Array<string> {
	return [
		`static_assert(sizeof(*(${expression})) == ${String(numeric.width)}, "FFI numeric array elements must match their declared width");`,
		`${target} = mal_ffi_numeric_array(vm, (const void *) (${expression}), (int32_t) (${count}), ${numeric.kind});`,
	];
}

/** Values held directly in a MalValue, with no heap cell behind them. */
const IMMEDIATE_KINDS: ReadonlySet<JsValue["kind"]> = new Set([
	"boolean",
	"integer",
	"float",
]);

function immediateRecord(record: MappedRecord): boolean {
	return record.fields.every((field) => IMMEDIATE_KINDS.has(field.value.kind));
}

/**
 * The runtime call that copies a dense Number Array into C elements without
 * reading them one by one, for element types whose every slot it writes. A false
 * result falls back to the sequential conversion, which reports the failure.
 */
function bulkNumericElements(
	of: JsValue,
	element: CType,
): ((source: string, length: string, elements: string) => string) | undefined {
	if (
		of.kind === "float" &&
		of.bits === 64 &&
		element.kind === "float" &&
		element.name === "double"
	)
		return (source, length, elements) =>
			`mal_ffi_try_f64_elements(${source}, ${length}, ${elements})`;
	if (
		of.kind === "integer" &&
		element.kind === "integer" &&
		[8, 16, 32].includes(of.bits)
	)
		// The width guard folds at compile time and keeps any other layout sequential.
		return (source, length, elements) =>
			`sizeof(*${elements}) == ${String(of.bits / 8)} && mal_ffi_try_integer_elements(${source}, ${length}, ${String(of.bits)}, ${String(of.signed)}, ${elements})`;
	return undefined;
}

/**
 * Inputs whose conversion neither runs JavaScript nor allocates, and that nothing
 * reads after the C call, so a direct entry need not root them, unless the binding
 * can call back: then handles and buffers are pinned, and cleanup releases the pin
 * after the result's allocations.
 */
const UNROOTED_INPUTS: ReadonlySet<JsValue["kind"]> = new Set([
	"boolean",
	"integer",
	"float",
	"bigint",
	"string",
	"handle",
	"native",
	"bytes",
]);

/**
 * The parameters that lend a typed array in place of copying an Array, when the
 * binding also has a view-only body: one that never runs element getters, so a call
 * whose arguments are all typed arrays needs no copy path, frame storage or rooting.
 * Callback trampolines belong to the generic body alone.
 */
function viewParameters(binding: BoundFunction): ReadonlyArray<number> {
	if (
		binding.global !== undefined ||
		binding.params.some(({ value }) => value.kind === "callback")
	)
		return [];
	return binding.params.flatMap((param, index) =>
		param.view !== undefined && param.value.kind === "sequence" ? [index] : [],
	);
}

/** C that holds when every view parameter of `binding` receives a typed array. */
function viewsSelected(
	binding: BoundFunction,
	argument: (index: number) => string,
): string {
	return viewParameters(binding)
		.map((index) => `mal_ffi_is_typed_array(${argument(index)})`)
		.join(" && ");
}

/**
 * How property loads read a value field without its getter: a C bool, an integer of
 * at most 32 bits or a floating number, converted as `write` converts it.
 */
function fieldScalar(
	field: MappedField,
): { readonly kind: string; readonly size: number } | undefined {
	if (field.bitWidth !== undefined) return undefined;
	const value = field.value;
	switch (value.kind) {
		case "boolean":
			return { kind: "BOOL", size: 1 };
		case "integer":
			return [8, 16, 32].includes(value.bits)
				? { kind: `${value.signed ? "" : "U"}INT${value.bits}`, size: value.bits / 8 }
				: undefined;
		case "float":
			return value.bits === 32
				? { kind: "FLOAT", size: 4 }
				: value.bits === 64
					? { kind: "DOUBLE", size: 8 }
					: undefined;
		default:
			return undefined;
	}
}

/** The struct a binding returns, when compiled callers can take its fields instead. */
function intoRecord(binding: BoundFunction): string | undefined {
	return binding.returns.kind === "record" && binding.outputs.length === 0
		? binding.returns.name
		: undefined;
}

/** The keys of the object a binding returns: a struct's fields, or its result and outputs. */
function intoFields(
	binding: BoundFunction,
	records: ReadonlyMap<string, MappedRecord>,
): ReadonlyArray<string> | undefined {
	if (binding.outputs.length > 0)
		return [
			...(binding.returns.kind === "undefined" ? [] : ["result"]),
			...binding.outputs.map((output) => output.name),
		];
	const record = intoRecord(binding);
	return record === undefined
		? undefined
		: records.get(record)!.fields.map((field) => field.name);
}

/** Whether compiled callers can take the object a binding returns into a stack object. */
function hasInto(binding: BoundFunction): boolean {
	return binding.outputs.length > 0 || intoRecord(binding) !== undefined;
}

function directEntry(
	library: string,
	binding: BoundFunction,
	pinsResources: boolean,
): Array<string> {
	return [
		...directEntryVariant(library, binding, pinsResources, false),
		...(hasInto(binding)
			? directEntryVariant(library, binding, pinsResources, true)
			: []),
	];
}

/**
 * The direct entry, or with `into` the entry that writes a struct result's fields into
 * a compiled caller's stack object and its slots.
 */
function directEntryVariant(
	library: string,
	binding: BoundFunction,
	pinsResources: boolean,
	into: boolean,
): Array<string> {
	const arity = binding.params.length;
	const symbol = into
		? ffiIntoSymbol(directSymbol(library, binding.name))
		: directSymbol(library, binding.name);
	const parameters = [
		...Array.from({ length: arity }, (_, index) => `, MalValue mal_a${String(index)}`),
		...(into ? [", void *mal_into, MalValue *mal_slots"] : []),
	];
	const extra = !hasInto(binding)
		? ""
		: into
			? ", mal_into, mal_slots"
			: ", nullptr, nullptr";
	// Compiled callers are not counted as native frames, so collection already runs
	// inside callbacks reached this way.
	const invoke = (args: string) =>
		`mal_ffi_call_${binding.name}(vm, ${args}, ${String(arity)}, false${extra})`;
	// Pinned handles are read again by cleanup, after the result's allocations.
	const rooted =
		arity > 0 &&
		(binding.closes !== undefined ||
			binding.initializes !== undefined ||
			binding.params.some(({ value }) => !UNROOTED_INPUTS.has(value.kind)) ||
			(pinsResources &&
				binding.params.some(
					({ value }) => value.kind === "handle" || value.kind === "bytes",
				)));
	const args = arity === 0 ? "nullptr" : "mal_direct_args";
	const views = viewParameters(binding);
	// Typed arrays run no getters, so only the remaining parameters decide rooting.
	const viewsRooted =
		binding.closes !== undefined ||
		binding.initializes !== undefined ||
		binding.params.some(
			({ value }, index) => !views.includes(index) && !UNROOTED_INPUTS.has(value.kind),
		) ||
		(pinsResources && binding.params.some(({ value }) => value.kind === "handle"));
	const invokeViews = (args: string) =>
		`mal_ffi_call_${binding.name}_views(vm, ${args}, ${String(arity)}, false${extra})`;
	return [
		"",
		`MalValue ${symbol}(MalVm *vm${parameters.join("")}) {`,
		...(arity === 0
			? []
			: [
					`	MalValue mal_direct_args[${String(arity)}] = { ${Array.from({ length: arity }, (_, index) => `mal_a${String(index)}`).join(", ")} };`,
				]),
		...(views.length === 0
			? []
			: viewsRooted
				? [
						`	if (${viewsSelected(binding, (index) => `mal_a${String(index)}`)}) {`,
						"		MalFfiRoots mal_view_roots;",
						`		mal_ffi_root(&mal_view_roots, mal_direct_args, ${String(arity)});`,
						`		MalValue mal_view_result = ${invokeViews(args)};`,
						"		mal_ffi_unroot(&mal_view_roots);",
						"		return mal_view_result;",
						"	}",
					]
				: [
						`	if (${viewsSelected(binding, (index) => `mal_a${String(index)}`)}) return ${invokeViews(args)};`,
					]),
		...(rooted
			? [
					"	MalFfiRoots mal_direct_roots;",
					`	mal_ffi_root(&mal_direct_roots, mal_direct_args, ${String(arity)});`,
					`	MalValue mal_direct_result = ${invoke(args)};`,
					"	mal_ffi_unroot(&mal_direct_roots);",
					"	return mal_direct_result;",
				]
			: [`	return ${invoke(args)};`]),
		"}",
	];
}

function byteOrder(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function cString(text: string): string {
	return JSON.stringify(text);
}

/** A declaration of `name` with top-level qualifiers removed, so it can be assigned. */
function localDeclaration(type: CType, name: string): string {
	return formatCDeclaration(
		"const" in type && type.const === true ? { ...type, const: undefined } : type,
		name,
	);
}

function pointerDeclaration(type: CType, name: string): string {
	const element =
		"const" in type && type.const === true ? { ...type, const: undefined } : type;
	return formatCDeclaration({ kind: "pointer", to: element }, name);
}

/**
 * Emits C for one library. Every local and helper name starts with `mal_`, since
 * the library's headers are in scope and may define macros with common names.
 */
class BindingWriter {
	readonly #model: CModel;
	readonly #plan: BindingPlan;
	readonly #inputs = new Set<string>();
	readonly #outputs = new Set<string>();
	readonly #unionInputs = new Set<string>();
	readonly #unionOutputs = new Set<string>();
	readonly #taggedInputs = new Set<string>();
	readonly #taggedOutputs = new Set<string>();
	readonly #taggedCaseInitializers = new Map<string, string>();
	readonly #managedFamilies = new Set<string>();
	readonly #viewFamilies = new Set<string>();
	readonly #ownerFamilies = new Set<string>();
	readonly #libraryFamilies = new Set<string>();
	readonly #viewFields = new Map<string, Array<{ handle: string; name: string }>>();
	readonly #workerCloseFamilies = new Set<string>();
	readonly #callables = new Map<string, Extract<JsValue, { kind: "callable" }>>();
	#counter = 0;

	constructor(model: CModel, plan: BindingPlan) {
		this.#model = model;
		this.#plan = plan;
		for (const tagged of plan.tagged.values()) {
			if (!cRecordHasConstMembers(model, tagged.record)) continue;
			for (const entry of tagged.cases)
				if (entry.initializeTag)
					this.#taggedCaseInitializers.set(
						entry.record.name,
						`.${tagged.tag.name} = ${entry.expression}`,
					);
		}
		for (const handle of plan.handles.values()) {
			if (handle.managedFields.length > 0) this.#managedFamilies.add(handle.family);
			if (handle.views.length > 0) this.#viewFamilies.add(handle.family);
			for (const field of handle.fields) {
				if (field.value.kind !== "handle") continue;
				if (field.value.ownership.kind === "owner")
					this.#ownerFamilies.add(this.#handle(field.value.name).family);
				if (field.value.ownership.kind === "library")
					this.#libraryFamilies.add(this.#handle(field.value.name).family);
			}
		}
		for (const handle of plan.handles.values()) {
			if (!this.#viewFamilies.has(handle.family)) continue;
			const fields = this.#viewFields.get(handle.family) ?? [];
			for (const field of handle.fields)
				if (field.value.kind === "callable" || field.value.kind === "handle")
					fields.push({ handle: handle.name, name: field.name });
			if (fields.length > 0) this.#viewFields.set(handle.family, fields);
		}
		for (const binding of plan.functions) {
			const value =
				binding.closes === undefined ? undefined : binding.params[binding.closes]?.value;
			if (binding.async !== undefined && value?.kind === "handle")
				this.#workerCloseFamilies.add(this.#handle(value.name).family);
		}
	}

	#retainCallbackOwners(
		binding: BoundFunction,
		callback: string,
		argument: (index: number) => string,
		inputs: string,
		fail: string,
		operation: string,
		owner?: string,
		ownerParam?: number,
	): Array<string> {
		const checks = binding.params.flatMap(({ value }, index) =>
			value.kind === "handle"
				? [
						`if (!mal_ffi_callback_retain_owners(vm, ${callback}, ${argument(index)}, nullptr, &mal_site_${index})) ${fail}`,
					]
				: [],
		);
		if (inputs !== "nullptr" || owner !== undefined)
			checks.push(
				`if (!mal_ffi_callback_retain_owners(vm, ${callback}, ${owner ?? "mal_ffi_undefined()"}, ${inputs}, &mal_site_result)) ${fail}`,
			);
		return [
			...(ownerParam === undefined
				? []
				: [
						`if (!mal_ffi_callback_own(vm, ${callback}, ${argument(ownerParam)}, ${operation}, &mal_site_${ownerParam})) ${fail}`,
					]),
			...checks,
		];
	}

	#resultGuards(binding: BoundFunction, fail: string): Array<string> {
		const handles = new Set<string>();
		const visit = (value: JsResult): void => {
			if (value.kind === "handle" && value.pass === "pointer" && value.fresh !== true) {
				if (this.#workerCloseFamilies.has(this.#handle(value.name).family))
					handles.add(value.name);
			} else if (value.kind === "sequence" || value.kind === "array") visit(value.of);
			else if (value.kind === "union") visit(value.of);
			else if (value.kind === "tagged")
				for (const entry of value.cases) visit(entry.value);
			else if (value.kind === "record")
				for (const field of this.#record(value.name).fields) visit(field.value);
		};
		visit(binding.returns);
		for (const output of binding.outputs) visit(output.value);
		return [...handles].map(
			(name) =>
				`if (!mal_ffi_handle_results_ready(vm, &mal_ffi_type_${name}, &mal_site_result)) ${fail}`,
		);
	}

	#fresh(prefix: string): string {
		return `mal_${prefix}_${String(this.#counter++)}`;
	}

	#record(name: string): MappedRecord {
		const record = this.#plan.records.get(name);
		if (record === undefined) throw new Error(`binding plan has no record '${name}'`);
		return record;
	}

	#immutableRecord(type: CType): boolean {
		const resolved = resolveCType(this.#model, type);
		const record =
			resolved.kind === "record" ? this.#model.records.get(resolved.name) : undefined;
		return record !== undefined && cRecordHasConstMembers(this.#model, record);
	}

	#constStorage(type: CType): boolean {
		const resolved = resolveCType(this.#model, type);
		return resolved.kind === "array"
			? this.#constStorage(resolved.of)
			: ("const" in resolved && resolved.const === true) ||
					this.#immutableRecord(resolved);
	}

	#constArguments(binding: BoundFunction): ReadonlySet<number> {
		return new Set(
			binding.arguments.flatMap((entry, index) => {
				const value =
					entry.kind === "input" ? binding.params[entry.param]!.value : undefined;
				return (value?.kind === "record" ||
					value?.kind === "union" ||
					value?.kind === "tagged" ||
					(value?.kind === "handle" && value.pass === "copy")) &&
					this.#immutableRecord(binding.declaration.params[index]!.type)
					? [index]
					: [];
			}),
		);
	}

	#constOutputs(binding: BoundFunction): ReadonlySet<number> {
		return new Set(
			binding.outputs.flatMap((output, index) => {
				let type = resolveCType(this.#model, output.type);
				if (type.kind !== "array")
					return this.#immutableRecord(output.type) ? [index] : [];
				while (type.kind === "array") type = resolveCType(this.#model, type.of);
				return ("const" in type && type.const === true) || this.#immutableRecord(type)
					? [index]
					: [];
			}),
		);
	}

	#handle(name: string): HandleType {
		const handle = this.#plan.handles.get(name);
		if (handle === undefined) throw new Error(`binding plan has no handle '${name}'`);
		return handle;
	}

	managedFamily(name: string): boolean {
		return this.#managedFamilies.has(this.#handle(name).family);
	}

	#hasHandles(value: JsValue): boolean {
		if (value.kind === "tagged")
			return value.cases.some((entry) => this.#hasHandles(entry.value));
		if (value.kind === "union") return this.#hasHandles(value.of);
		if (value.kind === "handle") return true;
		if (value.kind === "record")
			return this.#record(value.name).fields.some((field) =>
				this.#hasHandles(field.value),
			);
		return (
			(value.kind === "array" || value.kind === "sequence") && this.#hasHandles(value.of)
		);
	}

	#compoundInputs(binding: BoundFunction): boolean {
		return binding.arguments.some((entry) => {
			if (entry.kind !== "input" && entry.kind !== "inout") return false;
			const value = binding.params[entry.param]!.value;
			return (
				(entry.kind === "inout" || value.kind !== "handle") && this.#hasHandles(value)
			);
		});
	}

	/** Mark the record helpers a value needs, recursively through fields and arrays. */
	need(value: JsValue, direction: "input" | "output"): void {
		if (value.kind === "callable") {
			if (this.#callables.has(value.name)) return;
			this.#callables.set(value.name, value);
			for (const param of value.signature.params) this.need(param.value, "input");
			for (const output of value.signature.outputs) this.need(output.value, "output");
			this.need(value.signature.returns, "output");
			return;
		}
		if (value.kind === "tagged") {
			const set = direction === "input" ? this.#taggedInputs : this.#taggedOutputs;
			if (set.has(value.name)) return;
			set.add(value.name);
			for (const entry of value.cases) this.need(entry.value, direction);
			return;
		}
		if (value.kind === "union") {
			const set = direction === "input" ? this.#unionInputs : this.#unionOutputs;
			if (set.has(value.name)) return;
			set.add(value.name);
			this.need(value.of, direction);
			return;
		}
		if (value.kind === "array" || value.kind === "sequence") {
			this.need(value.of, direction);
			return;
		}
		if (value.kind === "callback") {
			// A callback converts the other way: C arguments out, its result in.
			for (const param of value.params)
				if (param !== "data" && param !== "count") this.need(param, "output");
			this.need(value.returns, "input");
			return;
		}
		if (value.kind !== "record") return;
		const set = direction === "input" ? this.#inputs : this.#outputs;
		if (set.has(value.name)) return;
		set.add(value.name);
		for (const field of this.#record(value.name).fields)
			this.need(field.value, direction);
	}

	/**
	 * Convert `source` into `target`. `initializeRecord` declares the native copy,
	 * since const members cannot be assigned. `fail` leaves after a pending throw.
	 */
	read(
		value: JsValue,
		type: CType,
		source: string,
		target: string,
		site: string,
		fail: string,
		strings: Array<string>,
		/** Whether `source` is already rooted, as arguments and record fields are. */
		rooted: boolean,
		inputs = "nullptr",
		borrowString = false,
		initializeRecord = false,
	): Array<string> {
		const cast = (expression: string) =>
			`(${localDeclaration(type, "")}) (${expression})`;
		switch (value.kind) {
			case "native": {
				const temporary = this.#fresh("native");
				return [
					`void *${temporary};`,
					`if (!mal_ffi_to_handle(vm, ${source}, &mal_ffi_type_${value.name}, false, ${site}, &${temporary}, nullptr)) ${fail}`,
					`${target} = *(${value.name} *) ${temporary};`,
				];
			}
			case "handle": {
				const temporary = this.#fresh("handle");
				return [
					`void *${temporary};`,
					`if (!${inputs === "nullptr" ? `mal_ffi_to_handle(vm, ${source}, &mal_ffi_type_${value.name}, ${value.nullable}, ${site}, &${temporary}, nullptr)` : `mal_ffi_input_handle(vm, ${inputs}, ${source}, &mal_ffi_type_${value.name}, ${value.nullable}, ${site}, &${temporary})`}) ${fail}`,
					value.pass === "copy"
						? `${initializeRecord ? localDeclaration(type, target) : target} = *(${this.#handle(value.name).spelling} *) ${temporary};`
						: `${target} = ${cast(temporary)};`,
				];
			}
			case "integer": {
				const temporary = this.#fresh("integer");
				return [
					`int64_t ${temporary};`,
					`if (!mal_ffi_to_integer(vm, ${source}, ${value.bits}, ${value.signed}, ${site}, &${temporary})) ${fail}`,
					`${target} = ${cast(temporary)};`,
				];
			}
			case "bigint": {
				const temporary = this.#fresh("integer");
				const width = value.signed ? "int64" : "uint64";
				return [
					`${width}_t ${temporary};`,
					`if (!mal_ffi_to_${width}(vm, ${source}, ${value.bits}, ${site}, &${temporary})) ${fail}`,
					`${target} = ${cast(temporary)};`,
				];
			}
			case "float": {
				const temporary = this.#fresh("number");
				return [
					`double ${temporary};`,
					`if (!mal_ffi_to_number(vm, ${source}, ${site}, &${temporary})) ${fail}`,
					`${target} = ${cast(temporary)};`,
				];
			}
			case "boolean": {
				const temporary = this.#fresh("boolean");
				return [
					`bool ${temporary};`,
					`if (!mal_ffi_to_boolean(vm, ${source}, ${site}, &${temporary})) ${fail}`,
					`${target} = ${temporary};`,
				];
			}
			case "string": {
				const temporary = this.#fresh("string");
				strings.push(temporary);
				return [
					`if (!mal_ffi_to_string(vm, ${source}, ${value.nullable}, ${value.counted === true ? "MAL_FFI_STRING_COUNTED" : "0"}${borrowString ? " | MAL_FFI_STRING_BORROW" : ""}, ${site}, &${temporary})) ${fail}`,
					`${target} = (${localDeclaration(type, "")}) ${temporary}.data;`,
				];
			}
			case "tagged":
			case "union":
			case "record": {
				const retained = this.#hasHandles(value) ? `, ${inputs}` : "";
				const mapped =
					value.kind === "record"
						? this.#record(value.name)
						: value.kind === "union"
							? this.#plan.unions.get(value.name)!
							: this.#plan.tagged.get(value.name)!;
				if (cRecordHasConstMembers(this.#model, mapped.record)) {
					if (!initializeRecord)
						throw new Error("const-record input must initialize a native value");
					const converted = this.#fresh("converted");
					const spelling =
						type.kind === "record" ? mapped.spelling : localDeclaration(type, "");
					return [
						`bool ${converted};`,
						`${spelling} ${target} = mal_ffi_construct_${value.name}(vm, ${source}, ${site}, &${converted}${retained});`,
						`if (!${converted}) ${fail}`,
					];
				}
				const helper =
					value.kind === "union"
						? `mal_ffi_union_in_${value.name}`
						: value.kind === "tagged"
							? `mal_ffi_tagged_in_${value.name}`
							: `mal_ffi_in_${value.name}`;
				if (rooted) {
					return [
						`if (!${helper}(vm, ${source}, ${site}, &${target}${retained})) ${fail}`,
					];
				}
				// A getter may return a fresh object that only this frame references.
				const held = this.#fresh("held");
				const roots = this.#fresh("roots");
				const converted = this.#fresh("converted");
				return [
					`MalValue ${held} = ${source};`,
					`MalFfiRoots ${roots};`,
					`mal_ffi_root(&${roots}, &${held}, 1);`,
					`bool ${converted} = ${helper}(vm, ${held}, ${site}, &${target}${retained});`,
					`mal_ffi_unroot(&${roots});`,
					`if (!${converted}) ${fail}`,
				];
			}
			case "array": {
				if (value.format !== undefined)
					return [
						`if (!mal_ffi_to_fixed_${value.format}(vm, ${source}, (void *) (${target}), ${value.length}, ${site})) ${fail}`,
					];
				const resolved = resolveCType(this.#model, type);
				if (resolved.kind !== "array")
					throw new Error("array mapping without an array type");
				const index = this.#fresh("index");
				const element = this.#fresh("element");
				const held = rooted ? source : this.#fresh("held");
				const roots = this.#fresh("roots");
				const failed = rooted ? fail : `{ mal_ffi_unroot(&${roots}); ${fail} }`;
				let converted: Array<string>;
				if (initializeRecord && value.of.kind !== "array") {
					const native = this.#fresh("native_element");
					const construct =
						(value.of.kind === "record" ||
							value.of.kind === "union" ||
							value.of.kind === "tagged" ||
							(value.of.kind === "handle" && value.of.pass === "copy")) &&
						this.#immutableRecord(resolved.of);
					const spelling =
						value.of.kind === "record"
							? this.#record(value.of.name).spelling
							: localDeclaration(resolved.of, "");
					converted = [
						...(construct ? [] : [`typeof_unqual(${spelling}) ${native};`]),
						...this.read(
							value.of,
							resolved.of,
							element,
							native,
							site,
							failed,
							strings,
							false,
							inputs,
							false,
							construct,
						),
						`__builtin_memcpy((void *) &(${target})[${index}], &${native}, sizeof(${native}));`,
					];
				} else
					converted = this.read(
						value.of,
						resolved.of,
						element,
						`${target}[${index}]`,
						site,
						failed,
						strings,
						false,
						inputs,
						false,
						initializeRecord,
					);
				return [
					...(rooted
						? []
						: [
								`MalValue ${held} = ${source};`,
								`MalFfiRoots ${roots};`,
								`mal_ffi_root(&${roots}, &${held}, 1);`,
							]),
					`for (int32_t ${index} = 0; ${index} < ${value.length}; ${index}++) {`,
					`\tMalValue ${element};`,
					`\tif (!mal_ffi_element(vm, ${held}, ${index}, ${value.length}, ${site}, &${element})) ${failed}`,
					...converted.map((line) => `\t${line}`),
					"}",
					...(rooted ? [] : [`mal_ffi_unroot(&${roots});`]),
				];
			}
			case "undefined":
				throw new Error("void has no input conversion");
			case "bytes":
			case "sequence":
				throw new Error("buffers and arrays convert with the count of their argument");
			case "callback":
				throw new Error("callbacks convert with their user data");
			case "callable":
				throw new Error("native callable values are results");
		}
	}

	/**
	 * An expression that converts the C value `expression` into a JavaScript value.
	 * A struct handle copies its struct, so `expression` must then be an lvalue.
	 */
	/** `lent`: a callback argument, whose handles close when the callback returns. */
	write(
		value: JsResult,
		expression: string,
		lent: boolean | string = false,
		owner = "mal_owner",
		results?: string,
	): string {
		switch (value.kind) {
			case "native":
				return `mal_ffi_native_out_${value.name}(vm, ${expression})`;
			case "callable":
				return `(${expression}) == nullptr ? mal_ffi_null() : mal_ffi_new_callable(vm, ${cString(value.site)}, ${value.signature.params.length}, mal_ffi_function_${value.name}, &(${expression}), sizeof(${expression}), ${value.owner === undefined ? "mal_ffi_undefined()" : owner})`;
			case "handle": {
				const created = (address: string) => {
					const loan = `mal_ffi_new_callback_handle(vm, &mal_ffi_library, &mal_ffi_type_${value.name}, ${address})`;
					const ordinary =
						value.ownership.kind === "library"
							? `mal_ffi_new_library_handle(vm, &mal_ffi_library, &mal_ffi_type_${value.name}, ${address})`
							: value.ownership.kind === "owner"
								? `mal_ffi_new_owner_handle(vm, &mal_ffi_library, &mal_ffi_type_${value.name}, ${address}, ${owner})`
								: `mal_ffi_new_handle(vm, &mal_ffi_library, &mal_ffi_type_${value.name}, ${address}, ${value.ownership.kind === "owned"}, ${value.fresh === true})`;
					return typeof lent === "boolean"
						? lent
							? loan
							: ordinary
						: `(${lent}) ? ${loan} : ${ordinary}`;
				};
				if (
					value.pass === "pointer" &&
					this.#handle(value.name).representation === "struct"
				) {
					if (
						lent !== false ||
						(value.ownership.kind !== "owned" && value.ownership.kind !== "borrowed")
					)
						throw new Error("a struct pointer handle is an owned or borrowed result");
					return `(${expression}) == nullptr ? mal_ffi_null() : mal_ffi_new_struct_pointer_handle(vm, &mal_ffi_library, &mal_ffi_type_${value.name}, (void *) (${expression}), ${value.ownership.kind === "owned"})`;
				}
				return value.pass === "copy"
					? created(`&(${expression})`)
					: `(${expression}) == nullptr ? mal_ffi_null() : ${created(`(void *) (${expression})`)}`;
			}
			case "undefined":
				return "mal_ffi_undefined()";
			case "bytes":
			case "sequence":
				throw new Error("buffer and array results convert with their count");
			case "boolean":
				return `mal_ffi_from_boolean(${expression})`;
			case "integer":
				return value.signed || value.bits < 32
					? `mal_ffi_from_int32((int32_t) (${expression}))`
					: `mal_ffi_from_number((double) (${expression}))`;
			case "float":
				return `mal_ffi_from_number((double) (${expression}))`;
			case "bigint":
				return value.signed
					? `mal_ffi_from_int64(vm, (int64_t) (${expression}))`
					: `mal_ffi_from_uint64(vm, (uint64_t) (${expression}))`;
			case "string":
				if (value.counted) throw new Error("a counted string needs its byte length");
				return `mal_ffi_from_string(vm, ${expression})`;
			case "record":
				return `mal_ffi_out_${value.name}(vm, ${expression}, ${lent}${hasOwnedRecordFields(value, this.#plan) ? `, ${results ?? "nullptr"}` : ""})`;
			case "union":
				return `mal_ffi_union_out_${value.name}(vm, ${expression}, ${lent}${hasOwnedRecordFields(value, this.#plan) ? `, ${results ?? "nullptr"}` : ""})`;
			case "tagged":
				return `mal_ffi_tagged_out_${value.name}(vm, ${expression}, ${lent}${hasOwnedRecordFields(value, this.#plan) ? `, ${results ?? "nullptr"}` : ""})`;
			case "array":
				if (value.format === "string")
					return `mal_ffi_from_fixed_string(vm, ${expression}, ${value.length})`;
				if (value.format === "bytes")
					return `mal_ffi_from_bytes(vm, ${expression}, ${value.length})`;
				throw new Error("arrays are written field by field");
		}
	}

	/**
	 * Statements that copy a C buffer or array of `count` elements into `target`, a
	 * rooted slot: a new Uint8Array or array, or null for a null pointer.
	 */
	#produceCounted(
		value: JsResult,
		expression: string,
		count: string,
		target: string,
		reader = "callback",
	): Array<string> {
		const site = this.#fresh("site");
		const fill = [
			`static const MalFfiSite ${site} = { ${cString(reader)}, "length", nullptr };`,
			`if ((${expression}) == nullptr) ${target} = mal_ffi_null();`,
			`else if (!mal_ffi_check_count(vm, (size_t) (${count}), 32, true, &${site})) goto mal_done;`,
		];
		if (value.kind === "bytes") {
			return [
				...fill,
				`else ${target} = mal_ffi_from_bytes(vm, ${expression}, (size_t) (${count}));`,
				"if (mal_ffi_threw(vm)) goto mal_done;",
			];
		}
		if (value.kind === "string" && value.counted) {
			return [
				...fill,
				`else ${target} = mal_ffi_from_string_length(vm, (const char *) (${expression}), (size_t) (${count}));`,
				"if (mal_ffi_threw(vm)) goto mal_done;",
			];
		}
		if (value.kind !== "sequence") throw new Error("only buffers and arrays have counts");
		const numeric = numericArrayKind(value.of);
		if (numeric !== undefined)
			return [
				...fill,
				"else {",
				...numericArray(numeric, expression, count, target).map((line) => `\t${line}`),
				"}",
				"if (mal_ffi_threw(vm)) goto mal_done;",
			];
		const index = this.#fresh("index");
		return [
			...fill,
			"else {",
			`\t${target} = mal_ffi_new_dense_array(vm, (int32_t) (${count}));`,
			...(value.of.kind === "array"
				? [
						"\tif (mal_ffi_threw(vm)) goto mal_done;",
						...this.#produceArrayElements(
							value.of,
							`(${expression})[${index}]`,
							target,
							index,
							`(int32_t) (${count})`,
							true,
						).map((line) => `\t${line}`),
					]
				: [
						`\tfor (int32_t ${index} = 0; !mal_ffi_threw(vm) && ${index} < (int32_t) (${count}); ${index}++) {`,
						`\t\tmal_ffi_push_element(vm, ${target}, ${index}, ${this.write(value.of, `(${expression})[${index}]`, true)});`,
						"\t}",
					]),
			"}",
			"if (mal_ffi_threw(vm)) goto mal_done;",
		];
	}

	#produceArrayElements(
		value: JsResult,
		expression: string,
		array: string,
		index: string,
		limit: string,
		lent: boolean | string,
		results?: string,
	): Array<string> {
		const loop = `for (int32_t ${index} = 0; ${index} < ${limit}; ${index}++) {`;
		if (!this.#allocates(value))
			return [
				loop,
				`\tif (!mal_ffi_push_element(vm, ${array}, ${index}, ${this.write(value, expression, lent)})) goto mal_done;`,
				"}",
			];
		const element = this.#fresh("element");
		const roots = this.#fresh("roots");
		const unroot = `mal_ffi_unroot(&${roots});`;
		// Recursive conversions retire inner slots before unwinding this one.
		const failed = `{ ${unroot} goto mal_done; }`;
		return [
			`MalValue ${element} = mal_ffi_undefined();`,
			`MalFfiRoots ${roots};`,
			`mal_ffi_root(&${roots}, &${element}, 1);`,
			loop,
			...this.#produce(value, expression, element, lent, results).map(
				(line) => `\t${line.replaceAll("goto mal_done;", failed)}`,
			),
			`\tif (!mal_ffi_push_element(vm, ${array}, ${index}, ${element})) ${failed}`,
			`\t${element} = mal_ffi_undefined();`,
			"}",
			unroot,
		];
	}

	/**
	 * Statements that convert the C value `expression` into `target`, a rooted
	 * slot. Arrays fill a new array element by element.
	 */
	#produce(
		value: JsResult,
		expression: string,
		target: string,
		lent: boolean | string = false,
		results?: string,
	): Array<string> {
		if (value.kind !== "array" || value.format !== undefined) {
			if (
				value.kind === "handle" &&
				value.ownership.kind === "owned" &&
				results !== undefined
			) {
				const ordinary = `mal_ffi_result_handle(vm, ${results}, &mal_ffi_library, &mal_ffi_type_${value.name}, (void *) (${expression}), true, ${value.fresh === true})`;
				const loan = this.write(value, expression, true);
				return [
					`${target} = ${lent === false ? ordinary : lent === true ? loan : `(${lent}) ? ${loan} : ${ordinary}`};`,
					"if (mal_ffi_threw(vm)) goto mal_done;",
				];
			}
			return [
				`${target} = ${this.write(value, expression, lent, undefined, results)};`,
				...(this.#allocates(value) ? ["if (mal_ffi_threw(vm)) goto mal_done;"] : []),
			];
		}
		const numeric = numericArrayKind(value.of);
		if (numeric !== undefined)
			return [
				...numericArray(numeric, expression, String(value.length), target),
				"if (mal_ffi_threw(vm)) goto mal_done;",
			];
		const index = this.#fresh("index");
		return [
			`${target} = mal_ffi_new_dense_array(vm, ${value.length});`,
			"if (mal_ffi_threw(vm)) goto mal_done;",
			...this.#produceArrayElements(
				value.of,
				`${expression}[${index}]`,
				target,
				index,
				String(value.length),
				lent,
				results,
			),
		];
	}

	/** Whether converting a C value allocates, so earlier results need rooting. */
	#allocates(value: JsValue): boolean {
		if (value.kind === "union") return this.#allocates(value.of);
		switch (value.kind) {
			case "integer":
			case "float":
			case "boolean":
			case "undefined":
				return false;
			default:
				return true;
		}
	}

	/**
	 * The helpers that convert an input record: `mal_ffi_fields_<name>` converts field
	 * values already read, and `mal_ffi_in_<name>` reads them from an object first.
	 */
	/** Whether every field is an immediate value or a struct of such fields, at any depth. */
	#flat(record: MappedRecord): boolean {
		return record.fields.every(
			(field) =>
				IMMEDIATE_KINDS.has(field.value.kind) ||
				(field.value.kind === "record" && this.#flat(this.#record(field.value.name))),
		);
	}

	/** Whether `mal_ffi_record_leaves` can read the record in one call. */
	#readsLeaves(record: MappedRecord): boolean {
		return (
			record.fields.some((field) => field.value.kind === "record") && this.#flat(record)
		);
	}

	/** Input records read through `mal_ffi_record_leaves`, and the structs nested in them. */
	#leafRecords(): Set<string> {
		const names = new Set<string>();
		const add = (name: string): void => {
			if (names.has(name)) return;
			if (cRecordHasConstMembers(this.#model, this.#record(name).record)) return;
			names.add(name);
			for (const field of this.#record(name).fields)
				if (field.value.kind === "record") add(field.value.name);
		};
		for (const name of this.#inputs) if (this.#readsLeaves(this.#record(name))) add(name);
		return names;
	}

	/**
	 * Convert a struct's immediate fields from `*mal_leaves`, depth first, advancing it.
	 * The record had its shape at every level, so field values are exactly what reading
	 * each level would produce, and conversion errors match.
	 */
	#recordLeaves(name: string): Array<string> {
		const record = this.#record(name);
		return [
			"",
			`static bool mal_ffi_leaves_${name}(MalVm *vm, const MalValue **mal_leaves, const MalFfiSite *mal_site, typeof_unqual(${record.spelling}) *mal_out) {`,
			"	MalFfiSite mal_field_site = *mal_site;",
			...record.fields.flatMap((field) => [
				`	mal_field_site.field = ${cString(field.name)};`,
				...(field.value.kind === "record"
					? [
							`	if (!mal_ffi_leaves_${field.value.name}(vm, mal_leaves, &mal_field_site, &mal_out->${field.name})) return false;`,
						]
					: [
							...this.read(
								field.value,
								field.type,
								"(*mal_leaves)[0]",
								`mal_out->${field.name}`,
								"&mal_field_site",
								"return false;",
								[],
								true,
							).map((line) => `	${line}`),
							"	(*mal_leaves)++;",
						]),
			]),
			"	return true;",
			"}",
		];
	}

	#recordInput(name: string): Array<string> {
		const record = this.#record(name);
		if (cRecordHasConstMembers(this.#model, record.record))
			return this.#recordConstructor(name);
		const retained = this.#hasHandles({ kind: "record", name });
		const parameter = retained ? ", MalFfiInputs *mal_inputs" : "";
		const count = String(record.fields.length);
		const lines = [
			"",
			`static bool mal_ffi_fields_${name}(MalVm *vm, const MalValue *mal_fields, const MalFfiSite *mal_site, typeof_unqual(${record.spelling}) *mal_out${parameter}) {`,
			"\tMalFfiSite mal_field_site = *mal_site;",
		];
		record.fields.forEach((field, index) => {
			lines.push(
				`\tmal_field_site.field = ${cString(field.name)};`,
				...this.read(
					field.value,
					field.type,
					`mal_fields[${String(index)}]`,
					`mal_out->${field.name}`,
					"&mal_field_site",
					"return false;",
					[],
					true,
					retained ? "mal_inputs" : "nullptr",
				).map((line) => `\t${line}`),
			);
		});
		// Immediate field values hold no heap reference a later getter's collection could free.
		const rootFields = !immediateRecord(record);
		lines.push(
			"\treturn true;",
			"}",
			"",
			`static bool mal_ffi_in_${name}(MalVm *vm, MalValue mal_value, const MalFfiSite *mal_site, typeof_unqual(${record.spelling}) *mal_out${parameter}) {`,
			...(this.#readsLeaves(record)
				? [
						`\tMalValue mal_leaves[${String(this.#leafCount(record))}];`,
						`\tif (mal_ffi_record_leaves(vm, mal_value, &mal_ffi_record_${name}, mal_leaves)) {`,
						"\t\tconst MalValue *mal_leaf = mal_leaves;",
						`\t\treturn mal_ffi_leaves_${name}(vm, &mal_leaf, mal_site, mal_out);`,
						"\t}",
					]
				: []),
			`\tMalValue mal_fields[${count}] = {};`,
			...(rootFields
				? [
						"\tMalFfiRoots mal_roots;",
						`\tmal_ffi_root(&mal_roots, mal_fields, ${count});`,
					]
				: []),
			`\tbool mal_ok = mal_ffi_record_fields(vm, mal_value, &mal_ffi_record_${name}, mal_site, mal_fields) && mal_ffi_fields_${name}(vm, mal_fields, mal_site, mal_out${retained ? ", mal_inputs" : ""});`,
			...(rootFields ? ["\tmal_ffi_unroot(&mal_roots);"] : []),
			"\treturn mal_ok;",
			"}",
		);
		return lines;
	}

	#initializerRoots(value: JsValue): number {
		return value.kind === "array"
			? value.length * (1 + this.#initializerRoots(value.of))
			: 0;
	}

	#initializer(
		value: JsValue,
		type: CType,
		source: string,
		context: {
			lines: Array<string>;
			roots: string;
			nextRoot: number;
			site: string;
			fail: string;
			inputs: string;
		},
	): string {
		if (value.kind === "array") {
			const resolved = resolveCType(this.#model, type);
			if (resolved.kind !== "array")
				throw new Error("array initializer without array type");
			const elements: Array<string> = [];
			for (let index = 0; index < value.length; index++) {
				const element = `${context.roots}[${context.nextRoot++}]`;
				context.lines.push(
					`\tif (!mal_ffi_element(vm, ${source}, ${index}, ${value.length}, ${context.site}, &${element})) ${context.fail}`,
				);
				elements.push(this.#initializer(value.of, resolved.of, element, context));
			}
			return `{ ${elements.join(", ")} }`;
		}
		const local = this.#fresh("field");
		const aggregate =
			value.kind === "record"
				? this.#record(value.name)
				: value.kind === "union"
					? this.#plan.unions.get(value.name)
					: value.kind === "tagged"
						? this.#plan.tagged.get(value.name)
						: undefined;
		const spelling = aggregate?.spelling ?? localDeclaration(type, "");
		const initialize =
			aggregate !== undefined && cRecordHasConstMembers(this.#model, aggregate.record);
		if (!initialize) context.lines.push(`\ttypeof_unqual(${spelling}) ${local};`);
		context.lines.push(
			...this.read(
				value,
				type,
				source,
				local,
				context.site,
				context.fail,
				[],
				false,
				context.inputs,
				false,
				initialize,
			).map((line) => `\t${line}`),
		);
		return local;
	}

	#recordConstructor(name: string): Array<string> {
		const record = this.#record(name);
		const retained = this.#hasHandles({ kind: "record", name });
		const count =
			record.fields.length +
			1 +
			record.fields.reduce(
				(total, field) => total + this.#initializerRoots(field.value),
				0,
			);
		const lines = [
			"",
			`static ${record.spelling} mal_ffi_construct_${name}(MalVm *vm, MalValue mal_value, const MalFfiSite *mal_site, bool *mal_ok${retained ? ", MalFfiInputs *mal_inputs" : ""}) {`,
			`\tMalValue mal_fields[${count}] = { mal_value };`,
			"\tMalFfiRoots mal_roots;",
			`\tmal_ffi_root(&mal_roots, mal_fields, ${count});`,
			`\tif (!mal_ffi_record_fields(vm, mal_fields[0], &mal_ffi_record_${name}, mal_site, mal_fields + 1)) goto mal_failed;`,
			"\tMalFfiSite mal_field_site = *mal_site;",
		];
		const context = {
			lines,
			roots: "mal_fields",
			nextRoot: record.fields.length + 1,
			site: "&mal_field_site",
			fail: "goto mal_failed;",
			inputs: retained ? "mal_inputs" : "nullptr",
		};
		// C does not evaluate initializer expressions in field order, so convert first.
		const fields = record.fields.map((field, index) => {
			lines.push(`\tmal_field_site.field = ${cString(field.name)};`);
			return `.${field.name} = ${this.#initializer(field.value, field.type, `mal_fields[${index + 1}]`, context)}`;
		});
		const tag = this.#taggedCaseInitializers.get(name);
		if (tag !== undefined) fields.unshift(tag);
		lines.push(
			"\tmal_ffi_unroot(&mal_roots);",
			"\t*mal_ok = true;",
			`\treturn (${record.spelling}) { ${fields.join(", ")} };`,
			"mal_failed:",
			"\tmal_ffi_unroot(&mal_roots);",
			"\t*mal_ok = false;",
			`\treturn (${record.spelling}) {};`,
			"}",
		);
		return lines;
	}

	#unionConstructor(name: string): Array<string> {
		const union = this.#plan.unions.get(name)!;
		const retained = this.#hasHandles(union.member.value);
		const count = 1 + this.#initializerRoots(union.member.value);
		const lines = [
			`static ${union.spelling} mal_ffi_construct_${name}(MalVm *vm, MalValue mal_value, const MalFfiSite *mal_site, bool *mal_ok${retained ? ", MalFfiInputs *mal_inputs" : ""}) {`,
			`\tMalValue mal_fields[${count}] = { mal_value };`,
			"\tMalFfiRoots mal_roots;",
			`\tmal_ffi_root(&mal_roots, mal_fields, ${count});`,
		];
		const initializer = this.#initializer(
			union.member.value,
			union.member.type,
			"mal_fields[0]",
			{
				lines,
				roots: "mal_fields",
				nextRoot: 1,
				site: "mal_site",
				fail: "goto mal_failed;",
				inputs: retained ? "mal_inputs" : "nullptr",
			},
		);
		lines.push(
			"\tmal_ffi_unroot(&mal_roots);",
			"\t*mal_ok = true;",
			`\treturn (${union.spelling}) { .${union.member.name} = ${initializer} };`,
			"mal_failed:",
			"\tmal_ffi_unroot(&mal_roots);",
			"\t*mal_ok = false;",
			`\treturn (${union.spelling}) {};`,
			"}",
		);
		return lines;
	}

	#leafCount(record: MappedRecord): number {
		return record.fields.reduce(
			(total, field) =>
				total +
				(field.value.kind === "record"
					? this.#leafCount(this.#record(field.value.name))
					: 1),
			0,
		);
	}

	recordHelpers(): Array<string> {
		const lines: Array<string> = [];
		const inputs = [...this.#inputs].sort(byteOrder);
		const outputs = [...this.#outputs].sort(byteOrder);
		const leaves = [...this.#leafRecords()].sort(byteOrder);
		for (const name of inputs) {
			const record = this.#record(name);
			const retained = this.#hasHandles({ kind: "record", name })
				? ", MalFfiInputs *mal_inputs"
				: "";
			if (cRecordHasConstMembers(this.#model, record.record))
				lines.push(
					`static ${record.spelling} mal_ffi_construct_${name}(MalVm *vm, MalValue mal_value, const MalFfiSite *mal_site, bool *mal_ok${retained});`,
				);
			else
				lines.push(
					`static bool mal_ffi_fields_${name}(MalVm *vm, const MalValue *mal_fields, const MalFfiSite *mal_site, typeof_unqual(${record.spelling}) *mal_out${retained});`,
					`static bool mal_ffi_in_${name}(MalVm *vm, MalValue mal_value, const MalFfiSite *mal_site, typeof_unqual(${record.spelling}) *mal_out${retained});`,
				);
		}
		for (const name of leaves) {
			lines.push(
				`static bool mal_ffi_leaves_${name}(MalVm *vm, const MalValue **mal_leaves, const MalFfiSite *mal_site, typeof_unqual(${this.#record(name).spelling}) *mal_out);`,
			);
		}
		for (const name of outputs) {
			lines.push(
				`static MalValue mal_ffi_out_${name}(MalVm *vm, ${this.#record(name).spelling} mal_value, bool mal_lent${hasOwnedRecordFields({ kind: "record", name }, this.#plan) ? ", MalFfiResults *mal_results" : ""});`,
			);
		}
		const typed = [...new Set([...inputs, ...outputs])].sort(byteOrder);
		for (const name of this.#unionInputs) {
			const union = this.#plan.unions.get(name)!;
			const retained = this.#hasHandles(union.member.value)
				? ", MalFfiInputs *mal_inputs"
				: "";
			lines.push(
				cRecordHasConstMembers(this.#model, union.record)
					? `static ${union.spelling} mal_ffi_construct_${name}(MalVm *vm, MalValue mal_value, const MalFfiSite *mal_site, bool *mal_ok${retained});`
					: `static bool mal_ffi_union_in_${name}(MalVm *vm, MalValue mal_value, const MalFfiSite *mal_site, ${union.spelling} *mal_out${retained});`,
			);
		}
		for (const name of this.#unionOutputs) {
			const union = this.#plan.unions.get(name)!;
			lines.push(
				`static MalValue mal_ffi_union_out_${name}(MalVm *vm, ${union.spelling} mal_value, bool mal_lent${hasOwnedRecordFields(union.member.value, this.#plan) ? ", MalFfiResults *mal_results" : ""});`,
			);
		}
		lines.push(...this.#taggedHelpers(true));
		// Declared first, as nested-record tables point at types defined later.
		for (const name of typed)
			lines.push(`static MalFfiRecordType mal_ffi_record_${name};`);
		for (const name of typed) {
			const record = this.#record(name);
			const nested =
				leaves.includes(name) &&
				record.fields.some((field) => field.value.kind === "record");
			lines.push(
				`static const char *const mal_ffi_record_fields_${name}[] = { ${record.fields.map((field) => cString(field.name)).join(", ")} };`,
				...(nested
					? [
							`static MalFfiRecordType *const mal_ffi_record_nested_${name}[] = { ${record.fields.map((field) => (field.value.kind === "record" ? `&mal_ffi_record_${field.value.name}` : "nullptr")).join(", ")} };`,
						]
					: []),
				`static MalFfiRecordType mal_ffi_record_${name} = { mal_ffi_record_fields_${name}, ${String(record.fields.length)}, 0, ${nested ? `mal_ffi_record_nested_${name}` : "nullptr"} };`,
			);
		}
		for (const name of this.#unionInputs) {
			const union = this.#plan.unions.get(name)!;
			if (cRecordHasConstMembers(this.#model, union.record)) {
				lines.push(...this.#unionConstructor(name));
				continue;
			}
			const retained = this.#hasHandles(union.member.value);
			lines.push(
				`static bool mal_ffi_union_in_${name}(MalVm *vm, MalValue mal_value, const MalFfiSite *mal_site, ${union.spelling} *mal_out${retained ? ", MalFfiInputs *mal_inputs" : ""}) {`,
				...this.read(
					union.member.value,
					union.member.type,
					"mal_value",
					`mal_out->${union.member.name}`,
					"mal_site",
					"return false;",
					[],
					true,
					retained ? "mal_inputs" : "nullptr",
				),
				"return true;",
				"}",
			);
		}
		for (const name of this.#unionOutputs) {
			const union = this.#plan.unions.get(name)!;
			const rooted = this.#allocates(union.member.value);
			const transactional = hasOwnedRecordFields(union.member.value, this.#plan);
			lines.push(
				`static MalValue mal_ffi_union_out_${name}(MalVm *vm, ${union.spelling} mal_value, bool mal_lent${transactional ? ", MalFfiResults *mal_results" : ""}) {`,
				"MalValue mal_result = mal_ffi_undefined();",
				...(rooted
					? ["MalFfiRoots mal_roots;", "mal_ffi_root(&mal_roots, &mal_result, 1);"]
					: []),
				...this.#produce(
					union.member.value,
					`mal_value.${union.member.name}`,
					"mal_result",
					"mal_lent",
					transactional ? "mal_results" : undefined,
				),
				"mal_done:",
				...(rooted ? ["mal_ffi_unroot(&mal_roots);"] : []),
				"return mal_ffi_threw(vm) ? mal_ffi_undefined() : mal_result;",
				"}",
			);
		}
		lines.push(...this.#taggedHelpers(false));
		for (const name of leaves) lines.push(...this.#recordLeaves(name));
		for (const name of inputs) lines.push(...this.#recordInput(name));
		for (const name of outputs) {
			const record = this.#record(name);
			const transactional = hasOwnedRecordFields({ kind: "record", name }, this.#plan);
			const resultParameter = transactional ? ", MalFfiResults *mal_results" : "";
			const count = record.fields.length;
			const rooted = record.fields.some((field) => this.#allocates(field.value));
			lines.push(
				"",
				// `mal_values` stays rooted by the caller while nested structs allocate.
				`static bool mal_ffi_fill_${name}(MalVm *vm, ${record.spelling} mal_value, MalValue *mal_values, bool mal_lent${resultParameter}) {`,
			);
			record.fields.forEach((field, index) => {
				lines.push(
					...this.#produce(
						field.value,
						`mal_value.${field.name}`,
						`mal_values[${String(index)}]`,
						"mal_lent",
						transactional ? "mal_results" : undefined,
					).map((line) => `\t${line}`),
				);
			});
			lines.push(
				"\tgoto mal_done;",
				"mal_done:",
				"\treturn !mal_ffi_threw(vm);",
				"}",
				"",
				`static MalValue mal_ffi_out_${name}(MalVm *vm, ${record.spelling} mal_value, bool mal_lent${resultParameter}) {`,
				`\tMalValue mal_values[${String(count)}] = {};`,
				"\tMalValue mal_record = mal_ffi_undefined();",
				...(rooted
					? [
							"\tMalFfiRoots mal_roots;",
							`\tmal_ffi_root(&mal_roots, mal_values, ${String(count)});`,
						]
					: []),
				`\tif (mal_ffi_fill_${name}(vm, mal_value, mal_values, mal_lent${transactional ? ", mal_results" : ""})) mal_record = mal_ffi_new_record(vm, &mal_ffi_record_${name}, mal_values);`,
				...(rooted ? ["\tmal_ffi_unroot(&mal_roots);"] : []),
				"\treturn mal_ffi_threw(vm) ? mal_ffi_undefined() : mal_record;",
				"}",
			);
		}
		return lines;
	}

	#taggedConstructor(name: string, signature: string): Array<string> {
		const tagged = this.#plan.tagged.get(name)!;
		const lines = [
			`${signature} {`,
			"MalValue mal_values[2] = { mal_value };",
			"MalFfiRoots mal_roots;",
			"mal_ffi_root(&mal_roots, mal_values, 2);",
			`${localDeclaration(tagged.tag.type, "mal_tag")} = {};`,
			`if (!mal_ffi_record_fields(vm, mal_values[0], &mal_ffi_tag_type_${name}, mal_site, mal_values + 1)) goto mal_failed;`,
			...this.read(
				tagged.tag.value,
				tagged.tag.type,
				"mal_values[1]",
				"mal_tag",
				"mal_site",
				"goto mal_failed;",
				[],
				true,
			),
			"switch (mal_tag) {",
		];
		for (const entry of tagged.cases) {
			const retained = this.#hasHandles({ kind: "record", name: entry.record.name });
			lines.push(
				`case ${entry.expression}: {`,
				"bool mal_converted;",
				`${tagged.spelling} mal_native = mal_ffi_construct_${entry.record.name}(vm, mal_values[0], mal_site, &mal_converted${retained ? ", mal_inputs" : ""});`,
				"if (!mal_converted) goto mal_failed;",
				`if (mal_native.${tagged.tag.name} != mal_tag) { mal_ffi_expected(vm, mal_site, "a payload preserving its discriminator"); goto mal_failed; }`,
				"mal_ffi_unroot(&mal_roots);",
				"*mal_ok = true;",
				"return mal_native;",
				"}",
			);
		}
		lines.push(
			'default: mal_ffi_expected(vm, mal_site, "a known union discriminator"); break;',
			"}",
			"mal_failed:",
			"mal_ffi_unroot(&mal_roots);",
			"*mal_ok = false;",
			`return (${tagged.spelling}) {};`,
			"}",
		);
		return lines;
	}

	#taggedHelpers(declarations: boolean): Array<string> {
		const lines: Array<string> = [];
		for (const name of new Set([...this.#taggedInputs, ...this.#taggedOutputs])) {
			const tagged = this.#plan.tagged.get(name)!;
			const retained = tagged.cases.some((entry) =>
				this.#hasHandles({ kind: "record", name: entry.record.name }),
			);
			const immutable = cRecordHasConstMembers(this.#model, tagged.record);
			const input = immutable
				? `static ${tagged.spelling} mal_ffi_construct_${name}(MalVm *vm, MalValue mal_value, const MalFfiSite *mal_site, bool *mal_ok${retained ? ", MalFfiInputs *mal_inputs" : ""})`
				: `static bool mal_ffi_tagged_in_${name}(MalVm *vm, MalValue mal_value, const MalFfiSite *mal_site, ${tagged.spelling} *mal_out${retained ? ", MalFfiInputs *mal_inputs" : ""})`;
			const transactional = tagged.cases.some((entry) =>
				hasOwnedRecordFields({ kind: "record", name: entry.record.name }, this.#plan),
			);
			const output = `static MalValue mal_ffi_tagged_out_${name}(MalVm *vm, ${tagged.spelling} mal_value, bool mal_lent${transactional ? ", MalFfiResults *mal_results" : ""})`;
			if (declarations) {
				if (this.#taggedInputs.has(name)) lines.push(`${input};`);
				if (this.#taggedOutputs.has(name)) lines.push(`${output};`);
				continue;
			}
			if (this.#taggedInputs.has(name)) {
				lines.push(
					`static const char *const mal_ffi_tag_names_${name}[] = { ${cString(tagged.tag.name)} };`,
					`static MalFfiRecordType mal_ffi_tag_type_${name} = { mal_ffi_tag_names_${name}, 1, 0, nullptr };`,
				);
				if (immutable) lines.push(...this.#taggedConstructor(name, input));
				else {
					lines.push(
						`${input} {`,
						"bool mal_ok = false;",
						"MalValue mal_tags[1] = {};",
						"MalFfiRoots mal_roots;",
						"mal_ffi_root(&mal_roots, mal_tags, 1);",
						`${localDeclaration(tagged.tag.type, "mal_tag")} = {};`,
						`if (!mal_ffi_record_fields(vm, mal_value, &mal_ffi_tag_type_${name}, mal_site, mal_tags)) goto mal_done;`,
						...this.read(
							tagged.tag.value,
							tagged.tag.type,
							"mal_tags[0]",
							"mal_tag",
							"mal_site",
							"goto mal_done;",
							[],
							true,
						),
						`*mal_out = (${tagged.spelling}) {};`,
						"switch (mal_tag) {",
					);
					for (const entry of tagged.cases) {
						const caseRetained = this.#hasHandles({
							kind: "record",
							name: entry.record.name,
						});
						lines.push(
							`case ${entry.expression}:`,
							`mal_out->${tagged.tag.name} = mal_tag;`,
							`if (!mal_ffi_in_${entry.record.name}(vm, mal_value, mal_site, mal_out${caseRetained ? ", mal_inputs" : ""})) goto mal_done;`,
							`if (mal_out->${tagged.tag.name} != mal_tag) { mal_ffi_expected(vm, mal_site, "a payload preserving its discriminator"); goto mal_done; }`,
							"mal_ok = true;",
							"break;",
						);
					}
					lines.push(
						'default: mal_ffi_expected(vm, mal_site, "a known union discriminator"); break;',
						"}",
						"mal_done:",
						"mal_ffi_unroot(&mal_roots);",
						"return mal_ok;",
						"}",
					);
				}
			}
			if (this.#taggedOutputs.has(name)) {
				for (const [index, entry] of tagged.cases.entries()) {
					const fields = [tagged.tag, ...entry.record.fields];
					lines.push(
						`static const char *const mal_ffi_case_names_${name}_${index}[] = { ${fields.map((field) => cString(field.name)).join(", ")} };`,
						`static MalFfiRecordType mal_ffi_case_type_${name}_${index} = { mal_ffi_case_names_${name}_${index}, ${fields.length}, 0, nullptr };`,
					);
				}
				const count =
					Math.max(...tagged.cases.map((entry) => entry.record.fields.length)) + 1;
				lines.push(
					`${output} {`,
					`MalValue mal_fields[${count}] = {};`,
					"MalValue mal_result = mal_ffi_undefined();",
					"MalFfiRoots mal_roots;",
					`mal_ffi_root(&mal_roots, mal_fields, ${count});`,
					`switch (mal_value.${tagged.tag.name}) {`,
				);
				for (const [index, entry] of tagged.cases.entries()) {
					lines.push(`case ${entry.expression}:`);
					for (const [fieldIndex, field] of [
						tagged.tag,
						...entry.record.fields,
					].entries())
						lines.push(
							...this.#produce(
								field.value,
								`mal_value.${field.name}`,
								`mal_fields[${fieldIndex}]`,
								"mal_lent",
								transactional ? "mal_results" : undefined,
							),
						);
					lines.push(
						`mal_result = mal_ffi_new_record(vm, &mal_ffi_case_type_${name}_${index}, mal_fields);`,
						"goto mal_done;",
					);
				}
				lines.push(
					`default: { static const MalFfiSite mal_site = { "value", ${cString(tagged.tag.name)}, nullptr }; mal_ffi_expected(vm, &mal_site, "a known union discriminator"); break; }`,
					"}",
					"mal_done:",
					"mal_ffi_unroot(&mal_roots);",
					"return mal_ffi_threw(vm) ? mal_ffi_undefined() : mal_result;",
					"}",
				);
			}
		}
		return lines;
	}

	nativeTypes(): Array<string> {
		return [...this.#plan.natives.values()].flatMap(({ name }) => [
			`static const MalFfiHandleType mal_ffi_type_${name} = { .name = ${cString(name)}, .size = sizeof(${name}), .alignment = _Alignof(${name}) };`,
			`static MalValue mal_ffi_native_out_${name}(MalVm *vm, ${name} mal_value) { typeof_unqual(${name}) mal_copy = mal_value; return mal_ffi_new_handle(vm, &mal_ffi_library, &mal_ffi_type_${name}, &mal_copy, false, false); }`,
			`static MalValue mal_ffi_native_zero_${name}(MalVm *vm, MalValue mal_this, const MalValue *mal_args, int32_t mal_argc, MalValue mal_new_target, MalValue mal_callee) {`,
			"\t(void) mal_this; (void) mal_args; (void) mal_argc; (void) mal_new_target; (void) mal_callee;",
			`\t${name} mal_zero = {};`,
			`\treturn mal_ffi_native_out_${name}(vm, mal_zero);`,
			"}",
		]);
	}

	/** The descriptor of each handle type: its destroy wrapper and field accessors. */
	handleTypes(): Array<string> {
		const lines: Array<string> = [...this.#viewFields].map(
			([family, fields]) =>
				`static const MalFfiField mal_ffi_view_fields_${family}[${fields.length}];`,
		);
		for (const handle of this.#plan.handles.values()) {
			const name = handle.name;
			const shared = this.#viewFields.get(handle.family);
			const ownFields =
				shared === undefined
					? handle.fields
					: handle.fields.filter(
							(field) => field.value.kind !== "callable" && field.value.kind !== "handle",
						);
			let destroy = "nullptr";
			if (handle.destroy !== undefined) {
				destroy = `mal_ffi_destroy_${name}`;
				const argument =
					handle.destroy.takes === "value"
						? `*(${handle.spelling} *) mal_value`
						: `(${handle.spelling} *) mal_value`;
				lines.push(
					"",
					`static bool ${destroy}(void *mal_value) {`,
					...(this.#libraryFamilies.has(handle.family)
						? [
								`\tif (mal_ffi_is_library_resource(&mal_ffi_type_${name}, mal_value)) return false;`,
							]
						: []),
					...(handle.destroy.success === undefined
						? [`\t${handle.destroy.name}(${argument});`, "\treturn true;"]
						: [
								`\treturn ${handle.destroy.name}(${argument}) == (${handle.destroy.success});`,
							]),
					"}",
				);
			}
			for (const field of handle.fields) {
				lines.push(
					"",
					`static MalValue mal_ffi_get_${name}_${field.name}(MalVm *vm, MalValue mal_this, const MalValue *mal_args, int32_t mal_argc, MalValue mal_new_target, MalValue mal_callee) {`,
					"\t(void) mal_args;",
					"\t(void) mal_argc;",
					"\t(void) mal_new_target;",
					"\t(void) mal_callee;",
					`\tstatic const MalFfiSite mal_site = { ${cString(`${name}.${field.name}`)}, "this", nullptr };`,
					"\tvoid *mal_handle;",
					`\tif (!mal_ffi_to_handle(vm, mal_this, &mal_ffi_type_${name}, false, &mal_site, &mal_handle, nullptr)) return mal_ffi_undefined();`,
					"\tif (!mal_ffi_handle_idle(vm, mal_this, &mal_site)) return mal_ffi_undefined();",
					...(field.value.kind === "handle" && field.value.ownership.kind === "owner"
						? [
								"\tif (!mal_ffi_owner_ready(vm, mal_this, &mal_site)) return mal_ffi_undefined();",
							]
						: []),
					`\t${handle.spelling} *mal_value = mal_handle;`,
					...(field.count === undefined
						? [
								`\treturn ${this.write(field.value, `mal_value->${field.name}`, false, "mal_this")};`,
							]
						: [
								"\tMalValue mal_result = mal_ffi_undefined();",
								"\tMalFfiRoots mal_roots;",
								"\tmal_ffi_root(&mal_roots, &mal_result, 1);",
								...this.#produceCounted(
									field.value,
									`mal_value->${field.name}`,
									`mal_value->${field.count}`,
									"mal_result",
									`${name}.${field.name}`,
								).map((line) => `\t${line}`),
								"mal_done:",
								"\tmal_ffi_unroot(&mal_roots);",
								"\treturn mal_ffi_threw(vm) ? mal_ffi_undefined() : mal_result;",
							]),
					"}",
				);
			}
			for (const [index, field] of handle.managedFields.entries()) {
				const prefix = `mal_ffi_managed_${name}_${field.name}`;
				lines.push(
					"",
					`static bool ${prefix}_read(void *mal_storage, void **mal_data, size_t *mal_length) {`,
					`\t${handle.spelling} *mal_state = mal_storage;`,
					...(field.signed ? [`\tif (mal_state->${field.count} < 0) return false;`] : []),
					`\tif ((uintmax_t) mal_state->${field.count} > SIZE_MAX) return false;`,
					`\t*mal_data = (void *) mal_state->${field.name};`,
					`\t*mal_length = (size_t) mal_state->${field.count};`,
					"\treturn true;",
					"}",
					"",
					`static void ${prefix}_write(void *mal_storage, void *mal_data, size_t mal_length) {`,
					`\t${handle.spelling} *mal_state = mal_storage;`,
					`\tmal_state->${field.name} = (${localDeclaration(field.type, "")}) mal_data;`,
					`\tmal_state->${field.count} = (${localDeclaration(field.countType, "")}) mal_length;`,
					"}",
					"",
					`static MalValue mal_ffi_get_${name}_${field.name}(MalVm *vm, MalValue mal_this, const MalValue *mal_args, int32_t mal_argc, MalValue mal_new_target, MalValue mal_callee) {`,
					"\t(void) mal_args; (void) mal_argc; (void) mal_new_target; (void) mal_callee;",
					`\tstatic const MalFfiSite mal_site = { ${cString(`${name}.${field.name}`)}, "this", nullptr };`,
					`\treturn mal_ffi_state_value(vm, mal_this, &mal_ffi_type_${name}, ${index}, &mal_site);`,
					"}",
					"",
					`static MalValue mal_ffi_set_${name}_${field.name}(MalVm *vm, MalValue mal_this, const MalValue *mal_args, int32_t mal_argc, MalValue mal_new_target, MalValue mal_callee) {`,
					"\t(void) mal_new_target; (void) mal_callee;",
					`\tstatic const MalFfiSite mal_site = { ${cString(`${name}.${field.name}`)}, "value", nullptr };`,
					`\tmal_ffi_set_state_value(vm, mal_this, &mal_ffi_type_${name}, ${index}, mal_argc > 0 ? mal_args[0] : mal_ffi_undefined(), &mal_site);`,
					"\treturn mal_ffi_undefined();",
					"}",
				);
			}
			// Property loads read these fields at their offsets, by their size.
			for (const field of ownFields) {
				const scalar = fieldScalar(field);
				if (scalar !== undefined)
					lines.push(
						`static_assert(sizeof(((${handle.spelling} *) nullptr)->${field.name}) == ${scalar.size}, ${cString(`${name}.${field.name} keeps its scalar width`)});`,
					);
			}
			const fieldCount = ownFields.length + handle.managedFields.length;
			const fields = fieldCount === 0 ? "nullptr" : `mal_ffi_fields_${name}`;
			if (fieldCount > 0) {
				lines.push(
					"",
					`static const MalFfiField ${fields}[] = {`,
					...ownFields.map((field) => {
						const scalar = fieldScalar(field);
						return scalar === undefined
							? `\t{ ${cString(field.name)}, mal_ffi_get_${name}_${field.name}, nullptr },`
							: `\t{ ${cString(field.name)}, mal_ffi_get_${name}_${field.name}, nullptr, offsetof(${handle.spelling}, ${field.name}), MAL_FFI_FIELD_${scalar.kind} },`;
					}),
					...handle.managedFields.map(
						(field) =>
							`\t{ ${cString(field.name)}, mal_ffi_get_${name}_${field.name}, mal_ffi_set_${name}_${field.name} },`,
					),
					"};",
				);
			}
			lines.push(
				"",
				...(handle.managedFields.length === 0
					? []
					: [
							`static const MalFfiManagedField mal_ffi_managed_fields_${name}[] = {`,
							...handle.managedFields.map(
								(field) =>
									`\t{ ${cString(field.name)}, mal_ffi_managed_${name}_${field.name}_read, mal_ffi_managed_${name}_${field.name}_write, ${field.bits}, ${field.signed}, ${field.writable}, ${field.kind === "string"} },`,
							),
							"};",
						]),
				...(handle.views.length === 0
					? []
					: [
							`static const MalFfiHandleType *const mal_ffi_views_${name}[] = {`,
							...handle.views.map((view) => `\t&mal_ffi_type_${view},`),
							"};",
						]),
				`static const MalFfiHandleType mal_ffi_type_${name} = {`,
				`\t${cString(name)},`,
				`\t${handle.representation === "struct" ? `sizeof(${handle.spelling})` : "0"},`,
				`\t${handle.representation === "struct" ? `_Alignof(${handle.spelling})` : "0"},`,
				`\t${destroy},`,
				`\t${handle.destroy === undefined ? "nullptr" : cString(handle.destroy.name)},`,
				`\t${handle.destroy?.success !== undefined},`,
				`\t${handle.collect},`,
				`\t${this.#ownerFamilies.has(handle.family)},`,
				`\t${this.#libraryFamilies.has(handle.family)},`,
				`\t${fields},`,
				`\t${String(fieldCount)},`,
				`\t${this.#viewFamilies.has(handle.family) ? `&mal_ffi_type_${handle.family}` : "nullptr"},`,
				`\t${handle.views.length === 0 ? "nullptr" : `mal_ffi_views_${name}`},`,
				`\t${String(handle.views.length)},`,
				`\t${handle.managedFields.length === 0 ? "nullptr" : `mal_ffi_managed_fields_${name}`},`,
				`\t${handle.managedFields.length},`,
				`\t${shared === undefined ? "nullptr" : `mal_ffi_view_fields_${handle.family}`},`,
				`\t${shared?.length ?? 0},`,
				"};",
			);
			if (handle.allocator !== undefined)
				lines.push(
					"",
					`static MalValue mal_ffi_allocate_${handle.allocator}(MalVm *vm, MalValue mal_this, const MalValue *mal_args, int32_t mal_argc, MalValue mal_new_target, MalValue mal_callee) {`,
					"\t(void) mal_this;",
					"\t(void) mal_args;",
					"\t(void) mal_argc;",
					"\t(void) mal_new_target;",
					"\t(void) mal_callee;",
					...(handle.layout !== undefined
						? [
								`\tstatic const MalFfiSite mal_site = { ${cString(handle.allocator)}, "layout", nullptr };`,
								...(this.#plan.hasCallbacks ? ["\tmal_ffi_collectable_begin(vm);"] : []),
								`\tuint64_t mal_size = ${handle.layout.size}();`,
								...(this.#plan.hasCallbacks ? ["\tmal_ffi_collectable_end(vm);"] : []),
								"\tif (mal_ffi_threw(vm)) return mal_ffi_undefined();",
								...(this.#plan.hasCallbacks ? ["\tmal_ffi_collectable_begin(vm);"] : []),
								`\tuint64_t mal_alignment = ${handle.layout.alignment}();`,
								...(this.#plan.hasCallbacks ? ["\tmal_ffi_collectable_end(vm);"] : []),
								"\tif (mal_ffi_threw(vm)) return mal_ffi_undefined();",
								`\treturn mal_ffi_allocate_opaque_handle(vm, &mal_ffi_library, &mal_ffi_type_${name}, mal_size, mal_alignment, &mal_site);`,
							]
						: handle.trailing === undefined
							? [
									`\treturn mal_ffi_allocate_handle(vm, &mal_ffi_library, &mal_ffi_type_${name}, sizeof(${handle.spelling}), _Alignof(${handle.spelling}));`,
								]
							: [
									`\tstatic const MalFfiSite mal_site = { ${cString(handle.allocator)}, "length", nullptr };`,
									`\tstatic_assert(sizeof(((${handle.spelling} *) nullptr)->${handle.trailing}[0]) > 0, "FFI trailing elements need nonzero size");`,
									"\tuint64_t mal_count;",
									"\tif (!mal_ffi_to_uint64(vm, mal_argc > 0 ? mal_args[0] : mal_ffi_undefined(), 64, &mal_site, &mal_count)) return mal_ffi_undefined();",
									`\treturn mal_ffi_allocate_trailing_handle(vm, &mal_ffi_library, &mal_ffi_type_${name}, mal_count, offsetof(${handle.spelling}, ${handle.trailing}), sizeof(((${handle.spelling} *) nullptr)->${handle.trailing}[0]), sizeof(${handle.spelling}), _Alignof(${handle.spelling}), &mal_site);`,
								]),
					"}",
				);
		}
		for (const [family, fields] of this.#viewFields)
			lines.push(
				`static const MalFfiField mal_ffi_view_fields_${family}[] = {`,
				...fields.map(
					(field) =>
						`\t{ ${cString(field.name)}, mal_ffi_get_${field.handle}_${field.name}, nullptr },`,
				),
				"};",
			);
		return lines;
	}

	#callerArray(
		binding: BoundFunction,
		entry: Extract<Argument, { kind: "out" | "inout" }>,
		index: number,
		context: string,
		source: string | undefined,
		inputs: string,
		site: string,
		fail: string,
	): {
		declarations: Array<string>;
		lengthLines: Array<string>;
		lines: Array<string>;
		length: string;
		cleanup: string;
	} {
		const output = binding.outputs[entry.output]!;
		const value = output.value;
		if (value.kind !== "sequence") throw new Error("caller array without a sequence");
		const name = `mal_output_${entry.output}`;
		const buffer = `${context}${name}`;
		const bound = `mal_capacity_${entry.output}`;
		const length = `${context}${bound}`;
		const lines: Array<string> = [];
		if (source !== undefined)
			lines.push(
				`if (!mal_ffi_to_array_length(vm, ${source}, false, ${site}, &${length})) ${fail}`,
			);
		else {
			if (typeof output.capacity !== "number")
				throw new Error("out array without an integer capacity");
			const capacity = `${context}mal_argument_${output.capacity}`;
			lines.push(
				`if (!mal_ffi_check_array_count(vm, (uint64_t) ${capacity}, INT32_MAX, ${site})) ${fail}`,
				`${length} = (int32_t) ${capacity};`,
			);
		}
		const lengthLines = lines.splice(0);
		// An inout snapshot writes every numeric element before C runs, so it needs no zeroing.
		const numeric =
			source === undefined
				? undefined
				: bulkNumericElements(value.of, resolveCType(this.#model, value.element));
		lines.push(
			`static_assert(sizeof(*${buffer}) > 0 && sizeof(*${buffer}) % _Alignof(__typeof__(*${buffer})) == 0, "FFI array stride must preserve C alignment");`,
			`if (${length} > 0) {`,
			`\t${buffer} = mal_ffi_${numeric === undefined ? "calloc" : "allocate"}_storage((size_t) ${length}, sizeof(*${buffer}), _Alignof(__typeof__(*${buffer})));`,
			`\tif (${buffer} == nullptr) { mal_ffi_out_of_memory(vm); ${fail} }`,
			"}",
			`${context}mal_argument_${index} = ${buffer};`,
		);
		if (source !== undefined) {
			const position = this.#fresh("index");
			const element = this.#fresh("element");
			const native = this.#fresh("native_element");
			const construct = value.of.kind !== "array" && this.#immutableRecord(value.element);
			const sequential = [
				`for (int32_t ${position} = 0; ${position} < ${length}; ${position}++) {`,
				`\tMalValue ${element};`,
				`\tif (!mal_ffi_element(vm, ${source}, ${position}, ${length}, ${site}, &${element})) ${fail}`,
				...this.read(
					value.of,
					value.element,
					element,
					construct ? native : `${buffer}[${position}]`,
					site,
					fail,
					[],
					false,
					inputs,
					false,
					construct || value.of.kind === "array",
				).map((line) => `\t${line}`),
				...(construct
					? [
							`\t__builtin_memcpy((void *) &${buffer}[${position}], &${native}, sizeof(${native}));`,
						]
					: []),
				"}",
			];
			lines.push(
				...(numeric === undefined
					? sequential
					: [
							`if (!(${numeric(source, length, buffer)})) {`,
							...sequential.map((line) => `\t${line}`),
							"}",
						]),
			);
		}
		return {
			declarations: [
				`${localDeclaration(output.type, name)}${context === "" ? " = nullptr" : ""};`,
				`int32_t ${bound}${context === "" ? " = 0" : ""};`,
			],
			lengthLines,
			lines,
			length,
			cleanup: `free((void *) ${buffer});`,
		};
	}

	#output(
		binding: BoundFunction,
		index: number,
		expression: string,
		target: string,
		context: string,
		results?: string,
	): Array<string> {
		const output = binding.outputs[index]!;
		const count = countValue(binding, output.count, context);
		const owned = this.#owned(
			output.value,
			expression,
			target,
			count,
			"&mal_site_result",
			true,
			`&${context}mal_discards`,
			results,
		);
		if (output.capacity === undefined) return owned;
		if (count === undefined) throw new Error("caller array without a written count");
		return [
			`if (!mal_ffi_threw(vm) && mal_ffi_check_array_count(vm, (uint64_t) (${count}), ${context}mal_capacity_${index}, &mal_site_result)) {`,
			`\tif (${expression} == nullptr) ${target} = mal_ffi_new_array(vm, 0);`,
			"\telse {",
			...owned.map((line) => `\t\t${line}`),
			"\t}",
			"}",
		];
	}

	/**
	 * Store a result or output in `target`; buffer release follows all output copies.
	 * `pending` says whether a callback or an earlier conversion may have left a throw pending.
	 */
	#owned(
		value: JsResult,
		expression: string,
		target: string,
		count: string | undefined,
		site: string,
		pending: boolean,
		discards: string,
		results?: string,
	): Array<string> {
		// A result that allocates nothing is simply ignored when a throw is pending.
		const unlessThrew =
			pending && this.#allocates(value) ? "if (!mal_ffi_threw(vm)) " : "";
		if (results !== undefined && value.kind === "handle")
			return [
				`if (!mal_ffi_threw(vm)) ${target} = mal_ffi_result_handle(vm, ${results}, &mal_ffi_library, &mal_ffi_type_${value.name}, (void *) (${expression}), ${value.ownership.kind === "owned"}, ${value.fresh === true});`,
			];
		const handle =
			value.kind === "handle" && value.ownership.kind === "owned"
				? this.#handle(value.name)
				: undefined;
		if (
			value.kind === "handle" &&
			handle?.representation === "pointer" &&
			handle.destroy !== undefined
		) {
			const claim = `mal_ffi_discard_claim(vm, ${discards}, &mal_ffi_type_${handle.name}, (void *) (${expression}), ${value.fresh === true})`;
			if (!pending) return [`${claim};`, `${target} = ${this.write(value, expression)};`];
			const destroy = this.#fresh("discard");
			return [
				`bool ${destroy} = ${claim};`,
				`if (!mal_ffi_threw(vm)) ${target} = ${this.write(value, expression)};`,
				`else if (${destroy}) mal_ffi_destroy_${handle.name}((void *) (${expression}));`,
			];
		}
		if (pending && handle?.destroy !== undefined) {
			// A callback threw, so no handle will own the new resource: release it here.
			const pointer =
				handle.representation === "struct"
					? `&(${expression})`
					: `(void *) (${expression})`;
			const present =
				handle.representation === "pointer" ? `(${expression}) != nullptr` : "true";
			return [
				`if (!mal_ffi_threw(vm)) ${target} = ${this.write(value, expression)};`,
				`else if (${present}) mal_ffi_destroy_${handle.name}(${pointer});`,
			];
		}
		if (value.kind === "bytes") {
			return [
				`${unlessThrew}${target} = (${expression}) == nullptr ? mal_ffi_null() : mal_ffi_from_bytes(vm, ${expression}, (size_t) (${count}));`,
			];
		}
		if (value.kind === "string" && value.counted) {
			return [
				`${unlessThrew}${target} = mal_ffi_from_string_length(vm, (const char *) (${expression}), (size_t) (${count}));`,
			];
		}
		if (value.kind === "array") {
			const done = this.#fresh("array_done");
			// The caller must retire its output root span even when an element throws.
			return [
				"if (!mal_ffi_threw(vm)) {",
				...this.#produce(value, expression, target, false, results).map(
					(line) => `\t${line.replaceAll("goto mal_done;", `goto ${done};`)}`,
				),
				`${done}:;`,
				"}",
			];
		}
		if (value.kind === "sequence") {
			if (count === undefined) throw new Error("an array result needs its count");
			const numeric = numericArrayKind(value.of);
			if (numeric !== undefined)
				return [
					"if (!mal_ffi_threw(vm)) {",
					`\tif ((${expression}) == nullptr) ${target} = mal_ffi_null();`,
					`\telse if (mal_ffi_check_count(vm, (size_t) (${count}), 32, true, ${site})) {`,
					...numericArray(numeric, expression, count, target).map(
						(line) => `\t\t${line}`,
					),
					"\t}",
					"}",
				];
			const array = this.#fresh("array");
			const roots = this.#fresh("roots");
			const index = this.#fresh("index");
			const done = this.#fresh("sequence_done");
			return [
				"if (!mal_ffi_threw(vm)) {",
				`\tif ((${expression}) == nullptr) ${target} = mal_ffi_null();`,
				`\telse if (mal_ffi_check_count(vm, (size_t) (${count}), 32, true, ${site})) {`,
				`\t\tMalValue ${array} = mal_ffi_new_dense_array(vm, (int32_t) (${count}));`,
				`\t\tMalFfiRoots ${roots};`,
				`\t\tmal_ffi_root(&${roots}, &${array}, 1);`,
				...(value.of.kind === "array"
					? [
							`\t\tif (mal_ffi_threw(vm)) goto ${done};`,
							...this.#produceArrayElements(
								value.of,
								`(${expression})[${index}]`,
								array,
								index,
								`(int32_t) (${count})`,
								false,
								results,
							).map(
								(line) => `\t\t${line.replaceAll("goto mal_done;", `goto ${done};`)}`,
							),
						]
					: [
							`\t\tfor (int32_t ${index} = 0; !mal_ffi_threw(vm) && ${index} < (int32_t) (${count}); ${index}++) {`,
							`\t\t\tmal_ffi_push_element(vm, ${array}, ${index}, ${results !== undefined && value.of.kind === "handle" ? `mal_ffi_result_handle(vm, ${results}, &mal_ffi_library, &mal_ffi_type_${value.of.name}, (void *) ((${expression})[${index}]), ${value.of.ownership.kind === "owned"}, ${value.of.fresh === true})` : this.write(value.of, `(${expression})[${index}]`, false, undefined, results)});`,
							"\t\t}",
						]),
				...(value.of.kind === "array" ? [`${done}:;`] : []),
				`\t\tmal_ffi_unroot(&${roots});`,
				`\t\t${target} = ${array};`,
				"\t}",
				"}",
			];
		}
		return [
			`${unlessThrew}${target} = ${this.write(value, expression, false, undefined, results)};`,
		];
	}

	// Zero the selected union member so C reads an initialized representation.
	#callbackDefault(value: JsValue): string {
		if (value.kind === "union") {
			const union = this.#plan.unions.get(value.name)!;
			return `{ .${union.member.name} = ${this.#callbackDefault(union.member.value)} }`;
		}
		if (value.kind === "array")
			return `{ ${Array.from({ length: value.length }, () => this.#callbackDefault(value.of)).join(", ")} }`;
		if (value.kind === "record")
			return `{ ${this.#record(value.name)
				.fields.map((field) => `.${field.name} = ${this.#callbackDefault(field.value)}`)
				.join(", ")} }`;
		if (value.kind === "tagged") {
			const tagged = this.#plan.tagged.get(value.name)!;
			const zero = tagged.cases.find((entry) =>
				["0", "0n", "false"].includes(entry.literal),
			);
			if (zero !== undefined)
				return `{ ${[...(zero.initializeTag ? [`.${tagged.tag.name} = 0`] : []), ...zero.record.fields.map((field) => `.${field.name} = ${this.#callbackDefault(field.value)}`)].join(", ")} }`;
		}
		return "{}";
	}

	/**
	 * A C function of the callback's type that converts its arguments, calls the
	 * JavaScript function its route finds, and converts the result back. After an
	 * exception, later calls return zero without running JavaScript. A `held`
	 * trampoline holds its registration while JavaScript runs, as kept registrations
	 * and async calls need; a `thread` lets calls from other threads reach the VM thread.
	 */
	#trampoline(
		name: string,
		value: Extract<JsValue, { kind: "callback" }>,
		owner: string,
		site?: string,
		lane = 0,
		held = keptCallback(value),
		thread = value.thread,
	): Array<string> {
		const type = value.type;
		const params = type.params.map((param, index) =>
			formatCDeclaration(param, `mal_c${String(index)}`),
		);
		const { lifetime, route } = value;
		const ownerParam = registrationOwner(lifetime);
		const completion = lifetime.kind === "completion" ? lifetime : undefined;
		const inputs = value.params.flatMap((param, index) =>
			param === "data" || param === "count" ? [] : [{ value: param, index }],
		);
		const returns = value.returns.kind !== "undefined";
		const immutableReturn = this.#immutableRecord(type.returns);
		const zero = `(${localDeclaration(type.returns, "")}) ${immutableReturn ? this.#callbackDefault(value.returns) : "{}"}`;
		const emptyReturn = immutableReturn ? zero : "mal_return";
		const count = String(inputs.length + (ownerParam === undefined ? 0 : 1));
		// Handles the library lends belong to this invocation and close when it returns.
		const lends = inputs.some(
			({ value: input, index }) =>
				index !== completion?.handle && this.#hasHandles(input),
		);
		const key = (param: number | undefined): string =>
			param === undefined ? "nullptr" : `(void *) mal_c${String(param)}`;
		const routed =
			route.kind === "data"
				? `mal_c${String(route.param)}`
				: route.kind === "lookup"
					? `(MalFfiCallback *) ${route.function}(mal_c${String(route.param)})`
					: route.kind === "scope"
						? site!
						: `mal_ffi_replaced(&${site!}, ${key(route.param)}, ${String(lane)})`;
		const callback =
			completion === undefined
				? routed
				: `mal_ffi_close_take(&${site!}, ${key(completion.handle)}, ${route.kind === "data" || route.kind === "lookup" ? `(MalFfiCallback *) ${routed}` : "nullptr"})`;
		// A queued callback's body runs as `_run` with the callback its entry found, for
		// calls on the VM thread and queued ones, which must not look it up again.
		const queued = thread !== undefined;
		const keyedLookup = lifetime.kind === "replaced" && route.kind === "key";
		const body = queued ? `${name}_run` : name;
		const signature = [...(queued ? ["MalFfiCallback *mal_callback"] : []), ...params];
		const resultLocals: Array<string> = [];
		const resultConversion: Array<string> = [];
		const resultCleanup: Array<string> = [];
		if (value.returnLifetime !== undefined && value.returns.kind === "handle") {
			const result = value.returns;
			resultLocals.push("void *mal_result_handle = nullptr;");
			resultConversion.push(
				`if (!mal_ffi_callback_result_handle(vm, mal_callback, mal_result, &mal_ffi_type_${result.name}, ${result.nullable}, ${value.returnLifetime === "registration"}, &mal_site, &mal_result_handle)) goto mal_done;`,
				`mal_return = (${localDeclaration(type.returns, "")}) mal_result_handle;`,
			);
		} else if (value.returnLifetime !== undefined) {
			const result = value.returns;
			if (result.kind !== "string" && result.kind !== "bytes")
				throw new Error("pointer result without a byte representation");
			resultLocals.push(
				"void *mal_result_data = nullptr;",
				"size_t mal_result_length = 0;",
			);
			if (result.kind === "string") {
				resultLocals.push("MalFfiString mal_result_text = {.data = nullptr};");
				resultConversion.push(
					`if (!mal_ffi_to_string(vm, mal_result, ${result.nullable}, ${result.counted === true ? "MAL_FFI_STRING_COUNTED" : "0"}, &mal_site, &mal_result_text)) goto mal_done;`,
					"mal_result_data = mal_result_text.data;",
					"mal_result_length = mal_result_text.length;",
				);
				resultCleanup.push("mal_ffi_string_release(&mal_result_text);");
			} else
				resultConversion.push(
					`if (!mal_ffi_to_bytes(vm, mal_result, ${result.nullable}, false, &mal_site, &mal_result_data, &mal_result_length, nullptr)) goto mal_done;`,
				);
			if (value.resultCount !== undefined)
				resultConversion.push(
					`if (!mal_ffi_check_count(vm, mal_result_length, ${value.resultCount.bits}, ${value.resultCount.signed}, &mal_site)) goto mal_done;`,
				);
			resultConversion.push(
				`mal_return = mal_result == mal_ffi_null() ? nullptr : (${localDeclaration(type.returns, "")}) mal_ffi_callback_result_copy(vm, mal_callback, mal_result_data, mal_result_length, ${result.kind === "string"}, ${value.returnLifetime === "registration"});`,
			);
			if (value.resultCount !== undefined) {
				const countType = resolveCType(
					this.#model,
					type.params[value.resultCount.param]!,
				);
				if (countType.kind !== "pointer")
					throw new Error("callback result count without a pointer");
				resultConversion.push(
					`if (!mal_ffi_threw(vm)) *mal_c${String(value.resultCount.param)} = (${localDeclaration(countType.to, "")}) mal_result_length;`,
				);
			}
		} else if (returns)
			resultConversion.push(
				...this.read(
					value.returns,
					type.returns,
					"mal_result",
					"mal_return",
					"&mal_site",
					"goto mal_done;",
					[],
					false,
					"nullptr",
					false,
					immutableReturn,
				),
				...(immutableReturn ? ["mal_return_ready = true;"] : []),
			);
		const lines = [
			"",
			`static ${formatCDeclaration(type.returns, `${body}(${signature.length === 0 ? "void" : signature.join(", ")})`)} {`,
			...(queued ? [] : [`\tMalFfiCallback *mal_callback = ${callback};`]),
			...(immutableReturn
				? ["\tbool mal_return_ready = false;"]
				: returns
					? [`\t${localDeclaration(type.returns, "mal_return")} = {};`]
					: []),
			...(value.resultCount === undefined
				? []
				: [
						`\tif (mal_c${String(value.resultCount.param)} != nullptr) *mal_c${String(value.resultCount.param)} = 0;`,
					]),
			...(route.kind === "scope"
				? ["\tif (mal_callback == nullptr) mal_ffi_callback_lost();"]
				: route.kind !== "data" || completion !== undefined
					? [`\tif (mal_callback == nullptr) return${returns ? ` ${emptyReturn}` : ""};`]
					: []),
			...(held
				? [
						...(keyedLookup && !queued ? [] : ["\tmal_ffi_callback_hold(mal_callback);"]),
						`\tMalVm *vm = ${ownerParam === undefined ? "mal_ffi_callback_vm" : "mal_ffi_callback_owner_vm"}(mal_callback);`,
						// A library may call back after the VM is gone; it gets a zero result.
						`\tif (vm == nullptr) { mal_ffi_callback_drop(mal_callback); return${returns ? ` ${emptyReturn}` : ""}; }`,
					]
				: [
						"\tMalVm *vm = mal_ffi_callback_vm(mal_callback);",
						`\tif (vm == nullptr) return${returns ? ` ${emptyReturn}` : ""};`,
					]),
			`\tstatic const MalFfiSite mal_site = { ${cString(owner)}, "callback result", nullptr };`,
			"\t(void) mal_site;",
			`\tMalValue mal_values[${Math.max(Number(count), 1)}] = {};`,
			"\tMalValue mal_result = mal_ffi_undefined();",
			"\tMalFfiRoots mal_roots;",
			`\tmal_ffi_root(&mal_roots, mal_values, ${count});`,
			"\tMalFfiRoots mal_result_roots;",
			"\tmal_ffi_root(&mal_result_roots, &mal_result, 1);",
			...(lends ? ["\tbool mal_lent = false;"] : []),
			...(ownerParam === undefined ? [] : ["\tvoid *mal_owner_pin = nullptr;"]),
			...resultLocals.map((line) => `\t${line}`),
			...(value.resultCount === undefined
				? []
				: [
						`\tif (mal_c${String(value.resultCount.param)} == nullptr) {`,
						'\t\tmal_ffi_expected(vm, &mal_site, "a writable callback result count");',
						"\t\tgoto mal_done;",
						"\t}",
					]),
			...(completion === undefined
				? []
				: [
						...inputs.flatMap((input, position) =>
							input.index === completion.handle
								? [
										`\tmal_values[${String(position)}] = mal_ffi_close_value(mal_callback);`,
									]
								: [],
						),
						"\tmal_ffi_close_finish(mal_callback);",
					]),
			"\tif (mal_ffi_threw(vm)) goto mal_done;",
			...(ownerParam === undefined
				? []
				: [
						`\tif (!mal_ffi_callback_pin_owner(vm, mal_callback, &mal_values[${inputs.length}], &mal_owner_pin, &mal_site)) goto mal_done;`,
					]),
			...(lends
				? ["\tif (!(mal_lent = mal_ffi_callback_enter(vm))) goto mal_done;"]
				: []),
			...inputs.flatMap((input, position) => {
				if (completion !== undefined && input.index === completion.handle) return [];
				const counted = value.counts[input.index];
				return (
					counted === undefined
						? this.#produce(
								input.value,
								`mal_c${String(input.index)}`,
								`mal_values[${String(position)}]`,
								true,
							)
						: this.#produceCounted(
								input.value,
								`mal_c${String(input.index)}`,
								`mal_c${String(counted)}`,
								`mal_values[${String(position)}]`,
							)
				).map((line) => `\t${line}`);
			}),
			`\tif (!mal_ffi_call(vm, mal_callback->function, mal_values, ${inputs.length}, &mal_result)) goto mal_done;`,
			...(returns
				? resultConversion.map((line) => `\t${line}`)
				: ["\t(void) mal_result;"]),
			"mal_done:",
			...resultCleanup.map((line) => `\t${line}`),
			...(returns
				? [
						immutableReturn
							? "\tif (mal_ffi_threw(vm)) mal_return_ready = false;"
							: `\tif (mal_ffi_threw(vm)) mal_return = ${zero};`,
						...(value.resultCount === undefined
							? []
							: [
									`\tif (mal_ffi_threw(vm) && mal_c${String(value.resultCount.param)} != nullptr) *mal_c${String(value.resultCount.param)} = 0;`,
								]),
					]
				: []),
			...(lends ? ["\tif (mal_lent) mal_ffi_callback_leave(vm);"] : []),
			...(ownerParam === undefined ? [] : ["\tmal_ffi_unpin_handle(mal_owner_pin);"]),
			"\tmal_ffi_unroot(&mal_result_roots);",
			"\tmal_ffi_unroot(&mal_roots);",
			// A one-shot registration ends with its call; the hold keeps it valid until the drop.
			...(lifetime.kind === "once" ? ["\tmal_ffi_release(mal_callback);"] : []),
			...(held ? ["\tmal_ffi_callback_drop(mal_callback);"] : []),
			returns
				? immutableReturn
					? `\treturn mal_return_ready ? mal_return : ${zero};`
					: "\treturn mal_return;"
				: "\treturn;",
			"}",
		];
		return thread === undefined
			? lines
			: [...lines, ...this.#queuedEntry(name, value, callback, thread)];
	}

	/**
	 * Waiting callers keep pointed-to arguments alive until VM conversion finishes.
	 * Notification callers continue at once, so their messages own argument copies.
	 */
	#queuedEntry(
		name: string,
		value: Extract<JsValue, { kind: "callback" }>,
		callback: string,
		thread: "queue" | "wait",
	): Array<string> {
		const type = value.type;
		const message = `MalFfiQueued_${name}`;
		const returns = value.returns.kind !== "undefined";
		const immutableReturn = this.#immutableRecord(type.returns);
		const layout = `${message}_Layout`;
		const zero = `(${localDeclaration(type.returns, "")}) ${immutableReturn ? this.#callbackDefault(value.returns) : "{}"}`;
		const run = `${name}_run(${["mal_callback", ...type.params.map((_, index) => `mal_message->mal_c${String(index)}`)].join(", ")})`;
		const waiting = thread === "wait";
		const keyedLookup = value.lifetime.kind === "replaced" && value.route.kind === "key";
		const args = type.params.map((_, index) => `mal_c${String(index)}`);
		const owned = (index: number): boolean => {
			const param = value.params[index];
			return (
				!waiting &&
				typeof param === "object" &&
				(param.kind === "string" || param.kind === "bytes" || param.kind === "sequence")
			);
		};
		const checkedCopies =
			!waiting &&
			value.params.some(
				(param) =>
					typeof param === "object" &&
					(param.kind === "bytes" ||
						param.kind === "sequence" ||
						(param.kind === "string" && param.counted)),
			);
		const initialized = new Set(
			type.params.flatMap((type, index) => (this.#immutableRecord(type) ? [index] : [])),
		);
		const copies = type.params.flatMap((_, index) => {
			if (initialized.has(index)) return [];
			const param = value.params[index];
			const field = `mal_message->mal_c${String(index)}`;
			const source = `mal_c${String(index)}`;
			if (
				waiting ||
				typeof param !== "object" ||
				(param.kind !== "string" && param.kind !== "bytes" && param.kind !== "sequence")
			) {
				return [`${field} = ${source};`];
			}
			if (param.kind === "bytes" || param.kind === "sequence" || param.counted) {
				const copy = `mal_copy_${String(index)}`;
				const status = `mal_copy_status_${String(index)}`;
				const count = `(uint64_t) mal_c${String(value.counts[index]!)}`;
				let leaf = param.kind === "sequence" ? param.of : param;
				while (leaf.kind === "array") leaf = leaf.of;
				const arrayCopy =
					leaf.kind === "string"
						? "mal_ffi_copy_callback_strings"
						: "mal_ffi_copy_callback_array";
				const call =
					param.kind === "sequence"
						? `${arrayCopy}(${source}, ${count}, sizeof(*${source}), _Alignof(__typeof__(*${source})), &${copy})`
						: `mal_ffi_copy_callback_bytes(${source}, ${count}, ${param.kind === "string"}, &${copy})`;
				return [
					`void *${copy};`,
					`MalFfiCopyStatus ${status} = ${call};`,
					`${field} = ${copy};`,
					`if (mal_message->mal_copy_error == MAL_FFI_COPY_OK) mal_message->mal_copy_error = ${status};`,
				];
			}
			const size = `__builtin_strlen((const char *) ${source}) + 1`;
			const copy = `mal_copy_${String(index)}`;
			// A zero-length buffer still gets a pointer, so it converts as empty, not null.
			return [
				`${field} = nullptr;`,
				`if (${source} != nullptr) {`,
				`\tsize_t mal_size_${String(index)} = ${size};`,
				`\tvoid *${copy} = malloc(mal_size_${String(index)} == 0 ? 1 : mal_size_${String(index)});`,
				`\tif (${copy} == nullptr) mal_ok = false;`,
				`\telse __builtin_memcpy(${copy}, ${source}, mal_size_${String(index)});`,
				`\t${field} = ${copy};`,
				"}",
			];
		});
		const params = type.params.map((param, index) =>
			formatCDeclaration(param, `mal_c${String(index)}`),
		);
		return [
			"",
			`typedef struct ${message} {`,
			...(checkedCopies ? ["\tMalFfiCopyStatus mal_copy_error;"] : []),
			...(returns
				? [
						`\t${immutableReturn ? "void *mal_return" : localDeclaration(type.returns, "mal_return")};`,
					]
				: []),
			// Locals' declarations drop a top-level `const`, which the copies assign.
			...type.params.map(
				(param, index) => `\t${localDeclaration(param, `mal_c${String(index)}`)};`,
			),
			...(type.params.length === 0 ? ["\tchar mal_unused;"] : []),
			`} ${message};`,
			// The layout supplies offsets only: initializing it would also initialize const result storage.
			...(immutableReturn
				? [
						`typedef struct ${layout} { ${message} header; ${localDeclaration(type.returns, "result")}; } ${layout};`,
					]
				: []),
			"",
			`static void ${name}_free(void *mal_data) {`,
			`\t${message} *mal_message = mal_data;`,
			...type.params.flatMap((_, index) =>
				owned(index) ? [`\tfree((void *) mal_message->mal_c${String(index)});`] : [],
			),
			"\tfree(mal_message);",
			"}",
			"",
			`static void ${name}_queued(MalVm *vm, MalFfiCallback *mal_callback, void *mal_data) {`,
			"\t(void) vm;",
			`\t${message} *mal_message = mal_data;`,
			"\t(void) mal_message;",
			...(checkedCopies
				? [
						"\tif (mal_message->mal_copy_error != MAL_FFI_COPY_OK) {",
						"\t\tmal_ffi_callback_copy_error(vm, mal_message->mal_copy_error);",
						"\t\treturn;",
						"\t}",
					]
				: []),
			...(immutableReturn
				? [
						`\t${localDeclaration(type.returns, "mal_native")} = ${run};`,
						"\t__builtin_memcpy(mal_message->mal_return, &mal_native, sizeof(mal_native));",
					]
				: [`\t${returns ? "mal_message->mal_return = " : ""}${run};`]),
			"}",
			"",
			`static ${formatCDeclaration(type.returns, `${name}(${params.length === 0 ? "void" : params.join(", ")})`)} {`,
			...(!immutableReturn && returns
				? [`\t${localDeclaration(type.returns, "mal_return")} = {};`]
				: []),
			...(value.resultCount === undefined
				? []
				: [
						`\tif (mal_c${String(value.resultCount.param)} != nullptr) *mal_c${String(value.resultCount.param)} = 0;`,
					]),
			...(waiting ? ["\tint mal_cancellation = mal_ffi_callback_wait_enter();"] : []),
			`\tMalFfiCallback *mal_callback = ${callback};`,
			"\tif (mal_callback != nullptr && !mal_ffi_callback_here(mal_callback)) {",
			// A lookup without user data already reserved the call under its lock.
			...(!keyedLookup ? ["\t\tmal_ffi_callback_reserve(mal_callback);"] : []),
			`\t\t${message} *mal_message = mal_ffi_allocate_storage(1, sizeof(${immutableReturn ? layout : message}), _Alignof(${immutableReturn ? layout : message}));`,
			"\t\tif (mal_message != nullptr) {",
			...(initialized.size === 0
				? []
				: [
						`\t\t\t__builtin_memcpy(mal_message, &(${message}) { ${[...initialized].map((index) => `.mal_c${String(index)} = mal_c${String(index)}`).join(", ")} }, sizeof(*mal_message));`,
					]),
			...(immutableReturn
				? [
						`\t\t\tmal_message->mal_return = (unsigned char *) mal_message + offsetof(${layout}, result);`,
					]
				: []),
			"\t\t\tbool mal_ok = true;",
			...(checkedCopies ? ["\t\t\tmal_message->mal_copy_error = MAL_FFI_COPY_OK;"] : []),
			...copies.map((line) => `\t\t\t${line}`),
			"\t\t\tif (!mal_ok) {",
			`\t\t\t\t${name}_free(mal_message);`,
			"\t\t\t\tmal_message = nullptr;",
			"\t\t\t}",
			"\t\t}",
			...(waiting
				? [
						"\t\tMalFfiWait *mal_request;",
						`\t\t${returns ? "bool mal_succeeded = " : ""}mal_ffi_callback_wait(mal_callback, ${name}_queued, mal_message, ${name}_free, &mal_request);`,
						...(returns
							? [
									immutableReturn
										? `\t\t${localDeclaration(type.returns, "mal_return")} = mal_succeeded ? *(${localDeclaration(type.returns, "*")}) mal_message->mal_return : ${zero};`
										: "\t\tif (mal_succeeded) mal_return = mal_message->mal_return;",
								]
							: []),
						"\t\tmal_ffi_callback_wait_release(mal_request);",
					]
				: [
						`\t\tmal_ffi_callback_queue(mal_callback, ${name}_queued, mal_message, ${name}_free);`,
					]),
			...(value.lifetime.kind === "completion"
				? ["\t\tmal_ffi_close_return(mal_callback);"]
				: []),
			...(keyedLookup ? ["\t\tmal_ffi_callback_drop(mal_callback);"] : []),
			...(waiting ? ["\t\tmal_ffi_callback_wait_leave(mal_cancellation);"] : []),
			`\t\treturn${returns ? " mal_return" : ""};`,
			"\t}",
			`\t${returns ? `${immutableReturn ? localDeclaration(type.returns, "mal_return") : "mal_return"} = ` : ""}${name}_run(${["mal_callback", ...args].join(", ")});`,
			...(value.lifetime.kind === "completion"
				? ["\tmal_ffi_close_return(mal_callback);"]
				: []),
			...(keyedLookup
				? ["\tif (mal_callback != nullptr) mal_ffi_callback_drop(mal_callback);"]
				: []),
			...(waiting ? ["\tmal_ffi_callback_wait_leave(mal_cancellation);"] : []),
			...(returns ? ["\treturn mal_return;"] : []),
			"}",
		];
	}

	#resultReleases(
		binding: BoundFunction,
		result: string,
		output: (index: number) => string,
	): Array<string> {
		const buffers = [
			{ value: binding.returns, expression: result },
			...binding.outputs.map((entry, index) => ({
				value: entry.value,
				expression: output(index),
			})),
		].flatMap(({ value, expression }) =>
			"free" in value && value.free !== undefined
				? [{ expression, release: value.free }]
				: [],
		);
		return buffers.map((buffer, index) => {
			const earlier = buffers
				.slice(0, index)
				.map(
					(previous) =>
						`(const void *) (${buffer.expression}) != (const void *) (${previous.expression})`,
				);
			return `if ((${buffer.expression}) != nullptr${earlier.length === 0 ? "" : ` && ${earlier.join(" && ")}`}) ${buffer.release}((void *) (${buffer.expression}));`;
		});
	}

	#releaseCopiedResults(releases: ReadonlyArray<string>): Array<string> {
		if (releases.length === 0) return [];
		// C cleanup can collect after the converter's own root has been popped.
		return [
			"MalFfiRoots mal_release_roots;",
			"mal_ffi_root(&mal_release_roots, &mal_result, 1);",
			...releases,
			"mal_ffi_unroot(&mal_release_roots);",
		];
	}

	#discardCount(binding: BoundFunction): number {
		return this.#resultResources(
			binding,
			"mal_return",
			(index) => `mal_output_${index}`,
		).filter((group) => resourceIndexes(group).length === 0).length;
	}

	#resultResources(
		binding: BoundFunction,
		result: string,
		output: (index: number) => string,
		context = "",
		ownedOnly = true,
	): Array<ResultResource> {
		const collect = (
			value: JsResult,
			expression: string,
			steps: ReadonlyArray<ResourceStep> = [],
			count?: number,
			capacity?: string,
		): Array<ResultResource> => {
			if (!hasResultHandles(value, this.#plan)) return [];
			if (value.kind === "record")
				return this.#record(value.name).fields.flatMap((field) =>
					collect(field.value, expression, [
						...steps,
						{ kind: "field", name: field.name },
					]),
				);
			if (value.kind === "tagged") {
				const tagged = this.#plan.tagged.get(value.name)!;
				return tagged.cases.flatMap((entry) =>
					collect({ kind: "record", name: entry.record.name }, expression, [
						...steps,
						{ kind: "case", tag: tagged.tag.name, expression: entry.expression },
					]),
				);
			}

			if (value.kind === "union") {
				const union = this.#plan.unions.get(value.name)!;
				return collect(value.of, expression, [
					...steps,
					{ kind: "field", name: union.member.name },
				]);
			}
			if (value.kind === "array" || value.kind === "sequence") {
				const length =
					value.kind === "array"
						? String(value.length)
						: countValue(binding, count, context);
				if (length === undefined) throw new Error("resource array without a count");
				// A malformed written count must not let cleanup leave initialized storage.
				const bound =
					capacity === undefined
						? length
						: `((uint64_t) (${length}) <= (uint64_t) (${capacity}) ? (uint64_t) (${length}) : (uint64_t) (${capacity}))`;
				return collect(value.of, expression, [
					...steps,
					{ kind: "index", count: bound, nullable: value.kind === "sequence" },
				]);
			}
			if (
				value.kind !== "handle" ||
				(ownedOnly &&
					(value.ownership.kind !== "owned" ||
						this.#handle(value.name).destroy === undefined)) ||
				this.#handle(value.name).representation !== "pointer" ||
				!independentHandle(value)
			)
				return [];
			return [{ value, expression, steps }];
		};
		return [
			{
				value: binding.returns,
				expression: result,
				count: binding.resultCount,
				capacity: undefined,
			},
			...binding.outputs.map((entry, index) => ({
				value: entry.value,
				expression: output(index),
				count: entry.count,
				capacity:
					entry.capacity === undefined ? undefined : `${context}mal_capacity_${index}`,
			})),
		].flatMap(({ value, expression, count, capacity }) =>
			collect(value, expression, [], count, capacity),
		);
	}

	#resultFreshHints(
		binding: BoundFunction,
		result: string,
		output: (index: number) => string,
		context = "",
	): Array<ResultResource> {
		return this.#resultResources(binding, result, output, context, false).filter(
			(resource) => resource.value.fresh === true,
		);
	}

	#resourceExpression(
		resource: ResultResource,
		coordinates: ReadonlyMap<ResourceIndex, string>,
		stop?: ResourceScope,
	): string {
		let expression = resource.expression;
		for (const step of resource.steps) {
			if (step === stop) break;
			expression =
				step.kind === "field"
					? `(${expression}).${step.name}`
					: step.kind === "index"
						? `(${expression})[${coordinates.get(step)!}]`
						: expression;
		}
		return expression;
	}

	#walkResources(
		resources: ReadonlyArray<ResultResource>,
		visit: (
			resource: ResultResource,
			expression: string,
			coordinates: ReadonlyMap<ResourceIndex, string>,
			position: number,
		) => ReadonlyArray<string>,
	): Array<string> {
		const lines: Array<string> = [];
		const active: Array<ResourceScope> = [];
		const coordinates = new Map<ResourceIndex, string>();
		const close = (length: number) => {
			while (active.length > length) {
				const step = active.pop()!;
				if (step.kind === "index") coordinates.delete(step);
				lines.push(`${"\t".repeat(active.length)}}`);
			}
		};
		resources.forEach((resource, position) => {
			const indexes = resource.steps.filter((step) => step.kind !== "field");
			// Shared loops preserve C row order across sibling resource fields.
			let shared = 0;
			while (shared < active.length && active[shared] === indexes[shared]) shared++;
			close(shared);
			for (const step of indexes.slice(shared)) {
				if (step.kind === "case") {
					lines.push(
						`${"\t".repeat(active.length)}if ((${this.#resourceExpression(resource, coordinates, step)}).${step.tag} == (${step.expression})) {`,
					);
					active.push(step);
					continue;
				}
				const index = this.#fresh("resource_index");
				const guard = step.nullable
					? `if ((${this.#resourceExpression(resource, coordinates, step)}) != nullptr && (uint64_t) (${step.count}) <= INT32_MAX) `
					: "";
				lines.push(
					`${"\t".repeat(active.length)}${guard}for (uint64_t ${index} = 0; ${index} < (uint64_t) (${step.count}); ${index}++) {`,
				);
				coordinates.set(step, index);
				active.push(step);
			}
			lines.push(
				...visit(
					resource,
					this.#resourceExpression(resource, coordinates),
					coordinates,
					position,
				).map((line) => `${"\t".repeat(active.length)}${line}`),
			);
		});
		close(0);
		return lines;
	}

	#resourceFresh(
		value: ResultResource["value"],
		expression: string,
		hints: ReadonlyArray<ResultResource>,
	): string {
		if (value.fresh === true) return "true";
		return hints.length === 0
			? "false"
			: hints
					.map(
						(hint) =>
							`mal_ffi_same_resource(&mal_ffi_type_${value.name}, (void *) (${expression}), &mal_ffi_type_${hint.value.name}, (void *) (${this.#resourceExpression(hint, new Map())}))`,
					)
					.join(" || ");
	}

	#discardResources(
		groups: ReadonlyArray<ResultResource>,
		vm: string,
		discards: string,
		hints: ReadonlyArray<ResultResource> = [],
	): Array<string> {
		return this.#walkResources(groups, (group, pointer, coordinates, position) => {
			const duplicate = this.#fresh("discard_duplicate");
			const fresh = this.#fresh("discard_fresh");
			const indexes = resourceIndexes(group);
			const scopedHints = hints.some((hint) =>
				hint.steps.some((step) => step.kind !== "field"),
			);
			const freshness =
				scopedHints && group.value.fresh !== true
					? [
							`bool ${fresh} = false;`,
							...this.#walkResources(hints, (hint, other) => [
								`if (mal_ffi_same_resource(&mal_ffi_type_${group.value.name}, (void *) (${pointer}), &mal_ffi_type_${hint.value.name}, (void *) (${other}))) ${fresh} = true;`,
							]),
						]
					: [
							`bool ${fresh} = ${group.value.fresh === true ? "true" : this.#resourceFresh(group.value, pointer, hints)};`,
						];
			return [
				`bool ${duplicate} = false;`,
				...freshness,
				...groups.flatMap((other, otherPosition) => {
					const otherIndexes = resourceIndexes(other);
					let shared = 0;
					while (shared < indexes.length && indexes[shared] === otherIndexes[shared])
						shared++;
					if (shared === 0 && otherPosition >= position) return [];
					return this.#walkResources([other], (prior, otherPointer, otherCoordinates) => {
						// A later field in an earlier row can own this alias first.
						let before = otherPosition < position ? "true" : "false";
						for (const step of indexes.slice(0, shared).toReversed()) {
							const current = coordinates.get(step)!;
							const previous = otherCoordinates.get(step)!;
							before = `(${previous} < ${current} || (${previous} == ${current} && ${before}))`;
						}
						return [
							`if (${before} && mal_ffi_same_resource(&mal_ffi_type_${group.value.name}, (void *) (${pointer}), &mal_ffi_type_${prior.value.name}, (void *) (${otherPointer}))) ${duplicate} = true;`,
						];
					});
				}),
				`if (!${duplicate}) mal_ffi_discard_resource(${vm}, ${discards}, &mal_ffi_type_${group.value.name}, (void *) (${pointer}), ${fresh});`,
			];
		});
	}

	/**
	 * A handle result whose conversion is already the commit point: no fallible cleanup
	 * follows it. With `reentered` false, the caller also checks at run time that no
	 * JavaScript ran during the C call and, for a result that takes ownership, that no
	 * enclosing conversion holds a claim the result could name.
	 */
	#commitsDirectly(
		binding: BoundFunction,
		directReturn: boolean,
		reentered: boolean,
	): boolean {
		const value = binding.returns;
		const effects = bindingEffects(this.#plan, binding);
		return (
			directReturn &&
			!(reentered && effects.native) &&
			!effects.cleanup &&
			binding.outputs.length === 0 &&
			binding.closes === undefined &&
			value.kind === "handle" &&
			(!reentered || !this.#takesOwnership(value)) &&
			binding.params.every(({ value: input }) =>
				input.kind === "handle"
					? input.pass === "pointer" && !this.managedFamily(input.name)
					: IMMEDIATE_KINDS.has(input.kind) || input.kind === "bigint",
			)
		);
	}

	#takesOwnership(value: Extract<JsResult, { kind: "handle" }>): boolean {
		return (
			value.ownership.kind === "owned" && this.#handle(value.name).destroy !== undefined
		);
	}

	#transactionalResults(binding: BoundFunction, directReturn = true): boolean {
		if (this.#commitsDirectly(binding, directReturn, true)) return false;
		return (
			this.#resultResources(
				binding,
				"mal_return",
				(index) => `mal_output_${index}`,
				"",
				false,
			).length > 0 &&
			[binding.returns, ...binding.outputs.map((output) => output.value)].every((value) =>
				supportsResultTransaction(value, this.#plan),
			)
		);
	}

	#resultClaims(
		binding: BoundFunction,
		result: string,
		output: (index: number) => string,
		context = "",
	): Array<string> {
		const groups = this.#resultResources(binding, result, output, context, false);
		const hints = this.#resultFreshHints(binding, result, output, context);
		const capacityChecks = binding.outputs.flatMap((entry, index) => {
			if (entry.capacity === undefined) return [];
			const count = countValue(binding, entry.count, context);
			if (count === undefined) throw new Error("caller array without a written count");
			return [
				`if (!mal_ffi_threw(vm)) mal_ffi_check_array_count(vm, (uint64_t) (${count}), ${context}mal_capacity_${index}, &mal_site_result);`,
			];
		});
		const scopedHints = hints.some((hint) =>
			hint.steps.some((step) => step.kind !== "field"),
		);
		const inventory = [
			...(scopedHints
				? this.#walkResources(hints, (hint, pointer) => [
						`mal_ffi_result_hint(&mal_results, &mal_ffi_type_${hint.value.name}, (void *) (${pointer}));`,
					])
				: []),
			...this.#walkResources(groups, (group, pointer) => [
				`mal_ffi_result_claim(vm, &mal_results, &mal_ffi_type_${group.value.name}, (void *) (${pointer}), ${group.value.ownership.kind === "owned"}, ${scopedHints ? String(group.value.fresh === true) : this.#resourceFresh(group.value, pointer, hints)});`,
			]),
		];
		const arrays = groups.filter((group) => resourceIndexes(group).length > 0);
		if (arrays.length === 0) return [...capacityChecks, ...inventory];
		const capacity = this.#fresh("result_capacity");
		const ready = this.#fresh("result_ready");
		return [
			...capacityChecks,
			`uint64_t ${capacity} = ${groups.length - arrays.length};`,
			`bool ${ready} = !mal_ffi_threw(vm);`,
			...arrays.flatMap((group) => {
				const count = this.#fresh("result_count");
				const nullable = resourceIndexes(group).find((step) => step.nullable);
				return [
					...(nullable === undefined
						? []
						: [
								`if ((${this.#resourceExpression(group, new Map(), nullable)}) != nullptr) {`,
							]),
					`uint64_t ${count} = 1;`,
					...resourceIndexes(group).flatMap((step) => [
						`if ((uint64_t) (${step.count}) > INT32_MAX) {`,
						`\tif (!mal_ffi_threw(vm)) mal_ffi_check_count(vm, (size_t) (${step.count}), 32, true, &mal_site_result);`,
						`\t${ready} = false;`,
						`} else if ((uint64_t) (${step.count}) != 0 && ${count} > UINT64_MAX / (uint64_t) (${step.count})) {`,
						`\tif (!mal_ffi_threw(vm)) mal_ffi_out_of_memory(vm);`,
						`\t${ready} = false;`,
						`} else ${count} *= (uint64_t) (${step.count});`,
					]),
					`if (${count} > UINT64_MAX - ${capacity}) {`,
					`\tif (!mal_ffi_threw(vm)) mal_ffi_out_of_memory(vm);`,
					`\t${ready} = false;`,
					`} else ${capacity} += ${count};`,
					...(nullable === undefined ? [] : ["}"]),
				];
			}),
			`if (${ready} && mal_ffi_results_reserve(vm, &mal_results, ${capacity})) {`,
			...inventory.map((line) => `\t${line}`),
			"} else {",
			...this.#discardResources(
				this.#resultResources(binding, result, output, context),
				"vm",
				"nullptr",
				hints,
			).map((line) => `\t${line}`),
			"}",
		];
	}

	callableDeclarations(): Array<string> {
		return [...this.#callables.values()].flatMap((value) => [
			`typedef ${value.targetType} MalFfiTarget_${value.name};`,
			`static MalValue mal_ffi_function_${value.name}(MalVm *, MalValue, const MalValue *, int32_t, MalValue, MalValue);`,
		]);
	}

	callableHelpers(): Array<string> {
		return [...this.#callables.values()].flatMap((value) =>
			this.function(value.signature, value),
		);
	}

	/**
	 * The function object and the shared body of a binding, or with `views` the
	 * body's view-only variant: typed array arguments without the Array copy path.
	 */
	function(
		binding: BoundFunction,
		callable?: Extract<JsValue, { kind: "callable" }>,
		views = false,
	): Array<string> {
		const name = binding.name;
		if (binding.global?.retained !== undefined) {
			const global = `mal_ffi_global_${binding.global.declaration.name}`;
			const set = binding.global.access === "set";
			return [
				`static inline MalValue mal_ffi_call_${name}(MalVm *vm, const MalValue *mal_args, int32_t mal_argc, bool mal_framed) {`,
				"\t(void) mal_args; (void) mal_argc; (void) mal_framed;",
				`\tstatic const MalFfiSite mal_site = { ${cString(name)}, ${set ? '"value"' : '"result"'}, nullptr };`,
				...(set
					? [
							`\tmal_ffi_set_global_value(vm, &${global}, mal_argc > 0 ? mal_args[0] : mal_ffi_undefined(), &mal_site);`,
							"\treturn mal_ffi_undefined();",
						]
					: [`\treturn mal_ffi_get_global_value(vm, &${global}, &mal_site);`]),
				"}",
				`static MalValue mal_ffi_function_${name}(MalVm *vm, MalValue mal_this, const MalValue *mal_args, int32_t mal_argc, MalValue mal_new_target, MalValue mal_callee) {`,
				"\t(void) mal_this; (void) mal_new_target; (void) mal_callee;",
				`\treturn mal_ffi_call_${name}(vm, mal_args, mal_argc, true);`,
				"}",
			];
		}
		const siteName = callable?.site ?? name;
		const owner = callable?.owner;
		const declaration = binding.declaration;
		const constArguments = this.#constArguments(binding);
		const constOutputs = this.#constOutputs(binding);
		const outputValue = (index: number): string =>
			constOutputs.has(index) ? `(*mal_output_${index})` : `mal_output_${index}`;
		const locals: Array<string> = [];
		const discardCount = this.#discardCount(binding);
		const claimCount = this.#resultResources(
			binding,
			"mal_return",
			(index) => `mal_output_${index}`,
			"",
			false,
		).filter((group) => resourceIndexes(group).length === 0).length;
		const transactional = this.#transactionalResults(binding, callable === undefined);
		const results = transactional ? "&mal_results" : undefined;
		// A transaction kept only for callback reentry, or for an enclosing conversion's
		// claims, is skipped when neither applies.
		const reentryChecked =
			transactional &&
			callable === undefined &&
			this.#commitsDirectly(binding, true, false);
		if (reentryChecked) locals.push("uint64_t mal_reentries = mal_ffi_reentries(vm);");
		if (discardCount > 0 && !transactional)
			locals.push(
				`MalFfiDiscardedHandle mal_discarded[${discardCount}];`,
				`MalFfiDiscards mal_discards = { .items = mal_discarded, .capacity = ${discardCount} };`,
			);
		if (transactional)
			locals.push(
				`MalFfiResultClaim mal_result_claims[${Math.max(claimCount, 1)}];`,
				`MalValue mal_result_handles[${2 * Math.max(claimCount, 1)}];`,
				"MalFfiResults mal_results;",
			);
		const body: Array<string> = [];
		/** Buffers resolve last: nothing may run JavaScript between them and the call. */
		const buffers: Array<string> = [];
		/** Kept callbacks, then the arguments that route to them, after the buffers. */
		const keeps: Array<string> = [];
		const kept: Array<string> = [];
		const commits: Array<string> = [];
		const callbackStarts: Array<string> = [];
		const callbackReturns: Array<string> = [];
		const replacedIndexes = new Set<number>();
		const keptArgument = (index: number): boolean => {
			const entry = binding.arguments[index];
			const value =
				entry?.kind === "input" ? binding.params[entry.param]?.value : undefined;
			return value?.kind === "callback" && keptCallback(value);
		};
		const cleanup: Array<string> = [];
		let scratchInputs = 0;
		const strings: Array<string> = [];
		const trampolines: Array<string> = [];
		const compoundInputs = this.#compoundInputs(binding);
		const inputs = compoundInputs ? "&mal_inputs" : "nullptr";
		if (compoundInputs) locals.push("MalFfiInputs mal_inputs;");
		const effects = bindingEffects(this.#plan, binding);
		const runsJavaScript = effects.input || effects.native || effects.cleanup;
		// Cleanup callbacks need the same rooted inputs as callbacks during native execution.
		const callsBack = effects.native || effects.cleanup;
		const borrowString = (type: CType): boolean => {
			const pointer = resolveCType(this.#model, type);
			if (pointer.kind !== "pointer") return false;
			const target = resolveCType(this.#model, pointer.to);
			return (
				!runsJavaScript &&
				!callsBack &&
				binding.outputs.length === 0 &&
				["undefined", "integer", "float", "boolean"].includes(binding.returns.kind) &&
				"const" in target &&
				target.const === true
			);
		};
		const argument = (param: number) =>
			`mal_argc > ${String(param)} ? mal_args[${String(param)}] : mal_ffi_undefined()`;
		binding.params.forEach((param, index) => {
			locals.push(
				`static const MalFfiSite mal_site_${String(index)} = { ${cString(siteName)}, ${cString(param.name)}, nullptr };`,
			);
		});
		locals.push(
			`static const MalFfiSite mal_site_result = { ${cString(siteName)}, "result", nullptr };`,
			"(void) mal_site_result;",
		);
		const countOf = (counted: number): { index: number; type: CType } | undefined => {
			const index = binding.arguments.findIndex(
				(entry) => entry.kind === "count" && entry.of.includes(counted),
			);
			return index < 0 ? undefined : { index, type: declaration.params[index]!.type };
		};
		const setCount = (
			counted: number,
			count: string,
			site: string,
			into: Array<string>,
		) => {
			const target = countOf(counted);
			const entry = target === undefined ? undefined : binding.arguments[target.index];
			if (target === undefined || entry?.kind !== "count") return;
			const output = entry.output;
			// A count the function updates lives in an output local it gets the address of.
			const type = output === undefined ? target.type : binding.outputs[output]!.type;
			into.push(
				`if (!mal_ffi_check_count(vm, (size_t) (${count}), ${entry.bits}, ${entry.signed}, ${site})) goto mal_done;`,
				...(entry.of.length > 1
					? [
							`if (mal_count_set_${target.index} && (uint64_t) mal_argument_${target.index} != (uint64_t) (${count})) { mal_ffi_expected(vm, ${site}, "a length matching the other arguments sharing this count"); goto mal_done; }`,
							`mal_count_set_${target.index} = true;`,
						]
					: []),
				...(output === undefined
					? [
							`mal_argument_${String(target.index)} = (${localDeclaration(type, "")}) (${count});`,
						]
					: [
							`mal_output_${String(output)} = (${localDeclaration(type, "")}) (${count});`,
							`mal_argument_${String(target.index)} = &mal_output_${String(output)};`,
						]),
			);
		};
		binding.arguments.forEach((entry, index) => {
			const param = declaration.params[index]!;
			const local = `mal_argument_${String(index)}`;
			const resolved = resolveCType(this.#model, param.type);
			if (binding.global?.access === "set" && resolved.kind === "array") {
				const storage = globalArrayStorage(binding);
				locals.push(`__typeof__((${storage}){0} + 0) ${local} = nullptr;`);
				body.push(
					`${local} = mal_ffi_allocate_storage(1, sizeof(${storage}), _Alignof(${storage}));`,
					`if (${local} == nullptr) { mal_ffi_out_of_memory(vm); goto mal_done; }`,
				);
				cleanup.push(`free(${local});`);
			} else if (!constArguments.has(index))
				locals.push(`${localDeclaration(param.type, local)};`);
			const pointee = resolved.kind === "pointer" ? resolved.to : param.type;
			switch (entry.kind) {
				case "count":
					if (entry.of.length > 1) locals.push(`bool mal_count_set_${index} = false;`);
					if (entry.output !== undefined) {
						locals.push(
							`${localDeclaration(pointee, `mal_output_${String(entry.output)}`)} = {};`,
						);
						body.push(`${local} = &mal_output_${String(entry.output)};`);
					}
					return;
				case "result-count":
					locals.push(`${localDeclaration(pointee, "mal_count")} = {};`);
					body.push(`${local} = &mal_count;`);
					return;
				case "constant":
					if (entry.sizeLimit !== undefined)
						locals.push(
							`static_assert(${entry.expression} <= UINT64_C(${entry.sizeLimit}), "C type size exceeds parameter range");`,
						);
					body.push(`${local} = ${entry.expression};`);
					return;
				case "callback-data":
					if (keptArgument(entry.of))
						kept.push(`${local} = mal_kept_${String(entry.of)};`);
					else body.push(`${local} = &mal_callback_${String(entry.of)};`);
					return;
				case "callback-release":
					kept.push(
						`${local} = mal_kept_${String(entry.of)} == nullptr ? nullptr : mal_ffi_release;`,
					);
					return;
				case "end":
					// Set once every input converts; see endPointers.
					return;
				case "out":
				case "inout": {
					const output = `mal_output_${String(entry.output)}`;
					if (binding.outputs[entry.output]!.capacity !== undefined) {
						const site =
							entry.kind === "inout" ? `&mal_site_${entry.param}` : "&mal_site_result";
						const prepared = this.#callerArray(
							binding,
							entry,
							index,
							"",
							entry.kind === "inout" ? argument(entry.param) : undefined,
							inputs,
							site,
							"goto mal_done;",
						);
						locals.push(...prepared.declarations);
						const into = entry.kind === "inout" ? body : buffers;
						into.push(...prepared.lengthLines);
						if (entry.kind === "inout") setCount(index, prepared.length, site, into);
						into.push(...prepared.lines);
						cleanup.push(prepared.cleanup);
						return;
					}

					if (constOutputs.has(entry.output)) {
						locals.push(
							`typeof_unqual(${localDeclaration(pointee, "")}) *${output} = nullptr;`,
						);
						const native = this.#fresh("native_output");
						const input =
							entry.kind === "inout" ? binding.params[entry.param]!.value : undefined;
						if (entry.kind === "inout" && input?.kind !== "array")
							body.push(
								...this.read(
									binding.params[entry.param]!.value,
									pointee,
									argument(entry.param),
									native,
									`&mal_site_${entry.param}`,
									"goto mal_done;",
									strings,
									true,
									inputs,
									false,
									true,
								),
							);
						body.push(
							`${output} = mal_ffi_allocate_storage(1, sizeof(*${output}), _Alignof(__typeof__(*${output})));`,
							`if (${output} == nullptr) { mal_ffi_out_of_memory(vm); goto mal_done; }`,
							...(entry.kind === "inout" && input?.kind !== "array"
								? [`__builtin_memcpy(${output}, &${native}, sizeof(${native}));`]
								: []),
							`${local} = ${output};`,
						);
						if (entry.kind === "inout" && input?.kind === "array")
							body.push(
								...this.read(
									input,
									pointee,
									argument(entry.param),
									outputValue(entry.output),
									`&mal_site_${entry.param}`,
									"goto mal_done;",
									strings,
									true,
									inputs,
									false,
									true,
								),
							);
						cleanup.push(`free(${output});`);
						return;
					}
					locals.push(`${localDeclaration(pointee, output)} = {};`);
					if (entry.kind === "inout") {
						const value = binding.params[entry.param]!.value;
						if (value.kind === "string" && value.counted) {
							const text = this.#fresh("string");
							const site = `&mal_site_${String(entry.param)}`;
							strings.push(text);
							body.push(
								`if (!mal_ffi_to_string(vm, ${argument(entry.param)}, ${value.nullable}, MAL_FFI_STRING_COUNTED, ${site}, &${text})) goto mal_done;`,
								`${output} = (${localDeclaration(pointee, "")}) ${text}.data;`,
							);
							setCount(index, `${text}.length`, site, body);
						} else
							body.push(
								...this.read(
									binding.params[entry.param]!.value,
									pointee,
									argument(entry.param),
									output,
									`&mal_site_${String(entry.param)}`,
									"goto mal_done;",
									strings,
									true,
									inputs,
								),
							);
					}
					body.push(`${local} = &${output};`);
					return;
				}
				case "input": {
					const value = binding.params[entry.param]!.value;
					if (
						(value.kind === "record" ||
							value.kind === "union" ||
							value.kind === "tagged") &&
						constArguments.has(index)
					) {
						body.push(
							...this.read(
								value,
								param.type,
								argument(entry.param),
								local,
								`&mal_site_${String(entry.param)}`,
								"goto mal_done;",
								strings,
								true,
								inputs,
								false,
								true,
							),
						);
						return;
					}
					const site = `&mal_site_${String(entry.param)}`;
					const source = argument(entry.param);
					const bounded =
						binding.global?.access === "set" ? binding.global.bounded : undefined;
					if (bounded !== undefined) {
						const capacity = `sizeof(${globalArrayStorage(binding)})`;
						if (bounded.format === "string") {
							const text = this.#fresh("string");
							strings.push(text);
							body.push(
								`if (!mal_ffi_to_string(vm, ${source}, false, MAL_FFI_STRING_BORROW, ${site}, &${text})) goto mal_done;`,
								`if (${text}.length >= ${capacity}) { mal_ffi_expected(vm, ${site}, "UTF-8 text shorter than the declared array capacity"); goto mal_done; }`,
								`__builtin_memset(${local}, 0, ${capacity});`,
								`__builtin_memcpy(${local}, ${text}.data, ${text}.length);`,
							);
						} else {
							const bytes = this.#fresh("bytes");
							const length = this.#fresh("length");
							locals.push(`void *${bytes};`, `size_t ${length};`);
							body.push(
								`if (!mal_ffi_to_bytes(vm, ${source}, false, false, ${site}, &${bytes}, &${length}, nullptr)) goto mal_done;`,
								`if (${length} != ${capacity}) { mal_ffi_expected(vm, ${site}, "bytes matching the declared array capacity"); goto mal_done; }`,
								`__builtin_memcpy(${local}, ${bytes}, ${capacity});`,
							);
						}
						return;
					}
					if (value.kind === "string" && value.counted) {
						const text = this.#fresh("string");
						strings.push(text);
						body.push(
							`if (!mal_ffi_to_string(vm, ${source}, ${value.nullable}, MAL_FFI_STRING_COUNTED${borrowString(param.type) ? " | MAL_FFI_STRING_BORROW" : ""}, ${site}, &${text})) goto mal_done;`,
							`${local} = (${localDeclaration(param.type, "")}) ${text}.data;`,
						);
						setCount(index, `${text}.length`, site, body);
						return;
					}
					if (value.kind === "bytes") {
						locals.push(
							`void *mal_bytes_${String(index)};`,
							`size_t mal_bytes_length_${String(index)};`,
						);
						// Buffers convert after every getter, so only a callback could detach one.
						const pin = callsBack ? `&mal_pin_${String(index)}` : "nullptr";
						if (callsBack) {
							locals.push(`void *mal_pin_${String(index)} = nullptr;`);
							cleanup.push(`mal_ffi_unpin(mal_pin_${String(index)});`);
						}
						buffers.push(
							`if (!mal_ffi_to_bytes(vm, ${source}, ${value.nullable}, ${value.writable === true}, ${site}, &mal_bytes_${String(index)}, &mal_bytes_length_${String(index)}, ${pin})) goto mal_done;`,
							`${local} = (${localDeclaration(param.type, "")}) mal_bytes_${String(index)};`,
						);
						setCount(index, `mal_bytes_length_${String(index)}`, site, buffers);
						return;
					}
					if (value.kind === "callback" && keptCallback(value)) {
						const { lifetime } = value;
						const trampoline =
							lifetime.kind === "replaced"
								? `mal_ffi_replacement_callback_${String(name.length)}_${name}_${String(index)}`
								: `mal_ffi_callback_${name}_${String(index)}`;
						const context = `mal_kept_${String(index)}`;
						const replaced = `mal_ffi_replaced_${name}_${String(index)}`;
						const transaction = `mal_replacement_${String(index)}`;
						// A setter without user data tells its registrations apart by lane.
						const lanes = lifetime.kind === "replaced" && value.route.kind === "key";
						if (lifetime.kind === "replaced")
							trampolines.push("", `static MalFfiReplaced ${replaced};`);
						else if (lifetime.kind === "completion")
							trampolines.push("", `static char ${replaced};`);
						if (lanes) {
							for (const lane of [0, 1])
								trampolines.push(
									...this.#trampoline(
										`${trampoline}_${String(lane)}`,
										value,
										name,
										replaced,
										lane,
									),
								);
						} else
							trampolines.push(...this.#trampoline(trampoline, value, name, replaced));
						locals.push(`MalFfiCallback *${context} = nullptr;`);
						body.push(
							`if (!mal_ffi_to_function(vm, ${source}, ${value.nullable}, ${site})) goto mal_done;`,
						);
						// Kept last, after every conversion that can fail, so a failed call
						// never leaves a function rooted that no library holds.
						keeps.push(
							`if ((${source}) != mal_ffi_null()) {`,
							`\t${context} = ${value.thread !== undefined ? "mal_ffi_keep_queued" : "mal_ffi_keep"}(vm, ${source});`,
							`\tif (${context} == nullptr) goto mal_done;`,
							...this.#retainCallbackOwners(
								binding,
								context,
								argument,
								inputs,
								"goto mal_done;",
								"&mal_result",
								owner === undefined ? undefined : "mal_owner",
								registrationOwner(lifetime),
							).map((line) => `\t${line}`),
							"}",
						);
						const functionPointer = `${context} == nullptr ? nullptr : ${lanes ? `(${transaction}.lane == 0 ? ${trampoline}_0 : ${trampoline}_1)` : trampoline}`;
						kept.push(
							...(value.record === undefined
								? [`${local} = ${functionPointer};`]
								: callbackRecord(
										local,
										value.record,
										functionPointer,
										`(void *) ${context}`,
									)),
						);
						if (lifetime.kind === "completion") {
							keeps.push(
								`if (!mal_ffi_close_prepare(vm, ${context}, ${argument(lifetime.param)}, &${replaced}, ${site})) goto mal_done;`,
							);
							commits.push(
								`mal_ffi_close_commit(${context}, &mal_handle_pin_${String(lifetime.key)}, false);`,
							);
							callbackStarts.push(`mal_ffi_close_start(${context});`);
						}
						if (lifetime.kind === "replaced") {
							const key = lifetime.key;
							replacedIndexes.add(index);
							locals.push(`MalFfiReplacement ${transaction} = {};`);
							keeps.push(
								`if (!mal_ffi_replace_prepare(vm, &${replaced}, ${key === undefined ? "nullptr" : `(void *) mal_argument_${String(key)}`}, ${context}, &${transaction})) goto mal_done;`,
							);
							// Close completion must snapshot this registration in its lifetime cutoff.
							commits.unshift(`mal_ffi_replace_commit(&${transaction});`);
							if (value.returnLifetime === "registration")
								callbackReturns.push(`mal_ffi_replace_return(&${transaction});`);
							cleanup.push(
								`if (${transaction}.site == nullptr) mal_ffi_release(${context});`,
								`mal_ffi_replace_finish(&${transaction});`,
							);
						}
						return;
					}
					if (value.kind === "callback") {
						const trampoline = `mal_ffi_callback_${name}_${String(index)}`;
						// Without user data the call publishes its callback in a per-thread
						// slot, restoring the previous one for calls nested in a callback.
						const slot = value.params.includes("data")
							? undefined
							: `mal_ffi_scoped_${name}_${String(index)}`;
						if (slot !== undefined)
							trampolines.push("", `static _Thread_local MalFfiCallback *${slot};`);
						trampolines.push(...this.#trampoline(trampoline, value, name, slot));
						locals.push(`MalFfiCallback mal_callback_${String(index)} = {};`);
						if (value.returnLifetime !== undefined)
							cleanup.push(
								`mal_ffi_callback_results_free(&mal_callback_${String(index)});`,
							);
						if (slot !== undefined) {
							locals.push(`MalFfiCallback *mal_scoped_${String(index)} = ${slot};`);
							cleanup.push(`${slot} = mal_scoped_${String(index)};`);
						}
						body.push(
							`if (!mal_ffi_to_function(vm, ${source}, ${value.nullable}, ${site})) goto mal_done;`,
							`mal_ffi_callback_init(&mal_callback_${String(index)}, vm, ${source});`,
							...(slot === undefined
								? []
								: [`${slot} = &mal_callback_${String(index)};`]),
							...(value.record === undefined
								? [
										`${local} = ${value.nullable ? `(${source}) == mal_ffi_null() ? nullptr : ` : ""}${trampoline};`,
									]
								: callbackRecord(
										local,
										value.record,
										trampoline,
										`&mal_callback_${String(index)}`,
									)),
						);
						return;
					}
					// Const members prohibit the assignments used by inline array staging.
					if (
						value.kind === "sequence" &&
						(this.#immutableRecord(value.element) ||
							(value.of.kind === "array" && this.#constStorage(value.element)))
					) {
						const elements = `mal_elements_${index}`;
						const length = `mal_length_${index}`;
						const position = this.#fresh("index");
						const element = this.#fresh("element");
						const native = this.#fresh("native_element");
						locals.push(
							`${pointerDeclaration(value.element, elements)} = nullptr;`,
							`int32_t ${length};`,
						);
						cleanup.push(`free(${elements});`);
						body.push(
							`if (!mal_ffi_to_array_length(vm, ${source}, ${value.nullable}, ${site}, &${length})) goto mal_done;`,
							`static_assert(sizeof(*${elements}) % _Alignof(__typeof__(*${elements})) == 0, "FFI array stride must preserve C alignment");`,
							`if (${length} > 0) {`,
							`\t${elements} = mal_ffi_allocate_storage((size_t) ${length}, sizeof(*${elements}), _Alignof(__typeof__(*${elements})));`,
							`\tif (${elements} == nullptr) { mal_ffi_out_of_memory(vm); goto mal_done; }`,
							"}",
							`for (int32_t ${position} = 0; ${position} < ${length}; ${position}++) {`,
							`\tMalValue ${element};`,
							`\tif (!mal_ffi_element(vm, ${source}, ${position}, ${length}, ${site}, &${element})) goto mal_done;`,
							...this.read(
								value.of,
								value.element,
								element,
								value.of.kind === "array" ? `${elements}[${position}]` : native,
								site,
								"goto mal_done;",
								strings,
								false,
								inputs,
								false,
								true,
							).map((line) => `\t${line}`),
							...(value.of.kind === "array"
								? []
								: [
										`\t__builtin_memcpy(&${elements}[${position}], &${native}, sizeof(${native}));`,
									]),
							"}",
							`${local} = (${localDeclaration(param.type, "")}) ${elements};`,
						);
						setCount(index, length, site, body);
						return;
					}
					if (value.kind === "sequence") {
						const elements = `mal_elements_${String(index)}`;
						const length = `mal_length_${String(index)}`;
						const view = binding.params[entry.param]!.view;
						const converted: Array<string> = [];
						const position = this.#fresh("index");
						const element = this.#fresh("element");
						// Each string element needs its own copy; the frame's string buffers hold one value each.
						const texts = value.of.kind === "string";
						const elementType = resolveCType(this.#model, value.element);
						const numeric = bulkNumericElements(value.of, elementType);
						if (numeric !== undefined && scratchInputs++ === 0)
							locals.push("MalFfiScratch *mal_scratch = nullptr;");
						const storageName = `mal_storage_${String(index)}`;
						// Reusing a heap snapshot's unused inline buffer keeps small calls off scratch setup.
						const storage = numeric === undefined ? storageName : `${storageName}.values`;
						locals.push(
							`${pointerDeclaration(value.element, elements)} = nullptr;`,
							`int32_t ${length} = 0;`,
							...(numeric !== undefined
								? [
										`union { __typeof__(*${elements}) values[MAL_FFI_ARRAY_INLINE / sizeof(*${elements})]; MalFfiScratch scratch; } ${storageName};`,
										'static_assert(sizeof(MalFfiScratch) <= MAL_FFI_ARRAY_INLINE, "FFI scratch metadata must fit unused inline storage");',
									]
								: [
										`alignas(_Alignof(__typeof__(*${elements})) <= MAL_FFI_ARRAY_INLINE ? _Alignof(__typeof__(*${elements})) : _Alignof(max_align_t)) unsigned char ${storage}[MAL_FFI_ARRAY_INLINE];`,
									]),
							`static_assert(sizeof(*${elements}) % _Alignof(__typeof__(*${elements})) == 0, "FFI array stride must preserve C alignment");`,
						);
						const textArena = `mal_texts_${String(index)}`;
						if (texts) {
							locals.push(`MalFfiTexts ${textArena} = {};`);
							cleanup.push(`mal_ffi_texts_free(&${textArena});`);
						}
						cleanup.push(
							`if (${elements} != nullptr && (void *) ${elements} != (void *) ${storage}) ${numeric === undefined ? `free(${elements})` : `mal_ffi_scratch_free(mal_scratch, ${elements})`};`,
						);
						const text = this.#fresh("text");
						// Arrays of records with immediate fields read every element in one call.
						const elementRecord =
							value.of.kind === "record" ? this.#record(value.of.name) : undefined;
						const bulk =
							elementRecord === undefined || !immediateRecord(elementRecord)
								? undefined
								: {
										name: elementRecord.name,
										fields: String(elementRecord.fields.length),
										values: `mal_values_${String(index)}`,
										storage: `mal_value_storage_${String(index)}`,
										inline: "64",
									};
						if (bulk !== undefined) {
							locals.push(
								`MalValue ${bulk.storage}[${bulk.inline}];`,
								`MalValue *${bulk.values} = nullptr;`,
							);
							cleanup.push(
								`if (${bulk.values} != ${bulk.storage}) free(${bulk.values});`,
							);
						}
						const sequential = [
							`for (int32_t ${position} = 0; ${position} < ${length}; ${position}++) {`,
							`\tMalValue ${element};`,
							`\tif (!mal_ffi_element(vm, ${source}, ${position}, ${length}, ${site}, &${element})) goto mal_done;`,
							...(texts
								? [
										`\tchar *${text};`,
										`\tif (!mal_ffi_texts_add(vm, &${textArena}, ${element}, ${site}, &${text})) goto mal_done;`,
										`\t${elements}[${position}] = ${text};`,
									]
								: this.read(
										value.of,
										value.element,
										element,
										`${elements}[${position}]`,
										site,
										"goto mal_done;",
										strings,
										false,
										inputs,
									).map((line) => `\t${line}`)),
							"}",
						];
						converted.push(
							`if (!mal_ffi_to_array_length(vm, ${source}, ${value.nullable}, ${site}, &${length})) goto mal_done;`,
							`if (${length} > 0 && _Alignof(__typeof__(*${elements})) <= MAL_FFI_ARRAY_INLINE && (size_t) ${length} <= sizeof(${storage}) / sizeof(*${elements})) {`,
							`\t${elements} = (void *) ${storage};`,
							`} else if (${length} > 0) {`,
							...(numeric !== undefined
								? [
										`\tif (mal_scratch == nullptr) { ${storageName}.scratch = (MalFfiScratch) {0}; mal_scratch = &${storageName}.scratch; }`,
									]
								: []),
							`\t${elements} = ${numeric === undefined ? `mal_ffi_calloc_storage((size_t) ${length}, sizeof(*${elements}), _Alignof(__typeof__(*${elements})))` : `mal_ffi_scratch_allocate(vm, mal_scratch, (size_t) ${length}, sizeof(*${elements}), _Alignof(__typeof__(*${elements})), mal_scratch_inputs)`};`,
							`\tif (${elements} == nullptr) { mal_ffi_out_of_memory(vm); goto mal_done; }`,
							"}",
							...(bulk === undefined
								? numeric !== undefined
									? [
											`if (!(${numeric(source, length, elements)})) {`,
											...sequential.map((line) => `\t${line}`),
											"}",
										]
									: sequential
								: [
										`if (${bulk.fields === "0" ? "true" : `(size_t) ${length} <= ${bulk.inline} / ${bulk.fields}`}) ${bulk.values} = ${bulk.storage};`,
										`else if (${length} > 0) {`,
										`\t${bulk.values} = mal_ffi_allocate_storage((size_t) ${length}, sizeof(MalValue) * ${bulk.fields}, _Alignof(MalValue));`,
										`\tif (${bulk.values} == nullptr) { mal_ffi_out_of_memory(vm); goto mal_done; }`,
										"}",
										`if (${length} > 0 && mal_ffi_try_record_elements(vm, ${source}, ${length}, &mal_ffi_record_${bulk.name}, ${bulk.values})) {`,
										`\tfor (int32_t ${position} = 0; ${position} < ${length}; ${position}++) {`,
										`\t\tif (!mal_ffi_fields_${bulk.name}(vm, ${bulk.values} + (size_t) ${position} * ${bulk.fields}, ${site}, &${elements}[${position}])) goto mal_done;`,
										"\t}",
										"} else {",
										...sequential.map((line) => `\t${line}`),
										"}",
									]),
							`${local} = (${localDeclaration(param.type, "")}) ${elements};`,
						);
						setCount(index, length, site, converted);
						if (view === undefined) body.push(...converted);
						else {
							const selected = `mal_numeric_view_${index}`;
							const data = `mal_numeric_data_${index}`;
							const pin = callsBack ? `&mal_numeric_pin_${index}` : "nullptr";
							locals.push(`bool ${selected};`, `const void *${data};`);
							if (callsBack) {
								locals.push(`void *mal_numeric_pin_${index} = nullptr;`);
								cleanup.push(`mal_ffi_unpin(mal_numeric_pin_${index});`);
							}
							// The view-only body leaves its unused copy path for the C compiler to drop.
							body.push(
								...(views
									? [`${selected} = true;`]
									: [
											`${selected} = mal_ffi_is_typed_array(${source});`,
											`if (!${selected}) {`,
											...converted.map((line) => `\t${line}`),
											"}",
										]),
							);
							buffers.push(
								`if (${selected}) {`,
								`if (!mal_ffi_to_numeric_view(vm, ${source}, MAL_FFI_NUMERIC_${view.slice(0, -5).toUpperCase()}, sizeof(*${local}), _Alignof(__typeof__(*${local})), ${String(binding.params[entry.param]!.writable === true)}, ${site}, &${data}, &${length}, ${pin})) goto mal_done;`,
								`${local} = (${localDeclaration(param.type, "")}) ${data};`,
							);
							setCount(index, length, site, buffers);
							buffers.push("}");
						}
						return;
					}
					if (
						value.kind === "handle" &&
						(runsJavaScript ||
							constArguments.has(index) ||
							binding.closes === entry.param ||
							binding.initializes?.param === entry.param ||
							this.managedFamily(value.name))
					) {
						// Pinned, so JavaScript that runs during the call cannot close it under C.
						const handle = this.#handle(value.name);
						const pointer = `mal_handle_${String(index)}`;
						const pin = `mal_handle_pin_${String(index)}`;
						locals.push(`void *${pointer};`, `void *${pin} = nullptr;`);
						const managed = this.managedFamily(value.name);
						cleanup.push(
							...(managed
								? [`mal_ffi_end_handle_use(vm, ${pin}, &mal_result, ${site}, true);`]
								: []),
							`mal_ffi_unpin_handle(${pin});`,
						);
						body.push(
							`if (!mal_ffi_to_handle(vm, ${source}, &mal_ffi_type_${value.name}, ${value.nullable}, ${site}, &${pointer}, &${pin})) goto mal_done;`,
							...(managed
								? [
										`if (!mal_ffi_begin_handle_use(vm, ${pin}, &mal_result, ${site})) goto mal_done;`,
									]
								: []),
							...(binding.closes === entry.param
								? [
										`if (!mal_ffi_begin_handle_close(vm, ${pin}, false, ${site})) goto mal_done;`,
									]
								: []),
							value.pass === "copy"
								? `${constArguments.has(index) ? localDeclaration(param.type, local) : local} = *(${handle.spelling} *) ${pointer};`
								: `${local} = (${localDeclaration(param.type, "")}) ${pointer};`,
						);
						if (binding.initializes?.param === entry.param) {
							locals.push("bool mal_init_started = false;");
							buffers.push(
								`if (!mal_ffi_begin_handle_initialization(vm, ${pin}, &mal_ffi_type_${value.name}, false, ${site})) goto mal_done;`,
								"mal_init_started = true;",
							);
						}
						return;
					}
					body.push(
						...this.read(
							value,
							param.type,
							source,
							local,
							site,
							"goto mal_done;",
							strings,
							true,
							inputs,
							borrowString(param.type),
						),
					);
					return;
				}
			}
		});
		const call = `${callable === undefined ? declaration.name : "mal_target"}(${declaration.params.map((_, index) => `mal_argument_${String(index)}`).join(", ")})`;
		const closing =
			binding.closes === undefined ? undefined : binding.params[binding.closes]!.value;
		const success =
			closing?.kind === "handle"
				? this.#handle(closing.name).destroy?.success
				: undefined;
		const closes =
			binding.closes === undefined
				? []
				: [
						`mal_ffi_finish_handle_close(${argument(binding.closes)}, ${success === undefined ? "true" : `mal_return == (${success})`});`,
					];
		const initialization = binding.initializes;
		if (scratchInputs > 0) {
			locals.push(`enum { mal_scratch_inputs = ${scratchInputs} };`);
			cleanup.push(
				"if (mal_scratch != nullptr && mal_scratch->data != nullptr) mal_ffi_scratch_release(vm, mal_scratch);",
			);
		}
		const initialized =
			initialization === undefined
				? []
				: [
						`mal_ffi_finish_handle_initialization(${argument(initialization.param)}, ${initialization.success === undefined ? "true" : `mal_return == (${initialization.success})`});`,
						"mal_init_started = false;",
					];
		const count = countValue(binding, binding.resultCount);
		const after: Array<string> = [];
		const releases = this.#releaseCopiedResults(
			this.#resultReleases(binding, "mal_return", outputValue),
		);
		const claims = transactional
			? this.#resultClaims(binding, "mal_return", outputValue)
			: [];
		// A kept callback the library never received goes back if the C call never ran.
		const keptIndexes = binding.arguments.flatMap((_, index) =>
			keptArgument(index) && !replacedIndexes.has(index) ? [index] : [],
		);
		if (keptIndexes.length > 0) {
			locals.push("bool mal_called = false;");
			cleanup.push(
				...keptIndexes.map(
					(index) => `if (!mal_called) mal_ffi_release(mal_kept_${String(index)});`,
				),
			);
		}
		const enter = [
			...(keptIndexes.length > 0 ? ["mal_called = true;"] : []),
			...(callsBack ? ["if (mal_framed) mal_ffi_collectable_begin(vm);"] : []),
		];
		const leave = callsBack
			? ["if (mal_framed) mal_ffi_collectable_end(vm);", "else mal_ffi_direct_leave(vm);"]
			: [];
		if (binding.returns.kind === "undefined") {
			after.push(
				...enter,
				`${call};`,
				...initialized,
				...callbackReturns,
				...leave,
				...closes,
				...claims,
			);
		} else if (
			binding.global?.access === "get" &&
			resolveCType(this.#model, binding.global.declaration.type).kind === "array"
		) {
			locals.push(`${globalArrayStorage(binding)} *mal_return = nullptr;`);
			const bounded = binding.global.bounded;
			const produce =
				bounded?.format === "bytes"
					? ["mal_result = mal_ffi_from_bytes(vm, mal_return, sizeof(*mal_return));"]
					: bounded?.format === "string"
						? [
								"const char *mal_terminator = __builtin_memchr(mal_return, 0, sizeof(*mal_return));",
								'if (mal_terminator == nullptr) { mal_ffi_expected(vm, &mal_site_result, "NUL-terminated UTF-8 within the declared array capacity"); goto mal_done; }',
								"mal_result = mal_ffi_from_string_length(vm, (const char *) mal_return, (size_t) (mal_terminator - (const char *) mal_return));",
							]
						: this.#produce(binding.returns, "(*mal_return)", "mal_result");
			after.push(
				`mal_return = mal_ffi_allocate_storage(1, sizeof(*mal_return), _Alignof(${globalArrayStorage(binding)}));`,
				"if (mal_return == nullptr) { mal_ffi_out_of_memory(vm); goto mal_done; }",
				`${declaration.name}(mal_return);`,
				...produce,
			);
			cleanup.push("free(mal_return);");
		} else {
			const returnDeclaration =
				binding.returns.kind === "callable"
					? `${binding.returns.targetType} mal_return`
					: localDeclaration(declaration.returns, "mal_return");
			const initialize = this.#immutableRecord(declaration.returns);
			if (!initialize) locals.push(`${returnDeclaration};`);
			const owned = this.#owned(
				binding.returns,
				"mal_return",
				"mal_result",
				count,
				"&mal_site_result",
				callsBack,
				"&mal_discards",
				results,
			);
			const record = intoRecord(binding);
			// Without reentry nothing is pending, and a handle that cannot be created
			// releases the resource it would have owned.
			const direct = !reentryChecked
				? []
				: binding.returns.kind === "handle" && this.#takesOwnership(binding.returns)
					? [`mal_result = ${this.write(binding.returns, "mal_return")};`]
					: this.#owned(
							binding.returns,
							"mal_return",
							"mal_result",
							count,
							"&mal_site_result",
							callsBack,
							"&mal_discards",
							undefined,
						);
			after.push(
				...enter,
				`${initialize ? returnDeclaration : "mal_return"} = ${call};`,
				...initialized,
				...callbackReturns,
				...leave,
				...closes,
				...(reentryChecked
					? [
							binding.returns.kind === "handle" && this.#takesOwnership(binding.returns)
								? "if (mal_ffi_reentries(vm) == mal_reentries && !mal_ffi_results_pending(vm)) {"
								: "if (mal_ffi_reentries(vm) == mal_reentries) {",
							...direct.map((line) => `\t${line}`),
							"} else {",
							...claims.map((line) => `\t${line}`),
							...owned.map((line) => `\t${line}`),
							"}",
						]
					: claims),
				...(reentryChecked
					? []
					: record === undefined
						? owned
						: [
								// A compiled caller's stack object takes the fields instead of a new object.
								"if (mal_into != nullptr) {",
								`\tif (${callsBack ? "!mal_ffi_threw(vm) && " : ""}mal_ffi_fill_${record}(vm, mal_return, mal_slots, false${hasOwnedRecordFields(binding.returns, this.#plan) ? `, ${results ?? "nullptr"}` : ""})) mal_ffi_stack_record(vm, &mal_ffi_record_${record}, mal_into, mal_slots);`,
								"} else {",
								...owned.map((line) => `\t${line}`),
								"}",
							]),
			);
		}
		if (binding.outputs.length > 0) {
			const fields = [
				...(binding.returns.kind === "undefined" ? [] : ["result"]),
				...binding.outputs.map((output) => output.name),
			];
			const first = fields.length - binding.outputs.length;
			locals.push(
				`static const char *const mal_output_fields[] = { ${fields.map(cString).join(", ")} };`,
				`static MalFfiRecordType mal_output_type = { mal_output_fields, ${String(fields.length)}, 0, nullptr };`,
			);
			after.push(
				`MalValue mal_outputs[${String(fields.length)}] = { ${first === 1 ? "mal_result" : "0"} };`,
				"MalFfiRoots mal_output_roots;",
				`mal_ffi_root(&mal_output_roots, mal_outputs, ${String(fields.length)});`,
			);
			binding.outputs.forEach((output, index) => {
				after.push(
					...this.#output(
						binding,
						index,
						outputValue(index),
						`mal_outputs[${String(first + index)}]`,
						"",
						results,
					),
				);
			});
			after.push(
				...releases,
				"if (!mal_ffi_threw(vm)) {",
				// A compiled caller's stack object takes the fields instead of a new object.
				"\tif (mal_into != nullptr) {",
				"\t\t__builtin_memcpy(mal_slots, mal_outputs, sizeof(mal_outputs));",
				"\t\tmal_ffi_stack_record(vm, &mal_output_type, mal_into, mal_slots);",
				"\t} else mal_result = mal_ffi_new_record(vm, &mal_output_type, mal_outputs);",
				"}",
				"mal_ffi_unroot(&mal_output_roots);",
				"if (mal_ffi_threw(vm)) mal_result = mal_ffi_undefined();",
			);
		} else after.push(...releases);
		const viewDispatch =
			views || callable !== undefined || viewParameters(binding).length === 0
				? []
				: [
						`\tif (${viewsSelected(binding, (index) => `(mal_argc > ${String(index)} ? mal_args[${String(index)}] : mal_ffi_undefined())`)}) return mal_ffi_call_${name}_views(vm, mal_args, mal_argc, true${hasInto(binding) ? ", nullptr, nullptr" : ""});`,
					];
		const shared = [
			"",
			// The body, shared by the function object (framed: the call counts as a native
			// frame, so collection needs lifting around callbacks) and the direct entry.
			`static inline MalValue mal_ffi_call_${views ? `${name}_views` : name}(MalVm *vm, const MalValue *mal_args, int32_t mal_argc, bool mal_framed${hasInto(binding) ? ", void *mal_into, MalValue *mal_slots" : ""}${callable === undefined ? "" : `, MalFfiTarget_${callable.name} mal_target`}${owner === undefined ? "" : ", void *mal_owner_pin, MalValue mal_owner"}) {`,
			"\t(void) vm;",
			"\t(void) mal_args;",
			"\t(void) mal_argc;",
			"\t(void) mal_framed;",
			...(owner === undefined ? [] : ["\t(void) mal_owner;"]),
			"\tMalValue mal_result = mal_ffi_undefined();",
			...(binding.returns.kind === "array"
				? [
						"\tMalFfiRoots mal_result_roots;",
						"\tmal_ffi_root(&mal_result_roots, &mal_result, 1);",
					]
				: []),
			...strings.flatMap((temporary) => [
				`\tMalFfiString ${temporary};`,
				`\t${temporary}.data = nullptr;`,
			]),
			...locals.map((line) => `\t${line}`),
			...(transactional
				? [
						`\tmal_ffi_results_init(&mal_results, mal_result_claims, mal_result_handles, ${Math.max(claimCount, 1)});`,
					]
				: []),
			...(compoundInputs
				? ["\tmal_ffi_inputs_init(&mal_inputs, &mal_result, false);"]
				: []),
			...(owner === undefined
				? []
				: [
						"\tif (!mal_ffi_begin_handle_use(vm, mal_owner_pin, &mal_result, &mal_site_result)) goto mal_done;",
					]),
			...body.map((line) => `\t${line}`),
			...this.#resultGuards(binding, "goto mal_done;").map((line) => `\t${line}`),
			...buffers.map((line) => `\t${line}`),
			...extentChecks(
				binding,
				(index) => `mal_argument_${String(index)}`,
				(index) =>
					binding.params[(binding.arguments[index] as { param: number }).param]!.value
						.kind === "bytes"
						? `mal_bytes_length_${String(index)}`
						: `mal_length_${String(index)}`,
				"goto mal_done;",
			).map((line) => `\t${line}`),
			...endPointers(binding, (index) => `mal_argument_${String(index)}`).map(
				(line) => `\t${line}`,
			),
			...keeps.map((line) => `\t${line}`),
			...kept.map((line) => `\t${line}`),
			...commits.map((line) => `\t${line}`),
			...callbackStarts.map((line) => `\t${line}`),
			...after.map((line) => `\t${line}`),
			"\tgoto mal_done;",
			"mal_done:",
			...(initialization === undefined
				? []
				: [
						`\tif (mal_init_started) mal_ffi_finish_handle_initialization(${argument(initialization.param)}, false);`,
					]),
			...strings.map((temporary) => `\tmal_ffi_string_release(&${temporary});`),
			...cleanup.map((line) => `\t${line}`),
			...(compoundInputs
				? ["\tmal_ffi_inputs_release(vm, &mal_inputs, &mal_site_result, true);"]
				: []),
			...(owner === undefined
				? []
				: [
						"\tmal_ffi_end_handle_use(vm, mal_owner_pin, &mal_result, &mal_site_result, true);",
						"\tmal_ffi_unpin_handle(mal_owner_pin);",
					]),
			...(transactional
				? [
						"\tmal_ffi_results_finish(vm, &mal_results);",
						"\tif (mal_ffi_threw(vm)) mal_result = mal_ffi_undefined();",
					]
				: []),
			...(binding.returns.kind === "array"
				? ["\tmal_ffi_unroot(&mal_result_roots);"]
				: []),
			"\treturn mal_result;",
			"}",
		];
		if (views) return shared;
		return [
			...trampolines,
			...shared,
			"",
			`static MalValue mal_ffi_function_${name}(MalVm *vm, MalValue mal_this, const MalValue *mal_args, int32_t mal_argc, MalValue mal_new_target, MalValue mal_callee) {`,
			"\t(void) mal_this;",
			"\t(void) mal_new_target;",
			"\t(void) mal_callee;",
			...viewDispatch,
			...(callable === undefined
				? []
				: [
						`\tMalFfiTarget_${callable.name} mal_target;`,
						...(owner === undefined
							? []
							: ["\tvoid *mal_owner_pin = nullptr;", "\tMalValue mal_owner;"]),
						`\tstatic const MalFfiSite mal_site = { ${cString(callable.site)}, "callee", nullptr };`,
						`\tif (!mal_ffi_callable_target(vm, mal_callee, mal_ffi_function_${name}, &mal_target, sizeof(mal_target), ${owner === undefined ? "nullptr, nullptr, nullptr" : `&mal_ffi_type_${owner}, &mal_owner_pin, &mal_owner`}, &mal_site)) return mal_ffi_undefined();`,
					]),
			`\treturn mal_ffi_call_${name}(vm, mal_args, mal_argc, true${hasInto(binding) ? ", nullptr, nullptr" : ""}${callable === undefined ? "" : ", mal_target"}${owner === undefined ? "" : ", mal_owner_pin, mal_owner"});`,
			"}",
		];
	}

	/**
	 * The export that runs a binding's C call on a worker thread: its function converts
	 * the arguments into a context, then `mal_ffi_async` runs the call and completes the
	 * returned promise with the converted result on the VM thread. Handles and buffers
	 * stay pinned, and their objects reachable, until then.
	 */
	asyncFunction(binding: BoundFunction, exported: string): Array<string> {
		const name = binding.name;
		const declaration = binding.declaration;
		const constArguments = this.#constArguments(binding);
		const constOutputs = this.#constOutputs(binding);
		const outputValue = (index: number): string =>
			constOutputs.has(index)
				? `(*mal_ctx->mal_output_${index})`
				: `mal_ctx->mal_output_${index}`;
		const initializeReturn = this.#immutableRecord(declaration.returns);
		const returnValue = initializeReturn
			? "(*mal_ctx->mal_return)"
			: "mal_ctx->mal_return";
		const context = `MalFfiAsync_${name}`;
		const callbacks: Array<{
			readonly index: number;
			readonly slot?: string;
			readonly retained: boolean;
			readonly replacement?: string;
			readonly closeKey?: number;
			readonly registrationResult: boolean;
		}> = [];
		const claimCount = this.#resultResources(
			binding,
			"mal_return",
			(index) => `mal_output_${index}`,
			"",
			false,
		).filter((group) => resourceIndexes(group).length === 0).length;
		const transactional = this.#transactionalResults(binding);
		const results = transactional ? "&mal_results" : undefined;
		const callbackArguments: Array<string> = [];
		const trampolines: Array<string> = [];
		const discard = (value: JsResult, expression: string): Array<string> => {
			if (value.kind !== "handle" || value.ownership.kind !== "owned") return [];
			const handle = this.#handle(value.name);
			if (handle.destroy === undefined) return [];
			return handle.representation === "struct"
				? [`mal_ffi_destroy_${handle.name}(&(${expression}));`]
				: [
						`if (mal_ffi_discard_claim(nullptr, &mal_ctx->mal_discards, &mal_ffi_type_${handle.name}, (void *) (${expression}), ${value.fresh === true})) mal_ffi_destroy_${handle.name}((void *) (${expression}));`,
					];
		};
		const resourceGroups = this.#resultResources(
			binding,
			returnValue,
			outputValue,
			"mal_ctx->",
		);
		const pointerResults = resourceGroups.length > 0;
		const nativeDisposals = [
			...this.#discardResources(
				resourceGroups,
				"nullptr",
				"&mal_ctx->mal_discards",
				this.#resultFreshHints(binding, returnValue, outputValue, "mal_ctx->"),
			),
			...[
				{ value: binding.returns, expression: returnValue },
				...binding.outputs.map((output, index) => ({
					value: output.value,
					expression: outputValue(index),
				})),
			].flatMap(({ value, expression }) =>
				value.kind === "handle" && this.#handle(value.name).representation === "struct"
					? discard(value, expression)
					: [],
			),
			...this.#resultReleases(binding, returnValue, outputValue),
		];

		const tracksRun =
			binding.closes !== undefined ||
			binding.initializes !== undefined ||
			nativeDisposals.length > 0 ||
			binding.params.some(
				({ value }) => value.kind === "callback" && keptCallback(value),
			);
		const fields: Array<string> = [];
		if (pointerResults) fields.push("MalFfiDiscards mal_discards;");
		if (tracksRun) fields.push("bool mal_ran;");
		if (nativeDisposals.length > 0) fields.push("bool mal_result_observed;");
		const body: Array<string> = [];
		/** Buffers resolve last: nothing may run JavaScript between them and the call. */
		const buffers: Array<string> = [];
		const locals: Array<string> = [];
		const pins: Array<string> = [];
		/** What the context owns beyond its strings: array copies and their texts. */
		const frees: Array<string> = [];
		const strings: Array<string> = [];
		const compoundInputs = this.#compoundInputs(binding);
		const inputs = compoundInputs ? "&mal_ctx->mal_inputs" : "nullptr";
		const closing =
			binding.closes === undefined ? undefined : binding.params[binding.closes]!.value;
		const closeSuccess =
			closing?.kind === "handle"
				? this.#handle(closing.name).destroy?.success
				: undefined;
		if (binding.closes !== undefined)
			fields.push("MalValue mal_closing;", "bool mal_close_started;");
		if (binding.initializes !== undefined)
			fields.push("MalValue mal_initializing;", "bool mal_init_started;");
		if (compoundInputs) fields.push("MalFfiInputs mal_inputs;");
		const managedHandles = binding.arguments.some((entry) => {
			if (entry.kind !== "input") return false;
			const value = binding.params[entry.param]!.value;
			return value.kind === "handle" && this.managedFamily(value.name);
		});
		if (managedHandles) locals.push("bool mal_validate = false;");
		if (
			managedHandles ||
			compoundInputs ||
			this.#resultGuards(binding, "").length > 0 ||
			binding.outputs.some((output) => output.capacity !== undefined)
		)
			locals.push(
				`static const MalFfiSite mal_site_result = { ${cString(exported)}, "result", nullptr };`,
			);
		let kept = 0;
		const argument = (param: number) =>
			`mal_argc > ${String(param)} ? mal_args[${String(param)}] : mal_ffi_undefined()`;
		// Errors name the export the program called.
		binding.params.forEach((param, index) => {
			locals.push(
				`static const MalFfiSite mal_site_${String(index)} = { ${cString(exported)}, ${cString(param.name)}, nullptr };`,
			);
		});
		const setCount = (
			counted: number,
			count: string,
			site: string,
			into = buffers,
		): void => {
			const index = binding.arguments.findIndex(
				(entry) => entry.kind === "count" && entry.of.includes(counted),
			);
			const entry = index < 0 ? undefined : binding.arguments[index];
			if (entry?.kind !== "count") return;
			const output = entry.output;
			const type =
				output === undefined
					? declaration.params[index]!.type
					: binding.outputs[output]!.type;
			into.push(
				`if (!mal_ffi_check_count(vm, (size_t) (${count}), ${entry.bits}, ${entry.signed}, ${site})) goto mal_failed;`,
				...(entry.of.length > 1
					? [
							`if (mal_count_set_${index} && (uint64_t) mal_ctx->mal_argument_${index} != (uint64_t) (${count})) { mal_ffi_expected(vm, ${site}, "a length matching the other arguments sharing this count"); goto mal_failed; }`,
							`mal_count_set_${index} = true;`,
						]
					: []),
				...(output === undefined
					? [
							`mal_ctx->mal_argument_${String(index)} = (${localDeclaration(type, "")}) (${count});`,
						]
					: [
							`mal_ctx->mal_output_${String(output)} = (${localDeclaration(type, "")}) (${count});`,
							`mal_ctx->mal_argument_${String(index)} = &mal_ctx->mal_output_${String(output)};`,
						]),
			);
		};
		binding.arguments.forEach((entry, index) => {
			const param = declaration.params[index]!;
			const target = `mal_ctx->mal_argument_${String(index)}`;
			fields.push(
				`${localDeclaration(constArguments.has(index) ? { kind: "pointer", to: param.type } : param.type, `mal_argument_${String(index)}`)};`,
			);
			const resolved = resolveCType(this.#model, param.type);
			const pointee = resolved.kind === "pointer" ? resolved.to : param.type;
			switch (entry.kind) {
				case "count":
					if (entry.of.length > 1) locals.push(`bool mal_count_set_${index} = false;`);
					if (entry.output !== undefined) {
						fields.push(
							`${localDeclaration(pointee, `mal_output_${String(entry.output)}`)};`,
						);
						body.push(`${target} = &mal_ctx->mal_output_${String(entry.output)};`);
					}
					return;
				case "result-count":
					fields.push(`${localDeclaration(pointee, "mal_count")};`);
					body.push(`${target} = &mal_ctx->mal_count;`);
					return;
				case "constant":
					if (entry.sizeLimit !== undefined)
						locals.push(
							`static_assert(${entry.expression} <= UINT64_C(${entry.sizeLimit}), "C type size exceeds parameter range");`,
						);
					body.push(`${target} = ${entry.expression};`);
					return;
				case "callback-data":
					callbackArguments.push(
						`${target} = mal_ctx->mal_callback_${String(entry.of)};`,
					);
					return;
				case "callback-release":
					callbackArguments.push(
						`${target} = mal_ctx->mal_callback_${String(entry.of)} == nullptr ? nullptr : mal_ffi_release;`,
					);
					return;
				case "end":
					return;
				case "out":
				case "inout": {
					const output = `mal_output_${String(entry.output)}`;
					if (binding.outputs[entry.output]!.capacity !== undefined) {
						const site =
							entry.kind === "inout" ? `&mal_site_${entry.param}` : "&mal_site_result";
						const prepared = this.#callerArray(
							binding,
							entry,
							index,
							"mal_ctx->",
							entry.kind === "inout" ? argument(entry.param) : undefined,
							inputs,
							site,
							"goto mal_failed;",
						);
						fields.push(...prepared.declarations);
						const into = entry.kind === "inout" ? body : buffers;
						into.push(...prepared.lengthLines);
						if (entry.kind === "inout") setCount(index, prepared.length, site, into);
						into.push(...prepared.lines);
						frees.push(prepared.cleanup);
						return;
					}

					if (constOutputs.has(entry.output)) {
						fields.push(`typeof_unqual(${localDeclaration(pointee, "")}) *${output};`);
						const storage = `mal_ctx->${output}`;
						const native = this.#fresh("native_output");
						const input =
							entry.kind === "inout" ? binding.params[entry.param]!.value : undefined;
						if (entry.kind === "inout" && input?.kind !== "array")
							body.push(
								...this.read(
									binding.params[entry.param]!.value,
									pointee,
									argument(entry.param),
									native,
									`&mal_site_${entry.param}`,
									"goto mal_failed;",
									strings,
									true,
									inputs,
									false,
									true,
								),
							);
						body.push(
							`${storage} = mal_ffi_allocate_storage(1, sizeof(*${storage}), _Alignof(__typeof__(*${storage})));`,
							`if (${storage} == nullptr) { mal_ffi_out_of_memory(vm); goto mal_failed; }`,
							...(entry.kind === "inout" && input?.kind !== "array"
								? [`__builtin_memcpy(${storage}, &${native}, sizeof(${native}));`]
								: []),
							`${target} = ${storage};`,
						);
						if (entry.kind === "inout" && input?.kind === "array")
							body.push(
								...this.read(
									input,
									pointee,
									argument(entry.param),
									outputValue(entry.output),
									`&mal_site_${entry.param}`,
									"goto mal_failed;",
									strings,
									true,
									inputs,
									false,
									true,
								),
							);
						frees.push(`free(${storage});`);
						return;
					}
					fields.push(`${localDeclaration(pointee, output)};`);
					if (entry.kind === "inout") {
						const value = binding.params[entry.param]!.value;
						if (value.kind === "string" && value.counted) {
							const text = this.#fresh("string");
							const site = `&mal_site_${String(entry.param)}`;
							strings.push(text);
							body.push(
								`if (!mal_ffi_to_string(vm, ${argument(entry.param)}, ${value.nullable}, MAL_FFI_STRING_COUNTED, ${site}, &${text})) goto mal_failed;`,
								`mal_ctx->${output} = (${localDeclaration(pointee, "")}) ${text}.data;`,
							);
							setCount(index, `${text}.length`, site);
						} else
							body.push(
								...this.read(
									binding.params[entry.param]!.value,
									pointee,
									argument(entry.param),
									`mal_ctx->${output}`,
									`&mal_site_${String(entry.param)}`,
									"goto mal_failed;",
									strings,
									true,
									inputs,
								),
							);
					}
					body.push(`${target} = &mal_ctx->${output};`);
					return;
				}
				case "input": {
					const value = binding.params[entry.param]!.value;
					const site = `&mal_site_${String(entry.param)}`;
					const source = argument(entry.param);
					if (
						(value.kind === "record" ||
							value.kind === "union" ||
							value.kind === "tagged") &&
						constArguments.has(index)
					) {
						const native = this.#fresh("native_argument");
						body.push(
							...this.read(
								value,
								param.type,
								source,
								native,
								site,
								"goto mal_failed;",
								strings,
								true,
								inputs,
								false,
								true,
							),
							`${target} = mal_ffi_allocate_storage(1, sizeof(${native}), _Alignof(__typeof__(${native})));`,
							`if (${target} == nullptr) { mal_ffi_out_of_memory(vm); goto mal_failed; }`,
							`__builtin_memcpy(${target}, &${native}, sizeof(${native}));`,
						);
						frees.push(`free(${target});`);
						return;
					}
					if (value.kind === "callback") {
						const { lifetime } = value;
						const trampoline =
							lifetime.kind === "replaced"
								? `mal_ffi_async_replacement_callback_${String(name.length)}_${name}_${String(index)}`
								: `mal_ffi_async_callback_${name}_${String(index)}`;
						const field = `mal_callback_${String(index)}`;
						const slot =
							value.route.kind === "scope"
								? `mal_ffi_async_scoped_${name}_${String(index)}`
								: undefined;
						callbacks.push({
							index,
							retained: keptCallback(value),
							registrationResult: value.returnLifetime === "registration",
							...(lifetime.kind === "completion" ? { closeKey: lifetime.key } : {}),
							...(lifetime.kind === "replaced"
								? { replacement: `mal_replacement_${String(index)}` }
								: {}),
							...(slot === undefined ? {} : { slot }),
						});
						fields.push(`MalFfiCallback *${field};`);
						const replacement = `mal_replacement_${String(index)}`;
						const replacedSite = `mal_ffi_replaced_${name}_${String(index)}`;
						const lanes = lifetime.kind === "replaced" && value.route.kind === "key";
						if (lifetime.kind === "replaced")
							fields.push(`MalFfiReplacement ${replacement};`);
						if (slot !== undefined)
							trampolines.push("", `static _Thread_local MalFfiCallback *${slot};`);
						// Worker threads call even a call-scoped callback, which waits for the VM.
						for (const lane of lanes ? [0, 1] : [0])
							trampolines.push(
								...this.#trampoline(
									lanes ? `${trampoline}_${String(lane)}` : trampoline,
									value,
									exported,
									lifetime.kind === "replaced" || lifetime.kind === "completion"
										? replacedSite
										: slot,
									lane,
									true,
									value.thread ?? "wait",
								),
							);
						body.push(
							`if (!mal_ffi_to_function(vm, ${source}, ${value.nullable}, ${site})) goto mal_failed;`,
						);
						buffers.push(
							`if ((${source}) != mal_ffi_null()) {`,
							`\tmal_ctx->${field} = mal_ffi_keep_queued(vm, ${source});`,
							`\tif (mal_ctx->${field} == nullptr) goto mal_failed;`,
							...(lifetime.kind === "call"
								? []
								: this.#retainCallbackOwners(
										binding,
										`mal_ctx->${field}`,
										argument,
										inputs,
										"goto mal_failed;",
										"mal_ctx",
										undefined,
										registrationOwner(lifetime),
									).map((line) => `\t${line}`)),
							"}",
						);
						callbackArguments.push(
							...(lifetime.kind === "completion"
								? [
										`if (!mal_ffi_close_prepare(vm, mal_ctx->${field}, ${argument(lifetime.param)}, &${replacedSite}, ${site})) goto mal_failed;`,
									]
								: []),
							...(lifetime.kind === "replaced"
								? [
										`if (!mal_ffi_replace_prepare(vm, &${replacedSite}, ${lifetime.key === undefined ? "nullptr" : `(void *) mal_ctx->mal_argument_${String(lifetime.key)}`}, mal_ctx->${field}, &mal_ctx->${replacement})) goto mal_failed;`,
									]
								: []),
							`${target} = mal_ctx->${field} == nullptr ? nullptr : ${lanes ? `(mal_ctx->${replacement}.lane == 0 ? ${trampoline}_0 : ${trampoline}_1)` : trampoline};`,
						);
						return;
					}
					if (value.kind === "string" && value.counted) {
						const text = this.#fresh("string");
						strings.push(text);
						body.push(
							`if (!mal_ffi_to_string(vm, ${source}, ${value.nullable}, MAL_FFI_STRING_COUNTED, ${site}, &${text})) goto mal_failed;`,
							`${target} = (${localDeclaration(param.type, "")}) ${text}.data;`,
						);
						setCount(index, `${text}.length`, site);
						return;
					}
					if (value.kind === "bytes") {
						const pin = `mal_pin_${String(index)}`;
						fields.push(`void *${pin};`);
						pins.push(`mal_ffi_unpin(mal_ctx->${pin});`);
						locals.push(
							`void *mal_bytes_${String(index)};`,
							`size_t mal_bytes_length_${String(index)};`,
						);
						buffers.push(
							`if (!mal_ffi_to_bytes(vm, ${source}, ${value.nullable}, ${value.writable === true}, ${site}, &mal_bytes_${String(index)}, &mal_bytes_length_${String(index)}, &mal_ctx->${pin})) goto mal_failed;`,
							`mal_keep[${String(kept++)}] = ${source};`,
							`${target} = (${localDeclaration(param.type, "")}) mal_bytes_${String(index)};`,
						);
						setCount(index, `mal_bytes_length_${String(index)}`, site);
						return;
					}
					if (
						value.kind === "sequence" &&
						(this.#immutableRecord(value.element) ||
							(value.of.kind === "array" && this.#constStorage(value.element)))
					) {
						const elements = `mal_elements_${index}`;
						const length = `mal_length_${index}`;
						const position = this.#fresh("index");
						const element = this.#fresh("element");
						const native = this.#fresh("native_element");
						fields.push(
							`${pointerDeclaration(value.element, elements)};`,
							`int32_t ${length};`,
						);
						frees.push(`free(mal_ctx->${elements});`);
						body.push(
							`if (!mal_ffi_to_array_length(vm, ${source}, ${value.nullable}, ${site}, &mal_ctx->${length})) goto mal_failed;`,
							`static_assert(sizeof(*mal_ctx->${elements}) % _Alignof(__typeof__(*mal_ctx->${elements})) == 0, "FFI array stride must preserve C alignment");`,
							`if (mal_ctx->${length} > 0) {`,
							`\tmal_ctx->${elements} = mal_ffi_allocate_storage((size_t) mal_ctx->${length}, sizeof(*mal_ctx->${elements}), _Alignof(__typeof__(*mal_ctx->${elements})));`,
							`\tif (mal_ctx->${elements} == nullptr) { mal_ffi_out_of_memory(vm); goto mal_failed; }`,
							"}",
							`for (int32_t ${position} = 0; ${position} < mal_ctx->${length}; ${position}++) {`,
							`\tMalValue ${element};`,
							`\tif (!mal_ffi_element(vm, ${source}, ${position}, mal_ctx->${length}, ${site}, &${element})) goto mal_failed;`,
							...this.read(
								value.of,
								value.element,
								element,
								value.of.kind === "array" ? `mal_ctx->${elements}[${position}]` : native,
								site,
								"goto mal_failed;",
								strings,
								false,
								inputs,
								false,
								true,
							).map((line) => `\t${line}`),
							...(value.of.kind === "array"
								? []
								: [
										`\t__builtin_memcpy(&mal_ctx->${elements}[${position}], &${native}, sizeof(${native}));`,
									]),
							"}",
							`${target} = (${localDeclaration(param.type, "")}) mal_ctx->${elements};`,
						);
						setCount(index, `mal_ctx->${length}`, site);
						return;
					}
					if (value.kind === "sequence") {
						// The context owns a copy of the elements, since the call outlives this frame.
						const elements = `mal_elements_${String(index)}`;
						const length = `mal_length_${String(index)}`;
						const view = binding.params[entry.param]!.view;
						const converted: Array<string> = [];
						const position = this.#fresh("index");
						const element = this.#fresh("element");
						const texts = value.of.kind === "string";
						const elementType = resolveCType(this.#model, value.element);
						const numeric = bulkNumericElements(value.of, elementType);
						fields.push(
							`${pointerDeclaration(value.element, elements)};`,
							`int32_t ${length};`,
						);
						const textArena = `mal_texts_${String(index)}`;
						if (texts) {
							// The context is zeroed, which leaves the arena empty.
							fields.push(`MalFfiTexts ${textArena};`);
							frees.push(`mal_ffi_texts_free(&mal_ctx->${textArena});`);
						}
						frees.push(`free(mal_ctx->${elements});`);
						converted.push(
							`if (!mal_ffi_to_array_length(vm, ${source}, ${value.nullable}, ${site}, &mal_ctx->${length})) goto mal_failed;`,
							`if (mal_ctx->${length} > 0) {`,
							`static_assert(sizeof(*mal_ctx->${elements}) % _Alignof(__typeof__(*mal_ctx->${elements})) == 0, "FFI array stride must preserve C alignment");`,
							`\tmal_ctx->${elements} = mal_ffi_${numeric === undefined ? "calloc" : "allocate"}_storage((size_t) mal_ctx->${length}, sizeof(*mal_ctx->${elements}), _Alignof(__typeof__(*mal_ctx->${elements})));`,
							`\tif (mal_ctx->${elements} == nullptr) {`,
							"\t\tmal_ffi_out_of_memory(vm);",
							"\t\tgoto mal_failed;",
							"\t}",
							"}",
							...(numeric === undefined
								? []
								: [
										`if (!(${numeric(source, `mal_ctx->${length}`, `mal_ctx->${elements}`)})) {`,
									]),
							`for (int32_t ${position} = 0; ${position} < mal_ctx->${length}; ${position}++) {`,
							`\tMalValue ${element};`,
							`\tif (!mal_ffi_element(vm, ${source}, ${position}, mal_ctx->${length}, ${site}, &${element})) goto mal_failed;`,
							...(texts
								? [
										`\tchar *${element}_text;`,
										`\tif (!mal_ffi_texts_add(vm, &mal_ctx->${textArena}, ${element}, ${site}, &${element}_text)) goto mal_failed;`,
										`\tmal_ctx->${elements}[${position}] = ${element}_text;`,
									]
								: this.read(
										value.of,
										value.element,
										element,
										`mal_ctx->${elements}[${position}]`,
										site,
										"goto mal_failed;",
										strings,
										false,
										inputs,
									).map((line) => `\t${line}`)),
							"}",
							...(numeric === undefined ? [] : ["}"]),
							`${target} = (${localDeclaration(param.type, "")}) mal_ctx->${elements};`,
						);
						if (view === undefined) body.push(...converted);
						else {
							const selected = `mal_numeric_view_${index}`;
							const data = `mal_numeric_data_${index}`;
							locals.push(`bool ${selected};`, `const void *${data};`);
							body.push(
								`${selected} = mal_ffi_is_typed_array(${source});`,
								`if (!${selected}) {`,
								...converted.map((line) => `\t${line}`),
								"}",
							);
							buffers.push(
								`if (${selected}) {`,
								`if (!mal_ffi_to_numeric_view(vm, ${source}, MAL_FFI_NUMERIC_${view.slice(0, -5).toUpperCase()}, sizeof(*mal_ctx->${elements}), _Alignof(__typeof__(*mal_ctx->${elements})), false, ${site}, &${data}, &mal_ctx->${length}, nullptr)) goto mal_failed;`,
								`if (mal_ctx->${length} > 0) {`,
								`\tmal_ctx->${elements} = mal_ffi_allocate_storage((size_t) mal_ctx->${length}, sizeof(*mal_ctx->${elements}), _Alignof(__typeof__(*mal_ctx->${elements})));`,
								`\tif (mal_ctx->${elements} == nullptr) { mal_ffi_out_of_memory(vm); goto mal_failed; }`,
								`\t__builtin_memcpy(mal_ctx->${elements}, ${data}, (size_t) mal_ctx->${length} * sizeof(*mal_ctx->${elements}));`,
								"}",
								`${target} = (${localDeclaration(param.type, "")}) mal_ctx->${elements};`,
								"}",
							);
						}
						setCount(index, `mal_ctx->${length}`, site);
						return;
					}
					if (value.kind === "handle") {
						const handle = this.#handle(value.name);
						const pointer = `mal_handle_${String(index)}`;
						const pin = `mal_handle_pin_${String(index)}`;
						fields.push(`void *${pin};`);
						const managed = this.managedFamily(value.name);
						pins.push(
							...(managed
								? [
										`mal_ffi_end_handle_use(vm, mal_ctx->${pin}, mal_ctx, &mal_site_result, mal_validate);`,
									]
								: []),
							`mal_ffi_unpin_worker_handle(mal_ctx->${pin});`,
						);
						locals.push(`void *${pointer};`);
						body.push(
							`if (!mal_ffi_to_worker_handle(vm, ${source}, &mal_ffi_type_${value.name}, ${value.nullable}, ${site}, &${pointer}, &mal_ctx->${pin})) goto mal_failed;`,
							...(managed
								? [
										`if (!mal_ffi_begin_handle_use(vm, mal_ctx->${pin}, mal_ctx, ${site})) goto mal_failed;`,
									]
								: []),
							`mal_keep[${String(kept++)}] = ${source};`,
							...(constArguments.has(index)
								? [
										`${target} = mal_ffi_allocate_storage(1, sizeof(*${target}), _Alignof(${handle.spelling}));`,
										`if (${target} == nullptr) { mal_ffi_out_of_memory(vm); goto mal_failed; }`,
										`__builtin_memcpy(${target}, ${pointer}, sizeof(*${target}));`,
									]
								: [
										value.pass === "copy"
											? `${target} = *(${handle.spelling} *) ${pointer};`
											: `${target} = (${localDeclaration(param.type, "")}) ${pointer};`,
									]),
						);
						if (constArguments.has(index)) frees.push(`free(${target});`);
						if (binding.closes === entry.param) {
							body.push(`mal_ctx->mal_closing = ${source};`);
							buffers.push(
								`if (!mal_ffi_begin_handle_close(vm, mal_ctx->${pin}, true, ${site})) goto mal_failed;`,
								"mal_ctx->mal_close_started = true;",
							);
						}
						if (binding.initializes?.param === entry.param) {
							body.push(`mal_ctx->mal_initializing = ${source};`);
							buffers.push(
								`if (!mal_ffi_begin_handle_initialization(vm, mal_ctx->${pin}, &mal_ffi_type_${value.name}, true, ${site})) goto mal_failed;`,
								"mal_ctx->mal_init_started = true;",
							);
						}
						return;
					}
					body.push(
						...this.read(
							value,
							param.type,
							source,
							target,
							site,
							"goto mal_failed;",
							strings,
							true,
							inputs,
						),
					);
					return;
				}
			}
		});
		const returns = binding.returns.kind !== "undefined";
		if (returns)
			fields.push(
				`${initializeReturn ? localDeclaration({ kind: "pointer", to: declaration.returns }, "mal_return") : binding.returns.kind === "callable" ? `${binding.returns.targetType} mal_return` : localDeclaration(declaration.returns, "mal_return")};`,
			);
		if (initializeReturn) {
			buffers.push(
				`mal_ctx->mal_return = mal_ffi_allocate_storage(1, sizeof(*mal_ctx->mal_return), _Alignof(${localDeclaration(declaration.returns, "")}));`,
				"if (mal_ctx->mal_return == nullptr) { mal_ffi_out_of_memory(vm); goto mal_failed; }",
			);
			frees.push("free(mal_ctx->mal_return);");
		}
		for (const temporary of strings) fields.push(`MalFfiString ${temporary};`);
		const call = `${declaration.name}(${declaration.params.map((_, index) => `${constArguments.has(index) ? "*" : ""}mal_ctx->mal_argument_${String(index)}`).join(", ")})`;
		const count = countValue(binding, binding.resultCount, "mal_ctx->");
		const releases = this.#releaseCopiedResults(
			this.#resultReleases(binding, returnValue, outputValue),
		);
		const produce: Array<string> = returns
			? this.#owned(
					binding.returns,
					returnValue,
					"mal_result",
					count,
					"&mal_site_result",
					true,
					"&mal_ctx->mal_discards",
					results,
				)
			: [];
		if (binding.outputs.length > 0) {
			const keys = [
				...(returns ? ["result"] : []),
				...binding.outputs.map((output) => output.name),
			];
			const first = keys.length - binding.outputs.length;
			produce.push(
				`static const char *const mal_output_fields[] = { ${keys.map(cString).join(", ")} };`,
				`static MalFfiRecordType mal_output_type = { mal_output_fields, ${String(keys.length)}, 0, nullptr };`,
				`MalValue mal_outputs[${String(keys.length)}] = { ${first === 1 ? "mal_result" : "0"} };`,
				"MalFfiRoots mal_output_roots;",
				`mal_ffi_root(&mal_output_roots, mal_outputs, ${String(keys.length)});`,
				...binding.outputs.flatMap((output, index) =>
					this.#output(
						binding,
						index,
						outputValue(index),
						`mal_outputs[${String(first + index)}]`,
						"mal_ctx->",
						results,
					),
				),
				...releases,
				"if (!mal_ffi_threw(vm)) mal_result = mal_ffi_new_record(vm, &mal_output_type, mal_outputs);",
				"mal_ffi_unroot(&mal_output_roots);",
				"if (mal_ffi_threw(vm)) mal_result = mal_ffi_undefined();",
			);
		} else produce.push(...releases);
		const keep = String(Math.max(kept, 1));
		return [
			"",
			...trampolines,
			`typedef struct ${context} {`,
			...fields.map((line) => `\t${line}`),
			...(fields.length === 0 ? ["\tchar mal_unused;"] : []),
			`} ${context};`,
			"",
			`static void mal_ffi_async_run_${name}(void *mal_data) {`,
			`\t${context} *mal_ctx = mal_data;`,
			"\t(void) mal_ctx;",
			...callbacks.flatMap(({ index, slot }) =>
				slot === undefined
					? []
					: [
							`\tMalFfiCallback *mal_previous_${String(index)} = ${slot};`,
							`\t${slot} = mal_ctx->mal_callback_${String(index)};`,
						],
			),
			...callbacks.flatMap(({ replacement }) =>
				replacement === undefined
					? []
					: [`\tmal_ffi_replace_commit(&mal_ctx->${replacement});`],
			),
			...callbacks.flatMap(({ index, closeKey }) =>
				closeKey === undefined
					? []
					: [`\tmal_ffi_close_start(mal_ctx->mal_callback_${String(index)});`],
			),
			...(initializeReturn
				? [
						`\t${localDeclaration(declaration.returns, "mal_native_return")} = ${call};`,
						"\t__builtin_memcpy(mal_ctx->mal_return, &mal_native_return, sizeof(mal_native_return));",
					]
				: [`\t${returns ? "mal_ctx->mal_return = " : ""}${call};`]),
			...callbacks.flatMap(({ replacement, registrationResult }) =>
				replacement !== undefined && registrationResult
					? [`\tmal_ffi_replace_return(&mal_ctx->${replacement});`]
					: [],
			),
			...callbacks.flatMap(({ index, slot }) =>
				slot === undefined ? [] : [`\t${slot} = mal_previous_${String(index)};`],
			),
			...(tracksRun ? ["\tmal_ctx->mal_ran = true;"] : []),
			"}",
			"",
			`static MalValue mal_ffi_async_complete_${name}(MalVm *vm, void *mal_data, bool mal_ran) {`,
			`\t${context} *mal_ctx = mal_data;`,
			`\tstatic const MalFfiSite mal_site_result = { ${cString(exported)}, "result", nullptr };`,
			"\t(void) mal_site_result;",
			"\tMalValue mal_result = mal_ffi_undefined();",
			...(managedHandles ? ["\tbool mal_validate = mal_ran;"] : []),
			...(binding.initializes === undefined
				? []
				: [
						"\tif (mal_ran && mal_ctx->mal_init_started) {",
						`\t\tmal_ffi_finish_handle_initialization(mal_ctx->mal_initializing, ${binding.initializes.success === undefined ? "true" : `mal_ctx->mal_return == (${binding.initializes.success})`});`,
						"\t\tmal_ctx->mal_init_started = false;",
						"\t}",
					]),
			...pins.map((line) => `\t${line}`),
			...(compoundInputs
				? [
						"\tmal_ffi_inputs_release(vm, &mal_ctx->mal_inputs, &mal_site_result, mal_ran);",
					]
				: []),
			...(binding.closes === undefined
				? []
				: [
						"\tif (mal_ran && mal_ctx->mal_close_started) {",
						`\t\tmal_ffi_finish_handle_close(mal_ctx->mal_closing, ${closeSuccess === undefined ? "true" : `mal_ctx->mal_return == (${closeSuccess})`});`,
						"\t\tmal_ctx->mal_close_started = false;",
						"\t}",
					]),
			"\tif (!mal_ran) return mal_result;",
			...(transactional
				? [
						`\tMalFfiResultClaim mal_result_claims[${Math.max(claimCount, 1)}];`,
						`\tMalValue mal_result_handles[${2 * Math.max(claimCount, 1)}];`,
						"\tMalFfiResults mal_results;",
						`\tmal_ffi_results_init(&mal_results, mal_result_claims, mal_result_handles, ${Math.max(claimCount, 1)});`,
						...this.#resultClaims(binding, returnValue, outputValue, "mal_ctx->").map(
							(line) => `\t${line}`,
						),
					]
				: []),
			...(nativeDisposals.length === 0 ? [] : ["\tmal_ctx->mal_result_observed = true;"]),
			...produce.map((line) => `\t${line}`),
			"\tgoto mal_done;",
			"mal_done:",
			...(transactional
				? [
						"\tmal_ffi_results_finish(vm, &mal_results);",
						"\tif (mal_ffi_threw(vm)) mal_result = mal_ffi_undefined();",
					]
				: []),
			"\treturn mal_result;",
			"}",
			"",
			`static void mal_ffi_async_release_${name}(void *mal_data) {`,
			`\t${context} *mal_ctx = mal_data;`,
			...(binding.initializes === undefined
				? []
				: [
						// Executor release precedes heap finalization even when delivery detached while C ran.
						`\tif (mal_ctx->mal_init_started) mal_ffi_finish_handle_initialization(mal_ctx->mal_initializing, mal_ctx->mal_ran${binding.initializes.success === undefined ? "" : ` && mal_ctx->mal_return == (${binding.initializes.success})`});`,
					]),
			...(binding.closes === undefined
				? []
				: [
						`\tif (mal_ctx->mal_close_started) mal_ffi_finish_handle_close(mal_ctx->mal_closing, mal_ctx->mal_ran${closeSuccess === undefined ? "" : ` && mal_ctx->mal_return == (${closeSuccess})`});`,
					]),
			...(nativeDisposals.length === 0
				? []
				: [
						"\tif (mal_ctx->mal_ran && !mal_ctx->mal_result_observed) {",
						...nativeDisposals.map((line) => `\t\t${line}`),
						"\t}",
					]),
			...strings.map((temporary) => `\tmal_ffi_string_release(&mal_ctx->${temporary});`),
			...frees.map((line) => `\t${line}`),
			...callbacks.map(({ index, retained, replacement }) =>
				replacement === undefined
					? `\t${retained ? "if (!mal_ctx->mal_ran) " : ""}mal_ffi_release(mal_ctx->mal_callback_${String(index)});`
					: `\tif (mal_ctx->${replacement}.site == nullptr) mal_ffi_release(mal_ctx->mal_callback_${String(index)});\n\tmal_ffi_replace_finish(&mal_ctx->${replacement});`,
			),
			...(pointerResults ? ["\tmal_ffi_discards_finish(&mal_ctx->mal_discards);"] : []),
			"\tfree(mal_ctx);",
			"}",
			"",
			// String conversions name their temporaries; these live in the context.
			...strings.map((temporary) => `#define ${temporary} (mal_ctx->${temporary})`),
			`static MalValue mal_ffi_function_${exported}(MalVm *vm, MalValue mal_this, const MalValue *mal_args, int32_t mal_argc, MalValue mal_new_target, MalValue mal_callee) {`,
			"\t(void) mal_this;",
			"\t(void) mal_new_target;",
			"\t(void) mal_callee;",
			...locals.map((line) => `\t${line}`),
			`\t${context} *mal_ctx = mal_ffi_calloc_storage(1, sizeof(*mal_ctx), _Alignof(${context}));`,
			"\tif (mal_ctx == nullptr) {",
			"\t\tmal_ffi_out_of_memory(vm);",
			"\t\treturn mal_ffi_rejected(vm);",
			"\t}",
			`\tMalValue mal_keep[${keep}] = {};`,
			"\tMalFfiRoots mal_keep_roots;",
			`\tmal_ffi_root(&mal_keep_roots, mal_keep, ${keep});`,
			"\tMalValue mal_promise = mal_ffi_undefined();",
			...(compoundInputs
				? ["\tmal_ffi_inputs_init(&mal_ctx->mal_inputs, mal_ctx, true);"]
				: []),
			...(pointerResults
				? [
						`\tif (!mal_ffi_discards_init(vm, &mal_ctx->mal_discards, nullptr, 0)) goto mal_failed;`,
					]
				: []),
			...body.map((line) => `\t${line}`),
			...this.#resultGuards(binding, "goto mal_failed;").map((line) => `\t${line}`),
			...buffers.map((line) => `\t${line}`),
			...extentChecks(
				binding,
				(index) => `mal_ctx->mal_argument_${String(index)}`,
				(index) =>
					binding.params[(binding.arguments[index] as { param: number }).param]!.value
						.kind === "bytes"
						? `mal_bytes_length_${String(index)}`
						: `mal_ctx->mal_length_${String(index)}`,
				"goto mal_failed;",
			).map((line) => `\t${line}`),
			...endPointers(binding, (index) => `mal_ctx->mal_argument_${String(index)}`).map(
				(line) => `\t${line}`,
			),
			...callbackArguments.map((line) => `\t${line}`),
			...callbacks.flatMap(({ index, closeKey }) =>
				closeKey === undefined
					? []
					: [
							`\tmal_ffi_close_commit(mal_ctx->mal_callback_${String(index)}, &mal_ctx->mal_handle_pin_${String(closeKey)}, true);`,
						],
			),
			...(callbacks.length === 0
				? []
				: [
						`\tMalFfiCallback *mal_callbacks[] = { ${callbacks.map(({ index }) => `mal_ctx->mal_callback_${String(index)}`).join(", ")} };`,
					]),
			`\tif (mal_ffi_async(vm, mal_ctx, mal_ffi_async_run_${name}, mal_ffi_async_complete_${name}, mal_ffi_async_release_${name}, mal_keep, ${String(kept)}, ${inputs}, ${callbacks.length === 0 ? "nullptr" : "mal_callbacks"}, ${callbacks.length}, &mal_promise, ${binding.closes !== undefined || binding.params.some(({ value }) => value.kind === "callback" && value.lifetime.kind === "completion")})) {`,
			...(compoundInputs ? ["\t\tmal_ffi_inputs_unroot(&mal_ctx->mal_inputs);"] : []),
			"\t\tmal_ffi_unroot(&mal_keep_roots);",
			"\t\treturn mal_promise;",
			"\t}",
			"mal_failed:",
			...callbacks.flatMap(({ index, closeKey }) =>
				closeKey === undefined
					? []
					: [
							`\tmal_ffi_close_cancel(mal_ctx->mal_callback_${String(index)}, &mal_ctx->mal_handle_pin_${String(closeKey)});`,
						],
			),
			...(compoundInputs
				? ["\tmal_ffi_inputs_release(vm, &mal_ctx->mal_inputs, &mal_site_result, false);"]
				: []),
			...pins.map((line) => `\t${line}`),
			`\tmal_ffi_async_release_${name}(mal_ctx);`,
			"\tmal_ffi_unroot(&mal_keep_roots);",
			"\treturn mal_ffi_rejected(vm);",
			"}",
			...strings.map((temporary) => `#undef ${temporary}`),
		];
	}

	constant(constant: MappedConstant): Array<string> {
		const value = constant.value;
		// A struct handle copies from an lvalue.
		const copies = value.kind === "handle" && value.pass === "copy";
		return [
			`static MalValue mal_ffi_constant_${constant.name}(MalVm *vm) {`,
			"\t(void) vm;",
			...(copies
				? [
						`\t${this.#handle(value.name).spelling} mal_constant = (${constant.name});`,
						`\treturn ${this.write(value, "mal_constant")};`,
					]
				: [`\treturn ${this.write(value, `(${constant.name})`)};`]),
			"}",
		];
	}
}

/** Describe the host ABI without rendering C wrappers. */
export function describeBindingUnit(
	library: string,
	plan: BindingPlan,
): Omit<BindingUnit, "source"> {
	return {
		library,
		specifier: ffiModuleSpecifier(library),
		installer: ffiInstallerSymbol(library),
		exports: [
			...plan.dispatchers.map((dispatch) => dispatch.name),
			...plan.natives.keys(),
			...[...plan.handles.values()].flatMap((handle) =>
				handle.allocator === undefined ? [] : [handle.allocator],
			),
			...plan.functions.flatMap((binding) =>
				binding.async === undefined ? [binding.name] : [binding.name, binding.async],
			),
			...plan.constants.map((constant) => constant.name),
		].sort(byteOrder),
		direct: Object.fromEntries(
			plan.functions.map((binding) => {
				const effects = bindingEffects(plan, binding);
				const scalar = scalarEntry(library, plan, binding);
				const result = directResult(binding);
				const borrows = binding.params.flatMap(({ value }, argument) =>
					value.kind === "record"
						? [
								{
									argument,
									fields: plan.records.get(value.name)!.fields.map((field) => field.name),
								},
							]
						: [],
				);
				const fields = intoFields(binding, plan.records);
				return [
					binding.name,
					{
						symbol: directSymbol(library, binding.name),
						arity: binding.params.length,
						callsUserCode: effects.input || effects.native || effects.cleanup,
						...(scalar === undefined ? {} : { scalar }),
						...(result === undefined ? {} : { result }),
						...(borrows.length === 0 ? {} : { borrows }),
						...(fields === undefined ? {} : { into: { fields } }),
					},
				];
			}),
		),
	};
}

/**
 * Generate the binding for the complete declared surface, or with `selected` for the
 * exports a program reads, from the `reachableBindingPlan` of those exports.
 */
export function generateBindingUnit(
	library: string,
	headers: ReadonlyArray<string>,
	model: CModel,
	plan: BindingPlan,
	selected?: ReadonlySet<string>,
): BindingUnit {
	const writer = new BindingWriter(model, plan);
	const exported = (name: string): boolean =>
		selected === undefined || selected.has(name);
	const { dispatchers, functions: bindings } = plan;
	for (const binding of bindings) {
		for (const param of binding.params) writer.need(param.value, "input");
		for (const output of binding.outputs) writer.need(output.value, "output");
		writer.need(binding.returns, "output");
	}
	for (const constant of plan.constants) writer.need(constant.value, "output");
	for (const handle of plan.handles.values()) {
		for (const field of handle.fields) writer.need(field.value, "output");
	}

	const scalarBindings = bindings.flatMap((binding) => {
		const entry = exported(binding.name)
			? scalarEntry(library, plan, binding)
			: undefined;
		return entry === undefined ? [] : [{ binding, entry }];
	});
	const scalarFunctions = [
		...(scalarBindings.some(
			({ entry }) =>
				entry.result.kind === "number" ||
				entry.parameters.some((type) => type.kind === "number"),
		)
			? [
					// Native storage must preserve the checked entry's NaN bit canonicalization.
					"static inline double mal_ffi_scalar_number(double value) {",
					"\tMalValue bits = mal_ffi_from_number(value);",
					"\t__builtin_memcpy(&value, &bits, sizeof(value));",
					"\treturn value;",
					"}",
				]
			: []),
		...scalarBindings.flatMap(({ binding, entry }) => scalarFunction(binding, entry)),
	];
	const functions = [
		...scalarFunctions,
		...bindings.flatMap((binding) => [
			"",
			...(viewParameters(binding).length === 0
				? []
				: writer.function(binding, undefined, true)),
			// Also emitted for an async twin alone, which shares its static registration
			// state; the C compiler drops the unread static functions.
			...writer.function(binding),
			...(exported(binding.name)
				? directEntry(
						library,
						binding,
						Object.values(bindingEffects(plan, binding)).some(Boolean) ||
							binding.params.some(
								({ value }) =>
									value.kind === "callback" ||
									(value.kind === "handle" && writer.managedFamily(value.name)),
							),
					)
				: []),
			...(binding.async === undefined
				? []
				: writer.asyncFunction(binding, binding.async)),
		]),
	];
	const constants = plan.constants.flatMap((constant) => [
		"",
		...writer.constant(constant),
	]);
	const dispatchFunctions = dispatchers.flatMap((dispatch) => [
		`static MalValue mal_ffi_function_${dispatch.name}(MalVm *vm, MalValue mal_this, const MalValue *mal_args, int32_t mal_argc, MalValue mal_new_target, MalValue mal_callee) {`,
		"\t(void) mal_this; (void) mal_new_target; (void) mal_callee;",
		`\tstatic const MalFfiSite mal_site = { ${cString(dispatch.name)}, "signature", nullptr };`,
		"\tMalFfiString mal_signature = {};",
		"\tif (!mal_ffi_to_string(vm, mal_argc > 0 ? mal_args[0] : mal_ffi_undefined(), false, 0, &mal_site, &mal_signature)) return mal_ffi_undefined();",
		"\tint32_t mal_case = -1;",
		...dispatch.cases.map(
			(binding, index) =>
				`\t${index === 0 ? "" : "else "}if (mal_signature.length == ${String(binding.name.length)} && __builtin_memcmp(mal_signature.data, ${cString(binding.name)}, ${String(binding.name.length)}) == 0) mal_case = ${String(index)};`,
		),
		"\tmal_ffi_string_release(&mal_signature);",
		"\tswitch (mal_case) {",
		...dispatch.cases.flatMap((binding, index) => [
			`\t\tcase ${String(index)}:`,
			`\t\t\tif (mal_argc != ${String(binding.params.length + 1)}) { mal_ffi_expected(vm, &mal_site, "the declared argument count for this signature"); return mal_ffi_undefined(); }`,
			`\t\t\treturn mal_ffi_call_${binding.name}(vm, mal_args + 1, mal_argc - 1, true${hasInto(binding) ? ", nullptr, nullptr" : ""});`,
		]),
		'\t\tdefault: mal_ffi_expected(vm, &mal_site, "a declared variadic signature"); return mal_ffi_undefined();',
		"\t}",
		"}",
	]);
	const exports = [
		...dispatchers.map((dispatch) => ({
			name: dispatch.name,
			entry: `{ ${cString(dispatch.name)}, 1, mal_ffi_function_${dispatch.name}, nullptr }`,
		})),
		...[...plan.natives.keys()].map((name) => ({
			name,
			entry: `{ ${cString(name)}, 0, mal_ffi_native_zero_${name}, nullptr }`,
		})),
		...[...plan.handles.values()].flatMap((handle) =>
			handle.allocator === undefined
				? []
				: [
						{
							name: handle.allocator,
							entry: `{ ${cString(handle.allocator)}, ${handle.trailing === undefined ? "0" : "1"}, mal_ffi_allocate_${handle.allocator}, nullptr }`,
						},
					],
		),
		...bindings.flatMap((binding) =>
			[binding.name, ...(binding.async === undefined ? [] : [binding.async])].map(
				(exported) => ({
					name: exported,
					entry: `{ ${cString(exported)}, ${String(binding.params.length)}, mal_ffi_function_${exported}, nullptr }`,
				}),
			),
		),
		...plan.constants.map((constant) => ({
			name: constant.name,
			entry: `{ ${cString(constant.name)}, 0, nullptr, mal_ffi_constant_${constant.name} }`,
		})),
	]
		.filter((entry) => exported(entry.name))
		.sort((left, right) => byteOrder(left.name, right.name));
	const specifier = ffiModuleSpecifier(library);
	const installer = ffiInstallerSymbol(library);
	const globalArrays = new Set<string>();
	const retainedGlobals = new Set<string>();
	const source = [
		`// Generated binding for ${specifier}.`,
		'#include "mal_ffi.h"',
		"#include <stdlib.h>",
		...headers.map((header) => `#include "${header}"`),
		"",
		...bindings.flatMap((binding) => {
			if (binding.global === undefined) return [];
			const name = binding.global.declaration.name;
			const retained = binding.global.retained;
			if (retained !== undefined) {
				if (retainedGlobals.has(name)) return [];
				retainedGlobals.add(name);
				const prefix = `mal_ffi_global_${name}`;
				const count = retained.count;
				const countName = count?.declaration.name;
				return [
					`static bool ${prefix}_read(void **data, size_t *length) {`,
					`\t*data = (void *) ${name};`,
					...(countName === undefined
						? ["\t*length = 0;"]
						: [
								...(count?.signed === true
									? [`\tif (${countName} < 0) return false;`]
									: []),
								`\tuint64_t count = (uint64_t) ${countName};`,
								"\tif (count > SIZE_MAX) return false;",
								"\t*length = (size_t) count;",
							]),
					"\treturn true;",
					"}",
					`static void ${prefix}_write(void *data, size_t length) {`,
					`\t${name} = (__typeof__(${name})) data;`,
					...(countName === undefined
						? ["\t(void) length;"]
						: [`\t${countName} = (__typeof__(${countName})) length;`]),
					"}",
					`static const MalFfiGlobal ${prefix} = { (const void *) &${name}, ${countName === undefined ? "nullptr" : `(const void *) &${countName}`}, ${prefix}_read, ${prefix}_write, ${String(count?.bits ?? 0)}, ${count?.signed === true ? "true" : "false"}, ${retained.format === "string" ? "true" : "false"} };`,
				];
			}
			const array = resolveCType(model, binding.global.declaration.type);
			if (binding.global.synchronizedCount === true) {
				const helper = binding.declaration.name;
				return [
					`static void ${helper}_read(void *out) { *(__typeof__(${name}) *) out = ${name}; }`,
					`static __typeof__(${name}) ${helper}(void) {`,
					`\t__typeof__(${name}) value;`,
					`\tmal_ffi_read_global_count(${helper}_read, (void *) &value);`,
					"\treturn value;",
					"}",
				];
			}
			if (array.kind === "array") {
				const get = binding.global.access === "get";
				const storage = globalArrayStorage(binding);
				const declarations: Array<string> = [];
				if (!globalArrays.has(name)) {
					globalArrays.add(name);
					const dimensions: Array<number> = [];
					let element: CType = array;
					while (element.kind === "array") {
						dimensions.push(element.length!);
						element = resolveCType(model, element.of);
					}
					declarations.push(
						`typedef __typeof__((0, ${name}${"[0]".repeat(dimensions.length)})) ${storage}${dimensions.map((length) => `[${String(length)}]`).join("")};`,
					);
				}
				const type = get
					? binding.declaration.returns
					: binding.declaration.params[0]!.type;
				const copy = (
					type: CType,
					target: string,
					source: string,
					depth: number,
				): Array<string> => {
					const resolved = resolveCType(model, type);
					if (resolved.kind !== "array") return [`${target} = ${source};`];
					const index = `mal_index_${String(depth)}`;
					return [
						`for (size_t ${index} = 0; ${index} < ${String(resolved.length)}; ${index}++) {`,
						...copy(
							resolved.of,
							`${target}[${index}]`,
							`${source}[${index}]`,
							depth + 1,
						).map((line) => `\t${line}`),
						"}",
					];
				};
				return [
					...declarations,
					`static void ${binding.declaration.name}(${storage}${get ? " *" : " "}mal_value) {`,
					...copy(type, get ? "(*mal_value)" : name, get ? name : "mal_value", 0).map(
						(line) => `\t${line}`,
					),
					"}",
				];
			}
			return [
				binding.global.access === "get"
					? `static __typeof__(${name}) ${binding.declaration.name}(void) { return ${name}; }`
					: `static void ${binding.declaration.name}(__typeof__(${name}) mal_value) { ${name} = mal_value; }`,
			];
		}),
		// Tentative definitions: helpers refer to these before their initializers.
		"static const MalFfiLibrary mal_ffi_library;",
		...[...plan.natives.keys()].map(
			(name) => `static const MalFfiHandleType mal_ffi_type_${name};`,
		),
		...[...plan.handles.keys()].map(
			(name) => `static const MalFfiHandleType mal_ffi_type_${name};`,
		),
		"",
		...writer.callableDeclarations(),
		...writer.nativeTypes(),
		...writer.recordHelpers(),
		...writer.handleTypes(),
		...writer.callableHelpers(),
		...functions,
		...dispatchFunctions,
		...constants,
		"",
		"static const MalFfiExport mal_ffi_exports[] = {",
		...exports.map((entry) => `\t${entry.entry},`),
		"};",
		"",
		"static const MalFfiLibrary mal_ffi_library = {",
		`\t${cString(specifier)},`,
		"\tmal_ffi_exports,",
		`\t${String(exports.length)},`,
		"};",
		"",
		`void ${installer}(MalVm *vm, const MalHostInstallSlot *slots, int32_t count, const MalHostLaunchContext *launch) {`,
		"\t(void) launch;",
		"\tmal_ffi_install(vm, &mal_ffi_library, slots, count);",
		"}",
		"",
	].join("\n");
	return {
		...describeBindingUnit(library, plan),
		exports: exports.map((entry) => entry.name),
		source,
	};
}

/**
 * The resolver that images loaded from the wire format use to find each library's
 * installer by name. It replaces the runtime's empty weak default.
 */
export function generateInstallerRegistry(units: ReadonlyArray<BindingUnit>): string {
	return [
		"// Generated C library installer registry.",
		"#include <string.h>",
		'#include "mal_ffi.h"',
		"",
		...units.map(
			(unit) =>
				`void ${unit.installer}(MalVm *vm, const MalHostInstallSlot *slots, int32_t count, const MalHostLaunchContext *launch);`,
		),
		"",
		"MalFfiInstaller mal_ffi_resolve_installer(const char *name, size_t length) {",
		...units.map(
			(unit) =>
				`\tif (length == ${String(unit.installer.length)} && memcmp(name, ${cString(unit.installer)}, length) == 0) return ${unit.installer};`,
		),
		"\treturn nullptr;",
		"}",
		"",
	].join("\n");
}
