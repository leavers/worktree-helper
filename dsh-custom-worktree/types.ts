/** Trusted host binding. A repository can select its alias only. */
export interface Provider {
	alias: string;
	program: string;
	args: string[];
	launchDir: string;
}
/** One Git registration. Null status fields indicate an inconclusive inspection. */
export interface Tree {
	path: string;
	branch: string | null;
	head: string;
	gitDir: string;
	stamp: string[];
	main: boolean;
	locked: boolean;
	lockReason?: string;
	unavailable: boolean;
	dirty: boolean | null;
	modifiedCount: number | null;
	ignored: boolean | null;
}
/** Repository and provider state observed together before authorizing an operation. */
export interface Snapshot {
	root: string;
	commonDir: string;
	createRoot: string;
	trees: Tree[];
	branches: Record<string, string>;
	createProvider?: Provider;
	deleteProvider?: Provider;
	createError?: string;
	deleteError?: string;
}
/** Effective file access rules for a live or archived session. */
export interface Policy {
	mode: string;
	workspaceRoot?: string;
	additionalWritableRoots?: string[];
}
/** The plugin's durable JSON records, backed by the host's storage domain. */
export interface Table {
	get(key: string): { json: string } | undefined;
	put(key: string, value: { json: string }): Promise<unknown>;
}
/** A checkout with occupancy and removal eligibility relative to the viewer. */
export interface Row extends Tree {
	isCurrent: boolean;
	otherSessionCount: number | null;
	canRemove: boolean;
	removalWarning?: string;
}
/** Client-visible state of the first turn, including requests owned by Forge. */
export interface First {
	enabled: boolean;
	base: string;
	phase: "ready" | "pending" | "failed" | "official" | "done";
	error?: string;
	retry?: boolean;
}
/** A versioned view of the session's repository, navigation and available actions. */
export interface Listing {
	revision: string;
	root: string;
	trees: Row[];
	branches: string[];
	canCreate: boolean;
	createRoot: string;
	createProvider?: string;
	deleteProvider?: string;
	busy: boolean;
	warning?: string;
	back?: { path: string; valid: boolean };
	first: First;
	restore?: boolean;
	archiveNotes?: string[];
}
/** The effects shown to the user before consuming a single-use confirmation. */
export interface Preview {
	previewId: string;
	path: string;
	branch: string;
	head: string;
	effect: string;
	ignored: boolean;
}
/** Every action after discovery carries the revision last seen by the caller. */
export type Request =
	| { action: "list" }
	| ({ revision: string } & (
			| { action: "enter" | "previewRemove"; path: string }
			| { action: "back" | "skip" | "retry" | "original" }
			| { action: "arm"; enabled: boolean; base: string }
			| { action: "create"; branch: string; base: string }
			| { action: "suggest"; task: string }
			| { action: "cancelRemove" | "confirmRemove"; previewId: string }
	  ));
/** List, preview and mutation results share the same remote method. */
export type Response = Partial<Listing & Preview> & {
	error?: string;
	message?: string;
	result?: "accepted" | "removed" | "unknown";
	git?: boolean;
};
/** Count sessions other than the requester, bypassing cached projections for destructive actions. */
export interface OccupancyQuery {
	sessionId: string;
	trees: Tree[];
	signal: AbortSignal;
	fresh?: boolean;
}
/** Missing counts mean usage could not be verified and must block removal. */
export type Occupancy = (ctx: Host, query: OccupancyQuery) => Promise<Map<string, number>>;
/** Cordis context supplied by the running DSH installation. */
export type Host = any;
/** Live agent resolved by the host from the caller's session ID. */
export type Agent = any;
