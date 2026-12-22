import type { Listing, Preview, Request, Response } from "../types.ts";
import type { Translator } from "./messages.ts";
import type { Remote } from "./types.ts";

/** Distribute the omission over each request variant to keep its action-specific fields. */
type WithoutRevision<R> = R extends Request ? Omit<R, "revision"> : never;
/** UI commands acquire the latest listing revision when dispatched. */
export type Action = WithoutRevision<Request>;
/** The panel and trigger subscribe to the same immutable session snapshot. */
export type State = {
	open: boolean;
	data?: Listing;
	pending?: Request["action"];
	error?: string;
	notice?: string;
	preview?: Preview;
	selected?: string;
	needsTree?: boolean;
};
/** The composer exposes a single block slot shared by all plugins in a session. */
export interface Blocks {
	set(id: string, value: { reason: string } | undefined): void;
	storeFor(id: string): {
		getSnapshot(): { reason: string } | undefined;
		subscribe(fn: () => void): () => void;
	};
}

/** Dependencies bound once for the lifetime of a mounted conversation. */
type Session = {
	id: string;
	api: Remote;
	blocks: Blocks;
	t: Translator;
	branch: (value: string | null | undefined) => void;
};

/** Wait for other plugins to release the composer and only clear our own block. */
function blockComposer({ id, blocks }: Session, reason: string) {
	const store = blocks.storeFor(id);
	const own = { reason };
	/** Reclaim a free slot if another plugin temporarily replaced our block. */
	function ensureBlocked() {
		if (!store.getSnapshot()) blocks.set(id, own);
	}
	const stop = store.subscribe(ensureBlocked);
	ensureBlocked();
	return () => {
		stop();
		if (store.getSnapshot() === own) blocks.set(id, undefined);
	};
}

/** Reject incomplete deletion previews before the user can confirm them. */
function verifiedPreview(response: Response, t: Translator): Preview {
	if (
		!response.previewId ||
		!response.path ||
		!response.effect ||
		!response.branch ||
		!response.head ||
		typeof response.ignored !== "boolean"
	)
		throw new Error(t("uncertain"));
	return response as Preview;
}

/** Share one deadline across a command and its follow-up listing. */
function remoteCall({ id, api, t }: Session, ticket: AbortController) {
	const signal = AbortSignal.any([ticket.signal, AbortSignal.timeout(105000)]);
	return async (command: Request) => {
		const result = await api.run(id, command, signal);
		ticket.signal.throwIfAborted();
		if (!result.ok) throw new Error(result.error.message || t("requestFailed"));
		return result.value;
	};
}

/** Serialize session commands and keep the restore block alive across transient read failures. */
export class Controller {
	private readonly session: Session;
	private state: State = { open: false };
	private readonly listeners = new Set<() => void>();
	private request?: AbortController;
	private refreshAfter = false;
	private release?: () => void;

	/** Bind host services without starting a request until the session is active. */
	constructor(session: Session) {
		this.session = session;
	}

	/** Keep snapshot identity stable between updates for useSyncExternalStore. */
	snapshot = () => this.state;

	/** Subscribe React to this conversation only. */
	subscribe = (notify: () => void) => {
		this.listeners.add(notify);
		return () => {
			this.listeners.delete(notify);
		};
	};

	/** Publish related changes together before notifying any listeners. */
	private update(changes: Partial<State>) {
		this.state = { ...this.state, ...changes };
		for (const notify of this.listeners) notify();
	}

	/** Stop waiting for the composer slot even if another plugin owns it. */
	private unblock() {
		this.release?.();
		this.release = undefined;
	}

	/** Replace the previous block and its subscription when the reason changes. */
	private block(reason: string) {
		this.unblock();
		this.release = blockComposer(this.session, reason);
	}

	/** Refresh an idle conversation when the user opens the panel. */
	open() {
		this.update({ open: true });
		if (!this.request) void this.run({ action: "list" });
	}

	/** Highlight a row without switching the session directory. */
	choose(selected: string) {
		this.update({ selected });
	}

	/** Dismiss immediately and give the host a short window to discard the preview. */
	cancelPreview = () => {
		const { data, preview } = this.state;
		if (!data || !preview) return;
		this.update({ preview: undefined });
		const { api, id } = this.session;
		void api
			.run(
				id,
				{ action: "cancelRemove", revision: data.revision, previewId: preview.previewId },
				AbortSignal.timeout(3000),
			)
			.catch(() => {});
	};

