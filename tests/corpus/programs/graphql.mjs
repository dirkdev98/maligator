import { graphql, buildSchema } from "graphql";
console.log(
	JSON.stringify(
		await graphql({
			schema: buildSchema("type Query { a: Int }"),
			source: "{ a }",
			rootValue: { a: 1 },
		}),
	),
);
