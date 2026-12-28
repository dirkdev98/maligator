import { COMMONJS_WRAPPER } from "../graph.ts";
import { VerificationError } from "../verify-ssa.ts";
import { VisibleKind } from "./closure-plan.ts";
import {
	BODY_FLAGS,
	BodyFlag,
	FieldKind,
	BodyReader,
	Header,
	HirOp,
	isLexical,
	LocalKind,
	MemberKind,
	OperandKind,
	OPERATIONS,
	outerNames,
	PatternBinding,
	popsOf,
	verifyLayout,
} from "./hir.ts";
import type { FunctionHir, Operation, SealedBody } from "./hir.ts";
import type { NameTable } from "./names.ts";

interface Region {
	/** The operation that starts it. */
	readonly start: HirOp;
	readonly end: number;
	/** How many values are on the stack where it starts, and the fewest in it so far. */
	readonly height: number;
	lowest: number;
	readonly isLoop: boolean | undefined;
	readonly statementBase: number;
	literalState: number | undefined;
	hasSubstitution: boolean;
	/** How far a class is, as a `ClassState`. */
	classState: number;
	hasConstructor?: boolean;
	readonly superArguments: boolean;
	patternKind?: HirOp;
}

const ClassState = {
	heritage: 0,
	/** Between two elements. */
	elements: 1,
	/** After the name of an element. */
	named: 2,
	/** After all elements, once it has its own name. */
	complete: 3,
} as const;

/** A value on the stack that only some operations can take. */
interface Reserved {
	/** How many values are below it. */
	readonly height: number;
	readonly operation: Operation;
	readonly operand: number;
}

/**
 * Checks a function and all that are in it, each as `verifyHir` does, and that they fit each
 * other: a function has all that its body makes, and what makes one links each of its outer
 * names to a binding of the same name.
 */
export function verifyFunction(root: FunctionHir, names: NameTable): void {
	const functions = [root];
	for (const { body, functions: written } of functions) {
		verifyHir(body, names);
		for (const child of written) functions.push(child);
	}
	for (const { body, functions: written } of functions) {
		// verifyHir already ruled out stray links in a body that makes no functions.
		if (written.length === 0 && body[Header.functions] === 0) continue;
		const reader = new BodyReader(body, names);
		const fail = (rule: string): never => {
			const name = reader.name(reader.header(Header.name));
			throw new VerificationError(`the HIR of ${name || "a function"}`, rule);
		};
		if (reader.header(Header.functions) !== written.length)
			fail(`${written.length} functions for its body`);
		let links: Array<string> = [];
		while (reader.next()) {
			const { op, operand } = reader;
			if (op === HirOp.Link) links.push(reader.bindingName(operand));
			if (op !== HirOp.Function) continue;
			const outers = outerNames(written[operand]!.body, names);
			if (
				outers.length !== links.length ||
				outers.some((name, slot) => name !== links[slot])
			)
				fail(`function ${operand} uses ${outers.join()} and has ${links.join()}`);
			links = [];
		}
	}
}

/**
 * Checks what the lowerer takes for granted of a sealed body: its tables fill it exactly, all
 * positions lie in the function, every operand names something that exists, every name that
 * isn't the value of a string is well-formed text, every lexical local has one declaration, no
 * two outer slots have one name, each operation finds the values it takes, with none left over
 * at the end of a statement, what isn't always a value goes to what can take that, functions are
 * made in the order in which they are written, those of declarations at a place of their own,
 * and the regions nest, end where their start says and leave the same values whether their code
 * runs or not. A violation is a compiler defect or a damaged record, never an error in the
 * source. `names` has to be the table of the body, or it throws a `NameTableError`.
 *
 * A body that passes needn't be one that the parser makes. The early errors are the parser's
 * alone, and so is spelling a function in only one way: nothing here notices a parameter that
 * is no identifier or repeats, or names and constants in another order.
 */
