import { realpath, stat } from "node:fs/promises";
import { sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Table, Tree } from "../types.ts";

/** A return location tied to the checkout, its Git directory, and the exact session subdirectory. */
interface Position {
	root: string;
	path: string;
	gitDir: string;
	checkoutId: string;
	gitId: string;
	cwdId: string;
}

/** A move recorded before changing the host cwd so an interrupted write can be recovered. */
interface Pending {
	from: Position;
	to: Position;
	revision: number;
	action: "enter" | "back";
}

/** Durable navigation history for one session and one shared Git directory. */
interface RecordState {
	current: Position;
	stack: Position[];
	revision: number;
	pending?: Pending;
}

/** Host operations and checkout snapshot used to validate one view of the history. */
interface Options {
	readOnly?: boolean;
	table: Table;
	sessionId: string;
	cwd: string;
	trees: Tree[];
	root: string;
	commonDir: string;
	setCwd: (to: string, root: string) => Promise<string>;
	ownsDirectory?: (path: string, root: string) => Promise<boolean>;
}

/** Identify a canonical directory across renames and detect replacements at the same path. */
async function directoryId(path: string) {
	const info = await stat(path, { bigint: true });
	if (info.isDirectory() && (await realpath(path)) === path)
		return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

/** Allow device and inode alone only for legacy records that lack a birth time. */
function matches(saved: Position, actual?: Position) {
	if (!actual) return false;
	const id = (before: string, now: string) =>
		before === now || (/^\d+:\d+$/.test(before) && now.startsWith(`${before}:`));
	return (
		saved.root === actual.root &&
		saved.path === actual.path &&
		saved.gitDir === actual.gitDir &&
		id(saved.checkoutId, actual.checkoutId) &&
		id(saved.gitId, actual.gitId) &&
		id(saved.cwdId, actual.cwdId)
	);
}

/** Verify the checkout against the snapshot before trusting a path within it. */
async function position(trees: Tree[], root: string, path = root) {
	const tree = trees.find((tree) => tree.path === root);
	if (!tree || tree.unavailable) return;
	if (path !== root && !path.startsWith(root + sep)) return;
	const { gitDir } = tree;
	try {
		const [checkoutId, gitId] = await Promise.all([directoryId(root), directoryId(gitDir)]);
		if (!checkoutId || !gitId) return;
		if (tree.stamp && !isDeepStrictEqual(tree.stamp, [checkoutId, gitId])) return;
		const cwdId = path === root ? checkoutId : await directoryId(path);
		if (cwdId) return { root, path, gitDir, checkoutId, gitId, cwdId };
	} catch {
		// A missing or inaccessible location must remain on the stack until skipped.
		return undefined;
	}
}

/** Require every path and identity field before comparing a stored position. */
function validPosition(value: Record<string, unknown>) {
	return ["root", "path", "gitDir", "checkoutId", "gitId", "cwdId"].every(
		(field) => typeof value?.[field] === "string" && value[field],
	);
}

/** Reject malformed history and intents inconsistent with the recorded revision or stack. */
function validRecord(state: any) {
	if (!Number.isSafeInteger(state?.revision) || state.revision < 0 || !validPosition(state.current))
		return false;
	if (!Array.isArray(state.stack) || !state.stack.every(validPosition)) return false;
	if (state.pending === undefined) return true;
	const pending = state.pending;
	if (pending?.revision !== state.revision + 1 || !isDeepStrictEqual(pending.from, state.current))
		return false;
	if (!validPosition(pending.to) || pending.to.path === state.current.path) return false;
	if (pending.action === "enter") return pending.to.path === pending.to.root;
	return pending.action === "back" && isDeepStrictEqual(pending.to, state.stack.at(-1));
}

/** Apply the recorded stack change after the host reaches the intended destination. */
function commit({ pending, stack }: { pending: Pending; stack: Position[] }) {
	const { from, to, action, revision } = pending;
	return {
		current: to,
		revision,
		stack: action === "enter" ? [...stack, from] : stack.slice(0, -1),
	};
}

/** Recover an interrupted move only when the host still identifies one of its endpoints. */
function recover(state: RecordState, actual: Position): RecordState {
	if (!validRecord(state)) throw new Error("Invalid navigation history. No changes were made.");
	if (state.pending && matches(state.pending.to, actual))
		return commit({ pending: state.pending, stack: state.stack });
	if (!matches(state.current, actual))
		throw new Error(
			`Working directory changed outside navigation. Return to ${state.current.path} to resume.`,
		);
	if (!state.pending) return state;
	return { ...state, pending: undefined, revision: state.pending.revision };
}

/** Open a revision-bound view. Read-only listings can project recovery without writing it. */
export async function navigation({
	readOnly = false,
	table,
	sessionId,
	cwd,
	trees,
	root,
	commonDir,
	setCwd,
	ownsDirectory,
}: Options) {
	const key = JSON.stringify([sessionId, commonDir]);
	let snapshot = table.get(key)?.json;
	/** Refuse to overwrite another move, including one made after our intent was written. */
	async function save(value: RecordState, expected = snapshot) {
		if (table.get(key)?.json !== expected) throw new Error("Navigation changed. Refresh and try again.");
		const json = JSON.stringify(value);
		await table.put(key, { json });
		return json;
	}
	const actual = await position(trees, root, cwd);
	if (!actual) throw new Error("Current worktree is unavailable.");
	const stored: RecordState =
		snapshot === undefined ? { current: actual, stack: [], revision: 0 } : JSON.parse(snapshot);
	const state = recover(stored, actual);
	if (stored.pending && !readOnly) snapshot = await save(state);
	const top = state.stack.at(-1);
	const available = async (target: Position) =>
		matches(target, await position(trees, target.root, target.path)) &&
		(target.path === target.root || !ownsDirectory || (await ownsDirectory(target.path, target.root)));
	const valid = !!top && (await available(top));
	return {
		revision: String(state.revision),
		back: top && { path: top.path, valid },
		warning:
			top && !valid ? "The previous directory is unavailable. Restore it or skip this entry." : undefined,
		async checkWritable() {
			snapshot = await save(state);
		},
		async move(action: "enter" | "back" | "skip", path?: string) {
			if (action === "enter" && path === root) return cwd;
			if (action === "skip" && (!top || valid)) throw new Error("Only invalid entries can be skipped.");
			// Skipping a missing middle entry can expose the exact current directory again.
			if (action === "skip" || (action === "back" && valid && matches(top, actual))) {
				await save({ current: actual, stack: state.stack.slice(0, -1), revision: state.revision + 1 });
				return cwd;
			}
			const to = action === "enter" && path ? await position(trees, path) : action === "back" && valid && top;
			if (!to) throw new Error("Target worktree is unavailable.");
			const pending: Pending = { from: state.current, to, action, revision: state.revision + 1 };
			const intent = { ...state, pending };
			const written = await save(intent);
			if (!(await available(to))) throw new Error("Target worktree became unavailable.");
			const result = await setCwd(to.path, to.root);
			if (result !== to.path) throw new Error("Working directory did not match the requested location.");
			await save(commit(intent), written);
			return result;
		},
	};
}
