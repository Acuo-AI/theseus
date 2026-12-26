import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { parentPort, workerData } from "node:worker_threads";

if (parentPort) {
	const db = new DatabaseSync(workerData);
	try {
		db.exec("BEGIN EXCLUSIVE");
		parentPort.postMessage("locked");
		await once(parentPort, "message");
		await delay(100);
		db.exec("COMMIT");
	} finally {
		db.close();
	}
}
