/** Build identical Typert descriptors on both sides without importing host services. */
export function createContribution() {
	const namespace = "customWorktree";
	const pkg = "dsh-custom-worktree";
	/** Pair a protocol type name with its runtime validator. */
	function codec(type: string, parse: (data: any) => unknown) {
		return { mode: "strict", typeSymbol: `${pkg}#${type}`, create: () => ({ parse }) };
	}
	/** Preserve whitespace in paths while rejecting empty values and embedded NULs. */
	function text(value: unknown, limit = 8192) {
		if (typeof value !== "string" || !value.trim() || value.includes("\0") || value.length > limit) {
			throw new Error("Expected a nonempty string");
		}
		return value;
	}
	const fields: Record<string, string[]> = {
		list: [],
		enter: ["path"],
		back: [],
		skip: [],
		create: ["branch", "base"],
		arm: ["enabled", "base"],
		retry: [],
		original: [],
		suggest: ["task"],
		previewRemove: ["path"],
		cancelRemove: ["previewId"],
		confirmRemove: ["previewId"],
	};
	const request = codec("Request", (data) => {
		const action = text(data?.action, 16);
		if (!Object.hasOwn(fields, action)) throw new Error("Unsupported worktree action");
		const names = action === "list" ? [] : ["revision", ...fields[action]];
		if (Object.keys(data).length !== names.length + 1) throw new Error("Unexpected worktree arguments");
		for (const name of names) {
			if (!Object.hasOwn(data, name)) throw new Error("Missing argument");
			if (name === "enabled") {
				if (typeof data[name] !== "boolean") throw new Error("Expected boolean");
			} else text(data[name]);
		}
		return data;
	});
	const session = codec("SessionId", (id) => text(id, 512));
	session.typeSymbol = "@deepseek-ai/dsh-session/types#SessionId";
	const result = codec("Response", (value) => {
		if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid response");
		return value;
	});
	/** Let Typert bind cancellation separately from the wire arguments. */
	function method(
		name: string,
		parameters: {
			name: string;
			wire: string;
			source: string;
			lookup?: string;
			codec: ReturnType<typeof codec>;
		}[],
	) {
		return {
			id: `${pkg}#${namespace}/${name}`,
			service: namespace,
			namespace,
			method: name,
			invocation: { kind: "direct" },
			cancellation: { parameter: "signal" },
			parameters,
			result,
		};
	}
	return {
		package: pkg,
		descriptors: [
			method("run", [
				{ name: "agent", wire: "agentId", source: "lookup", lookup: "agent", codec: session },
				{ name: "input", wire: "input", source: "json", codec: request },
			]),
			method("badge", [{ name: "sessionId", wire: "sessionId", source: "json", codec: session }]),
		],
	};
}

export const contribution = createContribution();
