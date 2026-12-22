import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { createTree, gitRoot, inspectProject, PartialCheckout, readBranch } from "../git.ts";
import type { Agent, First, Provider, Request, Response, Snapshot, Tree } from "../types.ts";
import { archive } from "./archive.ts";
import { type Creation, firstSend, type SessionContext, wake } from "./first.ts";
import { suggest } from "./naming.ts";
import { navigation } from "./navigation.ts";
import { writable } from "./policy.ts";
import { removals } from "./removal.ts";
import { directory, occupancy } from "./sessions.ts";

/** Only the owner principal can inspect or mutate session worktrees. */
type Principal = { kind: string } | undefined;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** Require a live checkout from this snapshot before trusting its paths. */
function checkout(snapshot: Snapshot, path = snapshot.root) {
	const tree = snapshot.trees.find((item) => item.path === path);
	if (!tree || tree.unavailable) throw new Error("Worktree unavailable. Refresh and retry.");
	return tree;
}
/** Compare both filesystem identity and Git state to catch replacement or ref changes. */
function sameTree(a: Tree, b: Tree) {
	return (
		a.path === b.path &&
		a.gitDir === b.gitDir &&
		a.branch === b.branch &&
		a.head === b.head &&
		isDeepStrictEqual(a.stamp, b.stamp)
	);
}
/** Abort if a second inspection no longer describes the original repository and checkout. */
function matchSource(before: Snapshot, after: Snapshot) {
	if (
		before.commonDir !== after.commonDir ||
		before.root !== after.root ||
		!sameTree(checkout(before), checkout(after))
	)
		throw new Error("Source checkout changed. Refresh and retry.");
}

/** Provider configuration and host resources for one worktree service. */
interface Options extends SessionContext {
	providers: Provider[];
}

/** Retain the raw session path so changes through symlinks invalidate a pending move. */
interface Location {
	agent: Agent;
	snapshot: Snapshot;
	raw: string;
	signal: AbortSignal;
	readOnly?: boolean;
}

/** One inspected revision shared by listing and actions. A missing archived checkout requires selection first. */
interface View {
	agent: Agent;
	signal: AbortSignal;
	recheck: () => void;
	cwd: string;
	source?: string;
	snapshot: Snapshot;
	nav?: Awaited<ReturnType<typeof navigation>>;
	state: First;
	revision: string;
}

/** A confirmation consumes the preview ticket before taking the maintenance lock. */
type Prior = ReturnType<ReturnType<typeof removals>["take"]>;

/** Coordinate session maintenance, repository writes, and recovery across owner requests. */
class Worktrees {
	private readonly options: Options;
	private readonly removal: ReturnType<typeof removals>;
	private readonly history: ReturnType<typeof archive>;
	private readonly first: ReturnType<typeof firstSend>;
	private readonly active = new Set<string>();
	private readonly repos = new Set<string>();

	constructor(options: Options) {
		this.options = options;
		const { ctx, providers, table, lifetime } = options;
		this.removal = removals(ctx, occupancy);
		this.history = archive(ctx, { providers, table, removal: this.removal, lifetime });
		this.first = firstSend({
			...options,
			prepare: this.prepare.bind(this),
			start: this.start.bind(this),
			enter: this.enter.bind(this),
		});
	}

	/** Resolve the policy at use time so permission changes apply to pending requests. */
	private policy(agent: Agent) {
		return this.options.ctx.sandboxPolicy.resolve({ session: agent.session });
	}

	/** Reject a stale session or directory after asynchronous Git and filesystem checks. */
	private check(agent: Agent, raw: string, signal: AbortSignal) {
		const { ctx, lifetime } = this.options;
		signal.throwIfAborted();
		lifetime.throwIfAborted();
		if (
			ctx.agents.get(agent.id) !== agent ||
			ctx.workspaceRegistry.archivedSessionIds.includes(agent.id) ||
			ctx.workingDirectory.get(agent.session) !== raw
		)
			throw new Error("Session changed. Refresh and retry.");
	}

	/** Surface the same provider and write restrictions in listings and creation attempts. */
	private creationWarning(agent: Agent, snapshot: Snapshot) {
		if (snapshot.createError) return snapshot.createError;
		if (!writable(this.policy(agent), [snapshot.commonDir, snapshot.createRoot]))
			return `文件策略不允许创建。请检查 ${snapshot.commonDir} 和 ${snapshot.createRoot} 的写权限。`;
	}

