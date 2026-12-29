import { projectRoot } from "./file-paths.ts";
import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	mkdirSync,
	openSync,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	runHost,
	type Host,
	type HostRequest,
	type HostResult,
	type RunOptions,
} from "./host.ts";
import {
	maintenanceRecord,
	record,
	usage,
	type Measurement,
	type Request,
	type MaintenanceRecord,
} from "./inspection-record.ts";
import { Inspection } from "./inspection.ts";
import { maintenance } from "./maintenance.ts";
import { completionEvidence } from "./validation.ts";
import { resultFor, type Evidence, type Outcome } from "./output.ts";

export interface InspectionScope {
	project?: string;
	directory?: string;
}

export type InspectionOwner = InspectionScope & {
	session: string;
	previousTurns?: number;
	queued?: boolean;
	preparation?: Inspection;
};

const timeout = 5000;

function path({ directory, project }: InspectionScope) {
	const root = directory ?? join(homedir(), ".theseus", "sessions");
	const key = createHash("sha256")
		.update(JSON.stringify([projectRoot(project), null]))
		.digest("hex");
	return join(root, key, "inspection.sqlite");
}

function read(scope: InspectionScope, query: string, ...values: string[]) {
	if (scope.directory && !statSync(scope.directory, { throwIfNoEntry: false }))
		return [];
	const file = path(scope);
	if (!existsSync(file)) return [];
	const db = new DatabaseSync(file, { readOnly: true, timeout });
	try {
		db.exec("BEGIN");
		const table = db.prepare(
			"SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?",
		);
		const tasks = table.get("maintenance")
			? db.prepare("SELECT facts FROM maintenance WHERE run=? ORDER BY rowid")
			: undefined;
		const receipts = table.get("late_usage")
			? db.prepare("SELECT request,usage FROM late_usage WHERE run=?")
			: undefined;
		const rows = db
			.prepare(query)
			.all(...values)
			.map(({ run, facts }) => ({
				facts,
				receipts: receipts?.all(run),
				jobs: tasks?.all(run),
			}));
		db.exec("COMMIT");
		return rows.map((row) => {
			const facts = record.parse(JSON.parse(String(row.facts)));
			const late = new Map(
				row.receipts?.map(({ request, usage }) => [request, usage]),
			);
			for (const request of facts.requests) {
				const receipt = request.id && late.get(request.id);
				if (receipt)
					request.usage = {
						...request.usage,
						...usage.parse(JSON.parse(String(receipt))),
					};
				delete request.id;
			}
			if (row.jobs?.length)
				facts.maintenance = row.jobs.map((job) =>
					maintenanceRecord.parse(JSON.parse(String(job.facts))),
				);
			return facts;
		});
	} finally {
		db.close();
	}
}

export function measurements(scope: InspectionOwner) {
	return read(
		scope,
		"SELECT run,facts FROM reports WHERE session=? ORDER BY position",
		scope.session,
	);
}

export function lastRequest(scope: InspectionScope & { session?: string }) {
	const rows = scope.session
		? read(
				scope,
				"SELECT run,facts FROM reports WHERE summary=0 AND session=? ORDER BY position DESC LIMIT 1",
				scope.session,
			)
		: read(
				scope,
				"SELECT run,facts FROM reports WHERE summary=0 ORDER BY position DESC LIMIT 1",
			);
	return rows.at(0);
}

function referenceFor(session: string, run: string) {
	return createHash("sha256")
		.update(JSON.stringify([session, run]))
		.digest("hex");
}

export function requestMeasurement(scope: InspectionOwner, run: string) {
	return read(
		scope,
		"SELECT run,facts FROM reports WHERE summary=0 AND session=? AND run=?",
		scope.session,
		referenceFor(scope.session, run),
	).at(0);
}

