import type { ReactApi, Remote, SessionProps } from "./types.ts";

/** A null branch means detached HEAD. An undefined value hides the badge. */
type Branch = string | null | undefined;
/** Both sidebar slots share a single lookup and subscription set per session. */
type Entry = {
	sessionId: string;
	cwd?: string;
	branch?: Branch;
	listeners: Set<(value: Branch) => void>;
	request?: AbortController;
};
/** Share branch updates from conversation listings with visible sidebar rows. */
export function badges(React: ReactApi, api: Remote) {
	const entries = new Map<string, Entry>();
	const queue = new Set<Entry>();
	let reading = 0;
	/** Supersede any queued or in-flight lookup before notifying the session’s rows. */
	function publish(sessionId: string, value: Branch) {
		const entry = entries.get(sessionId);
		if (!entry) return;
		queue.delete(entry);
		entry.request?.abort();
		entry.request = undefined;
		entry.branch = value;
		for (const listener of entry.listeners) listener(value);
	}
	/** Cap concurrent Git lookups at four when the sidebar mounts many rows at once. */
	function read() {
		for (const entry of queue) {
			if (reading >= 4) break;
			queue.delete(entry);
			const request = new AbortController();
			entry.request = request;
			reading++;
			void api
				.badge(entry.sessionId, request.signal)
				.then(
					(result) => {
						if (result.ok && result.value.git && entry.request === request)
							publish(entry.sessionId, result.value.branch ?? null);
					},
					() => {},
				)
				.finally(() => {
					reading--;
					read();
				});
		}
	}
	/** Refresh on directory changes and drop the cached entry when its last row unmounts. */
	function useBadge({ sessionId, useSessions }: SessionProps) {
		const cwd = useSessions(
			(s) => s.projectionsBySession[sessionId]?.values.workingDirectory ?? s.byId[sessionId]?.cwd,
		);
		const [value, set] = React.useState<Branch>();
		React.useLayoutEffect(() => {
			const entry: Entry = entries.get(sessionId) ?? { sessionId, listeners: new Set() };
			entries.set(sessionId, entry);
			entry.listeners.add(set);
			set(entry.branch);
			if (!("cwd" in entry) || entry.cwd !== cwd) {
				entry.cwd = cwd;
				publish(sessionId, undefined);
				queue.add(entry);
				read();
			}
			return () => {
				entry.listeners.delete(set);
				if (!entry.listeners.size) {
					publish(sessionId, undefined);
					entries.delete(sessionId);
				}
			};
		}, [cwd, sessionId]);
		return value;
	}
	return { useBadge, publish };
}