	/** Inspect the session directory and verify it has not changed during inspection. */
	private async prepare(agent: Agent, signal: AbortSignal) {
		const { ctx, providers } = this.options;
		const raw = ctx.workingDirectory.get(agent.session);
		const snapshot = await inspectProject(providers, await realpath(raw), signal);
		this.check(agent, raw, signal);
		return snapshot;
	}

	/** Reject concurrent creates and manual removals in the same repository. Archive cleanup uses a per-tree guard. */
	private async exclusive<T>(snapshot: Snapshot, fn: () => Promise<T>) {
		const key = snapshot.commonDir;
		if (this.repos.has(key)) throw new Error("Repository is busy. Refresh and retry.");
		this.repos.add(key);
		try {
			return await fn();
		} finally {
			this.repos.delete(key);
		}
	}

	/** Recheck the source and destination before each persisted navigation change. */
	private async navigator({ agent, snapshot, raw, signal, readOnly = false }: Location) {
		const { ctx, table, providers } = this.options;
		const { trees, root, commonDir } = snapshot;
		const cwd = await realpath(raw);
		return navigation({
			readOnly,
			table,
			sessionId: agent.id,
			cwd,
			trees,
			root,
			commonDir,
			async ownsDirectory(path, expected) {
				try {
					return (await gitRoot(path, signal)) === expected;
				} catch {
					signal.throwIfAborted();
					return false;
				}
			},
			setCwd: async (path, expected) => {
				const current = await inspectProject(providers, cwd, signal);
				matchSource(snapshot, current);
				if (
					!sameTree(checkout(snapshot, expected), checkout(current, expected)) ||
					(await gitRoot(path, signal)) !== expected
				)
					throw new Error("Target changed.");
				this.check(agent, raw, signal);
				const result = await ctx.workingDirectory.set(agent, path, signal);
				if (result === path)
					await this.history.selected(agent.id, current, checkout(current, expected), path);
				return result;
			},
		});
	}

	/** Verify a created checkout against fresh Git state before entering it. */
	private async enter(agent: Agent, snapshot: Snapshot, tree: Tree, signal: AbortSignal) {
		const { ctx, providers } = this.options;
		const raw = ctx.workingDirectory.get(agent.session);
		const current = await inspectProject(providers, await realpath(raw), signal);
		if (current.commonDir !== snapshot.commonDir || !sameTree(tree, checkout(current, tree.path)))
			throw new Error("Created checkout changed.");
		this.check(agent, raw, signal);
		const nav = await this.navigator({ agent, snapshot: current, raw, signal });
		if (current.root === tree.path) return raw;
		matchSource(snapshot, current);
		return nav.move("enter", tree.path);
	}

	/** Record a verified checkout before switching so a failed move cannot trigger duplicate creation. */
	private async start({ agent, snapshot, branch, commit, signal, created }: Creation) {
		const { ctx } = this.options;
		return this.exclusive(snapshot, async () => {
			const raw = ctx.workingDirectory.get(agent.session);
			const current = await this.prepare(agent, signal);
			matchSource(snapshot, current);
			const warning = this.creationWarning(agent, current);
			if (warning) throw new Error(warning);
			if (
				current.createRoot !== snapshot.createRoot ||
				!isDeepStrictEqual(current.createProvider, snapshot.createProvider)
			)
				throw new Error("Creation settings changed.");
			const nav = await this.navigator({ agent, snapshot: current, raw, signal });
			await nav.checkWritable();
			const recheck = () => {
				this.check(agent, raw, signal);
				const warning = this.creationWarning(agent, current);
				if (warning) throw new Error(warning);
			};
			recheck();
			const tree = await createTree(current, { branch, commit, signal, recheck }).catch(async (error) => {
				if (error instanceof PartialCheckout) {
					await created(error.tree);
					// Incomplete setup requires inspection. Do not auto-reclaim this checkout.
				}
				throw error;
			});
			try {
				await created(tree);
				await this.history.record(agent.id, current, tree);
				return await this.enter(agent, current, tree, signal);
			} catch (error) {
				throw Object.assign(
					new Error(`已创建 ${tree.path}，请核对后仅重试选择。${(error as Error).message}`),
					{ path: tree.path, indeterminate: true },
				);
			}
		});
	}

