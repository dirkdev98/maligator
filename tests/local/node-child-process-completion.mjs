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
	case "signal": {
		const child = spawn("sleep", ["10"], { stdio: "ignore" });
		child.on("spawn", () => {
			if (!child.kill("SIGTERM")) throw new Error("kill failed");
		});
		child.on("exit", (code, signal) => {
			console.log(JSON.stringify([code, signal, child.exitCode, child.signalCode]));
		});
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
