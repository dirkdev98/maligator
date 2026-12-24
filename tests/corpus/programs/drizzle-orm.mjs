import { DatabaseSync } from "node:sqlite";
import { eq } from "drizzle-orm";
import { sqliteTable, text, integer, QueryBuilder } from "drizzle-orm/sqlite-core";
const t = sqliteTable("t", { id: integer().primaryKey(), n: text() });
console.log(new QueryBuilder().select().from(t).where(eq(t.id, 1)).toSQL());
