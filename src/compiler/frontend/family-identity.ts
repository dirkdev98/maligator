import { mapsParameters } from "./arguments-mapping.ts";
import { freePrivateNames } from "./classes-hidden.ts";
import { NEVER, planOf } from "./closure-plan.ts";
import type {
	FamilyInput,
	InstanceElements,
	MadeFamily,
	ModuleContext,
} from "./family.ts";
import {
	BodyFlag,
	BodyReader,
	Header,
	HirOp,
	INVOCATION_FLAGS,
	Local,
	LocalKind,
	LOCAL_LENGTH,
	OuterFlag,
} from "./hir.ts";
import type { FunctionHir } from "./hir.ts";
import type { NameTable } from "./names.ts";
import { isOnlyTail, selfTails } from "./tail-calls.ts";

export type Digest = (bytes: Uint8Array) => string;

export interface FamilyIdentity {
	readonly body: string;
	readonly dependencies: string;
	readonly positions: Int32Array;
	readonly origin: number;
}

const encoder = new TextEncoder();
const CHILD_FLAGS =
	BodyFlag.arrow |
	BodyFlag.containsDirectEval |
	BodyFlag.implicitConstructor |
	INVOCATION_FLAGS;

/** Keys preserve the numbers and the iteration order of the plain data that lowering reads. */
export function familyKey(digest: Digest, value: unknown): string {
	return digest(
		encoder.encode(
			JSON.stringify(value, (_, part: unknown): unknown => {
				if (typeof part === "number") {
					if (Object.is(part, -0)) return { $number: "-0" };
					if (!Number.isFinite(part)) return { $number: String(part) };
				}
				if (part instanceof Map) return [...part];
				if (part instanceof Set) return [...part];
				return part;
			}),
		),
	);
}

/** Coordinates in interfaces belong to the parent, including fields written outside a constructor. */
function placeInstance(
	instance: InstanceElements,
	place: (position: number) => number,
): InstanceElements {
	return {
		...instance,
		position: place(instance.position),
		fields: instance.fields.map((field) => ({
			...field,
			start: place(field.start),
			end: field.end === undefined ? undefined : place(field.end),
			value:
				field.value === undefined
					? undefined
					: { ...field.value, start: place(field.value.start) },
		})),
	};
}

export function placeInterface(
	given: FamilyInput["interface"],
	place: (position: number) => number,
): FamilyInput["interface"] {
	const member = given.member;
	const invocation = given.invocation;
	const constructed = invocation?.constructed;
	return {
		...given,
		member:
			member?.instance === undefined
				? member
				: { ...member, instance: placeInstance(member.instance, place) },
		invocation:
			constructed?.instance === undefined
				? invocation
				: {
						...invocation,
						constructed: {
							...constructed,
							instance: placeInstance(constructed.instance, place),
						},
					},
	};
}

/** Only the facts a maker asks its children for belong to its own revision. */
function childrenOf(written: FunctionHir, names: NameTable, privates: boolean) {
	return written.functions.map((child) => {
		const reader = new BodyReader(child.body, names);
		return [
			reader.name(reader.header(Header.name)),
			reader.header(Header.flags) & CHILD_FLAGS,
			Array.from({ length: reader.header(Header.outers) }, (_, slot) => [
				reader.bindingName(~slot),
				reader.outerFlags(slot) & OuterFlag.used,
			]),
			privates ? [...freePrivateNames(child, names)] : undefined,
		];
	});
}

function superAndEvalCalls(written: FunctionHir, names: NameTable): number {
	let count = 0;
	const pending = [written];
	for (const { body, functions } of pending) {
		const reader = new BodyReader(body, names);
		while (reader.next()) {
			const { op } = reader;
			if (op === HirOp.SuperCall || op === HirOp.EvalCall || op === HirOp.EvalSpreadCall)
				count++;
		}
		for (const child of functions)
			if ((child.body[Header.flags]! & BodyFlag.arrow) !== 0) pending.push(child);
	}
	return count;
}

