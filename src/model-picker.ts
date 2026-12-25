import type { connections, Selection } from "./connections.ts";
import {
	connection,
	ConnectionError,
	providers,
	type Connection,
	type Provider,
} from "./provider.ts";
import {
	discoverModels,
	discoverySettings,
	endpoint,
	nearby,
	type LocalModel,
} from "./model-discovery.ts";

export type ModelForm = {
	title: string;
	hidden?: boolean;
	submit(value: string | undefined, signal: AbortSignal): void | Promise<void>;
};

type Pick = (
	index: number | undefined,
	signal: AbortSignal,
) => void | Promise<void>;
type Panel = {
	menu(
		title: string,
		items: string[],
		pick: Pick,
		search?: boolean,
	): (items: string[]) => void;
	ask(form: ModelForm): void;
	done(selection?: Selection): void;
	progress(text: string): void;
	watch(stop: () => void): void;
};

type Profiles = ReturnType<typeof connections>;

export function openModels(
	panel: Panel,
	profiles: Profiles,
	discovery = discoverModels,
	settings = discoverySettings(),
) {
	const cloud = Object.keys(providers) as Provider[];
	const explain = (error: unknown) =>
		error instanceof ConnectionError
			? error.message
			: "I couldn't connect. Check the server and try again.";

	function list(problem = "") {
		const saved = profiles.list();
		const network = settings.selected();
		const actions = [
			...saved.map((c) => {
				const label =
					c.name === c.model ? c.name : c.name + " (" + c.model + ")";
				const service =
					c.provider === "local" ? undefined : providers[c.provider];
				const destination =
					service?.url === c.url ? service.name : new URL(c.url).host;
				return label + "  " + destination;
			}),
			...cloud.map((k) => providers[k].name),
			"Custom endpoint",
			network ? "Local network  " + network.name : "Choose a local network",
		];
		let found: LocalModel[] = [];
		const refresh = panel.menu(
			problem || (saved.length ? "Choose a model" : "Connect a model"),
			actions,
			async (index, signal) => {
				if (index === undefined) return panel.done();
				if (index < saved.length) {
					panel.progress("Checking the connection...");
					try {
						return panel.done(await profiles.select(saved[index].name, signal));
					} catch (error) {
						return signal.aborted ? list() : list(explain(error));
					}
				}
				const step = index - saved.length;
				if (step < cloud.length) return provider(cloud[step], signal);
				if (step === cloud.length) return custom();
				if (step === cloud.length + 1) return networks();
				const value = found[index - actions.length];
				if (value) return select(endpoint(value.url), value.model, signal);
			},
		);
		panel.watch(
			discovery(network, (next) => {
				found = next;
				refresh([
					...actions,
					...next.map(({ url, model }) => model + "  " + new URL(url).host),
				]);
			}),
		);
	}

	function networks() {
		const links = nearby();
		panel.menu(
			"Find local models automatically",
			[
				...links.map((link) => link.name + "  " + link.address),
				"This computer only",
			],
			(index) => {
				if (index === undefined) return list();
				try {
					settings.choose(links[index]);
				} catch {
					return list(
						"I couldn't save the network. Check access to ~/.theseus.",
					);
				}
				list();
			},
		);
	}

	function custom(problem = "") {
		panel.ask({
			title: problem || "Enter the API base URL, including /v1 if needed.",
			submit: (url, signal) => {
				if (url === undefined) return list();
				try {
					const base = connection(endpoint(url.trim()));
					panel.menu(
						new URL(base.url).host,
						["List models", "Use an API key", "Enter a model ID"],
						(i, s) => {
							if (i === undefined) return custom();
							if (i === 1) return authentication(base);
							if (i === 2) return manual(base);
							return catalog(base, s);
						},
					);
				} catch {
					signal.throwIfAborted();
					custom("Enter a valid HTTP or HTTPS API base URL without a key.");
				}
			},
		});
	}

	function provider(id: Provider, signal: AbortSignal) {
		const { url, keyEnv } = providers[id];
		const base = { ...endpoint(url), provider: id };
		const saved = profiles
			.list()
			.find((c) => c.provider === id && c.url === url && c.keyId);
		if (saved) return catalog({ ...base, keyId: saved.keyId }, signal);
		if (profiles.hasKey(keyEnv)) return catalog({ ...base, keyEnv }, signal);
		return authentication(base);
	}

	function authentication(config: Connection, problem = "") {
		const { keyId: _id, keyEnv: _env, ...base } = config;
		const service =
			base.provider === "local" ? undefined : providers[base.provider];
		const name = service?.name ?? new URL(base.url).host;
		panel.menu(
			problem || "Connect to " + name,
			["Paste API key", "Use an environment variable"],
			(index) => {
				if (index === undefined) return list();
				if (index === 0) {
					panel.ask({
						title:
							"Paste the " +
							name +
							" API key. Your device will save it in its credential store.",
						hidden: true,
						submit: (value, signal) => {
							if (value === undefined) return authentication(base);
							const secret = value.trim();
							if (!/^[\x21-\x7e]+$/.test(secret))
								return authentication(base, "Check the API key and try again.");
							return catalog(base, signal, secret);
						},
					});
				} else {
					panel.ask({
						title: service
							? "Enter the variable name or press Enter for " +
								service.keyEnv +
								"."
							: "Enter the API key environment variable name.",
						submit: (value, signal) => {
							if (value === undefined) return authentication(base);
							const keyEnv = value.trim() || service?.keyEnv;
							if (
								!keyEnv ||
								!/^[A-Za-z_][A-Za-z_0-9]*$/.test(keyEnv) ||
								!profiles.hasKey(keyEnv)
							)
								return authentication(
									base,
									"Set the variable before starting Theseus or paste your API key.",
								);
							return catalog({ ...base, keyEnv }, signal);
						},
					});
				}
			},
		);
	}

	async function catalog(
		config: Connection,
		signal: AbortSignal,
		secret?: string,
	) {
		const title =
			config.provider === "local"
				? new URL(config.url).host
				: providers[config.provider].name;
		panel.progress("Getting models from " + title + "...");
		try {
			const ids = await profiles.models(config, signal, secret);
			signal.throwIfAborted();
			if (!ids?.length) {
				if (config.provider === "local") return manual(config, secret);
				return authentication(
					config,
					"No models are available for this key. Check your account access.",
				);
			}
			panel.menu(
				title + "   Type to filter",
				[...ids, "Use another API key"],
				(index, s) => {
					if (index === undefined) return list();
					if (index === ids.length) return authentication(config);
					return select(config, ids[index], s, secret);
				},
				true,
			);
		} catch (error) {
			if (signal.aborted) return list();
			if (
				error instanceof ConnectionError &&
				["credentials", "vault"].includes(error.code)
			)
				return authentication(config, explain(error));
			list(explain(error));
		}
	}

	function manual(config: Connection, secret?: string) {
		panel.ask({
			title: "Enter the model ID on " + new URL(config.url).host + ".",
			submit: (value, s) => {
				if (value === undefined) return list();
				return select(config, value.trim(), s, secret);
			},
		});
	}

	async function select(
		config: Connection,
		model: string,
		signal: AbortSignal,
		secret?: string,
	) {
		try {
			const saved = profiles.list();
			const matching = saved.filter(
				(c) =>
					c.url === config.url &&
					c.model === model &&
					c.provider === config.provider,
			);
			const previous = secret
				? undefined
				: (matching.find(
						(c) => c.keyEnv === config.keyEnv && c.keyId === config.keyId,
					) ?? (!config.keyEnv && !config.keyId ? matching[0] : undefined));
			let name = previous?.name ?? model;
			let count = 1;
			while (!previous && saved.some((c) => c.name === name))
				name = model + "-" + ++count;
			panel.progress("Checking the connection...");
			const chosen = await profiles.connect(
				previous ?? { ...config, name, model },
				signal,
				secret,
			);
			signal.throwIfAborted();
			panel.done(chosen);
		} catch (error) {
			if (signal.aborted) return list();
			if (
				error instanceof ConnectionError &&
				["credentials", "vault"].includes(error.code)
			)
				return authentication(config, explain(error));
			list(explain(error));
		}
	}

	list();
}
