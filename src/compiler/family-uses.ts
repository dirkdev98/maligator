import type { FamilySummary, UseAt } from "./analyzed-module.ts";
import { GlobalRead, memberRead, Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { GLOBAL_OBJECT } from "./member-installers.ts";
import {
	canonicalHostSpecifier,
	HOST_IMPORTS,
	hostImportKey,
	hostImportSlot,
	NODE_HOST_NAMESPACE,
} from "./node-host.ts";
import { runtime } from "./runtime-operations.ts";
import { positionOf } from "./value-flow.ts";

const ATTACH_CREATED_REQUIRE = runtime("attachCreatedRequire");
const HOST_READ = runtime("hostRead");
const IMPORT_META = runtime("importMeta");
const IMPORT_MODULE_REQUEST = runtime("importModuleRequest");
const IMPORT_REGISTERED_MODULE = runtime("importRegisteredModule");
const MAX_PATH = 16;
/** What a runtime operation needs to be there without a read of the global itself. */
const NEEDED_GLOBALS: ReadonlyMap<number, string> = new Map([
	[runtime("assetHandle"), "maligator:assets"],
	[runtime("bigintLiteral"), "BigInt"],
	[IMPORT_META, "import.meta"],
	[IMPORT_MODULE_REQUEST, "import.meta"],
	[IMPORT_REGISTERED_MODULE, "import.meta"],
	[runtime("jsonModule"), "JSON"],
	[runtime("newDisposeCapability"), "DisposableStack"],
	[runtime("regexpLiteral"), "RegExp"],
	[runtime("regexpShared"), "RegExp"],
]);

/** The members of one binding that a family reads. */
interface MemberReads {
	readonly specifier: string | null;
	readonly name: string;
	readonly fields: Set<string>;
	paths?: Map<string, ReadonlyArray<string>>;
}

/** What a family uses of other modules, of its own cells and of the globals. */
export class FamilyUses {
	readonly reads: Array<FamilySummary["reads"][number]> = [];
	readonly closures: Array<string> = [];
	readonly members = new Map<string, MemberReads>();
	readonly globals = new Map<string, { optional: boolean; at?: UseAt }>();
	importMeta = false;
	createdRequires = false;
	readonly #ir: FamilyIr;
	#paths:
		| Map<
				number,
				{
					readonly reads: MemberReads;
					readonly path: ReadonlyArray<string>;
				}
		  >
		| undefined;
	readonly #place: (offset: number) => readonly [line: number, column: number];
	readonly #lateTables: ReadonlySet<string>;

	constructor(
		ir: FamilyIr,
		place: (offset: number) => readonly [line: number, column: number],
		lateTables: ReadonlySet<string>,
	) {
		this.#ir = ir;
		this.#place = place;
		this.#lateTables = lateTables;
	}

	/** Where the operation at `index` is in the source, if anywhere. */
	at(index: number, why?: string): { at?: UseAt } {
		if (index >= this.#ir.length) return {};
		const position = positionOf(this.#ir, index);
		if (position < 0) return {};
		const at = this.#place(position);
		return { at: why === undefined ? at : [...at, why] };
	}

	useGlobal(
		name: string,
		optional: boolean,
		index = this.#ir.length,
		why?: string,
	): void {
		const known = this.globals.get(name);
		if (known === undefined) this.globals.set(name, { optional, ...this.at(index, why) });
		else known.optional &&= optional;
	}

	gather(): void {
		const ir = this.#ir;
		const constants = new Set<number>();
		const closures = new Set<number>();
		const read = new Set<string>();
		for (let index = 0; index < ir.length; index++) {
			const a = ir.a[index]!;
			switch (ir.op[index]) {
				case Op.ConstantRead:
					if (constants.has(a)) break;
					constants.add(a);
					this.#readConstant(a, read);
					break;
				case Op.Closure:
					if (closures.has(a)) break;
					closures.add(a);
					this.closures.push(ir.closures[a]!);
					break;
				case Op.GetNamed:
					this.#readMember(index);
					break;
				case Op.Global:
					// Uses of the global object itself are followed to its members elsewhere.
					if (ir.names[a] !== GLOBAL_OBJECT)
						this.useGlobal(ir.names[a]!, ir.b[index] === GlobalRead.typeof, index);
					break;
				case Op.SetGlobal:
					this.useGlobal(ir.names[a]!, false, index);
					break;
				case Op.MathCall:
					this.useGlobal("Math", false, index);
					break;
				case Op.Runtime:
					this.#callRuntime(index, a);
			}
		}
	}

	#readConstant(entry: number, read: Set<string>): void {
		const { specifier, name, namespace, deferred, dynamic, optional, receiver } =
			this.#ir.constantRefs[entry]!;
		if (dynamic) this.useGlobal("import.meta", false);
		const key = JSON.stringify([
			specifier,
			name,
			namespace,
			deferred,
			dynamic,
			optional,
			receiver,
		]);
		if (read.has(key)) return;
		read.add(key);
		this.reads.push({
			specifier,
			name,
			...(namespace ? { namespace } : {}),
			...(deferred ? { deferred } : {}),
			...(dynamic ? { dynamic } : {}),
			...(optional ? { optional } : {}),
			...(receiver ? { receiver } : {}),
		});
	}

	#readMember(index: number): void {
		const ir = this.#ir;
		const read = memberRead(ir, index);
		if (read === undefined) {
			const parent = this.#paths?.get(ir.a[index]!);
			// Every prefix of a chain is kept, so a very long one ends somewhere.
			if (parent === undefined || parent.path.length === MAX_PATH) return;
			const path = [...parent.path, ir.names[ir.b[index]!]!];
			(parent.reads.paths ??= new Map()).set(JSON.stringify(path), path);
			this.#paths!.set(index, { reads: parent.reads, path });
			return;
		}
		const { specifier, name, field, declared } = read;
		if (!declared && !this.#lateTables.has(name)) return;
		const key = `${specifier ?? ""}\t${name}`;
		let reads = this.members.get(key);
		if (reads === undefined)
			this.members.set(key, (reads = { specifier, name, fields: new Set() }));
		reads.fields.add(field);
		if (specifier !== null)
			(this.#paths ??= new Map()).set(index, { reads, path: [field] });
	}

	#callRuntime(index: number, operation: number): void {
		const needed = NEEDED_GLOBALS.get(operation);
		if (needed !== undefined) this.useGlobal(needed, false, index);
		if (operation === ATTACH_CREATED_REQUIRE) this.createdRequires = true;
		else if (operation === IMPORT_META) this.importMeta = true;
		else if (
			operation === IMPORT_REGISTERED_MODULE ||
			operation === IMPORT_MODULE_REQUEST
		)
			this.#importRequested(index);
		else if (operation === HOST_READ) {
			const ir = this.#ir;
			const slot = ir.operands[ir.b[index]!]!;
			const { specifier, imported } = HOST_IMPORTS[ir.constants[ir.a[slot]!]!]!;
			this.useGlobal(hostImportKey(specifier, imported), false, index);
		}
	}

	/** The request finds a built-in only among those the program installs. */
	#importRequested(index: number): void {
		const ir = this.#ir;
		const source = ir.operands[ir.b[index]!]!;
		if (ir.op[source] !== Op.String) return;
		const specifier = canonicalHostSpecifier(ir.names[ir.a[source]!]!);
		if (hostImportSlot(specifier, NODE_HOST_NAMESPACE) >= 0)
			this.useGlobal(hostImportKey(specifier, NODE_HOST_NAMESPACE), false, index);
	}
}