function writer(scope: InspectionOwner, run: string, summary: boolean) {
	const file = path(scope);
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	closeSync(
		openSync(
			file,
			constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,
			0o600,
		),
	);
	const db = new DatabaseSync(file, { timeout });
	try {
		db.exec(`CREATE TABLE IF NOT EXISTS reports (
			position INTEGER PRIMARY KEY,
			session TEXT NOT NULL,
			run TEXT NOT NULL,
			summary INTEGER NOT NULL,
			facts TEXT NOT NULL CHECK(json_valid(facts)),
			UNIQUE(session, run)
		);
		CREATE TABLE IF NOT EXISTS maintenance (
			run TEXT NOT NULL,
			task TEXT NOT NULL,
			facts TEXT NOT NULL CHECK(json_valid(facts)),
			PRIMARY KEY(run,task)
		);
		CREATE TABLE IF NOT EXISTS late_usage (
			run TEXT NOT NULL,
			request TEXT NOT NULL,
			usage TEXT NOT NULL CHECK(json_valid(usage)),
			PRIMARY KEY(run,request)
		)`);
		const reference = referenceFor(scope.session, run);
		const saved = db
			.prepare("SELECT position,facts FROM reports WHERE session=? AND run=?")
			.get(scope.session, reference);
		const history = db
			.prepare(
				"SELECT count(*) AS turns FROM reports WHERE session=? AND summary=0",
			)
			.get(scope.session);
		const incomplete = Number(history?.turns) < (scope.previousTurns ?? 0);
		const prior = saved
			? record.parse(JSON.parse(String(saved.facts)))
			: undefined;
		const replace = db.prepare(
			"INSERT OR REPLACE INTO reports(session,run,summary,facts) SELECT ?,?,?,? WHERE (SELECT position FROM reports WHERE session=? AND run=?) IS ?",
		);
		const update = db.prepare(
			"UPDATE reports SET facts=? WHERE position=? AND run=?",
		);
		const tasks = new WeakMap<MaintenanceRecord, string>();
		let position: number | bigint | undefined;
		function write(action: (connection: DatabaseSync) => void) {
			if (db.isOpen) return action(db);
			if (!existsSync(file)) return;
			const connection = new DatabaseSync(file, { timeout });
			try {
				action(connection);
			} finally {
				connection.close();
			}
		}
		return {
			prior,
			save(facts: Measurement, changed?: Request) {
				if (incomplete) facts.earlierUnmeasured = true;
				if (db.isOpen) {
					for (const request of facts.requests) request.id ??= randomUUID();
					const snapshot = JSON.stringify(
						record.parse({ ...facts, maintenance: undefined }),
					);
					const result =
						position === undefined
							? replace.run(
									scope.session,
									reference,
									Number(summary),
									snapshot,
									scope.session,
									reference,
									saved?.position ?? null,
								)
							: update.run(snapshot, position, reference);
					if (result.changes) {
						position ??= result.lastInsertRowid;
						return;
					}
				}
				if (!changed?.id || !changed.usage) return;
				const { id, usage: counts } = changed;
				write((connection) => {
					const merge = connection.prepare(
						"INSERT INTO late_usage(run,request,usage) VALUES (?,?,?) ON CONFLICT(run,request) DO UPDATE SET usage=json_patch(usage,excluded.usage)",
					);
					merge.run(reference, id, JSON.stringify(usage.parse(counts)));
				});
			},
			saveMaintenance(task: MaintenanceRecord) {
				const key = tasks.get(task) ?? randomUUID();
				tasks.set(task, key);
				write((connection) =>
					connection
						.prepare(
							"INSERT INTO maintenance(run,task,facts) VALUES (?,?,?) ON CONFLICT(run,task) DO UPDATE SET facts=excluded.facts",
						)
						.run(reference, key, JSON.stringify(maintenanceRecord.parse(task))),
				);
			},
			close() {
				db.close();
			},
		};
	} catch (error) {
		db.close();
		throw error;
	}
}

async function capture<T>(
	scope: InspectionOwner,
	request: { runId: string; kind: HostRequest["kind"] } | undefined,
	action: (inspection: Inspection) => Promise<T>,
) {
	const inspection = scope.preparation ?? new Inspection();
	let store: ReturnType<typeof writer> | undefined;
	try {
		store = writer(scope, request?.runId ?? randomUUID(), !request);
	} catch {
		return action(inspection);
	}
	const target = store;
	try {
		inspection.record({
			prior: target.prior,
			queued: scope.queued,
			saveMaintenance(task) {
				try {
					target.saveMaintenance(task);
				} catch {
					inspection.partial();
				}
			},
			save(facts, changed) {
				if (!request && !facts.requests.length) return;
				if (request?.kind === "resume" && !target.prior) facts.partial = true;
				try {
					target.save(facts, changed);
				} catch {
					facts.partial = true;
				}
			},
		});
		return await inspection.observe(() => action(inspection));
	} finally {
		target.close();
	}
}

export async function savePreparation(
	scope: InspectionOwner,
	outcome: "cancelled" | "failed",
) {
	if (!scope.preparation?.hasRequests) return;
	await capture(scope, undefined, async (inspection) => {
		inspection.finish(outcome);
	});
}

