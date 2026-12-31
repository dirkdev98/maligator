import type { Machine, Roles } from "./machine.ts";
import type { RegisterFile } from "./regalloc.ts";

/** The code of one family, with where its tables are. */
export interface MachineFunction<Relocation = unknown> {
	/** The instructions, then the position table at `codeSize`. */
	readonly code: Uint8Array;
	readonly entryAdapter?: number;
	readonly codeSize: number;
	readonly positionCount: number;
	readonly relocations: ReadonlyArray<Relocation>;
	readonly frameSize: number;
	/**
	 * The family's site section, addressed through `SITE_SYMBOL`: its names and object
	 * literal rows, which nothing writes at run time. Empty when the family names
	 * nothing.
	 */
	readonly sites: Uint8Array;
	/** The `MalPocSite` rows and interned-key words of its state block in each isolate. */
	readonly siteCount: number;
	readonly keyCount: number;
}

/** The symbols of the definition rows that one points at. */
export interface RowTargets {
	/** Per copied position: the function that came from. */
	readonly copied: ReadonlyArray<string>;
	readonly image?:
		| { readonly bytes: number; readonly definitions: ReadonlyArray<string> }
		| undefined;
	/** The function's entry that takes Numbers from C, or the function that an entry is one of. */
	readonly numbers?: string | undefined;
	/** The function's entry that gives an iterator step `done` and leaves `value` in the arguments. */
	readonly iteratorNext?: string | undefined;
}

/** What a family's object defines and refers to, by the names its format gives them. */
export interface FamilySymbols {
	readonly symbol: string;
	readonly definition: string;
	readonly file: Uint8Array;
	/** Symbols of other families. The pack's own are not among them. */
	readonly references: ReadonlySet<string>;
	/** The definition rows among `references`: data, which no code calls. */
	readonly referencedRows: ReadonlySet<string>;
	/** The definition rows that the family's own points at. */
	readonly rows: RowTargets;
}

export interface WrittenObject {
	readonly bytes: Uint8Array;
	/** File range of the unplaced code. */
	readonly textOffset: number;
	readonly textSize: number;
	/** The Mach-O text relocation sites, packed as little-endian word offsets. */
	readonly patch?: {
		readonly sites: string;
		readonly helpers: ReadonlyArray<string>;
	};
	/** File offset of the definition row. */
	readonly dataOffset: number | undefined;
}

/** How the code of a family becomes a relocatable object. */
export interface ObjectFormat<Code extends MachineFunction = MachineFunction> {
	/** The format's name for a symbol, which the compiler itself names as Mach-O does. */
	readonly symbol: (name: string) => string;
	/** `row` is the family's definition row. */
	write(code: Code, row: Uint8Array, names: FamilySymbols): WrittenObject;
	/** Throws when `bytes` is not the object that `code` and `names` promise. */
	verify(bytes: Uint8Array, code: Code, names: FamilySymbols): void;
}

/**
 * A machine and an object format, as data for the parts of the compiler that they
 * share: which registers there are, and what the instructions can do.
 */
export interface Target<Relocation = unknown> extends ObjectFormat<
	MachineFunction<Relocation>
> {
	readonly name: "arm64" | "x64";
	readonly registers: RegisterFile;
	readonly roles: Roles;
	/** A comparison takes its second operand from memory, where others load it first. */
	readonly comparesMemory: boolean;
	/** Calls the preserving entries of the narrow machine, whose homes are its own. */
	readonly narrowEntries?: boolean;
	/** A physical value register reserved by operations that need the word scratch. */
	readonly wordRegister?: number;
	/**
	 * How many bytes at the bottom of its frame a function keeps for the arguments of a
	 * compiled call that don't travel in registers.
	 */
	readonly stackArguments: number;
	/** The largest immediate that the operations of the machine take. The smallest is 0. */
	readonly immediates: number;
	/** The smallest signed int32 immediate and the largest magnitude for multiply. */
	readonly int32Immediates: { readonly min: number; readonly factor: number };
	/**
	 * The largest offsets at which the machine loads a word and a byte from a base, without
	 * adding to the base first.
	 */
	readonly reach: { readonly word: number; readonly byte: number };
	/** What the size of every instruction is a multiple of, in bytes. */
	readonly codeUnit: number;
	/** The machine loads and stores half-precision floats. */
	readonly float16: boolean;
	/** The pack holds `SHARED_CODE` for these roles. Without it every site has its own copy. */
	readonly sharedCode: boolean;
	/** A machine for one function. `far` makes every branch reach any label. */
	machine(far: boolean): Machine<Relocation>;
}
