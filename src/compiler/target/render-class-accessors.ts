import type {
	CompilerClassAccessor,
	CompilerClassAccessorComparison,
	CompilerClassAccessorValue,
} from "../shared/compiler-instruction.ts";

/** What a call site passes for one parameter of a class accessor function. */
export type ClassAccessorParameter =
	| { readonly kind: "vm" }
	| { readonly kind: "object" }
	| { readonly kind: "receiver" }
	/** The site's first private cache row; named steps take the following ones in order. */
	| { readonly kind: "rows" }
	| { readonly kind: "argument"; readonly index: number }
	/** A named step's key as a string constant index, which its probe needs on a row miss. */
	| { readonly kind: "name"; readonly stringIndex: number }
	| { readonly kind: "string"; readonly stringIndex: number };

/**
 * One layout method's guarded read as a C function of the receiver and the call's
 * inputs, which returns the method's result or `MAL_CLASS_ACCESSOR_MISS`. Sites guard
 * the callee and the receiver's shape, then call it; on a miss they make their call. String constants are
 * parameters, so the body never names an image index and every site can share it
 * whatever its relocation.
 *
 * The function only loads, compares and returns, so an out-of-line one needs no stack
 * frame. A named read whose cache row misses, or a truth test that needs a call, hands
 * the same inputs to a `_slow` twin that probes and fills the row; rerunning the steps
 * there is safe because none of them has an effect.
 */
export interface ClassAccessorFunction {
	readonly symbol: string;
	readonly parameters: ReadonlyArray<ClassAccessorParameter>;
	/**
	 * Whether every site expands the body, which saves the call and lets a site reuse the
	 * guard of the method load before it. A read path with a named read, whose row miss
	 * calls the slow twin, or with more than one element read stays out of line to bound
	 * the code its sites copy, so each of them costs a guard and one call.
	 */
	readonly inline: boolean;
	/** What a unit whose sites call the function declares: the inline body or a prototype. */
	readonly unitDeclaration: string;
	/**
	 * The externally linked definitions one unit of the program carries: the slow twin
	 * and an out-of-line body. Empty when there are none.
	 */
	readonly sharedDefinition: string;
	/** Every definition as `static`, for a program emitted as a single unit. */
	readonly staticDefinition: string;
}

const COMPARISONS: Readonly<Record<CompilerClassAccessorComparison, string>> = {
	"<": "MAL_CLASS_ACCESSOR_LT",
	"<=": "MAL_CLASS_ACCESSOR_LE",
	">": "MAL_CLASS_ACCESSOR_GT",
	">=": "MAL_CLASS_ACCESSOR_GE",
	"==": "MAL_CLASS_ACCESSOR_EQ",
	"===": "MAL_CLASS_ACCESSOR_EQ",
	"!=": "MAL_CLASS_ACCESSOR_NE",
	"!==": "MAL_CLASS_ACCESSOR_NE",
};

const MISS = "return MAL_CLASS_ACCESSOR_MISS;";
const SYMBOL = "@symbol@";

/** FNV-1a over UTF-16 code units, twice with distinct offsets, as 16 hex digits. */
function contentHash(text: string): string {
	let low = 0x811c9dc5,
		high = 0x050c5d1f;
	for (let index = 0; index < text.length; index++) {
		const unit = text.charCodeAt(index);
		low = Math.imul(low ^ unit, 0x01000193);
		high = Math.imul(high ^ unit, 0x01000193);
	}
	return (
		(low >>> 0).toString(16).padStart(8, "0") + (high >>> 0).toString(16).padStart(8, "0")
	);
}

/**
 * The function computing `accessor`. It is named by its text, so layouts that share a
 * method's read, such as a subclass's inherited one, share one definition.
 */
export function classAccessorFunction(
	accessor: CompilerClassAccessor,
	suffix: string,
): ClassAccessorFunction {
	// Every site of a layout method shares its accessor object, so most calls hit.
	let bySuffix = RENDERED.get(accessor);
	if (bySuffix === undefined)
		RENDERED.set(accessor, (bySuffix = new Map<string, ClassAccessorFunction>()));
	let rendered = bySuffix.get(suffix);
	if (rendered === undefined) bySuffix.set(suffix, (rendered = render(accessor, suffix)));
	return rendered;
}

const RENDERED = new WeakMap<CompilerClassAccessor, Map<string, ClassAccessorFunction>>();