export function identifyFamily(
	input: FamilyInput,
	context: ModuleContext,
	names: NameTable,
	digest: Digest,
	bindings: ReadonlyArray<string | undefined>,
): FamilyIdentity {
	const { origin, written, fields, interface: given, parentOrigin, program } = input;
	const { module, fixedBuiltins, script, callerLayout, evalModuleScope, isEval } =
		context;
	const positions: Array<number> = [];
	const sites: Array<unknown> = [];
	let readsMeta = false;
	let readsImport = false;
	let readsGenerated = false;
	let readsEval = false;
	const anchor = (position: number) => {
		positions.push(position);
		return 0;
	};
	const placed = placeInterface(given, (position) => anchor(parentOrigin + position));
	anchor(origin);

	function bodyOf(code: FunctionHir, at: number, hasPrivates: boolean) {
		const { body, functions } = code;
		const reader = new BodyReader(body, names);
		const words = body.slice();
		words[Header.table] = 0;
		words[Header.entry] = anchor(at + reader.header(Header.entry));
		words[Header.length] = 0;
		let hasClass = false;
		const tails: Array<readonly [number, boolean]> = [];
		const here = new Array<unknown>();
		while (reader.next()) {
			const { op, pc, operand } = reader;
			const position = at + reader.position;
			words[reader.positions + pc] = 0;
			// Link positions also encode the first capture time used by the local plan.
			anchor(position);
			if (op === HirOp.Field) {
				anchor(position + operand);
				words[reader.start + pc] = op;
			}
			hasClass ||= op === HirOp.Class;
			readsMeta ||= op === HirOp.ImportMeta;
			readsImport ||=
				op === HirOp.DynamicImport ||
				op === HirOp.SourceImport ||
				op === HirOp.DeferImport ||
				op === HirOp.JsonImport;
			readsGenerated ||= op === HirOp.CalleeBinding;
			readsEval ||= op === HirOp.EvalCall || op === HirOp.EvalSpreadCall;
			const request =
				op === HirOp.String || op === HirOp.ImportLiteral
					? module?.requestLiterals?.get(position)
					: undefined;
			const base = context.createdRequires.get(position);
			const embed = module?.embeds?.get(position);
			let cell: unknown;
			if (op === HirOp.TaggedTemplate || op === HirOp.TaggedMethod) {
				reader.next();
				const quasi = at + reader.position - 1;
				anchor(quasi);
				cell = module?.templates?.get(quasi);
				reader.seek(pc);
			}
			if (
				request !== undefined ||
				base !== undefined ||
				embed !== undefined ||
				cell !== undefined
			) {
				if (embed !== undefined) anchor(embed.at);
				here.push([pc, request, base, embed?.end, embed?.name, embed?.target, cell]);
			}
			if (op === HirOp.Function) {
				reader.next();
				const slot = reader.operand;
				if (
					reader.op === HirOp.InitializeBinding &&
					reader.localKind(slot) === LocalKind.const
				) {
					const child = functions[operand]!;
					const count = child.body[Header.outers]!;
					for (let outer = 0; outer < count; outer++) {
						reader.seek(pc - count + outer);
						if (reader.operand !== slot) continue;
						const calls = selfTails(child, names, {
							name: reader.bindingName(slot),
							slot: outer,
						});
						tails.push([
							pc,
							calls !== undefined && isOnlyTail(child, names, outer, calls),
						]);
					}
				}
				reader.seek(pc);
			}
		}
		for (let slot = 0; slot < reader.header(Header.locals); slot++) {
			const index = reader.locals + slot * LOCAL_LENGTH;
			words[index + Local.position] = anchor(at + reader.localPosition(slot));
			if (!reader.isOwnLocal(slot))
				words[index + Local.scope] = anchor(at + reader.localScope(slot));
		}
		// Outer positions are binder inputs. Their effects are already in links and the plan.
		for (let index = reader.outers + 1; index < reader.names; index += 2)
			words[index] = 0;
		// The table numbers its names in the order in which it got them, which edits change.
		words.fill(0, reader.names, reader.constants);
		const spellings = Array.from({ length: reader.header(Header.names) }, (_, index) =>
			reader.name(index),
		);
		const plan = planOf(reader);
		const cells = (entries: typeof plan.variables) =>
			entries.map(({ slot, captured }) => {
				if (captured === Infinity) return [slot, NEVER];
				// The fractional part orders capture and initialization at one token.
				const whole = Math.floor(captured);
				anchor(at + whole);
				return [slot, (captured - whole) * 4];
			});
		const planKey = [
			cells(plan.variables),
			[...plan.innerVariables].map(([start, entries]) => [
				anchor(at + start),
				cells(entries),
			]),
			plan.hoisted,
			plan.visible.map(({ start, ...scope }) => [anchor(at + start), scope]),
			plan.steps.map(({ cells: entries, ...step }) => [step, cells(entries)]),
		];
		words.fill(0, reader.plan, reader.plan + reader.header(Header.plan));
		sites.push(here);
		return [
			digest(new Uint8Array(words.buffer)),
			spellings,
			planKey,
			tails,
			childrenOf(code, names, hasClass || hasPrivates || callerLayout !== undefined),
		];
	}

	const own = bodyOf(written, origin, given.privates.length > 0);
	const instance = given.member?.instance ?? given.invocation?.constructed?.instance;
	const fieldBodies = instance?.fields.flatMap(({ value }) => {
		if (value === undefined) return [];
		const field = fields[value.index]!;
		const start = parentOrigin + value.start;
		anchor(start + field.body[Header.length]!);
		return [bodyOf(field, start, value.privates.length > 0)];
	});
	const fieldCalls =
		given.member?.constructorKind === "derived" &&
		fields.some(({ functions }) => functions.length > 0)
			? superAndEvalCalls(written, names)
			: 0;
	const programKey =
		program === undefined
			? undefined
			: {
					...program,
					entry: anchor(program.entry),
					lifted: [...program.lifted].map(([pc, { family, position }]) => [
						pc,
						family,
						anchor(position),
					]),
					repeatedVariables: program.repeatedVariables?.map(({ slot, start }) => [
						slot,
						anchor(start),
					]),
					script:
						program.script === undefined
							? undefined
							: { ...program.script, entry: anchor(program.script.entry) },
				};
	return {
		body: familyKey(digest, [
			own,
			mapsParameters(written, names, given.answers, fixedBuiltins),
			fieldBodies,
		]),
		dependencies: familyKey(digest, [
			placed,
			bindings,
			input.functionName,
			programKey,
			fieldCalls,
			fixedBuiltins,
			script,
			callerLayout,
			isEval,
			readsEval ? evalModuleScope : undefined,
			readsMeta ? module?.meta : undefined,
			readsGenerated ? module?.generated : undefined,
			readsImport ? [module?.source, module?.runtimeImports] : undefined,
			module !== undefined,
			module?.entry,
			sites,
		]),
		positions: Int32Array.from(positions),
		origin,
	};
}

