import { isAbsolute, resolve } from "node:path";
import { command, run } from "./git-command.ts";
import type { Provider, Snapshot, Tree } from "./types.ts";

const absolute = (value: string) =>
	typeof value === "string" && !value.includes("\0") && isAbsolute(value) && resolve(value) === value;

/** Resolve a single direct repository alias against the host's trusted programs, ignoring config includes. */
export async function localProvider(
	providers: Provider[],
	root: string,
	action: "create" | "delete",
	signal: AbortSignal,
) {
	const key = `worktrees.${action}Provider`;
	const { code, text, diagnostics } = await command(
		root,
		signal,
		"config",
		"--local",
		"--no-includes",
		"--null",
		"--get-all",
		key,
	);
	if (code === 1 && !diagnostics) return undefined;
	const alias = text.slice(0, -1);
	if (code !== 0 || diagnostics || !text.endsWith("\0") || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(alias))
		throw new Error(`Expected one local alias in ${key}`);
	const matches = providers.filter((item) => item?.alias === alias);
	const selected = matches[0];
	if (
		matches.length !== 1 ||
		!absolute(selected.program) ||
		!absolute(selected.launchDir) ||
		!Array.isArray(selected.args) ||
		!selected.args.every((arg) => typeof arg === "string" && !arg.includes("\0"))
	)
		throw new Error(`Configure one trusted ${action} provider for ${alias}`);
	return selected;
}

/** The provider refused creation before starting it. Git must still confirm that a retry is safe. */
export class NotStarted extends Error {}
const protocol = "worktree-provider/1";

/** Each invocation sends one action and its payload to a fresh provider process. */
interface ProviderRequest {
	action: "capabilities" | "create" | "previewDelete" | "delete" | "archive";
	fields: Record<string, unknown>;
	signal: AbortSignal;
}

/** Validate the protocol reply and distinguish explicit refusals from partially initialized checkouts. */
export async function request(
	provider: Provider,
	snapshot: Snapshot,
	{ action, fields, signal }: ProviderRequest,
) {
	const input = { protocol, action, source: snapshot.root, commonDir: snapshot.commonDir, ...fields };
	const { code, text } = await run(provider.program, provider.args, {
		cwd: provider.launchDir,
		signal,
		input: `${JSON.stringify(input)}\n`,
		timeout: action === "create" ? 60_000 : 15_000,
	});
	const reply: Record<string, unknown> = JSON.parse(text);
	if (reply?.protocol !== protocol) throw new Error("Unknown provider protocol");
	if (
		action === "create" &&
		("partial" in reply ||
			("notStarted" in reply && "created" in reply) ||
			(reply.ok === true && ("created" in reply || "notStarted" in reply || "error" in reply)))
	)
		throw new Error("Conflicting provider creation state");
	if (
		action === "create" &&
		code !== null &&
		code !== 0 &&
		reply.ok === false &&
		reply.notStarted === true &&
		typeof reply.error === "string" &&
		reply.error
	)
		throw new NotStarted(reply.error.slice(0, 1024));
	if (
		action === "create" &&
		code !== null &&
		code !== 0 &&
		reply.ok === false &&
		typeof reply.error === "string" &&
		reply.error &&
		reply.created &&
		typeof reply.created === "object" &&
		"path" in reply.created &&
		"branch" in reply.created &&
		reply.created.path === fields.path &&
		reply.created.branch === fields.branch
	) {
		return { path: fields.path, branch: fields.branch, partial: reply.error.slice(0, 1024) } as Record<
			string,
			unknown
		>;
	}
	if (code !== 0 || reply.ok !== true)
		throw new Error(
			typeof reply.error === "string" ? reply.error.slice(0, 1024) : `Provider failed: ${action}`,
		);
	return reply;
}

/** Check all actions needed for an operation before sending any request that could modify a checkout. */
export async function requireActions(
	provider: Provider,
	snapshot: Snapshot,
	actions: string[],
	signal: AbortSignal,
) {
	const { actions: supported } = await request(provider, snapshot, {
		action: "capabilities",
		fields: {},
		signal,
	});
	if (!Array.isArray(supported) || !actions.every((action) => supported.includes(action)))
		throw new Error(`Provider ${provider.alias} must support ${actions.join(", ")}`);
}

/** The provider protocol uses only device and inode, omitting the local birth time check. */
export const wireStamp = (tree: Tree) => tree.stamp.map((id) => id.split(":", 2).join(":"));
/** Preserve the source identity field order defined by worktree-provider/1. */
export const identity = (tree: Tree) => [
	tree.path,
	tree.branch ?? "",
	tree.head,
	tree.gitDir,
	...wireStamp(tree),
];
