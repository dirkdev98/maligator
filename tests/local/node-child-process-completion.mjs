import { exec, spawn } from "node:child_process";
import process from "node:process";

switch (process.env.MAL_CHILD_COMPLETION_CASE) {
	case "parallel": {
		const exits = Array.from({ length: 96 }, (_, code) => {
			const child = spawn("sh", ["-c", `exit ${code}`], { stdio: "ignore" });
			const events = [];
			return new Promise((resolve, reject) => {
				child.on("error", reject);
				child.on("spawn", () => events.push("spawn"));
				child.on("exit", (status, signal) => events.push([status, signal]));
				child.on("close", (status, signal) => resolve([...events, [status, signal]]));
			});
		});
		console.log(JSON.stringify(await Promise.all(exits)));
		break;
	}
	case "unref": {
		const child = spawn("sleep", ["1"], { stdio: "ignore" });
		child.unref();
		child.ref();
		child.unref();
		child.on("exit", () => console.log("child kept parent alive"));
		const referenced = spawn("sleep", ["0.04"], { stdio: "ignore" });
		referenced.unref();
		referenced.ref();
		referenced.on("exit", () => console.log("referenced child exited"));
		break;
	}
	case "unref-pipes": {
		const child = spawn("cat", [], { stdio: "pipe" });
		child.stdout.on("data", (data) => console.log("child answered", String(data)));
		child.stdout.on("end", () => console.log("child ended"));
		child.unref();
		for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe.unref();
		child.stdin.write("ready");
		// Holds the process until the answer had time to arrive.
		setTimeout(() => console.log("timer"), 100);
		break;
	}
	case "signal": {
		for (const name of ["SIGTERM", "SIGXCPU"]) {
			const child =
				name === "SIGTERM"
					? spawn("sleep", ["10"], { stdio: "ignore" })
					: spawn("/bin/sh", ["-c", 'ulimit -c 0 && kill -XCPU "$$"'], {
							stdio: "ignore",
						});
			await new Promise((resolve, reject) => {
				child.on("error", reject);
				if (name === "SIGTERM") {
					child.on("spawn", () => {
						if (!child.kill(name)) reject(new Error("kill failed"));
					});
				}
				child.on("exit", (code, signal) => {
					console.log(
						JSON.stringify(["exit", code, signal, child.exitCode, child.signalCode]),
					);
				});
				child.on("close", (code, signal) => {
					console.log(JSON.stringify(["close", code, signal]));
					resolve();
				});
			});
		}
		break;
	}
	case "output": {
		const events = [];
		const child = exec(
			"printf begin; head -c 300000 /dev/zero; printf end",
			(error, stdout, stderr) => {
				if (error) throw error;
				events.push(stdout === "begin" + "\0".repeat(300000) + "end" && stderr === "");
			},
		);
		child.on("exit", () => events.push("exit"));
		child.on("close", () => console.log(JSON.stringify([...events, "close"])));
		break;
	}
}
