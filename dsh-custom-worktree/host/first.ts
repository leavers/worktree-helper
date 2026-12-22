import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Agent, First, Host, Request, Response, Snapshot, Table, Tree } from "../types.ts";
import { suggest } from "./naming.ts";

/** Session events that decide whether Forge or this plugin may handle the first turn. */
interface History {
	started: boolean;
	stepped: boolean;
	official: boolean;
}
/** Replay first-turn history so reconnecting cannot arm a session that has already stepped. */
export function firstProjection(z: Host) {
	return {
		key: "customWorktreeFirst",
		stateVersion: 1,
		stateSchema: z.object({ started: z.boolean(), stepped: z.boolean(), official: z.boolean() }),
		init(): History {
			return { started: false, stepped: false, official: false };
		},
		apply(state: History, event: { type: string; data: { action?: string } }): History {
			if (state.stepped) return state;
			if (event.type === "plugin:client-ui-forge/worktree") {
				if (!state.started && event.data?.action === "request") return { ...state, official: true };
				if (!state.started && event.data?.action === "cancel") return { ...state, official: false };
				if (state.official && event.data?.action === "created") return { ...state, stepped: true };
			}
			if (state.official && event.type === "plugin:worktree/created") return { ...state, stepped: true };
			if (event.type === "turn/start" && !state.started) return { ...state, started: true };
			if (event.type === "step/start") return { ...state, stepped: true };
			return state;
		},
	};
}
/** Capture checkout identity separately from the commit pinned for creation. */
function identity({ path, gitDir, stamp, branch }: Tree) {
	return { path, gitDir, stamp, branch };
}
/** Remember both the checkout and the exact working directory for a return to the original task. */
function source(snapshot: Snapshot, cwd: string) {
	const current = snapshot.trees.find((tree) => tree.path === snapshot.root);
	if (!current || current.unavailable) throw new Error("The original checkout is unavailable.");
	return { commonDir: snapshot.commonDir, cwd, tree: identity(current) };
}

/** Resolve HEAD or a local branch to a fixed commit before asking the model for a name. */
function baseCommit(snapshot: Snapshot, base: string) {
	const commit =
		base === "HEAD"
			? snapshot.trees.find((t) => t.path === snapshot.root)?.head
			: Object.hasOwn(snapshot.branches, base) && snapshot.branches[base];
	if (!commit) throw new Error("Select a valid local starting point.");
	return commit;
}
/** Durable recovery state keyed by message ID. Prompt content stays in the session log. */
interface Intent {
	base: string;
	enabled: boolean;
	done?: boolean;
	messageId?: string;
	error?: string;
	commit?: string;
	branch?: string;
	source?: ReturnType<typeof source>;
	created?: ReturnType<typeof identity>;
	creating?: boolean;
}
/** Fields needed to distinguish the queued prompt from context and directory notices. */
interface Message {
	id: string;
	source: { kind: string };
	content: { type: string; text?: string }[];
}
/** The pre-step hook can reject the claim or pass messages to the model. */
type Decision = { kind: "reject" } | { kind: "enter"; messages: Message[]; startsRequestSeries?: true };
/** A claimed batch and the cancellation signal for the current turn. */
interface Proposal {
	agent: Agent;
	messages: Message[];
	signal: AbortSignal;
}

/** Bound naming latency even if the model ignores cancellation and let creation choose a fallback. */
async function branchName(ctx: Host, agent: Agent, user: Message, operation: AbortSignal) {
	operation.throwIfAborted();
	const task = user.content
		.filter((c) => c.type === "text")
		.map((c) => c.text)
		.join("\n")
		.trim();
	if (!task) return;
	const limit = AbortSignal.any([operation, AbortSignal.timeout(5000)]);
	try {
		return await Promise.race([
			suggest(ctx, agent, task, limit),
			new Promise<undefined>((resolve) =>
				limit.addEventListener("abort", () => resolve(undefined), { once: true }),
			),
		]);
	} catch {
		operation.throwIfAborted();
		return;
	}
}

/** Reject collisions with local refs and their parent or child paths. */
function available(snapshot: Snapshot, branch: string) {
	return !Object.keys(snapshot.branches).some(
		(existing) =>
			existing === branch || existing.startsWith(`${branch}/`) || branch.startsWith(`${existing}/`),
	);
}

