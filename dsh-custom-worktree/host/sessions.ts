import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, sep } from "node:path";
import type { Host, OccupancyQuery, Tree } from "../types.ts";

/** Prefer the live cwd. Passing a header permits a cached projection for cold sessions. */
export async function directory(
	ctx: Host,
	sessionId: string,
	signal: AbortSignal,
	header?: unknown,
): Promise<string | null> {
	const live = ctx.sessions.get(sessionId);
	if (live) return ctx.workingDirectory.get(live);
	const cached = header && ctx.sessionProjections.getProjectionsFromCache(header, ["workingDirectory"]);
	if (cached?.values?.workingDirectory !== undefined) return cached.values.workingDirectory;
	const observation = await ctx.sessionQuery.observeSession(sessionId, { signal });
	try {
		return observation.projections.values.workingDirectory;
	} finally {
		observation[Symbol.dispose]();
	}
}

/** Resolve aliases up to the nearest surviving ancestor when a cold session outlives its cwd. */
async function existingDirectory(path: string) {
	if (!isAbsolute(path)) throw new Error("Unknown session directory.");
	while (true) {
		try {
			return await realpath(path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) throw error;
			path = dirname(path);
		}
	}
}

/** Merge persisted and live sessions by ID so unflushed directory changes take precedence. */
async function otherDirectories(ctx: Host, { sessionId, signal, fresh }: OccupancyQuery) {
	const paths = new Map<string, string>();
	// Unarchiving need not publish a new session or a directory access.
	for (const { header } of await ctx.sessionQuery.listSessions(signal)) {
		signal.throwIfAborted();
		if (header.id === sessionId) continue;
		const path = await directory(ctx, header.id, signal, fresh ? undefined : header);
		paths.set(header.id, path === null ? ctx.workingDirectory.defaultDirectory : path);
	}
	for (const session of ctx.sessions?.list() ?? [])
		if (session.id !== sessionId) paths.set(session.id, ctx.workingDirectory.get(session));
	return paths.values();
}

/** Match the checkout itself and descendants, including nested repositories. */
function contains(root: string, path: string) {
	return path === root || path.startsWith(root + sep);
}

/** A single session can occupy both a nested checkout and its parent. */
function countSession(counts: Map<string, number>, trees: Tree[], path: string, cwd: string) {
	for (const { path: root } of trees) {
		if (contains(root, cwd) || contains(root, path)) counts.set(root, (counts.get(root) ?? 0) + 1);
	}
}

/**
 * Count each other session once per containing checkout, checking both aliases and real paths.
 * Removal requires fresh projections. An empty map means occupancy could not be verified.
 */
export async function occupancy(ctx: Host, query: OccupancyQuery): Promise<Map<string, number>> {
	const { trees, signal } = query;
	const counts = new Map(trees.map((t) => [t.path, 0]));
	try {
		const paths = await otherDirectories(ctx, query);
		const checked = new Map<string, string>();
		for (const path of paths) {
			signal.throwIfAborted();
			if (!path) return new Map();
			const cwd = checked.get(path) ?? (await existingDirectory(path));
			checked.set(path, cwd);
			countSession(counts, trees, path, cwd);
		}
		return counts;
	} catch {
		return new Map();
	}
}
