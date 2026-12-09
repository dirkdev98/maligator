import { DatabaseSync } from "node:sqlite";

const db = new DatabaseSync(":memory:");
const print = (rows) => {
	for (const row of rows) console.log(JSON.stringify(row));
};

const scenarios = {
	"compile-options"() {
		const options = db
			.prepare("SELECT compile_options AS option FROM pragma_compile_options")
			.all()
			.map(({ option }) => option)
			.filter((option) => option.startsWith("ENABLE_"));
		console.log(options.join("\n"));
	},
	fts5() {
		db.exec(`
			CREATE VIRTUAL TABLE notes USING fts5(
				title, body, tokenize = 'unicode61 remove_diacritics 2'
			);
			INSERT INTO notes (title, body) VALUES
				('Café Aurora', 'Espresso and croissants at the café on the corner'),
				('Market day', 'The naïve tourist bought crème brûlée at the market'),
				('Cafe crawl', 'A cafe, another cafe, and a third café before noon'),
				('Library', 'Quiet reading room with no coffee allowed');
		`);
		print(
			db
				.prepare(
					"SELECT title FROM notes WHERE notes MATCH ? ORDER BY bm25(notes), rowid",
				)
				.all("cafe"),
		);
		print(
			db
				.prepare(
					`SELECT highlight(notes, 1, '[', ']') AS marked,
						snippet(notes, 1, '<', '>', '...', 4) AS excerpt
					FROM notes WHERE notes MATCH ? ORDER BY rowid`,
				)
				.all("creme OR naive"),
		);
		print(
			db
				.prepare("SELECT rowid FROM notes WHERE notes MATCH ? ORDER BY rowid")
				.all("title:cafe NOT body:noon"),
		);
		print(
			db
				.prepare("SELECT title FROM notes WHERE notes MATCH ? ORDER BY rowid")
				.all("caf*"),
		);
	},
	fts3() {
		db.exec(`
			CREATE VIRTUAL TABLE pages USING fts4(content);
			INSERT INTO pages (content) VALUES
				('quick brown fox'), ('lazy brown dog'), ('quick red panda');
		`);
		print(
			db
				.prepare("SELECT rowid, content FROM pages WHERE pages MATCH ? ORDER BY rowid")
				.all("(quick OR lazy) AND brown"),
		);
		print(
			db
				.prepare("SELECT offsets(pages) AS offsets FROM pages WHERE pages MATCH ?")
				.all("panda"),
		);
	},
	rtree() {
		db.exec(`
			CREATE VIRTUAL TABLE zones USING rtree(id, minX, maxX, minY, maxY);
			INSERT INTO zones VALUES
				(1, 0, 10, 0, 10), (2, 5, 15, 5, 15), (3, 20, 30, 20, 30);
		`);
		print(
			db
				.prepare(
					"SELECT id FROM zones WHERE maxX >= ? AND minX <= ? AND maxY >= ? AND minY <= ? ORDER BY id",
				)
				.all(8, 12, 8, 12),
		);
		print(
			db
				.prepare(
					"SELECT geopoly_area(geopoly_bbox('[[0,0],[4,0],[4,3],[0,3],[0,0]]')) AS area",
				)
				.all(),
		);
	},
	math() {
		print(
			db
				.prepare(
					`SELECT sqrt(16) AS root, pow(2, 10) AS power, round(ln(exp(2)), 6) AS ln,
						ceil(1.2) AS ceiling, floor(-1.2) AS floor, round(pi(), 5) AS pi,
						log2(1024) AS log2, mod(10, 3) AS modulo`,
				)
				.all(),
		);
		db.exec(
			"CREATE TABLE samples (value REAL); INSERT INTO samples VALUES (1), (2), (3), (4), (10);",
		);
		print(
			db
				.prepare(
					"SELECT median(value) AS median, percentile(value, 25) AS p25 FROM samples",
				)
				.all(),
		);
		print(
			db.prepare("SELECT count(*) > 0 AS pages FROM dbstat WHERE name = 'samples'").all(),
		);
	},
};

scenarios[process.env.NODE_SQLITE_CASE]();
