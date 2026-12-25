const secret =
	/(?:^|[^a-z0-9])(?:api_?key|auth(?:orization|_?token)?|access_?key|bearer|token|password|passwd|credentials?|private_?key|secret|session_?(?:id|key)|cookies?)(?:[^a-z0-9]|$)/i;

export function commandEnvironment(
	source: NodeJS.ProcessEnv,
	names: Set<string>,
) {
	const env: NodeJS.ProcessEnv = {};
	const protectedValues = new Set<string>();
	for (const [key, value] of Object.entries(source)) {
		if (value === undefined) continue;
		const url = value.includes("@") ? URL.parse(value) : null;
		if (names.has(key.toUpperCase()) || secret.test(key) || url?.password) {
			if (value) protectedValues.add(value);
			if (url?.password) protectedValues.add(url.password);
		} else env[key] = value;
	}
	for (const [key, value] of Object.entries(env)) {
		if (value && protectedValues.has(value)) delete env[key];
	}
	return { env, protectedValues };
}

export function filterOutput(values: Set<string>) {
	const keys = [...values].sort((a, b) => b.length - a.length);
	const starts = new Set(keys.map((value) => value[0]));
	let pending = "";
	return (chunk: string, final = false) => {
		const input = pending + chunk;
		pending = "";
		if (!keys.length) return input;
		const output = [];
		let clean = 0;
		for (let i = 0; i < input.length; i++) {
			if (!starts.has(input[i])) continue;
			const match = keys.find(
				(value) =>
					input.startsWith(value, i) ||
					(!final &&
						value.length > input.length - i &&
						value.startsWith(input.slice(i))),
			);
			if (!match) continue;
			if (i + match.length > input.length) {
				pending = input.slice(i);
				break;
			}
			output.push(input.slice(clean, i), "[redacted]");
			clean = i + match.length;
			i = clean - 1;
		}
		output.push(input.slice(clean, input.length - pending.length));
		return output.join("");
	};
}
