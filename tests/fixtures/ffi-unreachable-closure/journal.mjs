/* oxlint-disable no-console, typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call, typescript/no-unsafe-member-access, typescript/no-unsafe-return -- Untyped JavaScript fixture that keeps the reported program's shape. It reports through stdout. */

import { check_station } from "maligator:ffi/readings";

export class Journal {
	constructor(items) {
		this.items = items;
	}
	get active() {
		return this.items.length > 0 && check_station(this.items[0].id);
	}
	find(query) {
		const score = (index) => check_station(this.items[index].id + query);
		for (let i = 0; i < this.items.length; i++) {
			if (score(i)) return i;
		}
		return -1;
	}
	group(text) {
		const match = (character) => /[a-z]/i.test(character);
		const characters = Array.from(text);
		return characters.filter(match);
	}
	report() {
		for (const item of this.items) {
			const probe = (index) => check_station(item.id.slice(0, index));
			console.log(probe(0), probe(1));
		}
	}
}
export function pad0(value) {
	let count = 0;
	return value.map((n) => n + count++);
}
export function pad1(value) {
	let count = 1;
	return value.map((n) => n + count++);
}
export function pad2(value) {
	let count = 2;
	return value.map((n) => n + count++);
}
export function pad3(value) {
	let count = 3;
	return value.map((n) => n + count++);
}
export function pad4(value) {
	let count = 4;
	return value.map((n) => n + count++);
}
export function pad5(value) {
	let count = 5;
	return value.map((n) => n + count++);
}
export function pad6(value) {
	let count = 6;
	return value.map((n) => n + count++);
}
export function pad7(value) {
	let count = 7;
	return value.map((n) => n + count++);
}
export function pad8(value) {
	let count = 8;
	return value.map((n) => n + count++);
}
export function pad9(value) {
	let count = 9;
	return value.map((n) => n + count++);
}
export function pad10(value) {
	let count = 10;
	return value.map((n) => n + count++);
}
export function pad11(value) {
	let count = 11;
	return value.map((n) => n + count++);
}
export function pad12(value) {
	let count = 12;
	return value.map((n) => n + count++);
}
export function pad13(value) {
	let count = 13;
	return value.map((n) => n + count++);
}
export function pad14(value) {
	let count = 14;
	return value.map((n) => n + count++);
}
export function pad15(value) {
	let count = 15;
	return value.map((n) => n + count++);
}
export function pad16(value) {
	let count = 16;
	return value.map((n) => n + count++);
}
export function pad17(value) {
	let count = 17;
	return value.map((n) => n + count++);
}
export function pad18(value) {
	let count = 18;
	return value.map((n) => n + count++);
}
export function pad19(value) {
	let count = 19;
	return value.map((n) => n + count++);
}
export function pad20(value) {
	let count = 20;
	return value.map((n) => n + count++);
}
export function pad21(value) {
	let count = 21;
	return value.map((n) => n + count++);
}
export function pad22(value) {
	let count = 22;
	return value.map((n) => n + count++);
}
export function pad23(value) {
	let count = 23;
	return value.map((n) => n + count++);
}
