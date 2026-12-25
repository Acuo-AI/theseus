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
import { record, type Measurement } from "./inspection-record.ts";
import { Inspection } from "./inspection.ts";
import { resultFor, type Evidence, type Outcome } from "./output.ts";

export interface InspectionScope {
	project?: string;
	directory?: string;
}

export type InspectionOwner = InspectionScope & {
	session: string;
	previousTurns?: number;
	queued?: boolean;
	preparation?: Measurement;
};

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
	const db = new DatabaseSync(file, { readOnly: true });
	try {
		return db
			.prepare(query)
			.all(...values)
			.map((row) => record.parse(JSON.parse(String(row.facts))));
	} finally {
		db.close();
	}
}

export function measurements(scope: InspectionOwner) {
	return read(
		scope,
		"SELECT facts FROM reports WHERE session=? ORDER BY position",
		scope.session,
	);
}

export function lastRequest(scope: InspectionScope & { session?: string }) {
	const rows = scope.session
		? read(
				scope,
				"SELECT facts FROM reports WHERE summary=0 AND session=? ORDER BY position DESC LIMIT 1",
				scope.session,
			)
		: read(
				scope,
				"SELECT facts FROM reports WHERE summary=0 ORDER BY position DESC LIMIT 1",
			);
	return rows.at(0);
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
	const db = new DatabaseSync(file, { timeout: 5000 });
	try {
		db.exec(`CREATE TABLE IF NOT EXISTS reports (
			position INTEGER PRIMARY KEY,
			session TEXT NOT NULL,
			run TEXT NOT NULL,
			summary INTEGER NOT NULL,
			facts TEXT NOT NULL CHECK(json_valid(facts)),
			UNIQUE(session, run)
		)`);
		const reference = createHash("sha256")
			.update(JSON.stringify([scope.session, run]))
			.digest("hex");
		const saved = db
			.prepare("SELECT facts FROM reports WHERE session=? AND run=?")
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
			"INSERT OR REPLACE INTO reports(session,run,summary,facts) VALUES (?,?,?,?)",
		);
		return {
			prior,
			save(facts: Measurement) {
				if (incomplete) facts.earlierUnmeasured = true;
				replace.run(
					scope.session,
					reference,
					Number(summary),
					JSON.stringify(record.parse(facts)),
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
	let store: ReturnType<typeof writer> | undefined;
	try {
		store = writer(scope, request?.runId ?? randomUUID(), !request);
	} catch {
		return action(new Inspection());
	}
	const target = store;
	try {
		const inspection = new Inspection({
			prior: target.prior,
			preparation: scope.preparation,
			queued: scope.queued,
			save(facts) {
				if (!request && !facts.requests.length) return;
				if (request?.kind === "resume" && !target.prior) facts.partial = true;
				try {
					target.save(facts);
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

export function savePreparation(scope: InspectionOwner, facts: Measurement) {
	if (!facts.requests.length) return;
	try {
		const store = writer(scope, randomUUID(), true);
		try {
			store.save(facts);
		} finally {
			store.close();
		}
	} catch {
		return;
	}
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
	{ evidence, signal, onEvent, onDispatch, notebook }: Options = {},
) {
	return capture<HostResult>(scope, request, async (inspection) => {
		const proof: Evidence = evidence ?? { expected: [], results: [] };
		let result: HostResult | undefined;
		try {
			const resultFromHost = await runHost(host, request, {
				signal,
				onEvent(event) {
					inspection.event(event);
					if (!evidence && event.kind === "accepted")
						proof.results.push(...event.results);
					return onEvent?.(event);
				},
				onDispatch(report) {
					inspection.dispatch(report);
					onDispatch?.(report);
				},
			});
			result = resultFromHost;
			return resultFromHost;
		} finally {
			let status = outcome(result, proof, signal?.aborted);
			let state: ReturnType<NonNullable<Options["notebook"]>> | undefined;
			try {
				state = notebook?.(proof.results);
				if (status === "answered" && state?.complete === false)
					status = "unresolved";
			} catch {
				inspection.partial();
			}
			inspection.finish(status, state);
		}
	});
}
