import type { ModuleOutline } from "./analyzed-module.ts";
import { importOf, Root } from "./calls.ts";
import { byName, resolveExport } from "./exports.ts";
import type { ExportScope } from "./exports.ts";
import type { ConstantExpression } from "./facts.ts";
import { slotPlace } from "./value-flow.ts";
import type { Use, Uses } from "./value-flow.ts";

/**
 * Objects that hold constants, such as `const Kind = { word: 0, space: 1 }`. A read of
 * `Kind.word` is the constant itself as long as nothing in the program can change the
 * object, which this decides from what `describeFlow` recorded about every use of it.
 *
 * Each module tells by itself what its own code may change, so an answer about an object
 * joins what separate modules say, and an edit only asks the modules it touched again.
 */

/** The object literal of plain data properties that a module-level name always stands for. */
export interface ConstantObject {
	readonly name: string;
	readonly slot: number;
	/** Whether no code of the program runs in its module before the object is made. */
	readonly early: boolean;
	/** `Object.freeze` gets the literal before anything else can. */
	readonly frozen?: true;
	/**
	 * Whether the runtime keeps it in a table, as it does any object with an array index for a
	 * key. That says whether the values are still those of the literal.
	 */
	readonly table?: true;
	/** Whether code can find `undefined` in its place, as before the declaration of a `var`. */
	readonly late?: true;
	/** The properties whose initializers can be constants. */
	readonly fields: ReadonlyArray<readonly [name: string, value: ConstantExpression]>;
}

export const objectNamed = byName(
	({ objects = [] }: ModuleOutline) => objects,
	({ name }) => name,
);
export const propertyNamed = byName(
	({ fields }: ConstantObject) => fields,
	([name]) => name,
);

/** The properties a family reads by name of what one binding holds. */
export interface MemberReads {
	/** Null for a cell of the same module. */
	readonly specifier: string | null;
	readonly name: string;
	readonly fields: ReadonlyArray<string>;
}

/** The name that stands for every object a module exports. */
export const EVERY_OBJECT = "*";

/**
 * The names under which an object can have a function that the language calls with the
 * object as `this`. One that defines any of them is never taken for a constant object, so
 * a conversion of it only runs what `Object.prototype` holds.
 */
export const CALLED_WITH_OBJECT: ReadonlySet<string> = new Set([
	"hasOwnProperty",
	"isPrototypeOf",
	"propertyIsEnumerable",
	"toJSON",
	"toLocaleString",
	"toString",
	"valueOf",
]);

/** Whether a use can neither change a constant object nor hand it to code that might. */
function onlyLooks(use: Use, own: string | undefined): boolean {
	switch (use[0]) {
		// An object literal isn't a function, so a call of it throws.
		case "call":
		case ".":
		case "[":
			return true;
		case "(":
			return CALLED_WITH_OBJECT.has(use[1]);
		case ">":
			return use[1] === own;
		default:
			return false;
	}
}

function leavesAlone(uses: Uses, own?: string): boolean {
	return uses !== 0 && uses.every((use) => onlyLooks(use, own));
}

/** The constant objects of a module that its own code may change, or lets out. */
export function changesOwn(outline: ModuleOutline): ReadonlySet<string> {
	const changed = new Set<string>();
	const bySlot = new Map(
		outline.objects?.map(({ slot, name }) => [slotPlace(slot), name]) ?? [],
	);
	if (bySlot.size === 0) return changed;
	for (const { flow } of outline.families)
		for (const [place, uses] of Object.entries(flow?.reads ?? {})) {
			const name = bySlot.get(place);
			if (name !== undefined && !leavesAlone(uses, place)) changed.add(name);
		}
	return changed;
}

/** Constant objects: per module their names, or `EVERY_OBJECT` for all that it exports. */
export type ImportedChanges = ReadonlyMap<string, ReadonlySet<string>>;

/**
 * The constant objects of other modules that a module may change or let out, which is every
 * object of a module that it gets hold of as a whole.
 */
export function changesImported(
	scope: Pick<ExportScope, "exportsOf" | "resolve" | "read" | "work">,
	outline: ModuleOutline,
): ImportedChanges {
	const changed = new Map<string, Set<string>>();
	const add = (module: string, name: string) => {
		const names = changed.get(module);
		if (names === undefined) changed.set(module, new Set([name]));
		else names.add(name);
	};
	const letsOut = (specifier: string, importer = outline.id) => {
		const target = scope.resolve(importer, specifier);
		if (target === undefined) return;
		const reached = new Set([target]);
		for (const module of reached) {
			add(module, EVERY_OBJECT);
			for (const { interface: entry } of scope.exportsOf(module) ?? []) {
				if (
					entry.kind !== "star" &&
					entry.kind !== "reexport" &&
					entry.kind !== "namespace"
				)
					continue;
				const next = scope.resolve(module, entry.specifier);
				if (next !== undefined) reached.add(next);
			}
		}
	};
	const letsOutBinding = (specifier: string, name: string) => {
		const target = scope.resolve(outline.id, specifier);
		const found = target === undefined ? undefined : resolveExport(scope, target, name);
		if (found === undefined || found === "ambiguous") return;
		if (found.interface.kind === "state") {
			if (found.interface.object) add(found.module, found.name);
		} else if (found.interface.kind === "namespace") letsOut(specifier);
	};
	const evaluates = outline.families.some(({ calls }) => calls?.evaluates === true);
	for (const { specifier, dynamic, phase, require, resolveOnly } of outline.imports)
		if (
			!resolveOnly &&
			(evaluates || dynamic || phase !== undefined || require !== undefined)
		)
			letsOut(specifier);
	for (const { interface: entry } of outline.exports)
		if (entry.kind === "namespace") letsOut(entry.specifier);
	for (const { flow } of outline.families)
		for (const [place, uses] of Object.entries(flow?.reads ?? {})) {
			if (place.startsWith(Root.import)) {
				if (leavesAlone(uses)) continue;
				const [name, specifier] = importOf(place);
				letsOutBinding(specifier, name);
			} else if (place.startsWith(Root.namespace)) {
				const specifier = place.slice(1);
				if (uses === 0 || uses.some(([kind]) => kind !== ".")) letsOut(specifier);
				else
					for (const use of uses)
						if (use[0] === "." && !leavesAlone(use[2])) letsOutBinding(specifier, use[1]);
			}
		}
	return changed;
}

/** Whether an object of `module` is among those that `changes` names. */
export function namesObject(
	changes: ImportedChanges,
	module: string,
	name: string,
): boolean {
	const names = changes.get(module);
	return names !== undefined && (names.has(name) || names.has(EVERY_OBJECT));
}

// TEMPORARY for `src/driver/build.ts`, until it keeps `ImportedChanges` and asks `namesObject`.
export class ObjectChanges {
	readonly #byModule = new Map<string, ImportedChanges>();

	set(id: string, changes: ImportedChanges): void {
		if (changes.size === 0) this.#byModule.delete(id);
		else this.#byModule.set(id, changes);
	}

	includes(module: string, name: string): boolean {
		for (const changes of this.#byModule.values())
			if (namesObject(changes, module, name)) return true;
		return false;
	}
}
// END TEMPORARY
