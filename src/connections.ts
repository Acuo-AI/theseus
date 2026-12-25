import { saveKey } from "./model-credentials.ts";
import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { assignmentFactory } from "./assignment-host.ts";
import { createDshEngine } from "./dsh.ts";
import { createHarness, type Engine, type Model, type Store } from "./index.ts";
import { createRecoverableDispatcher, type RecoveryOptions } from "./tools.ts";
import {
	type Connection,
	type ProviderOptions,
	prepareProvider,
	ConnectionError,
	checkConnection,
	connection,
	preset,
	availableModels,
	protect,
} from "./provider.ts";

export type Selection = {
	connection: Connection;
	deferred?: string;
	confirm?: () => void;
	discard?: () => void;
};
export type ModelOptions = {
	host?: string;
	model?: string;
	selection?: Selection;
};
type ModelShell = {
	openModels?(profiles: ReturnType<typeof connections>): void;
	options: ModelOptions;
	show(message: string): void;
	present(
		title: string,
		choices: string[],
		choose: (index: number | undefined, signal: AbortSignal) => Promise<void>,
	): void | Promise<void>;
};

function parse(argument: string, profiles: readonly Connection[] = []) {
	const [action, name, provider, model, ...args] = argument.trim().split(/\s+/);
	if (action !== "add" || !name || !model) throw new ConnectionError("usage");
	const flags: Record<string, string> = {};
	try {
		const { tokens } = parseArgs({
			args,
			tokens: true,
			options: {
				url: { type: "string" },
				"key-env": { type: "string" },
				context: { type: "string" },
				output: { type: "string" },
			},
		});
		for (const token of tokens) {
			if (
				token.kind !== "option" ||
				!token.value ||
				Object.hasOwn(flags, token.name)
			)
				throw new Error();
			flags[token.name] = token.value;
		}
	} catch {
		throw new ConnectionError("usage");
	}
	const known = preset(provider);
	const url = flags.url ?? known?.url;
	const previous = flags["key-env"]
		? undefined
		: profiles.find(
				(c) =>
					c.name === name &&
					c.provider === provider &&
					c.url === url?.replace(/\/+$/, ""),
			);
	const keyId = previous?.keyId;
	const keyEnv = keyId
		? undefined
		: (flags["key-env"] ??
			previous?.keyEnv ??
			(known && url?.replace(/\/+$/, "") === known.url
				? known.keyEnv
				: undefined));
	return connection({
		name,
		provider,
		model,
		url,
		...(keyEnv ? { keyEnv } : {}),
		...(keyId ? { keyId } : {}),
		contextTokens: Number(flags.context ?? previous?.contextTokens ?? 8192),
		outputTokens: Number(flags.output ?? previous?.outputTokens ?? 1024),
	});
}