export function verifyHir(body: SealedBody, names: NameTable): void {
	verifyLayout(body);
	const reader = new BodyReader(body, names);
	const field = (index: number) => reader.header(index);
	const isName = (index: number) =>
		inRange(index, field(Header.names)) &&
		inRange(reader.tableName(index), names.size) &&
		reader.name(index).isWellFormed();
	const fail = (rule: string): never => {
		const name = field(Header.name);
		const subject = isName(name) ? reader.name(name) : "";
		throw new VerificationError(`the HIR of ${subject || "a function"}`, rule);
	};
	const length = field(Header.length);
	const locals = field(Header.locals);
	const outers = field(Header.outers);
	const nameCount = field(Header.names);
	for (let index = 0; index < nameCount; index++)
		if (!inRange(reader.tableName(index), names.size))
			fail(`name ${index} isn't in the table`);
	const isArrow = (field(Header.flags) & BodyFlag.arrow) !== 0;
	const flags = field(Header.flags);
	const isGenerator = (flags & BodyFlag.generator) !== 0;
	const hasPatternParameters = (flags & BodyFlag.parameterPatterns) !== 0;
	const resourceEnds = (flags & BodyFlag.resources) !== 0 ? new Set<number>() : undefined;
	const hasParameterPrologue =
		hasPatternParameters ||
		(flags & (BodyFlag.parameterDefaults | BodyFlag.restParameter)) !== 0;
	if (hasParameterPrologue && field(Header.operations) === 0)
		fail("missing formal parameters");
	if (flags & ~BODY_FLAGS) fail("unknown flags");
	const notOfArrow =
		BodyFlag.generator | BodyFlag.method | BodyFlag.boxesReceiver | BodyFlag.arguments;
	if (isArrow && flags & notOfArrow)
		fail("an arrow function can't be a method or generator or have a receiver");
	if (flags & BodyFlag.strict && flags & BodyFlag.boxesReceiver)
		fail("strict code never makes an object of its receiver");
	if (
		(flags & (BodyFlag.evalParameterVariables | BodyFlag.evalBodyVariables)) !== 0 &&
		((flags & BodyFlag.containsDirectEval) === 0 || (flags & BodyFlag.strict) !== 0)
	)
		fail("an eval variable record requires sloppy direct eval");
	/** Whether a generator has got to its statements. */
	let hasStarted = !isGenerator;
	if (!isName(field(Header.name))) fail("the function has no name");
	if (field(Header.parameters) > locals) fail("more parameters than locals");
	const emptyWrapper =
		length === 0 && reader.name(field(Header.name)) === COMMONJS_WRAPPER;
	if (emptyWrapper ? field(Header.entry) !== 0 : field(Header.entry) >= length)
		fail("the entry lies outside the function");
	/** How many locals are the object of the arguments. */
	let objects = 0;
	/** How many are the `this` of a derived constructor. */
	let receivers = 0;
	/** The lexical locals whose declaration is still to come, and the functions without any. */
	const undeclared = new Set<number>();
	for (let slot = 0; slot < locals; slot++) {
		const kind = reader.localKind(slot);
		const scope = reader.localScope(slot);
		if (!isName(reader.localName(slot))) fail(`local ${slot} has no name`);
		if (kind > LocalKind.arguments) fail(`local ${slot} has no kind`);
		if (kind === LocalKind.arguments) objects++;
		if (kind === LocalKind.receiver) receivers++;
		// The name of a class in the default of a parameter has a slot between those of the parameters.
		if (
			slot < field(Header.parameters) &&
			kind !== LocalKind.variable &&
			reader.isOwnLocal(slot)
		)
			fail(`parameter ${slot} is no variable`);
		if (kind === LocalKind.self && (isArrow || slot !== locals - 1))
			fail(`local ${slot} can't be the function itself`);
		if (isLexical(kind) || kind === LocalKind.function) undeclared.add(slot);
		else if (
			!reader.isOwnLocal(slot) &&
			(flags & (BodyFlag.parameterDefaults | BodyFlag.staticBlocks)) === 0
		)
			fail(`local ${slot} is in a block`);
		if (
			!inRange(reader.localPosition(slot), length) &&
			!(
				emptyWrapper &&
				slot < field(Header.parameters) &&
				reader.localPosition(slot) === 0
			)
		)
			fail(`local ${slot} lies outside the function`);
		if (!inRange(scope, reader.localPosition(slot) + 1))
			fail(`local ${slot} lies outside its scope`);
	}

	if (objects !== Number((flags & BodyFlag.arguments) !== 0))
		fail(`${objects} locals are the object of the arguments`);
	if (receivers !== Number((flags & BodyFlag.derivedConstructor) !== 0))
		fail(`${receivers} locals are the receiver`);

	const outside = new Set<number>();
	const outerCount = outers + field(Header.mentions);
	for (let slot = 0; slot < outerCount; slot++) {
		const name = reader.outerName(slot);
		if (!isName(name)) fail(`outer slot ${slot} has no name`);
		if (!inRange(reader.outerPosition(slot), length))
			fail(`outer slot ${slot} lies outside the function`);
		if (slot < outers && outside.size === outside.add(reader.tableName(name)).size)
			fail(`outer slot ${slot} has the name of another one`);
	}

	/** Per kind of operand: how many there are. */
	const sizes = {
		[OperandKind.none]: 1,
		[OperandKind.local]: locals,
		[OperandKind.binding]: locals,
		[OperandKind.integer]: Infinity,
		[OperandKind.constant]: field(Header.constants),
		[OperandKind.name]: nameCount,
		[OperandKind.boolean]: 2,
		[OperandKind.arguments]: Infinity,
		[OperandKind.depth]: Infinity,
		[OperandKind.span]: field(Header.operations),
		[OperandKind.function]: field(Header.functions),
	};
	/** How many functions the operations so far make. */
	let made = 0;
	/** The operation before the current one. */
	let before = 0;
	let closedSuperArguments = false;
	/** The open regions, innermost last. */
	const regions: Array<Region> = [];
	/** Those that a jump can leave. */
	const targets: Array<Region> = [];
	/** Those on the stack, highest last. */
	const reserved: Array<Reserved> = [];
	/** The places on the stack of the keys that are no value: private names, and those of `super`. */
	const keys: Array<{ readonly at: number; readonly op: number }> = [];
	let height = 0;
	let highest = 0;
	let boundParameters = 0;
	let inParameterPrologue = false;
	let isScript = false;
	while (reader.next()) {
		const { op, operand, pc } = reader;
		const operation = OPERATIONS[op];
		if (operation === undefined) return fail(`@${pc}: no operation ${op}`);
		const { name } = operation;
		if (
			(op === HirOp.RegExp ||
				op === HirOp.RuntimeRegExp ||
				op === HirOp.SharedRegExp ||
				op === HirOp.ReceiverRegExp) &&
			(before !== HirOp.RegExpPattern || (op === HirOp.ReceiverRegExp && height < 3))
		)
			fail(`@${pc}: ${name} has no pattern or receiver`);
		if (
			(op === HirOp.SpreadCall ||
				op === HirOp.SpreadMethod ||
				op === HirOp.SpreadConstruct ||
				op === HirOp.EvalSpreadCall) &&
			(before !== HirOp.SpreadCallText ||
				operand === 0 ||
				!(flags & BodyFlag.spreadArguments))
		)
			fail(`@${pc}: ${name} has no spread argument list`);
		if (
			op >= HirOp.EvalCallee &&
			op <= HirOp.EvalSpreadCall &&
			!(flags & BodyFlag.containsDirectEval)
		)
			fail(`@${pc}: ${name} has no direct eval flag`);
		if (op === HirOp.DeclareScript) {
			if (pc !== 0) fail(`@${pc}: ${name} after the start`);
			isScript = true;
		} else if ((op === HirOp.Complete || op === HirOp.CompleteEmpty) && !isScript)
			fail(`@${pc}: ${name} outside a script`);
		if (
			op === HirOp.EndMethodChain &&
			((before !== HirOp.PeekNamed && before !== HirOp.ElementMethod) ||
				(flags & BodyFlag.chainedMethod) === 0)
		)
			fail(`@${pc}: ${name} has no method reference`);
		if (op === HirOp.BeginParameters) {
			if (
				!hasParameterPrologue ||
				pc !== 0 ||
				(!hasPatternParameters && operand >= field(Header.parameters))
			)
				fail("invalid start of formal parameters");
			inParameterPrologue = true;
		} else if (pc === 0 && hasParameterPrologue) fail("missing formal parameters");
		if (op === HirOp.ParameterInput) {
			if (
				!inParameterPrologue ||
				operand !== boundParameters++ ||
				(!hasPatternParameters && operand >= field(Header.parameters))
			)
				fail(`@${pc}: invalid formal parameter input`);
		}
		if (op === HirOp.EndParameters) {
			if (
				!inParameterPrologue ||
				(!hasPatternParameters && boundParameters !== field(Header.parameters))
			)
				fail(`@${pc}: invalid end of formal parameters`);
			inParameterPrologue = false;
		}
		const size =
			operation.operand === OperandKind.target
				? targets.length
				: sizes[operation.operand];
		const isOuter = operation.operand === OperandKind.binding && operand < 0;
		if (isOuter ? !inRange(~operand, outers) : !inRange(operand, size))
			fail(`@${pc}: ${name} ${operand}`);
		if (
			(op === HirOp.DynamicImport ||
				op === HirOp.SourceImport ||
				op === HirOp.DeferImport) &&
			operand > 1
		)
			fail(`@${pc}: ${name} has too many arguments`);
		if (op === HirOp.EvalCallee && reader.bindingName(operand) !== "eval")
			fail(`@${pc}: ${name} without an eval identifier`);
		if (
			op === HirOp.With &&
			((flags & BodyFlag.containsWith) === 0 || (flags & BodyFlag.strict) !== 0)
		)
			fail(`@${pc}: ${name} outside a sloppy with body`);
		if (!inRange(reader.position, length)) fail(`@${pc}: outside the function`);
		const pops = popsOf(operation, operand);
		if (height < pops) fail(`@${pc}: ${name} finds ${height} values`);
		if (operation.operand === OperandKind.depth && height <= operand)
			fail(`@${pc}: ${name} looks below ${height} values`);
		if (
			operation.operand === OperandKind.name &&
			op !== HirOp.String &&
			op !== HirOp.ImportLiteral &&
			op !== HirOp.ObjectName &&
			op !== HirOp.MemberName &&
			op !== HirOp.PatternKey &&
			op !== HirOp.TemplateString &&
			op !== HirOp.TemplateText &&
			op !== HirOp.TemplateRaw &&
			op !== HirOp.RegExpPattern &&
			!isName(operand)
		)
			fail(`@${pc}: ${name} of text with half a character`);
		// Text that isn't a number would first fail when the program runs.
		if (op === HirOp.BigInt && !/^\d+$/.test(reader.name(operand)))
			fail(`@${pc}: ${name} of ${JSON.stringify(reader.name(operand))}`);
		if (op === HirOp.Using || op === HirOp.AwaitUsing) {
			if (
				resourceEnds === undefined ||
				operand <= pc ||
				operand >= field(Header.operations)
			)
				return fail(`@${pc}: ${name} outside a disposal scope`);
			reader.seek(operand);
			if (reader.op !== HirOp.EndDisposal || reader.operand > pc)
				fail(`@${pc}: ${name} outside a disposal scope`);
			reader.seek(pc + 1);
			if (reader.op !== HirOp.InitializeBinding || !inRange(reader.operand, locals))
				fail(`@${pc}: ${name} without a resource binding`);
			reader.seek(pc);
			resourceEnds.add(operand);
		}
		if (op === HirOp.EndDisposal && (operand >= pc || !resourceEnds?.delete(pc)))
			fail(`@${pc}: ${name} without a disposal scope`);
		if (op === HirOp.ArrayPattern && operand > PatternBinding.assign)
			fail(`@${pc}: ${name} has no binding mode`);
		if (op === HirOp.CallUpdate && operand > 3)
			fail(`@${pc}: ${name} has no update mode`);
		let patternKind: HirOp | undefined;
		if (op === HirOp.Pattern) {
			reader.next();
			if (reader.op === HirOp.ObjectPattern || reader.op === HirOp.ArrayPattern)
				patternKind = reader.op;
			else fail(`@${pc}: ${name} has no object or array`);
			reader.seek(pc);
		}
		if (op === HirOp.ClassName && !undeclared.delete(operand))
			fail(`@${pc}: local ${operand} is declared twice`);
		if (op === HirOp.DerivedThis || op === HirOp.SuperCall) {
			const isReceiver =
				operand < 0
					? reader.bindingName(operand) === "this"
					: reader.localKind(operand) === LocalKind.receiver;
			if (!isReceiver) fail(`@${pc}: ${name} of another binding`);
		}
		if (
			(before === HirOp.SuperTarget && op !== HirOp.Array) ||
			(op === HirOp.SuperCall || op === HirOp.InheritedSuperCall) !== closedSuperArguments
		)
			fail(`@${pc}: ${name} has no arguments of super`);
		if (
			(op === HirOp.FieldValue) !==
			((flags & BodyFlag.fieldInitializer) !== 0 && pc === field(Header.operations) - 1)
		)
			fail(`@${pc}: ${name} at the end of an initializer`);
		if (op === HirOp.InitializeBinding || op === HirOp.LoopTdz) {
			const kind = reader.localKind(operand);
			if (op === HirOp.LoopTdz && !isLexical(kind)) fail(`@${pc}: ${name} of a variable`);
			if (
				kind === LocalKind.function ||
				kind === LocalKind.self ||
				kind === LocalKind.blockFunction
			)
				fail(`@${pc}: ${name} of a function`);
			if (
				kind !== LocalKind.variable &&
				kind !== LocalKind.arguments &&
				!undeclared.delete(operand)
			)
				fail(`@${pc}: local ${operand} is declared twice`);
		}
		if (before === HirOp.Link && op !== HirOp.Link && op !== HirOp.Function)
			fail(`@${pc}: ${name} after a link`);
		if (op === HirOp.Function && operand !== made++)
			fail(`@${pc}: ${name} ${operand} out of order`);
		if (op === HirOp.DeclareFunction) {
			const kind = reader.localKind(operand);
			if (before !== HirOp.Function) fail(`@${pc}: ${name} of no function`);
			if (kind !== LocalKind.function && kind !== LocalKind.variable)
				fail(`@${pc}: ${name} for a lexical local`);
			undeclared.delete(operand);
		}
		if (op === HirOp.StartGenerator) {
			if (hasStarted) fail(`@${pc}: ${name} in no generator, or twice`);
			hasStarted = true;
		}
		const isYield = op === HirOp.Yield || op === HirOp.YieldDelegate;
		const isAwait =
			op === HirOp.Await || op === HirOp.ForAwaitOf || op === HirOp.AwaitUsing;
		if (isYield ? !isGenerator || !hasStarted : isAwait && !(flags & BodyFlag.async))
			fail(`@${pc}: ${name} in a function that can't suspend there`);
		if (op === HirOp.Continue && !targets.at(-1 - operand)!.isLoop)
			fail(`@${pc}: ${name} to what is no loop`);
		/** What the operation has for its first operand, if that is reserved. */
		let first: Reserved | undefined;
		while (reserved.length > 0 && reserved.at(-1)!.height >= height - pops) {
			first = reserved.pop()!;
			if (
				first.height !== height - pops ||
				!first.operation.takenBy!.includes(op as HirOp)
			)
				fail(`@${pc}: ${name} takes a ${first.operation.name}`);
		}
		const isOfTarget = op === HirOp.SetBinding || op === HirOp.DeleteBinding;
		if (isOfTarget && first?.operand !== operand)
			fail(`@${pc}: ${name} without its target`);
		if (
			(op === HirOp.EvalCall || op === HirOp.EvalSpreadCall) &&
			first?.operation !== OPERATIONS[HirOp.EvalCallee]
		)
			fail(`@${pc}: ${name} without its saved callee`);
		if (operation.takenBy) reserved.push({ height, operation, operand });
		let key: (typeof keys)[number] | undefined;
		while (keys.length > 0 && keys.at(-1)!.at >= height - pops) {
			key = keys.pop()!;
			const isPrivate = key.op === HirOp.PrivateKey;
			const isTaken =
				op === HirOp.HasPrivate
					? isPrivate && key.at === height - pops
					: key.at === height - pops + 1 && takesKey(op);
			if (!isTaken) fail(`@${pc}: ${name} takes a ${OPERATIONS[key.op]!.name}`);
			if (op === HirOp.PeekElement) {
				keys.push(key);
				break;
			}
		}
		if (op === HirOp.PrivateKey) keys.push({ at: height, op });
		else if (op === HirOp.SuperKey) keys.push({ at: height - 1, op });
		else if (op === HirOp.HasPrivate && key === undefined)
			fail(`@${pc}: ${name} without a name`);
		if (operation.within !== undefined && regions.at(-1)?.start !== operation.within)
			fail(`@${pc}: ${name} in no region of its own`);
		/** The region that it is in, or that it ends. What an end takes isn't taken in it. */
		const region = regions.at(-1);
		if (
			(op >= HirOp.Array && op <= HirOp.EndTaggedMethod) ||
			region?.literalState !== undefined
		)
			checkLiteralOp(reader, region, fail);
		if (region?.start === HirOp.Class) checkClassOp(reader, region, before, fail);
		if (
			(op === HirOp.PatternHole && region?.patternKind !== HirOp.ArrayPattern) ||
			((op === HirOp.PatternKey || op === HirOp.ComputedPatternKey) &&
				region?.patternKind !== HirOp.ObjectPattern)
		)
			fail(`@${pc}: ${name} in the wrong kind of pattern`);
		if (
			region?.start === HirOp.Switch &&
			op !== HirOp.Case &&
			op !== HirOp.DefaultBody &&
			op !== HirOp.EndSwitch
		)
			fail(`@${pc}: ${name} outside a switch clause`);
		if (
			op === HirOp.PatternElement ||
			op === HirOp.PatternRest ||
			op === HirOp.LoopValue ||
			op === HirOp.LoopCallTarget
		) {
			const host = (region?.start === HirOp.PatternSource ? regions.at(-2) : region)
				?.start;
			const valid =
				op === HirOp.LoopValue || op === HirOp.LoopCallTarget
					? host === HirOp.ForIn || host === HirOp.ForOf || host === HirOp.ForAwaitOf
					: host === HirOp.Pattern;
			if (!valid) fail(`@${pc}: ${name} has no source region`);
		}
		if (
			op === HirOp.Caught &&
			(region?.start === HirOp.PatternSource ? regions.at(-2) : region)?.start !==
				HirOp.Catch
		)
			fail(`@${pc}: ${name} outside a catch parameter`);
		const lowest = height - pops;
		if (region && !operation.ends) region.lowest = Math.min(region.lowest, lowest);
		height += operation.pushes - pops;
		highest = Math.max(highest, height);
		if (
			operation.pushes === 0 &&
			height !== (region?.statementBase ?? 0) &&
			op !== HirOp.Link &&
			op !== HirOp.Pattern &&
			op !== HirOp.RequireName
		)
			fail(`@${pc}: ${name} leaves ${height} values`);
		if (operation.ends) {
			if (region === undefined || !operation.ends.includes(region.start))
				return fail(`@${pc}: ${name} ends no region of its own`);
			if (region.end !== pc) fail(`@${pc}: ${name} ends a region to @${region.end}`);
			regions.pop();
			if (region.isLoop !== undefined) targets.pop();
			// What a region depends on stays below it for its end. Only the rest of a chain and a
			// logical assignment take that themselves, and leave one value in place of it.
			const isAssignment = op === HirOp.EndLogical && operand === 1;
			if (op === HirOp.EndLogical || op === HirOp.Otherwise || op === HirOp.EndChoose) {
				let saved = 0;
				if (isAssignment) {
					if (before === HirOp.AssignElement) saved = 2;
					else if (before === HirOp.AssignNamed || before === HirOp.SetBinding) saved = 1;
					else if (before !== HirOp.WriteBinding)
						fail(`@${pc}: ${name} ends no assignment`);
				}
				if (height !== region.height - saved)
					fail(`@${pc}: ${name} has no single result`);
			}
			const takesValue =
				region.start === HirOp.Chain ||
				region.start === HirOp.Array ||
				region.start === HirOp.Object ||
				region.start === HirOp.ObjectField ||
				region.start === HirOp.Template ||
				region.start === HirOp.TaggedTemplate ||
				region.start === HirOp.TaggedMethod ||
				region.start === HirOp.Class ||
				isAssignment;
			const inputs = op === HirOp.EndMethodChain ? height - 2 : height - 1;
			if (region.lowest < (takesValue ? inputs : region.height))
				fail(`@${pc}: ${name} misses values from before`);
			const outer = regions.at(-1);
			if (outer) outer.lowest = Math.min(outer.lowest, region.lowest, lowest);
		}
		if (operation.operand === OperandKind.span) {
			const { isLoop } = operation;
			const started: Region = {
				start: op as HirOp,
				end: pc + operand,
				height,
				lowest: height,
				isLoop,
				statementBase:
					op === HirOp.Pattern || op === HirOp.Static
						? height
						: (region?.statementBase ?? 0),
				literalState:
					op === HirOp.Array ||
					op === HirOp.Object ||
					op === HirOp.Template ||
					op === HirOp.TaggedTemplate ||
					op === HirOp.TaggedMethod
						? 0
						: undefined,
				superArguments: op === HirOp.Array && before === HirOp.SuperTarget,
				hasSubstitution: false,
				classState: ClassState.heritage,
				patternKind,
			};
			regions.push(started);
			if (isLoop !== undefined) targets.push(started);
		}
		closedSuperArguments = op === HirOp.EndArray && region?.superArguments === true;
		before = op;
	}
	if (before === HirOp.Link) fail("a trailing link has no function");
	if (before === HirOp.SuperTarget || closedSuperArguments)
		fail("an unfinished super call");
	if (regions.length > 0) fail(`the region to @${regions.at(-1)!.end} has no end`);
	if (height !== 0) fail(`the end leaves ${height} values`);
	if (inParameterPrologue) fail("the formal parameter prologue has no end");
	if (!hasStarted) fail("the generator never starts");

	const mistake = planMistake(reader);
	if (mistake) fail(mistake);
	if (undeclared.size > 0) fail(`local ${[...undeclared][0]} is never declared`);
	if (made !== field(Header.functions)) fail(`${made} functions are made`);
	if (highest !== field(Header.stack)) fail(`the stack holds ${highest} values`);
}

