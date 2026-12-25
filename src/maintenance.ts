import type {
	Host,
	Maintenance,
	MaintenanceInput,
	MaintenanceReport,
	RunOptions,
} from "./host.js";
import { activeInspection, Inspection } from "./inspection.ts";

export function maintenance(
	host: Host,
	{ signal, onMaintenance }: RunOptions,
	pending?: Promise<unknown>[],
) {
	const tasks = host?.maintenance;
	if (!Array.isArray(tasks) || !tasks.length) return;
	const inspection = activeInspection() ?? new Inspection();
	const controller = new AbortController();
	const attached = signal
		? AbortSignal.any([signal, controller.signal])
		: controller.signal;

	function schedule(task: Maintenance, input: MaintenanceInput) {
		const owner = task.owner === "reply" ? attached : task.signal;
		const record = inspection.maintenance(task);
		const request = structuredClone(input);
		async function execute(): Promise<MaintenanceReport["result"]> {
			let access = owner;
			try {
				owner.throwIfAborted();
				const grant = await task.authorize(structuredClone(request), owner);
				owner.throwIfAborted();
				if (!grant || grant.aborted) return "denied";
				access = AbortSignal.any([owner, grant]);
				access.throwIfAborted();
				await task.run(request, {
					signal: access,
					reportUsage: record.reportUsage,
				});
				return access.aborted ? "cancelled" : "completed";
			} catch {
				return access?.aborted ? "cancelled" : "failed";
			}
		}
		const operation = new Promise<void>((resolve) => setImmediate(resolve))
			.then(() => record.observe(execute))
			.then((status) => {
				const report = record.finish(status);
				return onMaintenance?.(report);
			})
			.catch(() => undefined);
		pending?.push(operation);
	}

	return {
		start(
			input: Extract<MaintenanceInput, { kind: "start" }>,
			correction = false,
		) {
			for (const task of tasks)
				if (task?.after === "start" && (!correction || task.owner === "reply"))
					schedule(task, input);
		},
		finish(answer?: Extract<MaintenanceInput, { kind: "candidate" }>) {
			if (!answer) return controller.abort();
			for (const task of tasks)
				if (task?.after === "answer") schedule(task, answer);
		},
	};
}
