import type { ModuleOutline } from "./analyzed-module.ts";
import { EXPORTS, importOf, Root, rootOf } from "./calls.ts";
import type { Origin } from "./calls.ts";
import { resolveExport } from "./exports.ts";
import type { ExportScope } from "./exports.ts";
import { decodeConstant } from "./facts.ts";
import { localeMethods } from "./locale-methods.ts";
import { GLOBAL_OBJECT } from "./member-installers.ts";
import { isOriginal, Known, UNKNOWN } from "./origins.ts";
import type { Found } from "./origins.ts";
import {
	ANY_METHOD,
	COMPUTED_METHOD,
	file,
	HARMLESS,
	KEYED,
	RETURNS_TARGET,
	keyName,
	LEAKING_MEMBERS,
	namesGlobalObject,
	readsReceiver,
	RETURNED,
	setsCaller,
	slotPlace,
	SYMBOL_NAME,
	WHOLE,
} from "./value-flow.ts";
import type { At, FunctionFlow, Place, Use, Uses, ValueFlow } from "./value-flow.ts";

/**
 * Follows the global object and `Intl` across declarations and modules, through what
 * `describeFlow` recorded about each. The search starts where a declaration lets go of one
 * of the objects and reads only the outlines of the modules it passes. It keeps no answer
 * between builds, so an edit cannot leave one behind that rested on the earlier code.
 */

export interface ReachScope extends Pick<ExportScope, "exportsOf" | "resolve" | "work"> {
	outlineOf(id: string): ModuleOutline | undefined;
	/** The modules whose imports or `require` calls load a module. */
	importersOf(id: string): Iterable<string>;
}

/** What `moduleObjects` found in the declarations of a module, for the head of a product. */
export interface ObjectTraits {
	/**
	 * A declaration lets the global object or `Intl` out, or calls a method whose receiver
	 * or name comes from elsewhere.
	 */
	readonly roams?: true;
	/** It can get hold of any module without naming it. */
	readonly loadsAny?: true;
}

export function objectTraits(outline: ModuleOutline): ObjectTraits | undefined {
	let roams = false;
	let loadsAny = outline.computedImports === true;
	for (const { flow } of outline.families) {
		if (flow?.global ?? flow?.intl ?? flow?.methods) roams = true;
		// A loader from `createRequire` only finds what its module requests with it, and the
		// modules of those requests leak.
		if (flow?.loads === "any") loadsAny = true;
	}
	if (!roams && !loadsAny) return undefined;
	return {
		...(roams ? { roams: true as const } : {}),
		...(loadsAny ? { loadsAny: true as const } : {}),
	};
}

/** Whether a search reads the same of two revisions of a module. */
export function reachesAlike(left: ModuleOutline, right: ModuleOutline): boolean {
	const read = ({ imports, exports, constants, commonJS, families }: ModuleOutline) =>
		JSON.stringify([
			imports,
			exports,
			constants,
			commonJS,
			families.map(({ name, symbol, flow }) => [name, symbol, flow]),
		]);
	return read(left) === read(right);
}

/** The use that made something reachable: where one of the objects left its declaration. */
export interface ReachedBy {
	readonly module: string;
	readonly at: At | undefined;
	readonly why: string;
}

export interface Reached {
	/** The members of the global object that are read; null when it can be any. */
	readonly globals: ReadonlyMap<string | null, ReachedBy>;
	readonly intl: ReadonlyMap<string | null, ReachedBy>;
	/** The locale methods that calls by a computed name can reach. */
	readonly methods: ReadonlyMap<string, ReachedBy>;
	/** Every module whose outline the answer rests on. */
	readonly consulted: ReadonlySet<string>;
}

type ObjectKind = "global" | "intl";
interface Seen {
	readonly module: string;
	readonly uses: Uses;
}
/** What the declarations of a module recorded, by what a search asks for. */
interface ModuleFlow {
	readonly flows: ReadonlyArray<ValueFlow>;
	readonly functions: ReadonlyMap<string, FunctionFlow>;
	readonly reads: ReadonlyMap<Place, ReadonlyArray<Seen>>;
	readonly stores: ReadonlyMap<Place, Found>;
	/** It can load what it requires by a name it computes. */
	readonly computesRequires: boolean;
}
interface Callers {
	readonly calls: ReadonlyArray<{
		readonly module: string;
		readonly args: ReadonlyArray<Found>;
	}>;
	readonly results: ReadonlyArray<Seen>;
	readonly known: boolean;
}
interface Resolved {
	readonly module: string;
	readonly origin: Origin;
}
/** The names under which a module offers bindings, its own and those of others. */
interface Offered {
	readonly byBinding: ReadonlyMap<string, ReadonlyArray<string>>;
	/** Names for which no binding can be told. */
	readonly unclear: ReadonlyArray<string>;
}
/** What a module does with each binding it takes from another one. */
interface Taken {
	/** By the binding, for what it imports by name. */
	readonly named: ReadonlyMap<string, ReadonlyArray<Uses>>;
	/** It imports a name for which no binding can be told. */
	readonly isUnclear: boolean;
	/** What it does with each module object it gets. */
	readonly objects: ReadonlyArray<Uses>;
}
type Members = ReadonlyMap<string, ReadonlyArray<Seen>>;

const LOST: Callers = { calls: [], results: [], known: false };
const DEPTH = 24;
/** How many functions a search may be in the middle of, which bounds the stack it needs. */
const CALLER_DEPTH = 100;
const LOADED_BY_NAME = "which the program can load by a name it computes";