	/** Keep the trigger available for retries when the initial listing failed. */
	close() {
		if (this.state.pending && this.state.pending !== "list") return;
		this.cancelPreview();
		this.update({
			open: false,
			error: this.state.data ? undefined : this.state.error,
			notice: undefined,
			selected: undefined,
		});
	}

	/** Preserve the selected path and show the host's outcome before refreshing. */
	private showResult(action: Action["action"], response: Response) {
		const { t } = this.session;
		if (response.error) throw new Error(response.error);
		if (action === "previewRemove") {
			this.update({ preview: verifiedPreview(response, t) });
			return;
		}
		if (action === "suggest") return;
		const { result, message } = response;
		const notice = result ? t(result === "unknown" ? "uncertain" : result) : "";
		this.update({
			notice: [notice, message].filter(Boolean).join(" "),
			selected: response.path ?? this.state.selected,
		});
	}

	/** Publish the checked-out branch and synchronize the restore block after a valid read. */
	private showListing(result: Response, previous?: Listing) {
		const { branch, t } = this.session;
		if (result.git === false) {
			this.unblock();
			this.update({ data: undefined, open: false, needsTree: false });
			branch(undefined);
			return false;
		}
		if (result.error || !result.revision || !result.trees || !result.first)
			throw new Error(result.error || t("requestFailed"));
		if (result.restore) {
			if (!this.state.needsTree || !this.release) this.block(t("restore"));
		} else this.unblock();
		const current = result.trees.find((row) => row.isCurrent);
		branch(current?.branch);
		const attention =
			result.restore || result.first.phase === "failed" || (!previous && result.archiveNotes?.length);
		this.update({
			data: result as Listing,
			needsTree: !!result.restore,
			open: this.state.open || !!attention,
			selected: this.state.selected ?? current?.path,
		});
		return true;
	}

	/** Re-read after an ambiguous write without replaying it. Suggestions and previews are read-only. */
	private async execute(input: Action, data: Listing | undefined, ticket: AbortController) {
		const call = remoteCall(this.session, ticket);
		let response: Response | undefined;
		if (input.action !== "list" && data) {
			try {
				response = await call({ ...input, revision: data.revision });
				this.showResult(input.action, response);
				if (input.action === "previewRemove" || input.action === "suggest") return response;
			} catch (error) {
				if (ticket.signal.aborted) return;
				this.update({
					open: true,
					error: String(error instanceof Error ? error.message : error),
					selected: response?.path ?? this.state.selected,
				});
				response = undefined;
			}
		}
		const result = await call({ action: "list" });
		if (this.showListing(result, data)) return response;
	}

	/** Only the active request can clear pending state or service a queued refresh. */
	private finish(ticket: AbortController, action: Action["action"]) {
		if (this.request !== ticket) return;
		this.request = undefined;
		if (action === "arm" && !this.state.needsTree) this.unblock();
		this.update({ pending: undefined });
		if (this.refreshAfter) {
			this.refreshAfter = false;
			void this.run({ action: "list" });
		}
	}

	/** Coalesce overlapping reads and reject commands without a current revision. */
	async run(input: Action): Promise<Response | undefined> {
		const { action } = input;
		if (this.request) {
			if (action === "list") this.refreshAfter = true;
			return;
		}
		const { data, open } = this.state;
		const { t } = this.session;
		if (action !== "list" && !data) return;
		if (action === "confirmRemove") this.update({ preview: undefined });
		else this.cancelPreview();
		const ticket = new AbortController();
		this.request = ticket;
		if (action === "arm") this.block(t("saving"));
		this.update({ pending: action, error: undefined, notice: undefined, open: open || action === "arm" });
		try {
			return await this.execute(input, data, ticket);
		} catch (error) {
			if (!ticket.signal.aborted)
				this.update({
					data: undefined,
					error: [this.state.error, error instanceof Error ? error.message : t("requestFailed")]
						.filter(Boolean)
						.join(" "),
					open: this.state.open || !!data,
				});
		} finally {
			this.finish(ticket, action);
		}
	}

	/** Prevent late completions from updating a conversation that has unmounted. */
	dispose() {
		this.request?.abort();
		this.request = undefined;
		this.cancelPreview();
		this.unblock();
		this.refreshAfter = false;
	}
}
