import { readFileSync } from "node:fs";
import * as path from "node:path";
import { sha256 } from "../../store/store.ts";
import type { RuntimePack } from "../pack.ts";

/**
 * An input or a request the standalone writer does not support. Strict standalone
 * output never falls back to a linker: the build fails with this reason, and the
 * full linker stays an explicit choice.
 */
export class StandaloneRejection extends Error {
	override readonly name = "StandaloneRejection";
}

export function isStandaloneRejection(error: unknown): error is StandaloneRejection {
	return error instanceof StandaloneRejection;
}

export const LINKER_HINT = "build with --link linker to link it with the full linker";

export interface StandaloneRequest {
	readonly pack: RuntimePack;
	/** Module archives in link order, as the build verified them. */
	readonly inputs: ReadonlyArray<string>;
	/** Family symbols in their required text order. */
	readonly order: ReadonlyArray<string>;
	/** What the program's stack traces name files relative to; see `sourceRoot`. */
	readonly sourceRoot: string;
	/** The installers the program's table names, in table order; see `selectInstallers`. */
	readonly installers: ReadonlyArray<string>;
	/**
	 * The file name a Mach-O executable is published under, which its ad hoc
	 * signature names as `ld`'s does.
	 */
	readonly identifier: string;
	/** Where prepared templates live; `standaloneTemplateRoot()` by default. */
	readonly templates?: string;
	/** A template that also provides the application's prepared native bindings. */
	readonly ffiTemplate?: string;
}

export interface StandaloneReport {
	readonly template: string;
	readonly installers: ReadonlyArray<string>;
	readonly codeBytes: number;
	readonly dataBytes: number;
	readonly rodataBytes: number;
	/** Load-time fixups the application adds: its absolute references and table rows. */
	readonly relocations: number;
	readonly objects: number;
}

const ARCHIVE_MAGIC = "!<arch>\n";
const MEMBER_HEADER = 60;

export interface ArchiveMember {
	readonly label: string;
	readonly bytes: Uint8Array;
}

/**
 * The members of a module archive the store wrote, each named by its payload's
 * digest. The store pads a payload with zeros, so `payloadEnd` finds where the
 * object ends from its own headers, or rejects a member of another format.
 */
export function readArchive(
	file: string,
	payloadEnd: (padded: Uint8Array, label: string) => number,
): Array<ArchiveMember> {
	const bytes = readFileSync(file);
	const ascii = (at: number, length: number) => bytes.toString("latin1", at, at + length);
	const reject = (message: string): never => {
		throw new StandaloneRejection(`${file}: ${message}`);
	};
	if (ascii(0, ARCHIVE_MAGIC.length) !== ARCHIVE_MAGIC) reject("not a module archive");
	const members: Array<ArchiveMember> = [];
	for (let at = ARCHIVE_MAGIC.length; at < bytes.length;) {
		const name = ascii(at, 16).trimEnd();
		const size = Number(ascii(at + 48, 10).trimEnd());
		const nameLength = Number(name.slice(3));
		if (
			at + MEMBER_HEADER > bytes.length ||
			ascii(at + 58, 2) !== "`\n" ||
			!name.startsWith("#1/") ||
			!Number.isInteger(size) ||
			!Number.isInteger(nameLength) ||
			nameLength > size ||
			at + MEMBER_HEADER + size > bytes.length
		)
			reject(`member at byte ${at} is not one the store writes`);
		const data = bytes.subarray(at + MEMBER_HEADER, at + MEMBER_HEADER + size);
		const digest = ascii(at + MEMBER_HEADER, nameLength).replace(/\0+$/, "");
		const label = `${path.basename(file)}(${digest.slice(0, 16)})`;
		const padded = data.subarray(nameLength);
		const end = payloadEnd(padded, label);
		const payload = padded.subarray(0, end);
		if (end > padded.length || sha256(payload) !== digest)
			throw new StandaloneRejection(`${label}: the object is damaged; build again`);
		members.push({ label, bytes: payload });
		at += MEMBER_HEADER + size + (size % 2);
	}
	return members;
}

/** An object as extraction sees it: global definitions, and undefined globals in symbol table order. */
export interface Extractable {
	readonly label: string;
	readonly defines: ReadonlyArray<string>;
	readonly undefineds: ReadonlyArray<string>;
}

export interface Extraction<T extends Extractable> {
	/** Objects the entry reaches, in the order a linker extracts them. */
	readonly objects: ReadonlyArray<T>;
	readonly definitions: ReadonlyMap<string, T>;
	/** Runtime symbols the objects reference, with the first object referencing each. */
	readonly imports: ReadonlyMap<string, T>;
}

/**
 * The objects `entry` reaches, as a linker reading archives extracts them: an
 * object joins only when the entry reaches it, depth first in symbol table order,
 * and the first archive defining a name wins.
 */
export function extract<T extends Extractable>(
	members: ReadonlyArray<T>,
	entry: string,
): Extraction<T> {
	const lazy = new Map<string, T>();
	for (const member of members)
		for (const name of member.defines) if (!lazy.has(name)) lazy.set(name, member);
	const objects: Array<T> = [];
	const extracted = new Set<T>();
	const definitions = new Map<string, T>();
	const take = (member: T) => {
		objects.push(member);
		extracted.add(member);
		for (const name of member.defines) {
			const other = definitions.get(name);
			if (other !== undefined)
				throw new StandaloneRejection(
					`${name} is defined by both ${other.label} and ${member.label}`,
				);
			definitions.set(name, member);
		}
	};
	const first = lazy.get(entry);
	if (first === undefined)
		throw new StandaloneRejection(`no input defines ${entry}, the application's entry`);
	take(first);
	const stack = [{ member: first, next: 0 }];
	while (stack.length > 0) {
		const frame = stack.at(-1)!;
		const name = frame.member.undefineds[frame.next++];
		if (name === undefined) {
			stack.pop();
			continue;
		}
		const member = lazy.get(name);
		if (member === undefined || extracted.has(member)) continue;
		take(member);
		stack.push({ member, next: 0 });
	}
	const imports = new Map<string, T>();
	for (const object of objects)
		for (const name of object.undefineds)
			if (!definitions.has(name) && !imports.has(name)) imports.set(name, object);
	return { objects, definitions, imports };
}

/**
 * The objects with code in the order a linker given `order` as its symbol ordering
 * lays text out: objects with an ordered code symbol first, by their earliest one,
 * the rest in extraction order.
 */
export function codeOrder<T>(
	objects: ReadonlyArray<T>,
	order: ReadonlyArray<string>,
	codeSymbols: (object: T) => Iterable<string>,
): Array<T> {
	const priority = new Map(order.map((symbol, index) => [symbol, index]));
	const ranks = new Map(
		objects.map((object) => {
			let best = order.length;
			for (const name of codeSymbols(object))
				best = Math.min(best, priority.get(name) ?? best);
			return [object, best] as const;
		}),
	);
	return objects.toSorted((left, right) => ranks.get(left)! - ranks.get(right)!);
}
