import { grown } from "./columns.ts";

export const ExpressionMode = {
	assignment: 0,
	comma: 1,
	parenthesized: 3,
	constructor: 4,
	heritage: 8,
} as const;

export const ExpressionStage = {
	operand: 0,
	suffix: 1,
	reduce: 2,
	array: 3,
	arguments: 4,
	object: 5,
	template: 6,
	grammar: 7,
	resume: 8,
	suspend: 9,
	afterTypeArguments: 10,
	assertion: 11,
	assertedReduce: 12,
} as const;

/** Expression modes occupy the low values. Grammar continuations and entries use these tags. */
export const Grammar = {
	done: -1,
	statement: 64,
	singleStatement: 65,
	clauseStatement: 66,
	statementList: 67,
	clauseList: 68,
	endBlock: 69,
	endResources: 70,
	expressionStatement: 71,
	returnValue: 72,
	throwValue: 73,
	endPart: 74,
	endTest: 75,
	ifTest: 76,
	ifBody: 77,
	endIf: 78,
	whileTest: 79,
	endWhile: 80,
	doBody: 81,
	endDo: 82,
	endLoopBody: 83,
	withTest: 84,
	endWith: 85,
	tryBody: 86,
	catchBody: 87,
	endTry: 88,
	switchTest: 89,
	switchClause: 90,
	switchCase: 91,
	switchClauseBody: 92,
	endLabel: 93,
	functionExpression: 94,
	endFunctionExpression: 95,
	arrow: 96,
	arrowHead: 97,
	arrowBlock: 98,
	arrowValue: 99,
	functionBody: 100,
	endFunction: 101,
	directive: 102,
	endFunctionList: 103,
	endFunctionDeclaration: 105,
	endConditionalFunction: 106,
	endLabeledFunction: 107,
	objectMethod: 108,
	endObjectMethod: 109,
	endTopLevelFunction: 110,
	formalDefault: 111,
	classExpression: 112,
	endClassDeclaration: 113,
	classHeritage: 114,
	classElements: 115,
	endClass: 116,
	memberKey: 117,
	classMethod: 118,
	staticField: 119,
	instanceField: 120,
	staticBlock: 121,
	declarationEnd: 122,
	declarationValue: 123,
	declarationPatternValue: 124,
	effectEnd: 125,
	forHead: 126,
	forTest: 127,
	forUpdate: 128,
	forEnd: 129,
	iterationInit: 130,
	iterationValue: 131,
	iterationEnd: 132,
	patternItems: 133,
	patternDone: 134,
	patternChild: 135,
	patternChildValue: 136,
	patternKey: 137,
	patternElement: 138,
	patternReference: 139,
	patternStore: 140,
	patternDefault: 141,
	assignmentPattern: 142,
	catchPattern: 143,
	formalPattern: 144,
	formalPatternValue: 145,
	declarationPattern: 146,
	iterationPattern: 147,
	iterationTarget: 148,
	import: 149,
	importConstructor: 150,
	importSource: 151,
	importOptions: 152,
	super: 153,
	superConstructor: 154,
	superKey: 155,
	superArgument: 156,
	statementBoundary: 157,
	endBoundaryList: 158,
	erasedExpression: 159,
	endErasedExpression: 160,
	functionDirectiveTypes: 161,
	formalsAfterType: 162,
	nextDeclarationAfterType: 163,
	asyncTypedIdentifier: 164,
} as const;

export const ExpressionResume = {
	group: 1,
	element: 2,
	argument: 3,
	consequent: 4,
	constructor: 5,
	array: 6,
	objectKey: 7,
	objectValue: 8,
	template: 9,
	operand: 10,
	objectMethod: 11,
	assignmentPattern: 12,
	genericArrow: 13,
	parenHead: 14,
	typeArguments: 15,
	optionalTypeArguments: 16,
	assertionEnd: 17,
	patternValue: 18,
} as const;

/** Reused across nested expressions and across functions in the same parser. */
export class ExpressionStack {
	#words: Int32Array | undefined;
	length = 0;

	at(offset: number): number {
		return this.#words![this.length + offset]!;
	}

	pop(): number {
		return this.#words![--this.length]!;
	}

	push(first: number, second?: number, third?: number, fourth?: number): void {
		const at = this.length;
		const words = this.#reserve(at + 4);
		words[at] = first;
		if (second !== undefined) words[at + 1] = second;
		if (third !== undefined) words[at + 2] = third;
		if (fourth !== undefined) words[at + 3] = fourth;
		this.length =
			at +
			(fourth !== undefined ? 4 : third !== undefined ? 3 : second !== undefined ? 2 : 1);
	}

	#reserve(length: number): Int32Array {
		const words = (this.#words ??= new Int32Array(64));
		return length <= words.length ? words : (this.#words = grown(words, length));
	}
}