function accessorParameters(
	accessor: CompilerClassAccessor,
): Array<ClassAccessorParameter> {
	const named = accessor.steps.some((step) => step.kind === "named");
	const values: Array<CompilerClassAccessorValue> = [accessor.result];
	for (const step of accessor.steps) {
		switch (step.kind) {
			case "slot":
				break;
			case "named":
				values.push(step.object);
				break;
			case "element":
				values.push(step.object, step.key);
				break;
			case "compare":
				values.push(step.left, step.right);
				break;
			case "require":
				values.push(step.condition);
				break;
			case "select":
				values.push(step.condition, step.consequent, step.alternate);
				break;
		}
	}
	const parameters: Array<ClassAccessorParameter> = [];
	if (named) parameters.push({ kind: "vm" });
	if (accessor.steps.some((step) => step.kind === "slot"))
		parameters.push({ kind: "object" });
	if (values.some((value) => value.kind === "receiver"))
		parameters.push({ kind: "receiver" });
	if (named) parameters.push({ kind: "rows" });
	const argumentIndices = new Set<number>();
	for (const value of values)
		if (value.kind === "argument") argumentIndices.add(value.index);
	for (const index of [...argumentIndices].sort((left, right) => left - right))
		parameters.push({ kind: "argument", index });
	for (const step of accessor.steps)
		if (step.kind === "named")
			parameters.push({ kind: "name", stringIndex: step.stringIndex });
	const strings = new Set<number>();
	for (const value of values) if (value.kind === "string") strings.add(value.stringIndex);
	for (const stringIndex of strings) parameters.push({ kind: "string", stringIndex });
	return parameters;
}