function checkLiteralOp(
	reader: BodyReader,
	region: Region | undefined,
	fail: (rule: string) => never,
): void {
	const { op, operand, pc } = reader;
	const invalid = () => fail(`@${pc}: invalid ${OPERATIONS[op]!.name} in a literal`);
	if (region?.start === HirOp.Array) {
		if (op === HirOp.ArrayHoles) {
			if (operand === 0) invalid();
			region.literalState = 1;
		} else if (op === HirOp.EndArray) {
			if (operand !== (region.literalState ?? 0)) invalid();
		} else if (op !== HirOp.ArrayValue && op !== HirOp.ArraySpread) invalid();
	} else if (op === HirOp.EndArrayValue) {
		if (operand !== Number(region?.start === HirOp.ArraySpread)) invalid();
	} else if (region?.start === HirOp.Object) {
		if (op !== HirOp.ObjectField && op !== HirOp.EndObject) invalid();
	} else if (region?.start === HirOp.ObjectField) {
		if (op === HirOp.ObjectName || op === HirOp.ObjectKey) {
			if (region.literalState !== undefined) invalid();
			region.literalState = op;
		} else if (op === HirOp.EndObjectField) {
			const spread = operand === FieldKind.spread;
			if (operand > FieldKind.spread || spread === (region.literalState !== undefined))
				invalid();
			if (operand === FieldKind.prototype && region.literalState !== HirOp.ObjectName)
				invalid();
		}
	}

	const template = region?.start === HirOp.Template;
	const tagged =
		region?.start === HirOp.TaggedTemplate || region?.start === HirOp.TaggedMethod;
	if (template || tagged) {
		const state = region.literalState ?? 0;
		if (op === HirOp.TemplateText || (op === HirOp.TemplateInvalid && tagged)) {
			if (state !== 0) invalid();
			region.literalState = tagged ? 1 : 2;
		} else if (op === HirOp.TemplateRaw && tagged) {
			if (state !== 1) invalid();
			region.literalState = 2;
		} else if (op === HirOp.TemplateExpression) {
			if (state !== 2) invalid();
			region.literalState = 0;
			region.hasSubstitution = true;
		} else if (
			op === HirOp.EndTemplate ||
			op === HirOp.EndTaggedTemplate ||
			op === HirOp.EndTaggedMethod
		) {
			if (state !== 2 || (template && !region.hasSubstitution)) invalid();
		} else invalid();
	} else if (
		op === HirOp.TemplateText ||
		op === HirOp.TemplateInvalid ||
		op === HirOp.TemplateRaw ||
		op === HirOp.TemplateExpression
	)
		invalid();
}