export async function recordAssignment<T extends { outcome: Outcome }>(
	scope: InspectionOwner,
	runId: string,
	resumed: boolean,
	signal: AbortSignal,
	action: (inspection: Inspection) => Promise<T>,
) {
	return capture(
		scope,
		{ runId, kind: resumed ? "resume" : "start" },
		async (inspection) => {
			try {
				const result = await action(inspection);
				const { outcome } = result;
				inspection.finish(
					outcome === "configuration" || outcome === "invalid"
						? "failed"
						: outcome,
				);
				return result;
			} catch (error) {
				inspection.finish(signal.aborted ? "cancelled" : "failed");
				throw error;
			}
		},
	);
}

export async function recordSummary<T>(
	scope: InspectionOwner,
	signal: AbortSignal,
	action: () => Promise<T>,
) {
	return capture(scope, undefined, async (inspection) => {
		let completed = false;
		try {
			const result = await action();
			completed = true;
			return result;
		} finally {
			inspection.finish(
				signal.aborted ? "cancelled" : completed ? "answered" : "failed",
			);
		}
	});
}

type Options = RunOptions & {
	evidence?: Evidence;
	onAnswer?(
		event: Extract<HostResult, { kind: "candidate" }>,
	): void | Promise<void>;
	pendingMaintenance?: Promise<unknown>[];
	notebook?: (
		results: Evidence["results"],
	) => NonNullable<Measurement["notebook"]> & { complete?: boolean };
};

function outcome(
	result: HostResult | undefined,
	evidence: Evidence,
	aborted?: boolean,
): Measurement["outcome"] {
	if (result?.kind === "candidate") {
		const { outcome } = resultFor(evidence, result.text);
		return outcome === "invalid" || outcome === "configuration"
			? "failed"
			: outcome;
	}
	if (aborted || result?.kind === "cancelled") return "cancelled";
	if (!result) return "failed";
	switch (result.report?.status) {
		case "needs_approval":
			return "needs_approval";
		case "cancelled":
			return "cancelled";
		case "invalid":
		case "error":
			return "failed";
		default:
			return "unresolved";
	}
}

export async function recordRun(
	scope: InspectionOwner,
	host: Host,
	request: HostRequest,
	{
		evidence,
		signal,
		onEvent,
		onAnswer,
		onDispatch,
		onMaintenance,
		pendingMaintenance,
		notebook,
	}: Options = {},
) {
	return capture<HostResult>(scope, request, async (inspection) => {
		let proof = evidence;
		const work = maintenance(
			host,
			{ signal, onMaintenance },
			pendingMaintenance,
		);
		let result: HostResult | undefined;
		let sawCandidate = false;
		try {
			const resultFromHost = await runHost(
				{
					harness: host.harness,
					dispatcher: host.dispatcher,
					close: () => host.close?.(),
				},
				request,
				{
					signal,
					async onEvent(event) {
						proof ??= await completionEvidence(host, request, event);
						if (event.kind === "candidate") sawCandidate = true;
						if (event.kind !== "candidate" || !onAnswer)
							inspection.event(event);
						if (event.kind === "started" && request.kind === "start")
							work?.start(request);
						if (!evidence && event.kind === "accepted")
							proof.results.push(...structuredClone(event.results));
						return onEvent?.(event);
					},
					onDispatch(report) {
						inspection.dispatch(report);
						onDispatch?.(report);
					},
				},
			);
			result = resultFromHost;
			return resultFromHost;
		} finally {
			proof ??= { expected: [], results: [] };
			let status = outcome(result, proof, signal?.aborted);
			if (!result && sawCandidate) {
				const withheld = resultFor(proof).outcome;
				if (withheld === "unresolved" || withheld === "denied")
					status = withheld;
			}
			let state: ReturnType<NonNullable<Options["notebook"]>> | undefined;
			try {
				state = notebook?.(proof.results);
				if (status === "answered" && state?.complete === false)
					status = "unresolved";
			} catch {
				inspection.partial();
			}
			const answer =
				status === "answered" && result?.kind === "candidate"
					? result
					: undefined;
			try {
				if (answer && onAnswer) {
					status = "failed";
					inspection.event(answer);
					await onAnswer(structuredClone(answer));
					status = "answered";
				}
			} finally {
				inspection.finish(status, state);
				work?.finish(status === "answered" ? answer : undefined);
			}
		}
	});
}