/** Restore a rejected claim ahead of later input, preserving the separate prompt and context queues. */
export function park(agent: Agent, messages: Message[], prompt?: Message): Decision {
	if (prompt) agent.inbox.splice("next-turn", 0, 0, [prompt]);
	const context = messages.filter((m) => m !== prompt);
	if (context.length) agent.inbox.splice("next-step", 0, 0, context);
	return { kind: "reject" };
}

const waking = new WeakSet<Agent>();
/** Distinguish an internal queue splice from a user discarding the parked prompt. */
export function isWaking(agent: Agent) {
	return waking.has(agent);
}

/** Look across both queues before restoring or canceling a claimed message. */
function queued(agent: Agent, messageId: string) {
	return [...agent.inbox.nextTurn, ...agent.inbox.nextStep].some((m) => m.id === messageId);
}

/** Resubmit the tail after maintenance to wake the driver without reordering follow-ups. */
export function wake(agent: Agent, messageId: string) {
	const { inbox } = agent;
	if (inbox.nextTurn[0]?.id !== messageId) throw new Error("The original message is no longer queued.");
	const last = inbox.nextTurn.at(-1);
	waking.add(agent);
	try {
		inbox.splice("next-turn", inbox.nextTurn.length - 1, 1, []);
		agent.followup(last);
	} catch (error) {
		if (!inbox.nextTurn.some((m: Message) => m.id === last.id))
			inbox.splice("next-turn", inbox.nextTurn.length, 0, [last]);
		throw error;
	} finally {
		waking.delete(agent);
	}
}

/** Host resources shared by manual operations and first-turn recovery. */
export interface SessionContext {
	ctx: Host;
	table: Table;
	lifetime: AbortSignal;
	projection: { stateOf(session: unknown): History };
}

/** Report a new checkout before attempting to switch directories so recovery can reuse it. */
export interface Creation {
	agent: Agent;
	snapshot: Snapshot;
	branch: string;
	commit: string;
	signal: AbortSignal;
	created: (tree: Tree) => Promise<void>;
}

/** Checkout operations supplied by the host's worktree manager. */
interface FirstOptions extends SessionContext {
	prepare(agent: Agent, signal: AbortSignal): Promise<Snapshot>;
	start(request: Creation): Promise<string>;
	enter(agent: Agent, snapshot: Snapshot, tree: Tree, signal: AbortSignal): Promise<string>;
}

/** A parked prompt can resume only against the snapshot verified for the recovery request. */
interface Attempt {
	agent: Agent;
	intent: Intent;
	user: Message;
	signal: AbortSignal;
	recovery?: Snapshot;
}

/** Keep pending attempts and cancellation causes local to one host registration. */
class FirstSend {
	private readonly options: FirstOptions;
	private readonly active = new Map<string, AbortController>();
	private readonly owners = new WeakMap<Agent, AbortSignal>();
	private readonly canceled = new WeakMap<Agent, string>();
	private readonly disabled = { enabled: false, base: "HEAD" };

	constructor(options: FirstOptions) {
		this.options = options;
		options.ctx.on("agent/inbox/discarded", this.discard.bind(this));
		options.ctx.on("agent/created", this.restore.bind(this));
		options.ctx.on("agent/pre-step", this.beforeStep.bind(this));
	}

	/** Mask canceled requests while their persistent records are being cleared. */
	private get(agent: Agent): Intent {
		const row = this.options.table.get(`first:${agent.id}`);
		const intent: Intent = row ? JSON.parse(row.json) : this.disabled;
		return intent.messageId && this.canceled.get(agent) === intent.messageId ? this.disabled : intent;
	}

	/** Ignore late writes from an attempt canceled by removing its prompt. */
	private async save(agent: Agent, intent: Intent) {
		if (intent.messageId && this.canceled.get(agent) === intent.messageId) return;
		await this.options.table.put(`first:${agent.id}`, { json: JSON.stringify(intent) });
	}

	/** Shutdown aborts the owner before dropping inbox entries. Only user discards cancel recovery. */
	private discard({ agent, message }: { agent: Agent; message: Message }) {
		if (
			this.options.lifetime.aborted ||
			this.owners.get(agent)?.aborted ||
			isWaking(agent) ||
			message.id !== this.get(agent).messageId ||
			queued(agent, message.id)
		)
			return;
		this.canceled.set(agent, message.id);
		this.active.get(agent.id)?.abort(new Error("The original message was canceled."));
		void this.save(agent, this.disabled).catch((error) =>
			this.options.ctx.logger?.warn("Could not clear canceled worktree request", error),
		);
	}

