import { constants, DatabaseSync, Session, StatementSync } from "node:sqlite";

const show = (label, value) => console.log(`${label}: ${JSON.stringify(value)}`);
const attempt = (label, action) => {
	try {
		show(label, action());
	} catch (error) {
		const sqlite =
			error.code === "ERR_SQLITE_ERROR" ? ` ${error.errcode} ${error.errstr}` : "";
		console.log(`${label}: ${error.name} ${error.code}${sqlite}`);
	}
};
const rows = (iterable) => Array.from(iterable, (row) => ({ ...row }));

function libraryDatabase() {
	const db = new DatabaseSync(":memory:");
	db.exec(`
		CREATE TABLE books (
			id INTEGER PRIMARY KEY,
			title TEXT NOT NULL UNIQUE,
			pages INTEGER
		);
		INSERT INTO books (title, pages) VALUES
			('Quiet Harbor', 120), ('Paper Moons', 340), ('North Light', 210);
	`);
	return db;
}

const scenarios = {
	errors() {
		const db = libraryDatabase();
		attempt("missing table", () => db.exec("SELECT * FROM shelves"));
		attempt("not null", () =>
			db.prepare("INSERT INTO books (title) VALUES (NULL)").run(),
		);
		attempt("unique", () =>
			db.prepare("INSERT INTO books (title) VALUES ('Paper Moons')").run(),
		);
		attempt("unbindable", () => db.prepare("SELECT ?").get(Symbol("x")));
		attempt("bigint too large", () => db.prepare("SELECT ?").get(2n ** 64n));
		attempt("unsafe integer", () => db.prepare("SELECT 9007199254740993 AS value").get());
		attempt("too many arguments", () => db.prepare("SELECT ?").get(1, 2));
		attempt("boolean setter", () => db.prepare("SELECT 1").setReadBigInts(1));
		const closed = new DatabaseSync(":memory:");
		closed.close();
		attempt("closed database", () => closed.prepare("SELECT 1"));
		attempt("closed twice", () => closed.close());
		attempt("illegal constructor", () => new StatementSync());
	},
	binding() {
		const db = libraryDatabase();
		attempt("unbound parameters are NULL", () =>
			db.prepare("SELECT ? AS a, ? AS b").get(1),
		);
		attempt("empty object binds nothing", () => db.prepare("SELECT ? AS a").get({}));
		attempt("bare named", () => db.prepare("SELECT :title AS t").get({ title: "x" }));
		attempt("prefixed key wins when last", () =>
			db.prepare("SELECT :title AS t").get({ title: "bare", ":title": "prefixed" }),
		);
		attempt("unknown named", () => db.prepare("SELECT :title AS t").get({ other: 1 }));
		const unknown = db.prepare("SELECT :title AS t");
		unknown.setAllowUnknownNamedParameters(true);
		attempt("unknown allowed", () => unknown.get({ title: "y", other: 1 }));
		const strict = db.prepare("SELECT :title AS t");
		strict.setAllowBareNamedParameters(false);
		attempt("bare disallowed", () => strict.get({ title: "z" }));
		attempt("named and anonymous", () =>
			db.prepare("SELECT $a AS a, ? AS b, ? AS c").get({ a: 1 }, 2, 3),
		);
	},
	iterate() {
		const db = libraryDatabase();
		const statement = db.prepare(
			"SELECT id, title FROM books WHERE pages > ? ORDER BY id",
		);
		show("for-of rows", rows(statement.iterate(100)));
		for (const row of statement.iterate(100)) {
			if (row.id === 2) break;
		}
		show("statement reusable after break", statement.get(200));
		show(
			"iterator helpers",
			statement
				.iterate(100)
				.map((row) => row.id)
				.toArray(),
		);
		const iterator = statement.iterate(100);
		show("first", iterator.next());
		statement.all(100);
		attempt("invalidated by another execution", () => iterator.next());
		const finished = statement.iterate(300);
		show("rows then done", [finished.next(), finished.next(), finished.next()]);
		const returned = statement.iterate(100);
		show("return", [returned.return(), returned.next()]);
		const arrays = db.prepare("SELECT id FROM books ORDER BY id");
		arrays.setReturnArrays(true);
		show("array rows", Array.from(arrays.iterate()));
	},
	statement() {
		const db = libraryDatabase();
		const statement = db.prepare(
			"SELECT b.title, b.pages AS length, upper(b.title) AS shout FROM books AS b WHERE id = :id",
		);
		show("columns", statement.columns());
		show("sourceSQL", statement.sourceSQL);
		show("instance getters", Object.keys(statement));
		statement.get({ id: 2 });
		show("expandedSQL", statement.expandedSQL);
		const counted = db.prepare("SELECT title FROM books ORDER BY pages");
		counted.all();
		show(
			"stat",
			["sort", "run", "fullscanStep", "vmStep"].map((name) => counted.stat(name) > 0),
		);
		counted.resetStats();
		show("reset stat", counted.stat("run"));
		attempt("stat type", () => counted.stat(1));
		attempt("stat name", () => counted.stat("memory"));
		statement.close();
		attempt("finalized", () => statement.get({ id: 1 }));
		attempt("close finalized", () => statement.close());
		const disposed = db.prepare("SELECT 1");
		disposed[Symbol.dispose]();
		disposed[Symbol.dispose]();
		attempt("disposed", () => disposed.get());
	},
	functions() {
		const db = libraryDatabase();
		db.function("initials", { deterministic: true }, (title) =>
			title
				.split(" ")
				.map((word) => word[0])
				.join(""),
		);
		show(
			"scalar",
			db.prepare("SELECT initials(title) AS i FROM books ORDER BY id").all(),
		);
		db.function("count_args", { varargs: true }, (...args) => args.length);
		show("varargs", db.prepare("SELECT count_args(1, 'a', NULL) AS n").get());
		db.function("kind", { useBigIntArguments: true }, (value) => typeof value);
		show("bigint arguments", db.prepare("SELECT kind(7) AS k").get());
		db.function("echo", (value) => value);
		show(
			"round trip",
			db.prepare("SELECT echo(1.5) AS r, echo('text') AS t, echo(NULL) AS n").get(),
		);
		show("blob", Array.from(db.prepare("SELECT echo(x'0102') AS b").get().b));
		db.function("as_real", () => 1);
		show("numbers are real", db.prepare("SELECT typeof(as_real()) AS t").get());
		db.function("big", () => 2n ** 40n);
		show("bigint result", db.prepare("SELECT big() AS b").get());
		db.function("bad", () => true);
		attempt("unconvertible result", () => db.prepare("SELECT bad()").get());
		db.function("later", () => Promise.resolve(1));
		attempt("promise result", () => db.prepare("SELECT later()").get());
		db.function("fail", () => {
			throw new RangeError("fictional failure");
		});
		try {
			db.prepare("SELECT fail()").get();
		} catch (error) {
			show("thrown error propagates", [error.name, error.message, error.code]);
		}
		attempt("exec propagates", () => db.exec("SELECT fail()"));
		attempt("arity", () => db.prepare("SELECT echo(1, 2)").get());
		attempt("not a function", () => db.function("nope", 1));
		attempt("bad option", () => db.function("nope", { varargs: 1 }, () => 1));
		db.function("echo", () => "no arguments");
		show(
			"registration is per arity",
			db.prepare("SELECT echo(1) AS one, echo() AS none").get(),
		);
	},
	aggregates() {
		const db = libraryDatabase();
		db.aggregate("total_pages", { start: 0, step: (sum, pages) => sum + pages });
		show("sum", db.prepare("SELECT total_pages(pages) AS t FROM books").get());
		show(
			"empty group",
			db.prepare("SELECT total_pages(pages) AS t FROM books WHERE 0").get(),
		);
		db.aggregate("titles", {
			start: () => [],
			step: (list, title) => [...list, title],
			result: (list) => list.join(" / "),
		});
		show(
			"grouped",
			db
				.prepare(
					"SELECT pages > 200 AS long, titles(title) AS t FROM books GROUP BY long ORDER BY long",
				)
				.all(),
		);
		db.aggregate("moving", {
			start: 0,
			step: (sum, value) => sum + value,
			inverse: (sum, value) => sum - value,
		});
		show(
			"window",
			db
				.prepare(
					"SELECT id, moving(pages) OVER (ORDER BY id ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS m FROM books",
				)
				.all(),
		);
		db.aggregate("broken", {
			start: 0,
			step: (_sum, _value) => {
				throw new TypeError("fictional step failure");
			},
		});
		try {
			db.prepare("SELECT broken(pages) FROM books").get();
		} catch (error) {
			show("step error propagates", [error.name, error.message]);
		}
		attempt("missing start", () => db.aggregate("x", { step: () => 0 }));
		attempt("object start", () => db.aggregate("x", { start: {}, step: () => 0 }));
		attempt("missing step", () => db.aggregate("x", { start: 0 }));
	},
	serialize() {
		const db = libraryDatabase();
		const bytes = db.serialize();
		show("serialized", [Object.prototype.toString.call(bytes), bytes.length > 0]);
		const copy = new DatabaseSync(":memory:");
		copy.deserialize(bytes);
		show("deserialized rows", copy.prepare("SELECT title FROM books ORDER BY id").all());
		copy.deserialize(new DatabaseSync(":memory:").serialize(), { dbName: "main" });
		show(
			"replaced by an empty database",
			copy.prepare("SELECT count(*) AS n FROM sqlite_schema").get(),
		);
		attempt("missing schema", () => db.serialize("archive"));
		attempt("buffer type", () => copy.deserialize("bytes"));
		attempt("name type", () => db.serialize(1));
	},
	authorizer() {
		const db = libraryDatabase();
		const calls = [];
		db.setAuthorizer((action, ...names) => {
			calls.push([action, ...names]);
			return action === constants.SQLITE_DELETE
				? constants.SQLITE_DENY
				: constants.SQLITE_OK;
		});
		attempt("allowed", () => db.prepare("SELECT title FROM books WHERE id = 1").get());
		attempt("denied", () => db.prepare("DELETE FROM books"));
		show("calls", calls);
		db.setAuthorizer((action) =>
			action === constants.SQLITE_READ ? constants.SQLITE_IGNORE : constants.SQLITE_OK,
		);
		attempt("ignored column reads as NULL", () =>
			db.prepare("SELECT title FROM books LIMIT 1").get(),
		);
		db.setAuthorizer(() => "allow");
		attempt("non-integer result", () => db.prepare("SELECT 1"));
		db.setAuthorizer(() => 42);
		attempt("unknown code", () => db.prepare("SELECT 1"));
		db.setAuthorizer(() => {
			throw new SyntaxError("fictional authorizer failure");
		});
		attempt("thrown error", () => db.prepare("SELECT 1"));
		db.setAuthorizer(null);
		attempt("cleared", () => db.prepare("SELECT 1 AS one").get());
		attempt("callback type", () => db.setAuthorizer(1));
	},
	open() {
		const db = new DatabaseSync(":memory:", { open: false });
		show("starts closed", db.isOpen);
		attempt("closed until opened", () => db.exec("SELECT 1"));
		db.open();
		show("opened", db.isOpen);
		attempt("open twice", () => db.open());
		db.exec("CREATE TABLE notes (body TEXT)");
		const statement = db.prepare("SELECT count(*) AS n FROM notes");
		db.close();
		db.open();
		attempt("statements do not survive a reopen", () => statement.get());
		attempt("memory database starts empty again", () =>
			db.prepare("SELECT count(*) AS n FROM sqlite_schema").get(),
		);
	},
	sessions() {
		const schema =
			"CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); CREATE TABLE tags (id INTEGER PRIMARY KEY)";
		const source = new DatabaseSync(":memory:");
		const target = new DatabaseSync(":memory:");
		source.exec(schema);
		target.exec(schema);
		const session = source.createSession();
		show("session class", session instanceof Session);
		source.exec(`
			INSERT INTO notes VALUES (1, 'draft'), (2, 'outline');
			INSERT INTO tags VALUES (7);
			UPDATE notes SET body = 'final' WHERE id = 2;
		`);
		const changeset = session.changeset();
		show("changeset and patchset", [
			Object.prototype.toString.call(changeset),
			changeset.length > 0,
			session.patchset().length > 0,
		]);
		show("applied", target.applyChangeset(changeset));
		show("target rows", target.prepare("SELECT * FROM notes ORDER BY id").all());
		show("conflicts abort", target.applyChangeset(changeset));
		const conflicts = [];
		show(
			"conflicts replaced",
			target.applyChangeset(changeset, {
				onConflict: (type) => {
					conflicts.push(type);
					return constants.SQLITE_CHANGESET_REPLACE;
				},
			}),
		);
		show("conflict types", conflicts);
		attempt("invalid resolution", () =>
			target.applyChangeset(changeset, { onConflict: () => 99 }),
		);
		const filtered = new DatabaseSync(":memory:");
		filtered.exec(schema);
		const tables = [];
		filtered.applyChangeset(changeset, {
			filter: (table) => {
				tables.push(table);
				return table === "tags";
			},
		});
		show("filtered tables", tables);
		show("filtered rows", [
			filtered.prepare("SELECT count(*) AS n FROM notes").get().n,
			filtered.prepare("SELECT count(*) AS n FROM tags").get().n,
		]);
		attempt("filter error", () =>
			filtered.applyChangeset(changeset, {
				filter: () => {
					throw new EvalError("fictional filter failure");
				},
			}),
		);
		const tagsOnly = source.createSession({ table: "tags" });
		source.exec("INSERT INTO notes VALUES (3, 'later'); INSERT INTO tags VALUES (8)");
		const tagTarget = new DatabaseSync(":memory:");
		tagTarget.exec(schema);
		tagTarget.applyChangeset(tagsOnly.changeset());
		show("table option", tagTarget.prepare("SELECT count(*) AS n FROM notes").get());
		attempt("malformed changeset", () =>
			target.applyChangeset(new Uint8Array([1, 2, 3])),
		);
		attempt("changeset type", () => target.applyChangeset("changes"));
		attempt("handler type", () => target.applyChangeset(changeset, { onConflict: 1 }));
		attempt("table type", () => source.createSession({ table: 1 }));
		session.close();
		attempt("closed session", () => session.changeset());
		source.close();
		attempt("database closed", () => tagsOnly.changeset());
		attempt("illegal constructor", () => new Session());
	},
	"tag-store"() {
		const db = libraryDatabase();
		const sql = db.createTagStore(2);
		show("properties", [sql.capacity, sql.size, sql.db === db]);
		show("instance getters", Object.keys(sql));
		show("all", sql.all`SELECT title FROM books WHERE pages > ${150} ORDER BY id`);
		show("get", sql.get`SELECT title FROM books WHERE id = ${1}`);
		show(
			"run",
			sql.run`INSERT INTO books (title, pages) VALUES (${"Salt Roads"}, ${95})`,
		);
		show("iterate", rows(sql.iterate`SELECT id FROM books WHERE pages < ${100}`));
		show("cache stays at capacity", sql.size);
		show("cached statement reruns", sql.get`SELECT title FROM books WHERE id = ${4}`);
		sql.clear();
		show("cleared", sql.size);
		show("default capacity", db.createTagStore().capacity);
		attempt("plain string", () => sql.get("SELECT 1"));
		attempt("capacity type", () => db.createTagStore("many"));
		attempt("capacity range", () => db.createTagStore(0));
		db.close();
		attempt("closed database", () => sql.get`SELECT ${1}`);
	},
	prototypes() {
		const prototypeOf = (value) => {
			const prototype = Object.getPrototypeOf(value);
			if (prototype === null) return "null";
			if (prototype === Object.prototype) return "Object.prototype";
			if (prototype === Array.prototype) return "Array.prototype";
			if (prototype === Uint8Array.prototype) return "Uint8Array.prototype";
			if (Object.getPrototypeOf(prototype) === Iterator.prototype) {
				return "inherits Iterator.prototype";
			}
			return Object.prototype.toString.call(prototype);
		};
		const db = libraryDatabase();
		const select = db.prepare("SELECT id, title FROM books ORDER BY id");
		const iterator = db.prepare("SELECT id FROM books").iterate();
		const session = db.createSession();
		const sql = db.createTagStore();
		const tagIterator = sql.iterate`SELECT id FROM books WHERE id > ${0}`;
		const results = {
			run: db.prepare("UPDATE books SET pages = pages + 1").run(),
			"get row": select.get(),
			all: select.all(),
			"all row": select.all()[0],
			iterate: iterator,
			"iterate next": iterator.next(),
			"iterate return": iterator.return(),
			columns: select.columns(),
			"columns entry": select.columns()[0],
			constants,
			changeset: session.changeset(),
			"tag store run": sql.run`UPDATE books SET pages = ${1} WHERE id = ${1}`,
			"tag store get": sql.get`SELECT id FROM books WHERE id = ${1}`,
			"tag store all row": sql.all`SELECT id FROM books`[0],
			"tag store iterate": tagIterator,
			"tag store iterate next": tagIterator.next(),
		};
		for (const [label, value] of Object.entries(results)) show(label, prototypeOf(value));
		select.setReturnArrays(true);
		show("array row", prototypeOf(select.get()));
	},
	database() {
		const db = new DatabaseSync(":memory:");
		show("memory location", db.location());
		attempt("location type", () => db.location(1));
		db.enableDefensive(false);
		attempt("defensive type", () => db.enableDefensive(1));
		show("constants", constants);
		db[Symbol.dispose]();
		show("disposed", db.isOpen);
		db[Symbol.dispose]();
		show("dispose twice", db.isOpen);
	},
	location() {
		const db = new DatabaseSync(process.env.NODE_SQLITE_LOCATION_PATH);
		try {
			show("main location", db.location());
			show("explicit main location", db.location("main"));
			show("missing location", db.location("missing"));
			show("location with NUL in name", db.location("main\0suffix"));
		} finally {
			db.close();
		}
	},
};

scenarios[process.env.NODE_SQLITE_CASE]();
