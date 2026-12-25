import type { ESTree } from "meriyah";

/** What the parser makes without its JSX option. */
type Syntax = Exclude<ESTree.Node, { type: `JSX${string}` }>;
type HoldsNode<Value> =
	Value extends ReadonlyArray<infer Element>
		? HoldsNode<Element>
		: Value extends { type: string }
			? true
			: never;
type ChildField<Node> = {
	[Field in keyof Node]-?: [HoldsNode<Node[Field]>] extends [never] ? never : Field;
}[keyof Node];
type Fields = {
	[Type in Syntax["type"]]: ReadonlyArray<ChildField<Extract<Syntax, { type: Type }>>>;
};

/**
 * The fields of each syntax node that hold nodes, in the order the parser writes them.
 * Asking every visited node for its keys would make an array per node, most of whose
 * names lead nowhere.
 */
const CHILDREN = {
	AccessorProperty: ["key", "value", "decorators"],
	ArrayExpression: ["elements"],
	ArrayPattern: ["elements"],
	ArrowFunctionExpression: ["params", "body"],
	AssignmentExpression: ["left", "right"],
	AssignmentPattern: ["left", "right"],
	AwaitExpression: ["argument"],
	BinaryExpression: ["left", "right"],
	BlockStatement: ["body"],
	BreakStatement: ["label"],
	CallExpression: ["callee", "arguments"],
	CatchClause: ["param", "body"],
	ChainExpression: ["expression"],
	ClassBody: ["body"],
	ClassDeclaration: ["id", "superClass", "body", "decorators"],
	ClassExpression: ["id", "superClass", "body", "decorators"],
	ConditionalExpression: ["test", "consequent", "alternate"],
	ContinueStatement: ["label"],
	DebuggerStatement: [],
	Decorator: ["expression"],
	DoWhileStatement: ["body", "test"],
	EmptyStatement: [],
	ExportAllDeclaration: ["source", "exported", "attributes"],
	ExportDefaultDeclaration: ["declaration"],
	ExportNamedDeclaration: ["declaration", "specifiers", "source", "attributes"],
	ExportSpecifier: ["local", "exported"],
	ExpressionStatement: ["expression"],
	ForInStatement: ["body", "left", "right"],
	ForOfStatement: ["left", "right", "body"],
	ForStatement: ["init", "test", "update", "body"],
	FunctionDeclaration: ["id", "params", "body"],
	FunctionExpression: ["id", "params", "body"],
	Identifier: [],
	IfStatement: ["test", "consequent", "alternate"],
	ImportAttribute: ["key", "value"],
	ImportDeclaration: ["specifiers", "source", "attributes"],
	ImportDefaultSpecifier: ["local"],
	ImportExpression: ["source", "options"],
	ImportNamespaceSpecifier: ["local"],
	ImportSpecifier: ["local", "imported"],
	LabeledStatement: ["label", "body"],
	Literal: [],
	LogicalExpression: ["left", "right"],
	MemberExpression: ["object", "property"],
	MetaProperty: ["meta", "property"],
	MethodDefinition: ["key", "value", "decorators"],
	NewExpression: ["callee", "arguments"],
	ObjectExpression: ["properties"],
	ObjectPattern: ["properties"],
	ParenthesizedExpression: ["expression"],
	PrivateIdentifier: [],
	Program: ["body"],
	Property: ["key", "value"],
	PropertyDefinition: ["key", "value", "decorators"],
	RestElement: ["argument", "value"],
	ReturnStatement: ["argument"],
	SequenceExpression: ["expressions"],
	SpreadElement: ["argument"],
	StaticBlock: ["body"],
	Super: [],
	SwitchCase: ["test", "consequent"],
	SwitchStatement: ["discriminant", "cases"],
	TaggedTemplateExpression: ["tag", "quasi"],
	TemplateElement: [],
	TemplateLiteral: ["expressions", "quasis"],
	ThisExpression: [],
	ThrowStatement: ["argument"],
	TryStatement: ["block", "handler", "finalizer"],
	UnaryExpression: ["argument"],
	UpdateExpression: ["argument"],
	VariableDeclaration: ["declarations"],
	VariableDeclarator: ["id", "init"],
	WhileStatement: ["test", "body"],
	WithStatement: ["object", "body"],
	YieldExpression: ["argument"],
} as const satisfies Fields;

/** Fails to compile when a node type has a child the table leaves out. */
type LeftOut = {
	[Type in Syntax["type"]]: Exclude<
		ChildField<Extract<Syntax, { type: Type }>>,
		(typeof CHILDREN)[Type][number]
	>;
}[Syntax["type"]];
const TABLE: [LeftOut] extends [never] ? Record<string, ReadonlyArray<string>> : never =
	CHILDREN;

/** The names of the fields of `node` that can hold a node or a list of them. */
export function childFields(node: ESTree.Node): ReadonlyArray<string> {
	return TABLE[node.type]!;
}
