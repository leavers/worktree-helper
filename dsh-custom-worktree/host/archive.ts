import { realpathSync, statSync } from "node:fs";
import { sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { inspectProject } from "../git.ts";
import type { Agent, Host, Policy, Provider, Snapshot, Table, Tree } from "../types.ts";
import { park } from "./first.ts";
import type { removals } from "./removal.ts";
import { directory } from "./sessions.ts";

/** Creation-time identity that an owned checkout must still match before archive cleanup. */
interface Owned {
	source: string;
	commonDir: string;
	path: string;
	branch: string;
	gitDir: string;
	stamp: string[];
}

/** The selected directory can belong to a checkout that this session never created. */
interface State {
	owned?: Owned[];
	selection?: { cwd: string; source: string; gitDir: string; stamp?: string[] };
	archiveNotes?: string[];
}

/** Check canonical directory identity synchronously before permitting a restored session to run. */
function directoryId(path: string) {
	const info = statSync(path, { bigint: true });
	if (!info.isDirectory() || realpathSync.native(path) !== path) return undefined;
	return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

/** Persist ownership and restore information independently under the same session key. */
function archiveHistory(ctx: Host, table: Table) {
	const key = (id: string) => `archive:${id}`;
	const read = (id: string): State => JSON.parse(table.get(key(id))?.json ?? "{}");
	const save = async (id: string, state: State) => {
		await table.put(key(id), { json: JSON.stringify(state) });
	};

	/** Replace ownership at a reused path only after verifying the new linked checkout. */
	async function record(id: string, snapshot: Snapshot, tree: Tree) {
		const main = snapshot.trees.find((t) => t.main);
		if (!main || tree.main || !tree.branch || tree.stamp.length !== 2 || !tree.gitDir)
			throw new Error("Cannot record an unverified checkout.");
		const state = read(id);
		const owned = state.owned?.filter((t) => t.path !== tree.path) ?? [];
		owned.push({
			source: main.path,
			commonDir: snapshot.commonDir,
			path: tree.path,
			branch: tree.branch,
			gitDir: tree.gitDir,
			stamp: tree.stamp,
		});
		await save(id, { ...state, owned });
	}

	/** Drop ownership after removal while retaining the selection needed on restore. */
	async function forget(id: string, path: string) {
		const state = read(id);
		await save(id, { ...state, owned: state.owned?.filter((t) => t.path !== path) });
	}

	/** Request explicit selection if the saved cwd or Git directory disappeared or changed. */
	function status(id: string) {
		const { selection, archiveNotes } = read(id);
		if (!selection) return { archiveNotes, source: undefined };
		const live = ctx.sessions.get?.(id);
		if (live && ctx.workingDirectory.get(live) !== selection.cwd) return { archiveNotes };
		try {
			if (
				selection.stamp &&
				directoryId(selection.cwd) === selection.stamp[0] &&
				directoryId(selection.gitDir) === selection.stamp[1]
			)
				return { archiveNotes, source: undefined };
		} catch {
			// An inaccessible selection also needs explicit recovery.
		}
		return { archiveNotes, source: selection.source };
	}

	/** Stamp the exact session subdirectory or clear recovery when returning to main. */
	async function selected(id: string, snapshot: Snapshot, tree: Tree, cwd: string) {
		const main = snapshot.trees.find((t) => t.main);
		const cwdId = directoryId(cwd);
		if (!main || !cwdId) throw new Error("Cannot verify the selected directory.");
		const selection = tree.main
			? undefined
			: { cwd, source: main.path, gitDir: tree.gitDir, stamp: [cwdId, tree.stamp[1]] };
		await save(id, { ...read(id), selection });
	}
	return { read, save, record, forget, status, selected };
}

/** Durable host data needed for cold-session policy and Forge-managed restoration. */
interface Projections {
	sandboxMode?: string | null;
	workingDirectory?: string | null;
	worktree?: { worktree: { path: string } }[];
}

/** Release the session observation before starting any Git or storage work. */
async function observe(ctx: Host, id: string, signal: AbortSignal): Promise<Projections> {
	if (!ctx.sessionQuery?.observeSession) return {};
	const observation = await ctx.sessionQuery.observeSession(id, { signal });
	try {
		return observation.projections.values;
	} finally {
		observation[Symbol.dispose]();
	}
}

/** Storage, providers, and removal service bound to one plugin lifetime. */
interface ArchiveOptions {
	table: Table;
	providers: Provider[];
	removal: ReturnType<typeof removals>;
	lifetime: AbortSignal;
}

/** Services and cancellation state shared by background archive jobs. */
interface Cleanup extends Omit<ArchiveOptions, "table"> {
	ctx: Host;
	history: ReturnType<typeof archiveHistory>;
	cancelling: Set<string>;
}

/** Capture a linked selection unless Forge supplies its own restore UI for this checkout. */
async function capture({ ctx, history, providers }: Cleanup, id: string, signal: AbortSignal, cwd: string) {
	const values = await observe(ctx, id, signal);
	if (history.status(id).source) return values;
	const snapshot = await inspectProject(providers, cwd, signal);
	const main = snapshot.trees.find((tree) => tree.main);
	if (
		!main ||
		snapshot.root === main.path ||
		values.worktree?.some((entry) => entry.worktree.path === snapshot.root)
	)
		return values;
	const tree = snapshot.trees.find((tree) => tree.path === snapshot.root);
	if (!tree || tree.unavailable) throw new Error("Cannot verify the current checkout.");
	await history.selected(id, snapshot, tree, cwd);
	return values;
}

/** Preserve prior stamps on observation errors or require recovery from the nearest known owner. */
async function noteFailure({ history, lifetime }: Cleanup, id: string, cwd: string | null, error: unknown) {
	lifetime.throwIfAborted();
	const state = history.read(id);
	if (!state.owned?.length && state.selection?.cwd !== cwd) return;
	const previous = (state.owned ?? [])
		.filter((tree) => cwd === tree.path || cwd?.startsWith(tree.path + sep))
		.sort((a, b) => b.path.length - a.path.length)[0];
	if (cwd && previous && state.selection?.cwd !== cwd)
		state.selection = { cwd, source: previous.source, gitDir: previous.gitDir };
	state.archiveNotes = [
		`Archive cleanup skipped. Cannot verify ${cwd ?? "session directory"}. ${String(error)}`,
	];
	await history.save(id, state);
}

/** Resolve a cold session's durable override against deployment defaults and its own cwd. */
function archivePolicy(ctx: Host, session: Host, values: Projections, cwd: string): Policy {
	if (session) return ctx.sandboxPolicy.resolve({ session });
	if (values.sandboxMode === undefined || values.workingDirectory !== cwd)
		throw new Error("Session file policy is unavailable.");
	const defaults = ctx.sandboxPolicy.resolve();
	return { ...defaults, mode: values.sandboxMode ?? defaults.mode, workspaceRoot: cwd };
}

/** Refuse cleanup if restoration has started or the observed session has changed. */
function recheckSession({ ctx, cancelling }: Cleanup, id: string, session: Host, cwd: string) {
	if (cancelling.has(id)) throw new Error("Session is being restored.");
	const agent = ctx.agents.get(id);
	if (
		!ctx.workspaceRegistry.archivedSessionIds.includes(id) ||
		(agent && agent.status !== "idle") ||
		ctx.sessions.get(id) !== session ||
		(session && ctx.workingDirectory.get(session) !== cwd)
	)
		throw new Error("Session state or access could not be verified.");
}

/** Require the original checkout and branch and rule out ignored files, even if HEAD advanced. */
function verifiedTree(snapshot: Snapshot, owned: Owned) {
	const tree = snapshot.trees.find((tree) => tree.path === owned.path);
	if (
		snapshot.commonDir !== owned.commonDir ||
		!tree ||
		tree.branch !== owned.branch ||
		tree.gitDir !== owned.gitDir ||
		!isDeepStrictEqual(tree.stamp, owned.stamp)
	)
		throw new Error("Checkout identity or branch changed.");
	if (tree.ignored !== false) throw new Error("Ignored files may be present.");
	return tree;
}

/** Capture restore information first, then report each owned checkout's outcome independently. */
async function processArchive(cleanup: Cleanup, id: string) {
	const { ctx, providers, history, removal, lifetime, cancelling } = cleanup;
	const signal = AbortSignal.any([lifetime, AbortSignal.timeout(60000)]);
	const session = ctx.sessions.get(id);
	let cwd: string | null = null;
	let values: Projections;
	try {
		cwd = await directory(ctx, id, signal);
		if (!cwd) throw new Error("Session directory is unavailable.");
		values = await capture(cleanup, id, signal, cwd);
	} catch (error) {
		await noteFailure(cleanup, id, cwd, error);
		return;
	}
	const policy = () => archivePolicy(ctx, session, values, cwd);
	const recheck = () => recheckSession(cleanup, id, session, cwd);
	const notes: string[] = [];
	for (const owned of history.read(id).owned ?? []) {
		if (cancelling.has(id) || lifetime.aborted) break;
		try {
			const snapshot = await inspectProject(providers, owned.source, signal);
			const tree = verifiedTree(snapshot, owned);
			const outcome = await removal.reclaim({ sessionId: id, snapshot, signal, policy, recheck }, tree);
			if (outcome.result === "removed") await history.forget(id, owned.path);
			notes.push(`${owned.path} — ${outcome.message}`);
		} catch (error) {
			notes.push(`${owned.path} — retained. ${(error as Error).message}`);
		}
	}
	if (notes.length) await history.save(id, { ...history.read(id), archiveNotes: notes });
}

/** Register background cleanup and block restored sessions until their checkout is usable. */
export function archive(ctx: Host, { providers, table, removal, lifetime }: ArchiveOptions) {
	const pending = new Map<string, Promise<void>>();
	const cancelling = new Set<string>();
	const history = archiveHistory(ctx, table);
	const { record, forget, status, selected } = history;
	const cleanup = { ctx, providers, history, removal, lifetime, cancelling };
	// A different session may have requested deletion. Key delegation by checkout,
	// independent of the session, branch name, or current provider configuration.
	const delegated = (tree: Tree) => JSON.stringify(["delegated", tree.gitDir, tree.stamp]);
	removal.bindArchive({
		delegated: (tree) => !!table.get(delegated(tree)),
		async delegate(tree) {
			await table.put(delegated(tree), { json: "true" });
		},
		needsSelection(id) {
			return Boolean(status(id).source);
		},
	});
	// The registry dispatches this event under its write lock. Admit work here,
	// then do Git and storage I/O in the background and drain before unarchiving.
	ctx.on("workspace/session-archived", ({ sessionId: id }: { sessionId: string }) => {
		if (pending.has(id) || lifetime.aborted) return;
		removal.take(id);
		const job = Promise.resolve()
			.then(() => processArchive(cleanup, id))
			.catch((error: unknown) => {
				ctx.logger?.warn("Could not inspect archived checkout", error);
			})
			.finally(() => {
				pending.delete(id);
				cancelling.delete(id);
			});
		pending.set(id, job);
	});
	ctx.on("workspace/session-unarchiving", async ({ sessionId: id }: { sessionId: string }) => {
		const job = pending.get(id);
		if (!job) return;
		// Do not abort an already dispatched Git command. Wait for its actual result.
		cancelling.add(id);
		await job;
	});
	ctx.on(
		"agent/pre-step",
		async (
			{ agent, messages = [] }: { agent: Agent; messages?: Parameters<typeof park>[1] },
			next: () => Promise<unknown>,
		) => {
			if (status(agent.id).source) {
				const prompt = messages.findLast((m) => m.source.kind === "user");
				if (prompt && agent.inbox.nextTurn.some((queued: { id: string }) => queued.id === prompt.id))
					return { kind: "reject" };
				return park(agent, messages, prompt);
			}
			return next();
		},
	);
	return {
		record,
		forget,
		status,
		selected,
		async drain() {
			await Promise.allSettled(pending.values());
		},
	};
}