export function connections({
	directory = join(homedir(), ".theseus"),
	env = process.env,
} = {}) {
	const file = join(directory, "models.json");
	function read(): {
		selected?: string;
		profiles: Connection[];
		revision: string;
	} {
		if (!existsSync(file)) return { profiles: [], revision: "" };
		try {
			const value = JSON.parse(readFileSync(file, "utf8"));
			const profiles: Connection[] = value.profiles.map(connection);
			const names = new Set(profiles.map((c) => c.name));
			if (names.size !== profiles.length || !names.has(value.selected))
				throw new Error();
			protect(profiles, env);
			const revision = value.revision ?? "";
			if (
				typeof revision !== "string" ||
				(revision && !/^[a-f0-9-]{36}$/.test(revision))
			)
				throw new Error();
			return { profiles, selected: value.selected, revision };
		} catch {
			throw new ConnectionError("storage");
		}
	}

	function save(value: Connection, deferred?: string, preserve = false) {
		const config = connection(value);
		const state = read();
		const { profiles } = state;
		const newer = deferred !== undefined && state.revision !== deferred;
		const index = profiles.findIndex((c) => c.name === config.name);
		if (newer && index >= 0) return;
		const passive = preserve || newer;
		const selected = passive && state.selected ? state.selected : config.name;
		const revision = passive ? state.revision : randomUUID();
		profiles[index < 0 ? profiles.length : index] = config;
		const staging = join(directory, randomUUID());
		try {
			mkdirSync(directory, { recursive: true, mode: 0o700 });
			writeFileSync(
				staging,
				`${JSON.stringify({ selected, profiles, revision })}\n`,
				{ flag: "wx", mode: 0o600, flush: true },
			);
			renameSync(staging, file);
		} catch {
			if (existsSync(staging)) unlinkSync(staging);
			throw new ConnectionError("storage");
		}
	}

	function resolve(name?: string) {
		const { selected, profiles } = read();
		const saved = profiles.find((c) => c.name === (name ?? selected));
		if (!saved) throw new ConnectionError("missing");
		return saved;
	}

	function defer(config: Connection, revision: string, preserve = false) {
		const selection: Selection = { connection: config, deferred: revision };
		selection.confirm = () => {
			save(config, revision, preserve);
			delete selection.deferred;
			delete selection.confirm;
		};
		return selection;
	}

	function restore(
		original: Connection,
		deferred: string | undefined,
		options: ModelOptions,
	): Selection {
		const matches = (other: Connection) =>
			other.name === original.name &&
			other.model === original.model &&
			other.provider === original.provider &&
			other.url === original.url &&
			other.keyEnv === original.keyEnv &&
			other.keyId === original.keyId;
		const choice = options.selection;
		if (choice?.confirm && matches(choice.connection)) return choice;
		const { profiles, revision } = read();
		const updated = profiles.find(matches);
		if (updated && (deferred === undefined || revision !== deferred))
			return { connection: updated };
		if (deferred === undefined) return { connection: original };
		return defer(
			original,
			deferred,
			!!choice?.confirm || (!!options.model && options.model !== original.name),
		);
	}

	async function select(
		argument: string | Connection,
		signal: AbortSignal,
	): Promise<Selection> {
		signal.throwIfAborted();
		const previous = read();
		const config =
			typeof argument !== "string"
				? connection(argument)
				: /^add\s/.test(argument)
					? parse(argument, previous.profiles)
					: resolve(argument);
		protect([...previous.profiles, config], env);
		const checked = await checkConnection(config, signal, env);
		signal.throwIfAborted();
		if (!checked) return defer(config, previous.revision);
		save(config);
		return { connection: config };
	}

	async function connect(
		config: Connection,
		signal: AbortSignal,
		secret?: string,
	) {
		if (!secret) return select(config, signal);
		signal.throwIfAborted();
		const keyId = randomUUID();
		const secured = connection({ ...config, keyId, keyEnv: undefined });
		const ref = { ...secured, keyId };
		let rollback: () => void;
		try {
			rollback = saveKey(ref, secret);
		} catch {
			throw new ConnectionError("vault");
		}
		try {
			const choice = await select(secured, signal);
			if (choice.confirm) {
				const confirm = choice.confirm;
				choice.discard = () => {
					delete choice.discard;
					try {
						rollback();
					} catch {
						throw new ConnectionError("vault");
					}
				};
				choice.confirm = () => {
					confirm();
					delete choice.discard;
				};
			}
			return choice;
		} catch (error) {
			try {
				rollback();
			} catch {
				throw new ConnectionError("vault");
			}
			throw error;
		}
	}

	function guard(active: Connection, extraNames?: Iterable<string>) {
		return protect([...read().profiles, active], env, extraNames);
	}
	return {
		parse,
		list: () => read().profiles,
		connect,
		models: (config: Connection, signal: AbortSignal, secret?: string) =>
			secret
				? availableModels(
						{ ...config, keyEnv: "THESEUS_SETUP_KEY", keyId: undefined },
						signal,
						{ THESEUS_SETUP_KEY: secret },
					)
				: availableModels(config, signal, env),
		hasKey: (name: string) => Object.hasOwn(env, name) && !!env[name]?.trim(),
		resolve,
		select,
		guard,
		restore,
	};
}