	/** Restore a missing prompt by durable ID after the host has replayed interrupted claims. */
	private async restore({ agent, signal, source }: { agent: Agent; signal?: AbortSignal; source: string }) {
		if (signal) this.owners.set(agent, signal);
		const { messageId } = this.get(agent);
		if (!messageId) return;
		if (source === "clear" || this.options.projection.stateOf(agent.session).stepped)
			return this.save(agent, this.disabled);
		if (queued(agent, messageId)) return;
		const events = await agent.session.readEvents();
		if (
			this.options.lifetime.aborted ||
			signal?.aborted ||
			queued(agent, messageId) ||
			this.get(agent).messageId !== messageId
		)
			return;
		for (let index = events.length - 1; index >= 0; index--) {
			const event = events[index];
			if (event.type !== "agent/inbox/spliced") continue;
			const message = event.data.inserted.find(
				(m: Message) => m.id === messageId && m.source.kind === "user",
			);
			if (message) {
				agent.inbox.splice("next-turn", 0, 0, [message]);
				return;
			}
		}
		await this.save(agent, this.disabled);
	}

	/** A creation without acknowledgement requires inspection before another attempt. */
	status(agent: Agent): First {
		const { base, enabled, done, error, creating, messageId } = this.get(agent);
		if (this.active.has(agent.id)) return { base, enabled, phase: "pending" };
		if (messageId)
			return {
				base,
				enabled,
				phase: "failed",
				error: creating
					? `创建结果不明，请先核对工作树。${error ?? ""}`
					: error || "操作中断，请确认后重试。",
				retry: !creating,
			};
		const { stepped, official } = this.options.projection.stateOf(agent.session);
		if (official && !stepped) return { base, enabled: false, phase: "official" };
		return { base, enabled, phase: done || stepped ? "done" : "ready" };
	}

	/** Refuse to resume in a replaced checkout or a different subdirectory. */
	private verifySource(agent: Agent, intent: Intent, snapshot: Snapshot) {
		if (
			!isDeepStrictEqual(
				source(snapshot, this.options.ctx.workingDirectory.get(agent.session)),
				intent.source,
			)
		)
			throw new Error("The original checkout has changed.");
	}

	/** Arm before the first step or recover an existing claim under the maintenance lock. */
	async handle(agent: Agent, input: Request, snapshot: Snapshot, signal: AbortSignal): Promise<Response> {
		signal.throwIfAborted();
		if (input.action === "retry" || input.action === "original")
			return agent.runMaintenance(async (lock: AbortSignal) => {
				const intent = this.get(agent);
				if (!intent.messageId || this.active.has(agent.id) || (input.action === "retry" && intent.creating))
					throw new Error("No retryable worktree request is waiting.");
				const user = agent.inbox.nextTurn[0];
				if (!user || user.id !== intent.messageId)
					throw new Error("The original message is no longer queued.");
				const operation = AbortSignal.any([signal, this.options.lifetime, lock]);
				if (input.action === "original") {
					this.verifySource(agent, intent, snapshot);
					operation.throwIfAborted();
					wake(agent, user.id);
					await this.save(agent, { base: intent.base, done: true, enabled: false });
				} else await this.attempt({ agent, intent, user, signal: operation, recovery: snapshot });
				return { first: this.status(agent) };
			});
		if (input.action !== "arm" || this.status(agent).phase !== "ready")
			throw new Error("Invalid worktree action.");
		if (input.enabled) baseCommit(snapshot, input.base);
		await this.save(agent, {
			base: input.base,
			enabled: input.enabled,
			source: source(snapshot, this.options.ctx.workingDirectory.get(agent.session)),
		});
		this.canceled.delete(agent);
		return { first: this.status(agent) };
	}

	/** Pin the commit once and change names only after confirmed branch conflicts. */
	private async create(agent: Agent, intent: Intent, user: Message, operation: AbortSignal) {
		const snapshot = await this.options.prepare(agent, operation);
		this.verifySource(agent, intent, snapshot);
		const commit = intent.commit ?? baseCommit(snapshot, intent.base);
		intent.commit = commit;
		await this.save(agent, intent);
		const suggestion = intent.branch ?? (await branchName(this.options.ctx, agent, user, operation));
		const created = async (tree: Tree) => {
			intent.created = identity(tree);
			await this.save(agent, intent);
		};
		for (let i = 0; i < 4; i++) {
			operation.throwIfAborted();
			const branch = i === 0 && suggestion ? suggestion : `wt-${randomBytes(6).toString("hex")}`;
			if (!available(snapshot, branch)) continue;
			intent.branch = branch;
			// Until creation is positively acknowledged, a restart must assume
			// this name may already have been used by the provider.
			await this.save(agent, { ...intent, creating: true });
			try {
				operation.throwIfAborted();
				await this.options.start({ agent, snapshot, branch, commit, signal: operation, created });
				return;
			} catch (error) {
				const failure = error as { indeterminate?: boolean; conflict?: boolean };
				intent.creating = !intent.created && failure?.indeterminate === true;
				if (intent.creating || intent.created || failure?.conflict !== true) throw error;
			}
		}
		throw new Error("No unique branch available.");
	}

