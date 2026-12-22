import { lstat, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { command, git } from "./git-command.ts";
import { identity, localProvider, NotStarted, request, requireActions, wireStamp } from "./provider.ts";
import type { Provider, Snapshot, Tree } from "./types.ts";

/** Resolve Git's absolute path through symlinks before comparing checkout identities. */
async function gitPath(cwd: string, signal: AbortSignal, flag: string) {
	return realpath(await git(cwd, signal, "rev-parse", "--path-format=absolute", flag));
}

/** Find the enclosing checkout even when the session starts in a nested directory. */
export function gitRoot(cwd: string, signal: AbortSignal) {
	return gitPath(cwd, signal, "--show-toplevel");
}

/** Return the direct local branch name, or an empty string for a detached HEAD. */
export async function readBranch(cwd: string, signal: AbortSignal) {
	const { code, text } = await command(cwd, signal, "symbolic-ref", "--no-recurse", "-q", "HEAD");
	if (code === 1) return "";
	if (code !== 0 || !text.startsWith("refs/heads/")) throw new Error("Cannot read Git branch");
	return text.slice("refs/heads/".length).replace(/\n$/, "");
}

/** Record enough filesystem identity to detect a directory replaced at the same path. */
async function stamp(path: string) {
	if ((await realpath(path)) !== path) throw new Error(`Unexpected path ${path}`);
	const info = await stat(path, { bigint: true });
	if (!info.isDirectory()) throw new Error(`Expected directory ${path}`);
	return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

/** Parse Git's NUL-delimited records without losing newlines in paths or the main checkout's position. */
async function registry(root: string, signal: AbortSignal) {
	const records = await git(root, signal, "worktree", "list", "--porcelain", "-z");
	const trees: Tree[] = [];
	for (const record of records.split("\0\0")) {
		if (!record) continue;
		const fields = new Map<string, string>();
		for (const field of record.split("\0")) {
			const key = field.split(" ", 1)[0];
			fields.set(key, field.slice(key.length + 1));
		}
		const path = fields.get("worktree");
		if (!path || trees.some((t) => t.path === path)) throw new Error("Invalid Git worktree registry");
		const branch = fields.get("branch");
		trees.push({
			path,
			branch: branch?.startsWith("refs/heads/") ? branch.slice("refs/heads/".length) : null,
			head: fields.get("HEAD") ?? "",
			main: trees.length === 0,
			locked: fields.has("locked"),
			lockReason: fields.get("locked") || undefined,
			unavailable: fields.has("prunable") || fields.has("bare"),
			gitDir: "",
			stamp: [],
			dirty: null,
			ignored: null,
			modifiedCount: null,
		});
	}
	if (!trees.some((t) => t.path === root)) throw new Error("Current checkout is not registered with Git");
	return trees;
}

/** Attach filesystem identity only if the checkout and Git metadata agree with the registry. */
async function inspectTree(tree: Tree, common: string, signal: AbortSignal, withStatus = true) {
	if (tree.unavailable) return;
	const { path } = tree;
	try {
		const gitDir = await gitPath(path, signal, "--absolute-git-dir");
		const actual = await git(
			path,
			signal,
			"rev-parse",
			"--path-format=absolute",
			"--show-toplevel",
			"--absolute-git-dir",
			"--git-common-dir",
		);
		if (
			(tree.main ? gitDir !== common : dirname(gitDir) !== join(common, "worktrees")) ||
			actual !== `${path}\n${gitDir}\n${common}`
		)
			throw new Error("Checkout identity changed");
		tree.stamp = await Promise.all([stamp(path), stamp(gitDir)]);
		tree.gitDir = gitDir;
	} catch {
		signal.throwIfAborted();
		tree.unavailable = true;
		return;
	}
	if (withStatus) await inspectStatus(tree, signal);
}

/** Keep ignored files separate from edits and leave cleanliness unknown on inconclusive reads. */
async function inspectStatus(tree: Tree, signal: AbortSignal) {
	try {
		const status = await command(
			tree.path,
			signal,
			"status",
			"--porcelain=v1",
			"-z",
			"--no-renames",
			"--untracked-files=all",
			"--ignored",
			"--ignore-submodules=none",
		);
		// Warnings can mean Git skipped an unreadable directory.
		if (status.code !== 0 || status.diagnostics) return;
		const items = status.text.split("\0").filter(Boolean);
		const count = items.filter((item) => !item.startsWith("!! ")).length;
		tree.ignored = count !== items.length;
		tree.modifiedCount = count;
		tree.dirty = count > 0;
		if (!tree.dirty) await inspectIndex(tree, signal);
	} catch {
		signal.throwIfAborted();
		tree.dirty = null;
	}
}

/** Treat nonstandard index flags such as assume-unchanged and skip-worktree as potentially hidden edits. */
async function inspectIndex(tree: Tree, signal: AbortSignal) {
	const index = await command(tree.path, signal, "ls-files", "-v", "-z");
	if (index.code !== 0 || index.diagnostics) tree.dirty = null;
	else if (index.text.split("\0").some((entry) => entry && !entry.startsWith("H "))) {
		tree.dirty = true;
		tree.modifiedCount = null;
	}
}

/** Capture local branch tips as full object IDs so later creation can pin the selected commit. */
async function branchesAt(root: string, signal: AbortSignal): Promise<Record<string, string>> {
	const lines = await git(
		root,
		signal,
		"for-each-ref",
		"--format=%(refname:strip=2) %(objectname)",
		"refs/heads/",
	);
	return Object.fromEntries(
		lines
			.split("\n")
			.filter(Boolean)
			.map((line) => line.split(" ")),
	);
}

/** Allow fallback only for a missing setting. An invalid configured path must block creation. */
async function configDir(root: string, key: string, signal: AbortSignal) {
	const { code, text, diagnostics } = await command(root, signal, "config", "--path", "-z", "--get", key);
	if (code === 1 && !diagnostics) return undefined;
	if (code !== 0 || !text.endsWith("\0") || !text.slice(0, -1).trim())
		throw new Error(`Invalid Git setting ${key}`);
	return text.slice(0, -1);
}

/** Detect dangling symlinks as existing entries and propagate access failures. */
async function entryAt(path: string) {
	try {
		return await lstat(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return undefined;
	}
}

/** Resolve the worktree pool relative to the main checkout and keep it outside Git metadata. */
async function pool(root: string, main: string, common: string, signal: AbortSignal) {
	const configured =
		(await configDir(root, "worktrees.dir", signal)) ?? (await configDir(root, "gtr.worktrees.dir", signal));
	const name = configured ?? ".agents/worktrees";
	let path = isAbsolute(name) ? sep : main;
	// Resolve existing components before '..'. Missing suffixes are created by Git,
	// but dangling symlinks and non-directories must fail here.
	for (const component of name.split(sep)) {
		path = join(path, component);
		const info = await entryAt(path);
		if (!info) continue;
		if (info.isSymbolicLink()) {
			if (!configured) throw new Error(`Default worktree directory redirected at ${path}`);
			path = await realpath(path);
		}
		if (!(await stat(path)).isDirectory()) throw new Error(`Invalid worktree directory ${path}`);
	}
	if (path === common || path.startsWith(common + sep))
		throw new Error(`Worktree directory inside Git metadata ${path}`);
	return path;
}

/** Collect a bounded batch of checkout inspections at a time, isolating configuration errors by action. */
export async function inspectProject(
	providers: Provider[],
	cwd: string,
	signal: AbortSignal,
): Promise<Snapshot> {
	const root = await gitRoot(cwd, signal);
	const [commonDir, trees, branches] = await Promise.all([
		gitPath(root, signal, "--git-common-dir"),
		registry(root, signal),
		branchesAt(root, signal),
	]);
	for (let i = 0; i < trees.length; i += 4)
		await Promise.all(trees.slice(i, i + 4).map((tree) => inspectTree(tree, commonDir, signal)));
	const snapshot: Snapshot = { root, commonDir, trees, branches, createRoot: "" };
	try {
		snapshot.createRoot = await pool(root, trees[0].path, commonDir, signal);
	} catch (error) {
		signal.throwIfAborted();
		snapshot.createError = String(error);
	}
	for (const action of ["create", "delete"] as const) {
		try {
			snapshot[`${action}Provider`] = await localProvider(providers, root, action, signal);
		} catch (error) {
			signal.throwIfAborted();
			snapshot[`${action}Error`] = String(error);
		}
	}
	return snapshot;
}

/** Map branch names to direct children of the pool. Creation checks for collisions after flattening. */
export function treePath(snapshot: Snapshot, branch: string) {
	if (
		!snapshot.createRoot ||
		!branch ||
		branch.startsWith("-") ||
		branch.startsWith(".") ||
		branch.includes("\0")
	)
		throw new Error("Invalid worktree name or root");
	return join(snapshot.createRoot, branch.replaceAll("/", "-"));
}

/** Compare checkout identity and revision independently of any working directory changes. */
function sameTree(actual: Tree | undefined, expected: Tree) {
	return (
		actual &&
		!actual.unavailable &&
		!expected.unavailable &&
		actual.gitDir === expected.gitDir &&
		actual.path === expected.path &&
		actual.main === expected.main &&
		actual.branch === expected.branch &&
		actual.head === expected.head &&
		isDeepStrictEqual(actual.stamp, expected.stamp)
	);
}

/** Require the session's own checkout to have a verified identity before using it as a source. */
function sourceTree(snapshot: Snapshot) {
	const source = snapshot.trees.find((t) => t.path === snapshot.root);
	if (!source || source.unavailable) throw new Error("Source worktree unavailable");
	return source;
}

/** Refresh the registry and reject a changed source or provider before acting on a snapshot. */
async function revalidate(snapshot: Snapshot, action: "create" | "delete", signal: AbortSignal) {
	const { root, commonDir } = snapshot;
	const provider = snapshot[`${action}Provider`];
	const current = await localProvider(provider ? [provider] : [], root, action, signal);
	if (current !== provider) throw new Error(`The ${action} provider changed`);
	const trees = await registry(root, signal);
	const source = trees.find((t) => t.path === root);
	if (source) await inspectTree(source, commonDir, signal, false);
	if (!sameTree(source, sourceTree(snapshot))) throw new Error("Source worktree changed");
	return trees;
}

const fullOid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

/** A verified checkout survived provider initialization failure and may be selected on retry. */
export class PartialCheckout extends Error {
	readonly path: string;
	readonly tree: Tree;
	constructor(tree: Tree, message: string) {
		super(`已创建 ${tree.path}，初始化失败。请先检查目录，重试只会选择该工作树。${message}`);
		this.path = tree.path;
		this.tree = tree;
	}
}

/** Keep the same branch and pinned commit throughout validation, creation and recovery. */
interface CreationTarget {
	branch: string;
	commit: string;
	signal: AbortSignal;
}

/** The caller must recheck session permissions synchronously just before the write. */
interface CreateOptions extends CreationTarget {
	recheck: () => void;
}

/** Check the pinned revision and rule out branch, symbolic ref, registry and filesystem conflicts. */
async function creationPath(snapshot: Snapshot, { branch, commit, signal }: CreationTarget) {
	const { root, commonDir, createRoot, createError, createProvider } = snapshot;
	if (createError) throw new Error(createError);
	if (createProvider) await requireActions(createProvider, snapshot, ["create"], signal);
	const path = treePath(snapshot, branch);
	if ((await git(root, signal, "check-ref-format", "--branch", branch)) !== branch)
		throw new Error("Invalid branch name");
	if (
		!fullOid.test(commit) ||
		(await git(root, signal, "rev-parse", "--verify", `${commit}^{commit}`)) !== commit
	)
		throw new Error("Expected a pinned commit");
	const before = await revalidate(snapshot, "create", signal);
	if ((await pool(root, before[0].path, commonDir, signal)) !== createRoot)
		throw new Error("Worktree directory changed");
	if (
		before.some((t) => t.path === path || t.branch === branch) ||
		(await command(root, signal, "symbolic-ref", "--no-recurse", "-q", `refs/heads/${branch}`)).code !== 1 ||
		Object.hasOwn(await branchesAt(root, signal), branch) ||
		(await entryAt(path))
	)
		throw Object.assign(new Error(`Branch or worktree already exists for ${branch}`), { conflict: true });
	return path;
}

/** Dispatch one create request and retain any initialization error until Git verifies the result. */
async function addCheckout(snapshot: Snapshot, path: string, { branch, commit, signal }: CreationTarget) {
	const { root, createProvider } = snapshot;
	if (!createProvider) {
		await git(root, signal, "worktree", "add", "-b", branch, "--", path, commit);
		return;
	}
	const response = await request(createProvider, snapshot, {
		action: "create",
		fields: { sourceIdentity: identity(sourceTree(snapshot)), path, branch, base: commit },
		signal,
	});
	if (response.path !== path || response.branch !== branch)
		throw new Error("Provider reported a different checkout");
	return response.partial;
}

/** A provider refusal permits retry only when fresh checks show no trace of the requested checkout. */
async function creationAbsent(snapshot: Snapshot, path: string, { branch, signal }: CreationTarget) {
	const { root } = snapshot;
	const trees = await revalidate(snapshot, "create", signal);
	return (
		!trees.some((t) => t.path === path || t.branch === branch) &&
		!(await entryAt(path)) &&
		!Object.hasOwn(await branchesAt(root, signal), branch) &&
		(await command(root, signal, "symbolic-ref", "--no-recurse", "-q", `refs/heads/${branch}`)).code === 1
	);
}

/** Create and verify a linked checkout. Mark ambiguous failures so callers cannot blindly retry. */
export async function createTree(snapshot: Snapshot, { recheck, ...target }: CreateOptions): Promise<Tree> {
	const { root, commonDir } = snapshot;
	const { branch, commit, signal } = target;
	const path = await creationPath(snapshot, target);
	signal.throwIfAborted();
	recheck();
	try {
		const partial = await addCheckout(snapshot, path, target);
		const created = (await registry(root, signal)).find((t) => t.path === path);
		if (!created || created.main || created.branch !== branch || created.head !== commit)
			throw new Error("Created checkout does not match the requested branch and commit");
		await inspectTree(created, commonDir, signal);
		if (created.unavailable) throw new Error("Cannot verify created checkout");
		if (typeof partial === "string") throw new PartialCheckout(created, partial);
		return created;
	} catch (cause) {
		if (cause instanceof PartialCheckout) throw cause;
		if (cause instanceof NotStarted && (await creationAbsent(snapshot, path, target).catch(() => false)))
			throw cause;
		throw Object.assign(
			new Error(`${String(cause)}. Check ${path} and ${branch} before retrying.`, { cause }),
			{ indeterminate: true },
		);
	}
}

/** Send matching source and target identities for both preview and removal. */
function removalFields(snapshot: Snapshot, tree: Tree) {
	const { path, branch, head, gitDir } = tree;
	return {
		path,
		branch,
		head,
		gitDir,
		stamp: wireStamp(tree),
		sourceIdentity: identity(sourceTree(snapshot)),
	};
}

/** Require a clean, stable linked checkout. Automatic archival must also preserve ignored files. */
async function removable(snapshot: Snapshot, target: Tree, signal: AbortSignal, archive: boolean) {
	if (snapshot.deleteError) throw new Error(snapshot.deleteError);
	const registry = await revalidate(snapshot, "delete", signal);
	const current = registry.find((item) => item.path === target.path);
	if (
		!current ||
		current.main ||
		current.locked ||
		!current.branch ||
		registry.some((other) => other !== current && other.branch === current.branch) ||
		current.path === snapshot.root ||
		registry.some((tree) => tree.path.startsWith(current.path + sep))
	)
		throw new Error("Removal not permitted");
	await inspectTree(current, snapshot.commonDir, signal);
	if (
		!current.gitDir ||
		(await entryAt(join(current.gitDir, "index.lock"))) ||
		(await git(current.path, signal, "symbolic-ref", "--no-recurse", "HEAD")) !==
			`refs/heads/${current.branch}` ||
		(await git(snapshot.root, signal, "rev-parse", "--verify", `refs/heads/${current.branch}`)) !==
			current.head
	)
		throw new Error("Worktree index or branch is not stable");
	if (
		!sameTree(current, target) ||
		current.dirty !== false ||
		current.ignored == null ||
		current.ignored !== target.ignored ||
		(archive && current.ignored)
	)
		throw new Error("Worktree changed or cannot be safely removed");
	return current;
}

/** Capture the verified target and exact removal effect for comparison at confirmation time. */
export async function previewRemoval(snapshot: Snapshot, target: Tree, signal: AbortSignal, archive = false) {
	const tree = await removable(snapshot, target, signal, archive);
	const provider = snapshot.deleteProvider;
	let effect = "移除工作树目录，保留本地分支。Git 忽略的文件会一同移除。";
	if (provider) {
		await requireActions(provider, snapshot, archive ? ["archive"] : ["previewDelete", "delete"], signal);
		if (!archive) {
			const reply = await request(provider, snapshot, {
				action: "previewDelete",
				fields: removalFields(snapshot, tree),
				signal,
			});
			if (typeof reply.effect !== "string" || !reply.effect.trim() || reply.effect.length > 4096)
				throw new Error("Missing removal preview");
			effect = reply.effect;
		}
	}
	return { tree, effect, archive };
}

/** Pair a confirmed preview with current session protections and the intended removal mode. */
interface RemovalOptions {
	tree: Tree;
	preview: Awaited<ReturnType<typeof previewRemoval>>;
	protectedRoots: string[];
	signal: AbortSignal;
	recheck: () => void;
	archive?: boolean;
}

/** Confirm a provider's deferred removal or verify both directories vanished and the branch tip survived. */
async function verifyRemoval(
	snapshot: Snapshot,
	{ tree, signal, archive }: Pick<RemovalOptions, "tree" | "signal" | "archive">,
	reply: Record<string, unknown> | undefined,
) {
	const { path, branch, head } = tree;
	const all = await registry(snapshot.root, signal);
	const after = all.find((t) => t.path === path);
	if (after) {
		await inspectTree(after, snapshot.commonDir, signal, false);
		if (
			!archive &&
			reply?.status === "accepted" &&
			reply.path === path &&
			after.branch &&
			reply.branch === after.branch &&
			sameTree(after, { ...tree, branch: after.branch })
		)
			return { result: "accepted" as const, message: `项目已受理，目录仍在。当前分支为 ${after.branch}` };
	} else if (
		!(await entryAt(path)) &&
		!(await entryAt(tree.gitDir)) &&
		branch &&
		(!reply || (reply.status === "removed" && reply.path === path && reply.branch === branch)) &&
		(await branchesAt(snapshot.root, signal))[branch] === head
	)
		return { result: "removed" as const, message: "已移除工作树目录。" };
	throw new Error("Git state differs from the expected result");
}

/** Recheck the preview before writing and report unknown outcomes once removal may have started. */
export async function commitRemoval(
	snapshot: Snapshot,
	options: RemovalOptions,
): Promise<{ result: "accepted" | "removed" | "unknown"; message: string }> {
	const { root, deleteProvider: provider } = snapshot;
	const { tree, preview, protectedRoots, signal, recheck, archive = false } = options;
	const { path } = tree;
	if (protectedRoots.some((cwd) => cwd === path || cwd.startsWith(path + sep)))
		throw new Error("Another session uses this worktree");
	if (!isDeepStrictEqual(preview, await previewRemoval(snapshot, tree, signal, archive)))
		throw new Error("Removal preview changed");
	if (provider) await removable(snapshot, tree, signal, archive);
	signal.throwIfAborted();
	recheck();
	try {
		let reply: Record<string, unknown> | undefined;
		if (provider) {
			reply = await request(provider, snapshot, {
				action: archive ? "archive" : "delete",
				fields: removalFields(snapshot, tree),
				signal,
			});
		} else await git(root, signal, "worktree", "remove", "--", path);
		return await verifyRemoval(snapshot, { tree, signal, archive }, reply);
	} catch (error) {
		return {
			result: "unknown",
			message: `无法核实 ${path} 的删除结果，请先检查目录和分支。${String(error)}`,
		};
	}
}