export function modelAction(
	profiles = connections(),
	hostModels?: (
		shell: ModelShell,
		signal: AbortSignal,
		name?: string,
	) => Promise<readonly string[]>,
) {
	return {
		name: "/model",
		help: "Choose a model or add a connection.",
		async run(shell: ModelShell, argument: string, signal: AbortSignal) {
			const { options } = shell;
			async function choose(
				name: string,
				cancel: AbortSignal,
				choices?: readonly string[],
			) {
				try {
					cancel.throwIfAborted();
					if (options.host) {
						const models = choices ?? (await hostModels?.(shell, cancel, name));
						cancel.throwIfAborted();
						if (!models?.includes(name)) {
							shell.show("Choose a model offered by the selected host.");
							return;
						}
						delete options.selection;
						options.model = name;
					} else {
						const selected = await profiles.select(name, cancel);
						cancel.throwIfAborted();
						options.selection?.discard?.();
						options.selection = selected;
						options.model = selected.connection.name;
					}
					shell.show(
						options.selection?.confirm
							? "This server doesn't list its models. The connection will be saved after a successful reply."
							: `The next request will use ${options.model}.`,
					);
				} catch (error) {
					cancel.throwIfAborted();
					shell.show(
						error instanceof ConnectionError
							? error.message
							: "Check the model choices in the selected host.",
					);
				}
			}
			try {
				if (argument.trim()) return await choose(argument.trim(), signal);
				if (!options.host && shell.openModels)
					return shell.openModels(profiles);
				const local = options.host ? [] : profiles.list();
				const models = options.host
					? await hostModels?.(shell, signal)
					: undefined;
				signal.throwIfAborted();
				const choices = models
					? [...models]
					: local.map((c) => `${c.name} (${c.model})`);
				if (!choices.length) {
					shell.show(
						options.host
							? "Use /model NAME to choose a model supported by this host."
							: new ConnectionError("usage").message,
					);
					return;
				}
				return await shell.present(
					"Choose a model",
					choices,
					async (index, cancel) => {
						if (index !== undefined)
							await choose(
								models?.[index] ?? local[index].name,
								cancel,
								models,
							);
					},
				);
			} catch (error) {
				signal.throwIfAborted();
				shell.show(
					error instanceof ConnectionError
						? error.message
						: "Check the model choices in the selected host.",
				);
			}
		},
	};
}

export function createModelHost(
	options: RecoveryOptions & { store: Store; engine?: Engine },
	model: Model,
) {
	const { store, journal, engine } = options;
	const harness = createHarness({
		store,
		engine,
		model,
		verifyResult: (result) => options.verifyResult(result),
	});
	const dispatcher = createRecoverableDispatcher(options);
	const assignment = assignmentFactory({
		model,
		engine,
		verifyResult: (result) => options.verifyResult(result),
		recovery: options,
	});
	return { store, journal, engine, harness, dispatcher, assignment };
}

export function modelDriver(
	selected: Selection,
	settings: ProviderOptions = {},
) {
	const { model, preflight } = prepareProvider(selected.connection, settings);
	const driver = createDshEngine(selected.connection);
	const engine: Engine = async function* (turn, source, signal, session) {
		let failure: ConnectionError | undefined;
		const checked: Model = async function* (...args) {
			if (failure) throw failure;
			try {
				for await (const event of source(...args)) {
					if (
						event.kind !== "progress" &&
						!event.truncated &&
						args[2]?.purpose !== "compaction"
					)
						selected.confirm?.();
					yield event;
				}
			} catch (error) {
				if (
					error instanceof ConnectionError &&
					args[2]?.purpose !== "compaction"
				)
					failure = error;
				throw error;
			}
		};
		try {
			for await (const event of driver(turn, checked, signal, session)) {
				if (failure) throw failure;
				yield event;
			}
		} catch (error) {
			throw failure ?? error;
		}
	};
	engine.validate = driver.validate;
	engine.compaction = driver.compaction;
	return { engine, model, preflight };
}