	/** Retry a failed switch only if both the checkout identity and pinned commit still match. */
	private async resumeCheckout(
		agent: Agent,
		intent: Intent,
		snapshot: Snapshot | undefined,
		operation: AbortSignal,
	) {
		if (!snapshot) throw new Error("Missing recovery snapshot.");
		const known = snapshot.trees.find((tree) => isDeepStrictEqual(identity(tree), intent.created));
		if (
			!known ||
			known.unavailable ||
			known.head !== intent.commit ||
			snapshot.commonDir !== intent.source?.commonDir
		)
			throw new Error("The created checkout has changed.");
		if (this.options.ctx.workingDirectory.get(agent.session) !== known.path) {
			this.verifySource(agent, intent, snapshot);
			await this.options.enter(agent, snapshot, known, operation);
		}
	}

	/** Persist the claim before any side effects and release it only after entering the target. */
	private async attempt({ agent, intent, user, signal, recovery }: Attempt) {
		const cancellation = new AbortController();
		this.active.set(agent.id, cancellation);
		const operation = AbortSignal.any([signal, cancellation.signal]);
		intent.messageId = user.id;
		delete intent.error;
		try {
			await this.save(agent, intent);
			operation.throwIfAborted();

			if (intent.created) await this.resumeCheckout(agent, intent, recovery, operation);
			else await this.create(agent, intent, user, operation);
			if (!intent.created || this.options.ctx.workingDirectory.get(agent.session) !== intent.created.path)
				throw new Error("The working directory did not change.");
			operation.throwIfAborted();
			if (recovery) wake(agent, user.id);
			await this.save(agent, { base: intent.base, done: true, enabled: false });
		} catch (error) {
			await this.save(agent, {
				...intent,
				error: error instanceof Error ? error.message : "Worktree creation failed.",
			});
			throw error;
		} finally {
			this.active.delete(agent.id);
		}
	}

	/** Run before the first model call and deliver directory notices with the claimed messages. */
	private async beforeStep(
		{ agent, messages, signal }: Proposal,
		next: () => Promise<Decision>,
	): Promise<Decision> {
		const intent = this.get(agent);
		const { official, stepped } = this.options.projection.stateOf(agent.session);
		if (!intent.enabled || intent.done || (!intent.messageId && (official || stepped))) return next();
		// DSH claims next-step context first, followed by the queued turn.
		const user = messages.findLast((m) => m.source.kind === "user");
		if (intent.messageId || this.active.has(agent.id) || !user) return park(agent, messages, user);
		try {
			await this.attempt({ agent, intent, user, signal: AbortSignal.any([signal, this.options.lifetime]) });
		} catch {
			return park(agent, messages, user);
		}
		const decision = await next();
		if (decision.kind === "reject" || decision.messages.length === 0) return decision;
		// DSH assembles the system prompt before invoking this hook. Deliver
		// the directory change now, before the first model call sees that prompt.
		const notices: Message[] = agent.inbox.nextStep.filter(
			(m: Message) => m.source.kind === "working-directory",
		);
		for (const notice of notices) agent.inbox.remove(notice.id);
		return { ...decision, messages: [...decision.messages, ...notices] };
	}

	/** A manual selection supersedes an armed request while the first turn is still unsent. */
	async selected(agent: Agent) {
		const intent = this.status(agent);
		if (intent.phase === "ready" && intent.enabled) await this.save(agent, { enabled: false, base: "HEAD" });
	}
}

/** Install first-turn hooks and expose only the operations used by the worktree manager. */
export function firstSend(options: FirstOptions) {
	const first = new FirstSend(options);
	return {
		status: first.status.bind(first),
		handle: first.handle.bind(first),
		selected: first.selected.bind(first),
	};
}
