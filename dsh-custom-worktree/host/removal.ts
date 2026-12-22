import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import * as git from "../git.ts";
import type { Host, Occupancy, Policy, Request, Response, Snapshot, Tree } from "../types.ts";
import { writable } from "./policy.ts";

/** A single-use preview tied to the session, listing revision, and visible deletion effects. */
interface Ticket {
	id: string;
	sessionId: string;
	expires: number;
	revision: string;
	path: string;
	fingerprint: string;
}

/** Context for rechecking authority and session state immediately before removal. */
interface Operation {
	sessionId: string;
	snapshot: Snapshot;
	signal: AbortSignal;
	policy: () => Policy;
	recheck: () => void;
}

/** A user request and the preview already consumed by the dispatcher, if any. */
interface Manual extends Operation {
	input: Request;
	revision: string;
	cwd: string;
	prior?: Ticket;
}

/** Archive records prevent duplicate project deletions and implicit fallback after restore. */
interface ArchiveHooks {
	delegate: (tree: Tree) => Promise<void>;
	delegated: (tree: Tree) => boolean;
	needsSelection: (id: string) => boolean;
}

/** Test path containment at a directory boundary so sibling names cannot collide. */
function inside(root: string, path: string) {
	return path === root || path.startsWith(join(root, sep));
}

/** Share the same eligibility checks between listing, preview, and final authorization. */
function choices(
	snapshot: Snapshot,
	tree: Tree,
	count: number | undefined,
	policy: Policy,
): { canRemove: boolean; removalWarning?: string } {
	const denied = (removalWarning: string) => ({ canRemove: false, removalWarning });
	if (tree.main || tree.path === snapshot.root)
		return denied("The main and current checkouts cannot be removed.");
	if (snapshot.deleteError) return denied(snapshot.deleteError);
	if (tree.locked) return denied("This worktree is locked.");
	if (tree.unavailable || !tree.branch || !tree.head || !tree.gitDir || tree.stamp.length !== 2)
		return denied("Cannot verify the checkout identity and branch.");
	if (tree.dirty !== false || tree.ignored === null)
		return denied("Worktree has changes or Git cannot verify it is clean.");
	if (!writable(policy, [snapshot.commonDir, tree.path]))
		return denied("File policy does not allow removal.");
	if (count !== 0)
		return denied(count == null ? "Session occupancy unknown." : "Another session uses this worktree.");
	const provider = snapshot.deleteProvider;
	const needed = [
		snapshot.commonDir,
		process.cwd(),
		...(provider ? [provider.program, provider.launchDir] : []),
	];
	if (
		needed.some((path) => inside(tree.path, path)) ||
		snapshot.trees.some((other) => other.path !== tree.path && inside(tree.path, other.path))
	)
		return denied("This directory contains a required path or another checkout.");
	return { canRemove: true };
}

/**
 * Block overlapping removals and directory access while a checkout is reserved.
 * Session publication is synchronous. Directory access can also fall back to the original cwd.
 */
function guardDirectories(
	ctx: Host,
	invalidate: (id: string) => void,
	needsSelection: (id: string) => boolean,
) {
	const active = new Map<string, Promise<void>>();
	let closed = false,
		accessing = 0;
	const check = (path: string) => {
		for (const target of active.keys()) {
			if (!path || inside(target, resolve(path)) || inside(target, realpathSync.native(path)))
				throw new Error("Worktree removal in progress. Refresh and retry.");
		}
	};
	const offCreated = ctx.on("session/created", (session: Host) => {
		invalidate(session.id);
		if (active.size) check(ctx.workingDirectory.get(session));
	});
	const offAccess = ctx.on(
		"working-directory/access",
		async ({ agent, path }: { agent: Host; path: string | null }, next: () => Promise<string>) => {
			const cwd = ctx.workingDirectory.get(agent.session);
			if (path === null) {
				if (needsSelection(agent.id)) throw new Error("Select an existing worktree before continuing.");
				check(cwd);
				check(agent.session.header.cwd ?? ctx.workingDirectory.defaultDirectory);
			} else check(resolve(cwd, path));
			accessing++;
			try {
				return await next();
			} finally {
				accessing--;
				if (cwd !== ctx.workingDirectory.get(agent.session)) invalidate(agent.session.id);
			}
		},
	);
	// Cordis drains sibling effects concurrently, but disposes one array in reverse order.
	ctx.effect?.(() => [
		offCreated,
		offAccess,
		async () => {
			closed = true;
			await Promise.allSettled(active.values());
		},
	]);
	/** Hold the reservation through the last asynchronous step, including failed attempts. */
	async function exclusive<T>(path: string, fn: () => Promise<T>) {
		if (closed) throw new Error("Worktree service is shutting down.");
		if (accessing) throw new Error("Session directory access in progress. Refresh and retry.");
		for (const target of active.keys())
			if (inside(path, target) || inside(target, path)) throw new Error("Worktree removal in progress.");
		const done = Promise.withResolvers<void>();
		active.set(path, done.promise);
		try {
			return await fn();
		} finally {
			active.delete(path);
			done.resolve();
		}
	}
	return exclusive;
}