function render(accessor: CompilerClassAccessor, suffix: string): ClassAccessorFunction {
	const parameters = accessorParameters(accessor);
	const strings = parameters.flatMap((parameter) =>
		parameter.kind === "string" ? [parameter.stringIndex] : [],
	);
	let names = 0;
	const declared = parameters.map((parameter) => {
		switch (parameter.kind) {
			case "vm":
				return { type: "MalVm *", name: "vm" };
			case "object":
				return { type: "MalObject *", name: "object" };
			case "receiver":
				return { type: "MalValue ", name: "receiver" };
			case "rows":
				return { type: "MalInlineCache *", name: "rows" };
			case "argument":
				return { type: "MalValue ", name: `a${parameter.index}` };
			case "name":
				return { type: "i32 ", name: `n${names++}` };
			case "string":
				return { type: "MalValue ", name: `k${strings.indexOf(parameter.stringIndex)}` };
		}
	});
	const parameterList =
		declared.map(({ type, name }) => `${type}${name}`).join(", ") || "void";
	const slowCall = `return ${SYMBOL}_slow(${declared.map(({ name }) => name).join(", ")});`;

	const value = (operand: CompilerClassAccessorValue): string => {
		switch (operand.kind) {
			case "receiver":
				return "receiver";
			case "argument":
				return `a${operand.index}`;
			case "step":
				return `s${operand.index}`;
			case "int32":
				return `mal_value_from_i32(${operand.value})`;
			case "string":
				return `k${strings.indexOf(operand.stringIndex)}`;
			case "undefined":
				return "MAL_VALUE_UNDEFINED";
			case "null":
				return "MAL_VALUE_NULL";
		}
	};
	const compares = new Set<number>();
	for (const [index, step] of accessor.steps.entries())
		if (step.kind === "compare") compares.add(index);
	const compared = (operand: CompilerClassAccessorValue): boolean =>
		operand.kind === "step" && compares.has(operand.index);
	const inline =
		!accessor.steps.some((step) => step.kind === "named") &&
		accessor.steps.filter((step) => step.kind === "element").length <= 1;
	let slow = false;
	const int32Tested = new Set<string>();
	// An expanded body takes Int32 element keys and compared Numbers only and leaves any
	// other Number to the site's call, so the copies at the sites carry no double path.
	const int32 = (operands: ReadonlyArray<CompilerClassAccessorValue>): Array<string> => {
		if (!inline) return [];
		const tests = operands
			.filter((operand) => operand.kind !== "int32")
			.map(value)
			.filter((operand) => !int32Tested.has(operand));
		if (tests.length === 0) return [];
		for (const operand of tests) int32Tested.add(operand);
		return [
			`if (!(${tests.map((operand) => `mal_value_is_int32(${operand})`).join(" && ")})) ${MISS}`,
		];
	};
	const body = (fast: boolean): Array<string> => {
		// One storage dispatch serves every slot the read path loads.
		const lines: Array<string> = accessor.steps.some((step) => step.kind === "slot")
			? [
					"const MalValue *fields = (const MalValue *) mal_object_fields_nonempty(object);",
				]
			: [];
		let row = 0,
			key = 0;
		for (const [index, step] of accessor.steps.entries()) {
			const target = `s${index}`;
			switch (step.kind) {
				case "slot":
					lines.push(`MalValue ${target} = fields[${step.slot}];`);
					break;
				case "named":
					lines.push(`MalValue ${target};`);
					if (fast) {
						slow = true;
						lines.push(
							`if (!mal_class_accessor_named_hit(${value(step.object)}, &rows[${row++}], &${target})) ${slowCall}`,
						);
						key++;
					} else
						lines.push(
							`if (!mal_class_accessor_named(vm, ${value(step.object)}, n${key++}, &rows[${row++}], &${target})) ${MISS}`,
						);
					break;
				case "element":
					lines.push(
						`MalValue ${target};`,
						...(fast ? int32([step.key]) : []),
						`if (!mal_class_accessor_element(${value(step.object)}, ${value(step.key)}, &${target})) ${MISS}`,
					);
					break;
				case "compare": {
					const nil = (operand: CompilerClassAccessorValue) =>
						operand.kind === "undefined" || operand.kind === "null";
					const negated = step.operator === "!=" || step.operator === "!==";
					if (nil(step.left) || nil(step.right)) {
						const other = nil(step.right) ? step.left : step.right,
							constant = nil(step.right) ? step.right : step.left;
						const test =
							step.operator === "==" || step.operator === "!="
								? `mal_value_is_nil(${value(other)})`
								: `${value(other)} == ${value(constant)}`;
						lines.push(`bool ${target} = ${negated ? `!(${test})` : test};`);
						break;
					}
					lines.push(
						`bool ${target};`,
						...(fast ? int32([step.left, step.right]) : []),
						`if (!mal_class_accessor_compare(${value(step.left)}, ${value(step.right)}, ${COMPARISONS[step.operator]}, &${target})) ${MISS}`,
					);
					break;
				}
				case "require":
					lines.push(
						compared(step.condition)
							? `if (${step.truthy ? "!" : ""}${value(step.condition)}) ${MISS}`
							: `if (!mal_class_accessor_test(${value(step.condition)}, ${step.truthy})) ${MISS}`,
					);
					break;
				case "select": {
					let condition = value(step.condition);
					if (!compared(step.condition)) {
						if (fast) {
							slow = true;
							lines.push(
								`bool ${target}_c;`,
								`if (!mal_class_accessor_truthy(${condition}, &${target}_c)) ${slowCall}`,
							);
							condition = `${target}_c`;
						} else condition = `mal_value_is_truthy(${condition})`;
					}
					lines.push(
						`MalValue ${target} = ${condition} ? ${value(step.consequent)} : ${value(step.alternate)};`,
					);
					break;
				}
			}
		}
		lines.push(`return ${value(accessor.result)};`);
		return lines;
	};
	const fastBody = body(true);
	const slowBody = slow ? body(false) : [];
	const symbol = `mal_class_accessor_${contentHash(`${parameterList}\n${fastBody.join("\n")}\n${slowBody.join("\n")}`)}${suffix}`;
	const named = (text: string) => text.replaceAll(SYMBOL, symbol);
	// Out-of-line functions and slow twins take the convention that spares the caller's registers.
	const signature = (name: string, convention: boolean) =>
		`${convention ? "MAL_CLASS_ACCESSOR_CC " : ""}MalValue ${name}(${parameterList})`;
	const definition = (
		prefix: string,
		name: string,
		convention: boolean,
		lines: ReadonlyArray<string>,
	) =>
		[
			`${prefix}${signature(name, convention)} {`,
			...lines.map((line) => `    ${named(line)}`),
			"}",
		].join("\n");
	const slowName = `${symbol}_slow`;
	const fastPrefix = (external: boolean) =>
		inline
			? "static inline __attribute__((always_inline)) "
			: external
				? ""
				: "static __attribute__((noinline, unused)) ";
	return {
		symbol,
		parameters,
		inline,
		unitDeclaration: [
			...(slow ? [`${signature(slowName, true)};`] : []),
			inline
				? definition(fastPrefix(true), symbol, false, fastBody)
				: `${signature(symbol, true)};`,
		].join("\n"),
		sharedDefinition: [
			...(slow ? [definition("__attribute__((cold)) ", slowName, true, slowBody)] : []),
			...(inline ? [] : [definition(fastPrefix(true), symbol, true, fastBody)]),
		].join("\n"),
		staticDefinition: [
			...(slow
				? [
						definition(
							"static __attribute__((noinline, cold, unused)) ",
							slowName,
							true,
							slowBody,
						),
					]
				: []),
			definition(fastPrefix(false), symbol, !inline, fastBody),
		].join("\n"),
	};
}