/** Whether an operation takes a key above an object, which can be one that is no value. */
function takesKey(op: number): boolean {
	return (
		op === HirOp.GetElement ||
		op === HirOp.PeekElement ||
		op === HirOp.ElementMethod ||
		op === HirOp.SetElement ||
		op === HirOp.UpdateElement ||
		op === HirOp.AssignElement
	);
}

function checkClassOp(
	reader: BodyReader,
	region: Region,
	before: number,
	fail: (rule: string) => never,
): void {
	const { op, operand, pc } = reader;
	const { classState: state } = region;
	const move = (from: number, to: number) => {
		if (state !== from) fail(`@${pc}: misplaced ${OPERATIONS[op]!.name} in a class`);
		region.classState = to;
	};
	switch (op) {
		case HirOp.ClassBody:
			move(ClassState.heritage, ClassState.elements);
			return;
		case HirOp.MemberName:
		case HirOp.PrivateMember:
		case HirOp.MemberKey:
			move(ClassState.elements, ClassState.named);
			return;
		case HirOp.Member: {
			const kind = operand & 7;
			if (kind > MemberKind.field) fail(`@${pc}: no member of kind ${kind}`);
			const isNamed = kind !== MemberKind.constructor;
			if (!isNamed) {
				if (region.hasConstructor || before !== HirOp.Function)
					fail(`@${pc}: invalid constructor in a class`);
				region.hasConstructor = true;
			}
			move(isNamed ? ClassState.named : ClassState.elements, ClassState.elements);
			return;
		}
		case HirOp.Field:
			move(ClassState.named, ClassState.elements);
			return;
		case HirOp.Static: {
			reader.seek(pc + operand);
			const isField = reader.op === HirOp.EndStaticField;
			reader.seek(pc);
			move(isField ? ClassState.named : ClassState.elements, ClassState.elements);
			return;
		}
		case HirOp.ClassName:
			move(ClassState.elements, ClassState.complete);
			return;
		case HirOp.EndClass:
			if (!region.hasConstructor) fail(`@${pc}: a class has no constructor`);
			if (state !== ClassState.complete) move(ClassState.elements, ClassState.complete);
			return;
		case HirOp.Link:
		case HirOp.Function:
			if (state === ClassState.elements || state === ClassState.named) return;
	}
	if (state !== ClassState.heritage)
		fail(`@${pc}: ${OPERATIONS[op]!.name} between two members`);
}