	/** Compare every action with the same revision the owner saw in the worktree list. */
	private async operate(agent: Agent, input: Request, signal: AbortSignal, prior: Prior): Promise<Response> {
		const { ctx, providers } = this.options;
		const sessionId = agent.id;
		const raw = ctx.workingDirectory.get(agent.session);
		const { source, archiveNotes } = this.history.status(sessionId);
		const cwd = await realpath(source ?? raw);
		const recheck = () => this.check(agent, raw, signal);
		try {
			await gitRoot(cwd, signal);
		} catch (error) {
			signal.throwIfAborted();
			if (input.action === "list" && !source) return { git: false };
			throw error;
		}
		const snapshot = await inspectProject(providers, cwd, signal);
		const { trees, commonDir } = snapshot;
		const state = this.first.status(agent);
		const nav = source
			? undefined
			: await this.navigator({ agent, snapshot, raw, signal, readOnly: input.action === "list" });
		const revision = digest([
			sessionId,
			cwd,
			source,
			nav?.revision,
			commonDir,
			snapshot.createRoot,
			snapshot.createProvider,
			snapshot.deleteProvider,
			snapshot.branches,
			trees.map((t) => [t.path, t.gitDir, t.stamp, t.head, t.branch, t.unavailable]),
			state,
		]);
		recheck();

		const view = { agent, signal, recheck, cwd, source, snapshot, nav, state, revision };
		if (input.action === "list") return this.list(view, archiveNotes);
		if (input.revision !== revision) throw new Error("Worktrees changed. Refresh before continuing.");

		if (source) return this.restore(view, input);
		return this.dispatch(view, input, prior);
	}