/** Re-evaluate mutable permissions and session state after every potentially stale check. */
function authorize(op: Operation, tree: Tree, count: number | undefined) {
	op.signal.throwIfAborted();
	op.recheck();
	const decision = choices(op.snapshot, tree, count, op.policy());
	if (!decision.canRemove) throw new Error(decision.removalWarning);
}

/** A confirmation can target only the path from its matching unexpired preview. */
function requestedPath({ input, prior, sessionId, revision }: Manual) {
	if (input.action === "previewRemove") return input.path;
	if (input.action !== "confirmRemove") throw new Error("Invalid removal request.");
	if (
		!prior ||
		prior.id !== input.previewId ||
		prior.sessionId !== sessionId ||
		prior.expires <= Date.now() ||
		prior.revision !== revision
	)
		throw new Error("Removal preview expired. Preview again.");
	return prior.path;
}

/** A confirmed request has the same commit path as archive cleanup, with an expiry deadline. */
type Confirm = (
	op: Manual,
	tree: Tree,
	preview: Awaited<ReturnType<typeof git.previewRemoval>>,
	expires: number,
) => Promise<Response>;

/** Keep at most one outstanding removal preview per session. */
function manualRequests(ctx: Host, occupancy: Occupancy, commit: Confirm) {
	const tickets = new Map<string, Ticket>();
	/** Consume a matching preview or invalidate any preview when the session changes. */
	function take(sessionId: string, id?: string) {
		const ticket = tickets.get(sessionId);
		if (id !== undefined && ticket?.id !== id) return;
		tickets.delete(sessionId);
		return ticket;
	}
	/** Recompute the preview on confirmation and reject changes to the checkout or provider. */
	async function handle(op: Manual): Promise<Response> {
		const { input, sessionId, snapshot, signal, revision, prior } = op;
		const path = requestedPath(op);
		const tree = snapshot.trees.find((tree) => tree.path === path);
		if (!tree?.branch || inside(path, op.cwd)) throw new Error("Removal is unavailable.");
		authorize(op, tree, 0);
		const preview = await git.previewRemoval(snapshot, tree, signal, false);
		const fingerprint = JSON.stringify([op.cwd, snapshot.commonDir, snapshot.deleteProvider, tree, preview]);
		if (input.action === "previewRemove") {
			const counts = await occupancy(ctx, { sessionId, trees: snapshot.trees, signal });
			authorize(op, tree, counts.get(path));
			const id = randomUUID();
			for (const [key, ticket] of tickets) if (ticket.expires <= Date.now()) tickets.delete(key);
			tickets.set(sessionId, { id, sessionId, revision, path, fingerprint, expires: Date.now() + 120000 });
			return {
				previewId: id,
				path,
				branch: tree.branch,
				head: tree.head,
				effect: preview.effect,
				ignored: tree.ignored === true,
			};
		}
		if (!prior || fingerprint !== prior.fingerprint)
			throw new Error("Removal preview changed. Preview again.");
		return commit(op, tree, preview, prior.expires);
	}
	return { handle, take };
}

/** Coordinate manual previews and archive cleanup under one set of checkout reservations. */
export function removals(ctx: Host, occupancy: Occupancy) {
	let archive: ArchiveHooks | undefined;
	const { handle, take } = manualRequests(ctx, occupancy, commit);
	const exclusive = guardDirectories(ctx, take, (id) => archive?.needsSelection(id) ?? false);
	/** Require the archive-specific provider action for unattended cleanup. */
	async function reclaim(op: Operation, tree: Tree) {
		authorize(op, tree, 0);
		const preview = await git.previewRemoval(op.snapshot, tree, op.signal, true);
		return commit(op, tree, preview);
	}
	/** Refresh occupancy under the reservation and persist any delegation before dispatch. */
	async function commit(
		op: Operation,
		tree: Tree,
		preview: Awaited<ReturnType<typeof git.previewRemoval>>,
		expires?: number,
	) {
		const { sessionId, snapshot, signal } = op;
		return exclusive(tree.path, async () => {
			// A prior request may have reached its provider even if the result was lost.
			if (preview.archive && archive?.delegated(tree))
				throw new Error("Deletion was delegated to the project.");
			const counts = await occupancy(ctx, { sessionId, trees: snapshot.trees, signal, fresh: true });
			const recheck = () => {
				if (expires !== undefined && expires <= Date.now())
					throw new Error("Removal preview expired. Preview again.");
				authorize(op, tree, counts.get(tree.path));
			};
			recheck();
			// Persist intent before calling a project. A timeout or restart cannot tell
			// whether the project accepted the request, even if the branch did not move.
			if (snapshot.deleteProvider) {
				if (!archive) throw new Error("Cannot record delegated deletion.");
				await archive.delegate(tree);
			}
			const protectedRoots = snapshot.trees.filter((t) => counts.get(t.path) !== 0).map((t) => t.path);
			return git.commitRemoval(snapshot, {
				tree,
				preview,
				protectedRoots,
				signal,
				recheck,
				archive: preview.archive,
			});
		});
	}
	return {
		exclusive,
		choices,
		handle,
		take,
		reclaim,
		bindArchive(callbacks: ArchiveHooks) {
			archive = callbacks;
		},
	};
}
