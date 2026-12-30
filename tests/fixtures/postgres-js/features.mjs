import postgres from "postgres";

/* oxlint-disable no-console, typescript/no-unsafe-call, typescript/no-unsafe-member-access -- Native compatibility fixture values come from postgres.js. */

const port = Number(process.env.PGPORT) || 5432;
const common = {
	connect_timeout: 3,
	database: process.env.PGDATABASE || "postgres",
	fetch_types: false,
	host: process.env.PGHOST || "localhost",
	max_lifetime: null,
	pass: process.env.PGPASSWORD || "postgres",
	port,
	ssl: false,
	user: process.env.PGUSER || "postgres",
};
const sql = postgres({ ...common, max: 2, prepare: true });
const checks = [];
function check(name, ok) {
	checks.push(ok);
	if (!ok) console.log(`FAIL: ${name}`);
}

function streamFinished(stream) {
	return new Promise((resolve, reject) => {
		stream.once("finish", resolve);
		stream.once("error", reject);
	});
}

function streamRead(stream) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		stream.on("data", (chunk) => chunks.push(chunk));
		stream.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		stream.once("error", reject);
	});
}

try {
	const first = await sql`select ${41}::int + 1 as value`;
	const second = await sql`select ${40}::int + 2 as value`;
	const [prepared] = await sql.unsafe(
		"select count(*)::int as count from pg_prepared_statements",
		[],
		{ prepare: false },
	);
	check(
		"prepared",
		first[0].value === 42 && second[0].value === 42 && prepared.count > 0,
	);
	console.log("POSTGRES FEATURE prepared");

	// Two plain queries can share a connection when the first ends before the pool has
	// opened another one, so this holds both connections at once.
	const held = await Promise.all([sql.reserve(), sql.reserve()]);
	try {
		const [[left], [right]] = await Promise.all(
			held.map((connection) => connection`select pg_backend_pid() as pid`),
		);
		check("pool", left.pid !== right.pid);
	} finally {
		for (const connection of held) connection.release();
	}
	console.log("POSTGRES FEATURE pool");

	const query = sql`select pg_sleep(10) /* maligator cancel target */`.execute();
	const cancelled = query.then(
		() => false,
		(error) => error?.code === "57014",
	);
	// PostgreSQL ignores a cancel request that reaches the backend before it starts the
	// statement, so a fixed delay loses the race on a loaded runner. Cancel once the
	// pool's other connection sees the statement sleeping.
	for (let attempt = 0; attempt < 500; attempt++) {
		const [sleeping] = await sql`
			select count(*)::int as count from pg_stat_activity
			where wait_event = 'PgSleep' and query like '%maligator cancel target%'
		`;
		if (sleeping.count > 0) break;
		await new Promise((resolve) => {
			setTimeout(resolve, 10);
		});
	}
	void query.cancel();
	check("cancel", await cancelled);
	console.log("POSTGRES FEATURE cancel");

	const reserved = await sql.reserve();
	try {
		await reserved`create temporary table mal_copy (id int, value text)`;
		const writable = await reserved`copy mal_copy from stdin`.writable();
		const finished = streamFinished(writable);
		writable.end("1\tone\n2\ttwo\n");
		await finished;
		const readable =
			await reserved`copy (select * from mal_copy order by id) to stdout`.readable();
		check("copy", (await streamRead(readable)) === "1\tone\n2\ttwo\n");
	} finally {
		reserved.release();
	}
	console.log("POSTGRES FEATURE copy");

	const channel = `maligator_${Date.now()}`;
	let notifyResolve;
	const notified = new Promise((resolve) => {
		notifyResolve = resolve;
	});
	const listener = await sql.listen(channel, (payload) => {
		notifyResolve(payload);
	});
	await sql.notify(channel, "ready");
	check("listen", (await notified) === "ready");
	await listener.unlisten();
	console.log("POSTGRES FEATURE listen");

	const failover = postgres({
		...common,
		backoff: 0.01,
		host: ["127.0.0.1", common.host],
		max: 1,
		port: [1, port],
		prepare: false,
	});
	try {
		const [row] = await failover`select 42 as value`;
		check("failover", row.value === 42);
	} finally {
		await failover.end({ timeout: 1 });
	}
	console.log("POSTGRES FEATURE failover");

	let closeResolve;
	const connectionClosed = new Promise((resolve) => {
		closeResolve = resolve;
	});
	const reconnect = postgres({
		...common,
		backoff: 0.01,
		idle_timeout: 0.05,
		max: 1,
		onclose() {
			closeResolve();
		},
		prepare: false,
	});
	try {
		const [before] = await reconnect`select pg_backend_pid() as pid`;
		await connectionClosed;
		const [after] = await reconnect`select pg_backend_pid() as pid`;
		check("reconnect", before.pid !== after.pid);
	} finally {
		await reconnect.end({ timeout: 1 });
	}
	console.log("POSTGRES FEATURE reconnect");

	console.log(`RESULT ${checks.filter(Boolean).length}/${checks.length}`);
} finally {
	await sql.end({ timeout: 1 });
}