export function reachObjects(
	roaming: Iterable<string>,
	/** Whether some module can get hold of any other without naming it. */
	loadsAny: boolean,
	scope: ReachScope,
): Reached {
	return new Reach(scope, loadsAny).run(roaming);
}

class Reach {
	readonly #scope: ReachScope;
	readonly #loadsAny: boolean;
	readonly #reached = {
		global: new Map<string | null, ReachedBy>(),
		intl: new Map<string | null, ReachedBy>(),
	};
	readonly #methods = new Map<string, ReachedBy>();
	readonly #consulted = new Set<string>();
	readonly #exports: ExportScope;
	readonly #flows = new Map<string, ModuleFlow>();
	readonly #arrived = new Set<string>();
	readonly #callers = new Map<string, Callers | undefined>();
	readonly #plain = new Map<string, boolean>();
	/** Per object: what the program stores under each name, and what gets hold of that. */
	readonly #stored = {
		global: new Map<string, Array<Resolved>>(),
		intl: new Map<string, Array<Resolved>>(),
	};
	readonly #awaited = {
		global: new Map<string, Map<string, (target: Resolved) => void>>(),
		intl: new Map<string, Map<string, (target: Resolved) => void>>(),
	};
	readonly #exportUses = new Map<string, ReadonlyArray<Seen> | undefined>();
	readonly #functionPlaces = new Map<string, ReadonlyMap<string, Place>>();
	readonly #exportedPlaces = new Map<string, ReadonlySet<Place>>();
	readonly #resolvedExports = new Map<string, Resolved | undefined>();
	readonly #offered = new Map<string, Offered>();
	readonly #passedOn = new Map<string, ReadonlySet<string>>();
	readonly #taken = new Map<string, Taken>();
	readonly #members = new Map<Uses, Members | undefined>();
	/** What is left to do for each place an object arrived at. */
	readonly #pending: Array<() => void> = [];
	#depth = 0;
	#callerDepth = 0;
	/** Why the last search for readers gave up, for whoever asks what forced an answer. */
	#gaveUp = "";

	constructor(scope: ReachScope, loadsAny: boolean) {
		this.#scope = scope;
		this.#exports = { ...scope, read: (id) => this.#consulted.add(id) };
		this.#loadsAny = loadsAny;
	}

	run(roaming: Iterable<string>): Reached {
		for (const module of roaming)
			for (const { global = [], intl = [], methods = [] } of this.#flowOf(module).flows) {
				this.#uses("global", module, global, { module, at: undefined, why: "" });
				this.#uses("intl", module, intl, { module, at: undefined, why: "" });
				for (const [receiver, key, at] of methods)
					this.#method(module, receiver, key, { module, at, why: COMPUTED_METHOD });
			}
		for (const go of this.#pending) go();
		return {
			globals: this.#reached.global,
			intl: this.#reached.intl,
			methods: this.#methods,
			consulted: this.#consulted,
		};
	}

	#method(module: string, receiver: Found, key: Found, by: ReachedBy): void {
		const adds = (receivers: Found, keys: Found) =>
			[...localeMethods(receivers, keys)].filter((name) => !this.#methods.has(name));
		const origins = (found: Found) =>
			this.#resolve(module, found)?.map(({ origin }) => origin) ?? UNKNOWN;
		// Whoever stands for the binding decides nothing once the methods are reached anyway.
		if (adds(receiver, key).length === 0) return;
		const keys = origins(key);
		if (adds(receiver, keys).length === 0) return;
		for (const name of adds(origins(receiver), keys)) this.#methods.set(name, by);
	}

	#lose(object: ObjectKind, by: ReachedBy, why: string): void {
		this.#read(object, null, { ...by, why: by.why === "" ? why : `${by.why}, ${why}` });
	}

	#read(object: ObjectKind, name: string | null, by: ReachedBy): void {
		const reached = this.#reached[object];
		if (!reached.has(name)) reached.set(name, by);
	}

	#uses(object: ObjectKind, module: string, uses: Uses, by: ReachedBy): void {
		if (uses === 0) return this.#lose(object, by, "which lets it out");
		for (const use of uses) this.#use(object, module, use, by);
	}

	#use(object: ObjectKind, module: string, use: Use, from: ReachedBy): void {
		const at = use.at(-1);
		const by: ReachedBy =
			from.at === undefined && isAt(at) ? { module, at, why: from.why } : from;
		switch (use[0]) {
			case ".": {
				const [, name, result] = use;
				if (name !== SYMBOL_NAME && !(object === "global" && name === GLOBAL_OBJECT))
					this.#read(object, name, by);
				if (object !== "global") return;
				if (namesGlobalObject(name)) this.#uses("global", module, result, by);
				else if (name === "Intl") this.#uses("intl", module, result, by);
				return;
			}
			case "=": {
				const [, name, value] = use;
				if (name !== SYMBOL_NAME && name !== ANY_METHOD) this.#read(object, name, by);
				if (value[0] === Known.primitive && value.length === 1) return;
				for (const target of this.#resolve(module, value) ?? [unknownIn(module)])
					this.#store(object, name, target);
				return;
			}
			case "(":
				return this.#await(object, use[1], `this ${object}`, (target) =>
					this.#receive(object, target, by),
				);
			case "[": {
				const keys = this.#resolve(module, use[1]);
				if (keys === undefined) return this.#lose(object, by, "a computed name");
				for (const { origin } of keys) {
					const name = keyName(origin);
					if (name === undefined && origin !== Known.primitive)
						return this.#lose(object, by, "a computed name");
					if (name === undefined || name === SYMBOL_NAME) continue;
					const why = `\`${name}\` by a computed name`;
					if (readsReceiver(name) || (object === "global" && namesGlobalObject(name)))
						this.#lose(object, by, why);
					if (object === "global" && name === "Intl") this.#lose("intl", by, why);
					this.#read(object, name, by);
				}
				return;
			}
			case "call":
				// Only a `call` that the program gave the object can run.
				return this.#use(object, module, ["(", "call"], by);
			case "argument": {
				const [, index, callee, args, hasResult] = use;
				const argument = `argument ${index + 1}`;
				for (const { module: target, origin } of this.#resolve(module, callee) ?? [
					unknownIn(module),
				]) {
					if (isPrimitive(origin)) continue;
					if (!origin.startsWith(Root.function)) {
						const builtin = origin.startsWith(Known.builtin) ? origin.slice(1) : "";
						if (
							index === 0 &&
							!(hasResult && RETURNS_TARGET.has(builtin)) &&
							this.#readByBuiltin(object, module, builtin, args, by)
						)
							continue;
						this.#lose(object, by, `${argument} of ${described(origin)}`);
						continue;
					}
					const name = origin.slice(1);
					this.#arrive(object, target, `${index} of ${name}`, () =>
						this.#uses(object, target, this.#parameter(target, name, index), {
							...by,
							why: trail(by, `${argument} of \`${name}\``),
						}),
					);
				}
				return;
			}
			case "this":
				for (const target of this.#resolve(module, use[1]) ?? [unknownIn(module)])
					this.#receive(object, target, by);
				return;
			case "through":
				for (const target of this.#resolve(module, use[1]) ?? [unknownIn(module)])
					this.#through(object, target, by);
				return;
			case "test":
				for (const target of this.#resolve(module, use[1]) ?? [unknownIn(module)])
					this.#test(object, target, by);
				return;
			case ">":
				return this.#move(object, module, use[1], by);
			case "!":
				return this.#lose(object, by, use[1]);
		}
	}

	/** Whether a built-in reads only what its other arguments name of the object it gets first. */
	#readByBuiltin(
		object: ObjectKind,
		module: string,
		builtin: string,
		[, key, value]: ReadonlyArray<Found>,
		by: ReachedBy,
	): boolean {
		if (HARMLESS.has(builtin)) return true;
		if (builtin === "Object.assign") {
			this.#store(object, ANY_METHOD, unknownIn(module));
			return true;
		}
		const reads = KEYED.get(builtin);
		if (reads === undefined || key === undefined) return false;
		this.#use(object, module, ["[", key], by);
		if (reads === "read") return true;
		// What an accessor does with `this` can't be told from here.
		if (reads === "define" && !value?.every((origin) => origin === Known.record))
			return false;
		for (const { origin } of this.#resolve(module, key) ?? [])
			this.#store(object, keyName(origin) ?? ANY_METHOD, unknownIn(module));
		return true;
	}

	#giveUp(why: string): undefined {
		this.#gaveUp = why;
		return undefined;
	}

	#arrive(object: ObjectKind, module: string, place: string, go: () => void): void {
		const key = `${object}\t${module}\t${place}`;
		if (this.#arrived.has(key)) return;
		this.#arrived.add(key);
		this.#pending.push(go);
	}

	/** The object is what everyone who reads `place` gets. */
	#move(object: ObjectKind, module: string, place: Place, by: ReachedBy): void {
		this.#arrive(object, module, place, () => {
			const readers = this.#readersOf(module, place);
			if (readers === undefined)
				return this.#lose(object, by, `${describedPlace(place)}, ${this.#gaveUp}`);
			for (const { module: reader, uses } of readers)
				this.#uses(object, reader, uses, {
					...by,
					why: trail(by, describedPlace(place)),
				});
		});
	}

	/** A function gets the object as `this`. */
	#receive(object: ObjectKind, { module, origin }: Resolved, by: ReachedBy): void {
		if (isPrimitive(origin)) return;
		if (origin.startsWith(Root.function)) {
			const name = origin.slice(1);
			this.#arrive(object, module, `this of ${name}`, () => {
				const described = this.#functionOf(module, name);
				this.#uses(
					object,
					module,
					described === undefined ? 0 : (described.receiver ?? []),
					{
						...by,
						why: trail(by, `\`this\` of \`${name}\``),
					},
				);
			});
			return;
		}
		// Built-in functions ignore `this`, but the program can put its own in their place.
		if (origin.startsWith(Known.builtin)) {
			const name = origin.slice(1);
			if (!name.includes("."))
				return this.#await("global", name, `this ${object}`, (stored) =>
					this.#receive(object, stored, by),
				);
			if (isOriginal(name) && !name.includes(".prototype.")) return;
		}
		this.#lose(object, by, `\`this\` of ${described(origin)}`);
	}

	/** `call`, `apply` or `bind` of a value gets the object, which the inherited ones pass on. */
	#through(object: ObjectKind, target: Resolved, by: ReachedBy): void {
		const { origin } = target;
		if (origin.startsWith(Known.builtin) && !origin.includes("."))
			this.#await("global", origin.slice(1), `through ${object}`, (stored) =>
				this.#through(object, stored, by),
			);
		else if (!this.#inheritsCaller(target))
			this.#lose(object, by, `a \`call\` of ${described(origin)}`);
	}

	/** `instanceof` hands the object to the test of a class that has its own. */
	#test(object: ObjectKind, target: Resolved, by: ReachedBy): void {
		const { origin } = target;
		if (origin.startsWith(Known.builtin) && !origin.includes("."))
			this.#await("global", origin.slice(1), `test ${object}`, (stored) =>
				this.#test(object, stored, by),
			);
		else if (!this.#testsPrototype(target))
			this.#lose(object, by, "tested by a class that may read it");
	}

	/** Whether `instanceof` a value only walks prototypes. */
	#testsPrototype({ module, origin }: Resolved): boolean {
		if (origin.startsWith(Known.builtin)) return isOriginal(origin.slice(1));
		return origin.startsWith(Root.function)
			? this.#isPlain(module, origin)
			: origin !== Known.record && isPrimitive(origin);
	}

	/** Whether `call`, `apply` and `bind` of a value are those that every function inherits. */
	#inheritsCaller({ module, origin }: Resolved): boolean {
		if (origin.startsWith(Known.builtin)) return isOriginal(origin.slice(1));
		// A record can have a method of its own under those names.
		return origin.startsWith(Root.function)
			? this.#isPlain(module, origin)
			: origin !== Known.record && isPrimitive(origin);
	}

	/** Whether nobody who gets hold of a function can give it a member that calls it. */
	#isPlain(module: string, origin: Origin): boolean {
		const key = `${module}\t${origin}`;
		let isPlain = this.#plain.get(key);
		if (isPlain === undefined) {
			this.#plain.set(key, false);
			isPlain = this.#staysPlain(module, origin);
			this.#plain.set(key, isPlain);
		}
		return isPlain;
	}

	#staysPlain(module: string, origin: Origin): boolean {
		const described = this.#functionOf(module, origin.slice(1));
		if (described === undefined || described.ownCaller) return false;
		const readers = this.#readersOf(module, origin);
		if (readers === undefined) return false;
		const queue: Array<Seen> = [{ module, uses: described.self ?? [] }, ...readers];
		const passed = new Set<string>();
		for (const { module: user, uses } of queue) {
			if (uses === 0) return false;
			for (const use of uses)
				switch (use[0]) {
					case ".":
					case "~":
					case "call":
					case "through":
					case "test":
						break;
					case "=":
						if (setsCaller(use[1])) return false;
						break;
					case ">": {
						const place = `${user}\t${use[1]}`;
						if (passed.has(place)) break;
						passed.add(place);
						const further = this.#readersOf(user, use[1]);
						if (further === undefined) return false;
						queue.push(...further);
						break;
					}
					case "argument":
						for (const target of this.#resolve(user, use[2]) ?? [unknownIn(user)]) {
							if (isPrimitive(target.origin)) continue;
							if (!target.origin.startsWith(Root.function)) return false;
							const parameter = `${target.module}\t${target.origin}\t${use[1]}`;
							if (passed.has(parameter)) continue;
							passed.add(parameter);
							queue.push({
								module: target.module,
								uses: this.#parameter(target.module, target.origin.slice(1), use[1]),
							});
						}
						break;
					default:
						return false;
				}
		}
		return true;
	}

	#store(object: ObjectKind, name: string, target: Resolved): void {
		const { origin } = target;
		if (isPrimitive(origin) && origin !== Known.record) return;
		file(this.#stored[object], name, target);
		for (const [awaited, takers] of [...this.#awaited[object]])
			if (mayMatch(awaited, name)) for (const take of [...takers.values()]) take(target);
	}

	/** Hands everything the program stores under a name of an object to `take`, once per `purpose`. */
	#await(
		object: ObjectKind,
		name: string,
		purpose: string,
		take: (target: Resolved) => void,
	): void {
		const awaited = this.#awaited[object];
		const takers = awaited.get(name) ?? new Map<string, typeof take>();
		if (takers.has(purpose)) return;
		awaited.set(name, takers.set(purpose, take));
		for (const [stored, targets] of [...this.#stored[object]])
			if (mayMatch(name, stored)) for (const target of [...targets]) take(target);
	}

	#flowOf(module: string): ModuleFlow {
		const known = this.#flows.get(module);
		if (known !== undefined) return known;
		const flows: Array<ValueFlow> = [];
		const functions = new Map<string, FunctionFlow>();
		const reads = new Map<Place, Array<Seen>>();
		const stores = new Map<Place, Array<Origin>>();
		const counts = this.#scope.work?.counts;
		for (const { flow, entry } of this.#outline(module)?.families ?? []) {
			if (counts !== undefined) {
				counts.reachFamilies++;
				if (flow !== undefined) counts.reachFlows++;
				if (flow !== undefined && entry !== undefined) counts.reachEntryFlows++;
			}
			if (flow === undefined) continue;
			flows.push(flow);
			for (const [name, described] of Object.entries(flow.functions ?? {}))
				functions.set(name, described);
			for (const [place, uses] of Object.entries(flow.reads ?? {}))
				file(reads, place, { module, uses });
			for (const [place, found] of Object.entries(flow.stores ?? {}))
				for (const origin of found) file(stores, place, origin);
		}
		const computesRequires = flows.some(({ loads }) => loads !== undefined);
		const flow = { flows, functions, reads, stores, computesRequires };
		this.#flows.set(module, flow);
		return flow;
	}

	#functionOf(module: string, name: string): FunctionFlow | undefined {
		return this.#flowOf(module).functions.get(name);
	}

	#parameter(module: string, name: string, index: number): Uses {
		const described = this.#functionOf(module, name);
		if (described === undefined) return 0;
		const { parameters = [], rest = Infinity } = described;
		return index >= rest ? 0 : (parameters[index] ?? []);
	}

	#computesRequires(module: string): boolean {
		return this.#flowOf(module).computesRequires;
	}

	#readsOf(module: string, place: Place): ReadonlyArray<Seen> {
		return this.#flowOf(module).reads.get(place) ?? [];
	}

	/** What everyone who can read a place does with what it holds, when all of them are known. */
	#readersOf(module: string, place: Place): ReadonlyArray<Seen> | undefined {
		if (this.#depth > DEPTH) return this.#giveUp("which goes through too many modules");
		this.#depth++;
		try {
			if (place.startsWith(RETURNED)) {
				const callers = this.#callersOf(module, place.slice(RETURNED.length));
				return callers.known ? callers.results : undefined;
			}
			if (rootOf(place) === EXPORTS)
				return this.#exportReaders(module, place.slice(EXPORTS.length + 2));
			const imported = this.#bindingReaders(module, place);
			return imported && [...this.#readsOf(module, place), ...imported];
		} finally {
			this.#depth--;
		}
	}

	/** Reads by importers of a binding that an ES module exports: a cell or a function. */
	#bindingReaders(module: string, place: Place): ReadonlyArray<Seen> | undefined {
		if (!this.#exportedPlacesOf(module).has(place)) return [];
		if (this.#loadsAny) return this.#giveUp(LOADED_BY_NAME);
		const readers: Array<Seen> = [];
		const binding = bindingKey({ module, origin: place });
		// The modules through which the binding can be had, by any name.
		const offering = new Set([module]);
		for (const offered of offering) {
			const { byBinding, unclear } = this.#offeredBy(offered);
			const names = byBinding.get(binding) ?? [];
			for (const importer of this.#scope.importersOf(offered)) {
				if (this.#computesRequires(importer)) return this.#giveUp(LOADED_BY_NAME);
				if (this.#passesOn(importer).has(offered)) offering.add(importer);
				const { named, isUnclear, objects } = this.#takenFrom(importer, offered);
				if (isUnclear) return this.#giveUp(`imported by ${importer}`);
				for (const uses of named.get(binding) ?? [])
					readers.push({ module: importer, uses });
				if (names.length === 0 && unclear.length === 0) continue;
				for (const object of objects) {
					const members = this.#membersOf(importer, offered, object);
					if (members === undefined) return undefined;
					if (unclear.some((name) => members.has(name)))
						return this.#giveUp(`imported by ${importer}`);
					for (const name of names) readers.push(...(members.get(name) ?? []));
				}
			}
		}
		return readers;
	}

	/** The cells and functions of a module that it exports. */
	#exportedPlacesOf(module: string): ReadonlySet<Place> {
		let places = this.#exportedPlaces.get(module);
		if (places === undefined) {
			const found = new Set<Place>();
			for (const { interface: entry } of this.#scope.exportsOf(module) ?? []) {
				const place = this.#bindingPlace(module, entry);
				if (place !== undefined) found.add(place);
			}
			this.#exportedPlaces.set(module, (places = found));
		}
		return places;
	}

	#offeredBy(module: string): Offered {
		let offered = this.#offered.get(module);
		if (offered === undefined) {
			const byBinding = new Map<string, Array<string>>();
			const unclear: Array<string> = [];
			for (const name of this.#namesOf(module)) {
				const found = this.#exported(module, name);
				if (found === undefined) unclear.push(name);
				else file(byBinding, bindingKey(found), name);
			}
			this.#offered.set(module, (offered = { byBinding, unclear }));
		}
		return offered;
	}

	/** The modules whose exports a module exports in turn. */
	#passesOn(module: string): ReadonlySet<string> {
		let targets = this.#passedOn.get(module);
		if (targets === undefined) {
			const found = new Set<string>();
			for (const { interface: entry } of this.#scope.exportsOf(module) ?? [])
				if (
					entry.kind === "reexport" ||
					entry.kind === "star" ||
					entry.kind === "namespace"
				) {
					const target = this.#scope.resolve(module, entry.specifier);
					if (target !== undefined) found.add(target);
				}
			this.#passedOn.set(module, (targets = found));
		}
		return targets;
	}

	#takenFrom(importer: string, module: string): Taken {
		const key = `${importer}	${module}`;
		let taken = this.#taken.get(key);
		if (taken === undefined) {
			const named = new Map<string, Array<Uses>>();
			const objects: Array<Uses> = [];
			let isUnclear = false;
			for (const { imported, isRequired, uses } of this.#requestsOf(importer, module)) {
				if (imported !== undefined) {
					const found = this.#exported(module, imported);
					if (found === undefined) isUnclear = true;
					else file(named, bindingKey(found), uses);
				}
				// A CommonJS module hands out its exports object, not these bindings.
				else if (!isRequired || !this.#isCommonJS(module)) objects.push(uses);
			}
			this.#taken.set(key, (taken = { named, isUnclear, objects }));
		}
		return taken;
	}

	/** What `importer` does with each member of a module object, when it keeps it to itself. */
	#membersOf(importer: string, module: string, object: Uses): Members | undefined {
		if (this.#members.has(object))
			return (
				this.#members.get(object) ?? this.#giveUp(`whose module leaks in ${importer}`)
			);
		// Asked for again while it is being found, it counts as leaking.
		this.#members.set(object, undefined);
		const uses = this.#followed([{ module: importer, uses: object }], (method) => {
			const target = this.#exported(module, method);
			return target === undefined ? [] : [target];
		});
		if (uses === undefined) return undefined;
		const members = new Map<string, Array<Seen>>();
		for (const { module: user, uses: known } of uses)
			for (const use of known || [])
				if (use[0] === ".") file(members, use[1], { module: user, uses: use[2] });
		this.#members.set(object, members);
		return members;
	}

	/** Reads of one member of what a CommonJS module exports, or of the whole for `WHOLE`. */
	#exportReaders(module: string, name: string): ReadonlyArray<Seen> | undefined {
		if (this.#loadsAny) return this.#giveUp(LOADED_BY_NAME);
		for (const importer of this.#scope.importersOf(module))
			if (this.#computesRequires(importer)) return this.#giveUp(LOADED_BY_NAME);
		if (name === WHOLE) return [...this.#exportObjects(module)];
		const uses = this.#usesOfExports(module);
		return uses && memberUses(uses, name);
	}

	/** What is done with the exports object of a CommonJS module, wherever it goes. */
	#usesOfExports(module: string): ReadonlyArray<Seen> | undefined {
		if (this.#exportUses.has(module)) return this.#exportUses.get(module);
		this.#exportUses.set(module, undefined);
		const uses = this.#followed(this.#exportObjects(module));
		this.#exportUses.set(module, uses);
		return uses;
	}

	/**
	 * What a module does with each thing it asks another one for: a name it imports, or
	 * the module object when `imported` is undefined.
	 */
	*#requestsOf(
		importer: string,
		module: string,
	): Iterable<{
		readonly imported?: string;
		readonly isRequired: boolean;
		readonly uses: Uses;
	}> {
		for (const { specifier, require, resolveOnly, dynamic } of this.#outline(importer)
			?.imports ?? []) {
			if (resolveOnly || this.#scope.resolve(importer, specifier) !== module) continue;
			const place =
				require === undefined ? Root.namespace + specifier : Root.require + require;
			const objects = this.#readsOf(importer, place);
			const isRequired = require !== undefined;
			for (const { uses } of objects) yield { isRequired, uses };
			// Nothing describes a load whose result no operation of its own reads.
			if (objects.length === 0 && (dynamic || isRequired)) yield { isRequired, uses: 0 };
			if (isRequired) continue;
			for (const [at, reads] of this.#flowOf(importer).reads) {
				if (!at.startsWith(Root.import)) continue;
				const [imported, from] = importOf(at);
				if (from !== specifier) continue;
				for (const { uses } of reads) yield { imported, isRequired, uses };
			}
		}
	}

	/** Every use of the exports object of a CommonJS module. */
	*#exportObjects(module: string): Iterable<Seen> {
		yield* this.#readsOf(module, EXPORTS);
		for (const importer of this.#scope.importersOf(module))
			for (const { imported, uses } of this.#requestsOf(importer, module))
				if (imported === undefined) yield { module: importer, uses };
		// Its ES module side keeps the members that imports can name in cells.
		for (const [place, found] of this.#flowOf(module).stores)
			for (const origin of found)
				if (rootOf(origin) === EXPORTS) {
					const member = origin.slice(EXPORTS.length + 2);
					for (const seen of this.#bindingReaders(module, place) ?? [
						{ module, uses: 0 as const },
					])
						yield member === ""
							? seen
							: { module: seen.module, uses: [[".", member, seen.uses]] };
				}
	}

	/**
	 * Every use of an object with known members, also where it moves and in its methods, which
	 * get it as `this`. `methodsOf` finds those, unless the uses themselves store them.
	 */
	#followed(
		references: Iterable<Seen>,
		methodsOf?: (name: string) => ReadonlyArray<Resolved>,
	): ReadonlyArray<Seen> | undefined {
		const found = [...references];
		const passed = new Set<string>();
		const once = (key: string) => !passed.has(key) && passed.add(key);
		const stored = new Map<string, Array<Resolved>>();
		const called = new Set<string>();
		/** Goes on in the methods, and tells whether it could. */
		const receives = (methods: ReadonlyArray<Resolved>): boolean => {
			for (const { module, origin } of methods) {
				if (!once(`method\t${module}\t${origin}`)) continue;
				for (const target of this.#resolve(module, [origin]) ?? [unknownIn(module)]) {
					if (isPrimitive(target.origin)) continue;
					if (target.origin.startsWith(Known.builtin))
						if (isOriginal(target.origin.slice(1))) continue;
						else return false;
					if (!target.origin.startsWith(Root.function)) return false;
					const described = this.#functionOf(target.module, target.origin.slice(1));
					if (described === undefined) return false;
					if (described.receiver !== undefined)
						found.push({ module: target.module, uses: described.receiver });
				}
			}
			return true;
		};
		for (const { module, uses } of found) {
			const lost = () => this.#giveUp(`whose module leaks in ${module}`);
			if (uses === 0) return lost();
			for (const use of uses)
				switch (use[0]) {
					case ".":
					case "~":
					case "call":
						break;
					case "=": {
						const [, name, value] = use;
						const targets = value.map((origin) => ({ module, origin }));
						const known = stored.get(name);
						if (known === undefined) stored.set(name, targets);
						else known.push(...targets);
						if (called.has(name) && !receives(targets)) return lost();
						break;
					}
					case "(":
						if (called.has(use[1])) break;
						called.add(use[1]);
						if (use[1] === ANY_METHOD) return lost();
						if (!receives(methodsOf?.(use[1]) ?? stored.get(use[1]) ?? [])) return lost();
						break;
					case ">": {
						if (!once(`place\t${module}\t${use[1]}`)) break;
						const readers = this.#readersOf(module, use[1]);
						if (readers === undefined) return undefined;
						found.push(...readers);
						break;
					}
					case "test":
						for (const target of this.#resolve(module, use[1]) ?? [unknownIn(module)])
							if (!this.#testsPrototype(target)) return lost();
						break;
					default:
						return lost();
				}
		}
		return found;
	}

	/** Every call of a function, and what becomes of their results. */
	#callersOf(module: string, name: string): Callers {
		const key = `${module}\t${name}`;
		if (this.#callers.has(key)) return this.#callers.get(key) ?? LOST;
		if (this.#callerDepth === CALLER_DEPTH) {
			this.#giveUp("which goes through too many functions");
			return LOST;
		}
		this.#callers.set(key, undefined);
		this.#callerDepth++;
		const found = this.#findCallers(module, name) ?? LOST;
		this.#callerDepth--;
		this.#callers.set(key, found);
		return found;
	}

	#findCallers(module: string, name: string): Callers | undefined {
		const described = this.#functionOf(module, name);
		const readers = this.#readersOf(module, Root.function + name);
		if (described === undefined || readers === undefined) return undefined;
		const lost = (user: string) => this.#giveUp(`which \`${name}\` returns to ${user}`);
		const calls: Array<Callers["calls"][number]> = [];
		const results: Array<Seen> = [];
		const queue: Array<Seen> = [{ module, uses: described.self ?? [] }, ...readers];
		for (const { module: user, uses } of queue) {
			if (uses === 0 || queue.length > 10_000) return lost(user);
			for (const use of uses)
				switch (use[0]) {
					case ".":
						if (LEAKING_MEMBERS.has(use[1])) return lost(user);
						break;
					case "=":
					case "~":
						break;
					case "call":
						calls.push({ module: user, args: use[1] });
						results.push({ module: user, uses: use[2] });
						break;
					case ">": {
						const further = this.#readersOf(user, use[1]);
						if (further === undefined) return undefined;
						queue.push(...further);
						break;
					}
					case "through":
						for (const target of this.#resolve(user, use[1]) ?? [unknownIn(user)])
							if (!this.#inheritsCaller(target)) return lost(user);
						break;
					case "test":
						for (const target of this.#resolve(user, use[1]) ?? [unknownIn(user)])
							if (!this.#testsPrototype(target)) return lost(user);
						break;
					case "argument":
						for (const { module: target, origin } of this.#resolve(user, use[2]) ?? [
							unknownIn(user),
						]) {
							if (isPrimitive(origin)) continue;
							if (!origin.startsWith(Root.function)) return lost(user);
							queue.push({
								module: target,
								uses: this.#parameter(target, origin.slice(1), use[1]),
							});
						}
						break;
					default:
						return lost(user);
				}
		}
		return { calls, results, known: true };
	}

	#outline(module: string): ModuleOutline | undefined {
		this.#consulted.add(module);
		return this.#scope.outlineOf(module);
	}

	#isCommonJS(module: string): boolean {
		return this.#readsOf(module, EXPORTS).length > 0;
	}

	/** Every name that a module exports, also through a star. */
	#namesOf(module: string): ReadonlySet<string> {
		const names = new Set<string>();
		const offering = new Set([module]);
		for (const offered of offering)
			for (const { name, interface: entry } of this.#scope.exportsOf(offered) ?? [])
				if (entry.kind === "star") {
					const target = this.#scope.resolve(offered, entry.specifier);
					if (target !== undefined) offering.add(target);
				} else names.add(name);
		return names;
	}

	/** The binding a module exports under a name, as an origin in the module that owns it. */
	#exported(module: string, name: string): Resolved | undefined {
		const key = `${module}\t${name}`;
		if (this.#resolvedExports.has(key)) return this.#resolvedExports.get(key);
		const exported = this.#resolveExport(module, name);
		this.#resolvedExports.set(key, exported);
		return exported;
	}

	#resolveExport(module: string, name: string): Resolved | undefined {
		const found = resolveExport(this.#exports, module, name);
		if (found === undefined || found === "ambiguous") return undefined;
		if (found.interface.kind === "host") return { module, origin: Known.unknown };
		if (found.interface.kind === "namespace") return undefined;
		const place = this.#bindingPlace(found.module, found.interface);
		return { module: found.module, origin: place ?? Known.constant + found.name };
	}

	#bindingPlace(
		module: string,
		entry: ModuleOutline["exports"][number]["interface"],
	): Place | undefined {
		if (entry.kind === "state") return slotPlace(entry.slot);
		if (entry.kind !== "function") return undefined;
		let places = this.#functionPlaces.get(module);
		if (places === undefined) {
			places = new Map(
				this.#outline(module)?.families.map(({ symbol, name }) => [
					symbol,
					Root.function + name,
				]),
			);
			this.#functionPlaces.set(module, places);
		}
		return places.get(entry.symbol);
	}

	/** Everything a value can be, across bindings; undefined when something else could be. */
	#resolve(module: string, found: Found): ReadonlyArray<Resolved> | undefined {
		const resolved = new Map<string, Resolved>();
		const seen = new Set<string>();
		const queue: Array<Resolved> = found.map((origin) => ({ module, origin }));
		for (const next of queue) {
			const key = `${next.module}\t${next.origin}`;
			if (seen.has(key)) continue;
			seen.add(key);
			if (seen.size > 200) return undefined;
			const further = this.#step(next);
			if (further === undefined) return undefined;
			if (further === next) resolved.set(key, next);
			else queue.push(...(further as ReadonlyArray<Resolved>));
		}
		return [...resolved.values()];
	}

	/** The origin itself when it names a value, or what the binding it names holds. */
	#step(at: Resolved): Resolved | ReadonlyArray<Resolved> | undefined {
		const { module, origin } = at;
		const root = rootOf(origin);
		const member =
			root.length === origin.length ? undefined : origin.slice(root.length + 2);
		const within = (found: Found) => found.map((entry) => ({ module, origin: entry }));
		switch (root[0]) {
			case Root.function:
				return member === undefined ? at : undefined;
			case Known.text:
			case Known.string:
			case Known.symbol:
			case Known.primitive:
			case Known.record:
			case Known.builtin:
				return at;
			case Root.slot: {
				if (member !== undefined) return undefined;
				const stored = this.#flowOf(module).stores.get(root);
				return stored && within(stored);
			}
			case Known.constant: {
				const expression = this.#outline(module)?.constants.find(
					({ name }) => name === root.slice(1),
				)?.expression;
				if (expression?.kind === "read") {
					if (expression.specifier === null)
						return [{ module, origin: Known.constant + expression.name }];
					const target = this.#scope.resolve(module, expression.specifier);
					const read = target && this.#exported(target, expression.name);
					return read ? [read] : undefined;
				}
				if (expression?.kind !== "literal") return undefined;
				const value = decodeConstant(expression.value);
				return typeof value === "string"
					? [{ module, origin: Known.text + value }]
					: [{ module, origin: Known.primitive }];
			}
			case Root.import: {
				if (member !== undefined) return undefined;
				const [name, specifier] = importOf(root);
				const target = this.#scope.resolve(module, specifier);
				const found = target === undefined ? undefined : this.#exported(target, name);
				return found && [found];
			}
			case Root.namespace:
			case Root.require: {
				if (member === undefined || member.includes("\n")) return undefined;
				const request = root.slice(1);
				const specifier =
					root[0] === Root.namespace
						? request
						: this.#outline(module)?.imports.find(({ require }) => require === request)
								?.specifier;
				const target = specifier && this.#scope.resolve(module, specifier);
				if (!target) return undefined;
				if (this.#isCommonJS(target)) return this.#exportsStored(target, member);
				const found = this.#exported(target, member);
				return found && [found];
			}
			case Known.result: {
				const gives =
					member === undefined
						? this.#functionOf(module, root.slice(1))?.gives
						: undefined;
				return gives && within(gives);
			}
			case Known.parameter: {
				const [index, name] = root.slice(1).split("\t");
				if (name === undefined || member !== undefined) return undefined;
				const callers = this.#callersOf(module, name);
				if (!callers.known) return undefined;
				return callers.calls.flatMap(({ module: caller, args }) =>
					(args[Number(index)] ?? [Known.primitive]).map((entry) => ({
						module: caller,
						origin: entry,
					})),
				);
			}
			default:
				if (root !== EXPORTS || member === undefined || member.includes("\n"))
					return undefined;
				return this.#exportsStored(module, member);
		}
	}

	/** What a CommonJS module exports under a name, when nobody unknown can change it. */
	#exportsStored(module: string, name: string): ReadonlyArray<Resolved> | undefined {
		if (this.#loadsAny || this.#depth > DEPTH) return undefined;
		for (const importer of this.#scope.importersOf(module))
			if (this.#computesRequires(importer)) return undefined;
		this.#depth++;
		try {
			const stored: Array<Resolved> = [];
			const known = this.#usesOfExports(module);
			if (known === undefined) return undefined;
			for (const { module: user, uses } of known)
				for (const use of uses || []) {
					if (use[0] !== "=") continue;
					if (use[1] === WHOLE || use[1] === ANY_METHOD) return undefined;
					if (use[1] === name)
						stored.push(...use[2].map((origin) => ({ module: user, origin })));
				}
			return stored.length === 0 ? undefined : stored;
		} finally {
			this.#depth--;
		}
	}
}

function bindingKey({ module, origin }: Resolved): string {
	return `${module}\t${origin}`;
}

/** What `uses`, which name every member, do with one of them. */
function memberUses(uses: ReadonlyArray<Seen>, name: string): ReadonlyArray<Seen> {
	return uses.flatMap(({ module, uses: known }) =>
		(known || []).flatMap((use) =>
			use[0] === "." && use[1] === name ? [{ module, uses: use[2] }] : [],
		),
	);
}

function isAt(value: unknown): value is At {
	return Array.isArray(value) && value.length === 3 && typeof value[1] === "number";
}

/** Whether a value can't be called. */
function isPrimitive(origin: Origin): boolean {
	return (
		origin.startsWith(Known.text) ||
		origin.startsWith(Known.string) ||
		origin === Known.primitive ||
		origin === Known.symbol ||
		origin === Known.record
	);
}

function unknownIn(module: string): Resolved {
	return { module, origin: Known.unknown };
}

function mayMatch(called: string, stored: string): boolean {
	return called === stored || called === ANY_METHOD || stored === ANY_METHOD;
}

function trail(by: ReachedBy, next: string): string {
	return by.why === "" ? next : `${by.why}, ${next}`;
}

function described(origin: Origin): string {
	return origin.startsWith(Known.builtin)
		? `the built-in \`${origin.slice(1)}\``
		: "a function nobody knows";
}

function describedPlace(place: Place): string {
	if (place.startsWith(RETURNED))
		return `the result of \`${place.slice(RETURNED.length)}\``;
	if (rootOf(place) === EXPORTS) {
		const name = place.slice(EXPORTS.length + 2);
		return name === "" ? "`module.exports`" : `the export \`${name}\``;
	}
	return "a variable of the module";
}