function inRange(value: number, size: number): boolean {
	return value >= 0 && value < size;
}

/**
 * What is wrong with the plan of a body whose operations are fine, if anything: whether its parts
 * fit each other and name locals and declarations that exist, each only once.
 */
function planMistake(reader: BodyReader): string | undefined {
	const words = reader.planWords;
	if (words.length === 0) return undefined;
	const locals = reader.header(Header.locals);
	const planned = new Set<number>();
	const made = new Set<number>();
	let at = 0;
	const count = (width: number): number => {
		const size = words[at++] ?? -1;
		return size >= 0 && size * width <= words.length - at ? size : -1;
	};
	const isCell = () => {
		const slot = words[at++]!;
		const time = words[at++]!;
		if (
			!inRange(slot, locals) ||
			time < 0 ||
			reader.localKind(slot) === LocalKind.self ||
			planned.has(slot)
		)
			return false;
		planned.add(slot);
		return true;
	};
	const operationAt = (op: number): number => {
		if (!inRange(op, reader.header(Header.operations))) return 0;
		reader.seek(op);
		return reader.op;
	};
	// The reader is left at the operation with the local of the declaration.
	const isDeclaration = (op: number) =>
		operationAt(op) === HirOp.Function && operationAt(op + 1) === HirOp.DeclareFunction;
	const variables = count(2);
	if (variables < 0) return "the plan is cut off";
	for (let index = 0; index < variables; index++)
		if (!isCell()) return `the plan has no local for cell ${index}`;
	const parts = count(2);
	if (parts < 0) return "the plan is cut off";
	for (let part = 0; part < parts; part++) {
		const start = words[at++] ?? -1;
		const inner = count(2);
		if (inner < 0) return "the plan is cut off";
		for (let index = 0; index < inner; index++)
			if (!isCell())
				return `the plan has no local for cell ${index} of the part at ${start}`;
	}
	const hoisted = count(2);
	if (hoisted < 0) return "the plan is cut off";
	for (let index = 0; index < hoisted; index++) {
		const op = words[at++]!;
		const slot = words[at++]!;
		if (!isDeclaration(op) || !inRange(slot, locals))
			return `the plan hoists @${op} to ${slot}`;
		if (reader.isOwnLocal(reader.operand))
			return `the plan hoists @${op}, which is in no block`;
		if (isLexical(reader.localKind(slot)) || slot === reader.operand)
			return `the plan hoists @${op} to ${slot}, which is no variable`;
	}
	const visible = count(5);
	if (visible < 0) return "the plan is cut off";
	/** The locals that a scope shows, which all need a cell. */
	const shown = new Set<number>();
	for (let index = 0; index < visible; index++) {
		const [, from = -1, to = -1, kind = -1] = words.slice(at, at + 4);
		at += 4;
		const slots = count(1);
		if (slots < 0) return "the plan is cut off";
		if (from < 0 || to < from || to > reader.header(Header.operations))
			return `the plan shows a scope from @${from} to @${to}`;
		for (const slot of words.slice(at, at + slots)) {
			if (!inRange(slot, locals)) return `the plan shows local ${slot}`;
			if (kind !== VisibleKind.self) shown.add(slot);
		}
		at += slots;
	}
	while (at < words.length) {
		const op = words[at++]!;
		if (!inRange(op, reader.header(Header.operations)))
			return `the plan has a step at @${op}`;
		const cells = count(1);
		// The start of a scope inverts its count, so any word is one.
		const functionCount = words[at++] ?? Infinity;
		const functions = functionCount < 0 ? ~functionCount : functionCount;
		if (cells < 0 || 2 * cells + functions > words.length - at)
			return "the plan is cut off";
		for (let index = 0; index < cells; index++)
			if (!isCell()) return `the plan has no local for cell ${index} at @${op}`;
		for (let index = 0; index < functions; index++) {
			const each = words[at++]!;
			if (!isDeclaration(each) || made.has(each))
				return `the plan makes @${each} at @${op}`;
			made.add(each);
		}
	}
	for (const slot of shown)
		if (!planned.has(slot)) return `the plan shows local ${slot}, which has no cell`;
	return undefined;
}
