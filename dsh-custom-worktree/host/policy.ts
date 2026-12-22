import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import type { Policy } from "../types.ts";

/** Check canonical target paths against resolvable roots from the session's write policy. */
export function writable(policy: Policy, paths: string[]): boolean {
	if (policy.mode === "danger-full-access") return true;
	if (policy.mode !== "workspace-write") return false;
	const roots = [policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])].flatMap((root) => {
		if (!root || !isAbsolute(root)) return [];
		try {
			return [realpathSync.native(root)];
		} catch {
			return [];
		}
	});
	return paths.every(
		(path) =>
			isAbsolute(path) &&
			roots.some((root) => {
				const suffix = relative(root, path);
				return !isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`);
			}),
	);
}