	/** Include live occupancy when deciding which checkouts the owner may remove. */
	private async list(view: View, archiveNotes?: string[]): Promise<Response> {
		const { ctx } = this.options;
		const { agent, signal, recheck, snapshot, source, state, revision, nav } = view;
		const sessionId = agent.id;
		const { trees, root } = snapshot;
		const counts = await occupancy(ctx, {
			sessionId,
			trees,
			signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]),
		});
		recheck();
		const warning = this.creationWarning(agent, snapshot);
		return {
			git: true,
			root,
			revision,
			branches: Object.keys(snapshot.branches),
			restore: Boolean(source),
			archiveNotes,
			first: state,
			createRoot: snapshot.createRoot,
			createProvider: snapshot.createProvider?.alias,
			deleteProvider: snapshot.deleteProvider?.alias,
			canCreate: !source && !warning,
			busy: agent.status !== "idle",
			back: nav?.back,
			warning: nav?.warning || warning || snapshot.deleteError,
			trees: trees.map((tree) => ({
				...tree,
				isCurrent: !source && tree.path === root,
				otherSessionCount: counts.get(tree.path) ?? null,
				...(source
					? { canRemove: false }
					: this.removal.choices(snapshot, tree, counts.get(tree.path), this.policy(agent))),
			})),
		};
	}

	/** A replacement for an archived checkout starts with an empty navigation stack. */
	private async restore(view: View, input: Request): Promise<Response> {
		const { ctx, providers, table } = this.options;
		const { agent, signal, recheck, snapshot, cwd, state } = view;
		const sessionId = agent.id;
		const { commonDir } = snapshot;
		if (input.action !== "enter") throw new Error("请先选择现有工作树。");
		const tree = checkout(snapshot, input.path);
		const current = await inspectProject(providers, cwd, signal);
		if (commonDir !== current.commonDir || !sameTree(tree, checkout(current, input.path)))
			throw new Error("Target changed.");
		recheck();
		const path = await ctx.workingDirectory.set(agent, input.path, signal);
		if (path !== input.path) throw new Error("Target changed.");
		await table.put(JSON.stringify([sessionId, commonDir]), {
			json: JSON.stringify({ current: positionForRestore(tree), revision: 0, stack: [] }),
		});
		await this.history.selected(sessionId, current, tree, path);
		await this.first.selected(agent);
		const pending = agent.inbox?.nextTurn[0];
		if (pending?.source.kind === "user" && state.phase !== "failed") wake(agent, pending.id);
		return { path };
	}

	/** A manual creation supersedes the armed first turn only after a successful move. */
	private async create(view: View, { branch, base }: Extract<Request, { action: "create" }>) {
		const { agent, snapshot, signal } = view;
		const commit =
			base === "HEAD"
				? checkout(snapshot).head
				: Object.hasOwn(snapshot.branches, base) && snapshot.branches[base];
		if (!commit) throw new Error("Select a valid local starting point.");
		const path = await this.start({ agent, snapshot, branch, commit, signal, created: async () => {} });
		await this.first.selected(agent);
		return { path };
	}

	/** Allow first-message recovery while blocking unrelated actions until the prompt is resolved. */
	private async dispatch(view: View, input: Request, prior: Prior): Promise<Response> {
		const { ctx } = this.options;
		const { agent, signal, recheck, snapshot, cwd, state, revision, nav } = view;
		const sessionId = agent.id;
		if (input.action === "retry" || input.action === "original")
			return this.first.handle(agent, input, snapshot, signal);
		if (!nav || ["pending", "failed", "official"].includes(state.phase))
			throw new Error("Resolve the pending first message before changing worktrees.");
		switch (input.action) {
			case "arm":
				return this.first.handle(agent, input, snapshot, signal);
			case "previewRemove":
			case "confirmRemove":
				return this.exclusive(snapshot, () =>
					this.removal.handle({
						input,
						snapshot,
						cwd,
						sessionId,
						revision,
						signal,
						policy: () => this.policy(agent),
						recheck,
						prior,
					}),
				);
			case "suggest":
				return { branch: await suggest(ctx, agent, input.task, signal) };
			case "create":
				return this.create(view, input);
			case "enter":
			case "back": {
				const path = await nav.move(input.action, input.action === "enter" ? input.path : undefined);
				await this.first.selected(agent);
				return { path };
			}
			case "skip":
				return { path: await nav.move("skip") };
			default:
				throw new Error("Unknown action");
		}
	}

	/** Let archive writes settle before the service closes its domain table. */
	async drain() {
		await this.history.drain();
	}

	/** Resolve branch badges within a short deadline, including for unloaded sessions. */
	async badge(principal: Principal, id: string, signal: AbortSignal) {
		const { ctx, lifetime } = this.options;
		if (principal?.kind !== "owner") return {};
		try {
			const end = AbortSignal.any([lifetime, signal, AbortSignal.timeout(3000)]);
			const cwd =
				this.history.status(id).source ??
				(await directory(ctx, id, end)) ??
				ctx.workingDirectory.defaultDirectory;
			if (!cwd) return {};
			const branch = await readBranch(cwd, end);
			return { git: true, branch };
		} catch {
			return {};
		}
	}

	/** Restrict mutations to one idle session request at a time and release its lock on all exits. */
	async run(principal: Principal, agent: Agent, input: Request, signal: AbortSignal): Promise<Response> {
		const { lifetime } = this.options;
		if (principal?.kind !== "owner") return { error: "Only the owner can manage worktrees." };
		if (input.action === "cancelRemove") {
			this.removal.take(agent.id, input.previewId);
			return {};
		}
		const write = input.action !== "list";
		const prior = write
			? this.removal.take(agent.id, input.action === "confirmRemove" ? input.previewId : undefined)
			: undefined;
		if (write && (this.active.has(agent.id) || agent.status !== "idle"))
			return { error: "Session is busy. Refresh and retry." };
		if (input.action === "create" && this.policy(agent).mode === "read-only")
			return { error: "File policy is read-only." };
		if (write) this.active.add(agent.id);
		try {
			const end = AbortSignal.any([signal, lifetime, AbortSignal.timeout(100000)]);
			if (!write || input.action === "retry" || input.action === "original")
				return await this.operate(agent, input, end, prior);
			return await agent.runMaintenance((lock: AbortSignal) =>
				this.operate(agent, input, AbortSignal.any([lock, end]), prior),
			);
		} catch (error) {
			const err = error as Error & { path?: string };
			return { error: err.message || "Worktree operation failed.", path: err.path };
		} finally {
			if (write) this.active.delete(agent.id);
		}
	}
}

/** Bind host entry points without exposing internal maintenance operations. */
export function worktrees(options: Options) {
	const service = new Worktrees(options);
	return {
		drain: service.drain.bind(service),
		badge: service.badge.bind(service),
		run: service.run.bind(service),
	};
}

/** Restored sessions begin at the root, so the working directory shares its identity. */
function positionForRestore(tree: Tree) {
	const [checkoutId, gitId] = tree.stamp;
	return { root: tree.path, path: tree.path, gitDir: tree.gitDir, checkoutId, gitId, cwdId: checkoutId };
}