/** The current binding of an equal copied literal still comes from the current parent's links. */
export function copiedBindings(
	parent: FamilyInput,
	made: MadeFamily,
	links: ReadonlyMap<FunctionHir, ReadonlyMap<number, number>>,
	names: NameTable,
	inherited: ReadonlyArray<string | undefined>,
): ReadonlyArray<string | undefined> {
	if (made.function === undefined || !made.interface.answers.some(isCopied)) return [];
	const source = made.field === undefined ? parent.written : parent.fields[made.field]!;
	const pc = links.get(source)?.get(made.function);
	if (pc === undefined) return [];
	const reader = new BodyReader(source.body, names);
	const { answers } = made.interface;
	return answers.map((answer, slot) => {
		if (!isCopied(answer)) return undefined;
		reader.seek(pc - answers.length + slot);
		const binding = reader.operand;
		return binding < 0 && made.field === undefined
			? inherited[~binding]
			: JSON.stringify([parent.interface.family, made.field, binding]);
	});
}

function isCopied(answer: FamilyInput["interface"]["answers"][number]): boolean {
	return (
		(answer.kind === "local" && answer.at.kind === "literal") ||
		(answer.kind === "dynamic" &&
			answer.target?.kind === "local" &&
			answer.target.at.kind === "literal")
	);
}
