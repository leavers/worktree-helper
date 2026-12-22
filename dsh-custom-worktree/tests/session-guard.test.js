import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { worktrees } from "../host/operations.ts";
import { emptyCommit, fixtureGit } from "./web-fixtures.js";

async function prepareCheckout(t) {
	const home = await mkdtemp(join(await realpath(tmpdir()), "removal-"));
	t.after(() => rm(home, { recursive: true }));
	const git = fixtureGit(home, "/usr/bin:/bin");
	git("init", "-b", "main", "main");
	emptyCommit(git, "main", "seed", "Test");
	const root = join(home, "main"),
		path = join(home, "pool/topic"),
		pool = join(home, "pool");
	git("-C", "main", "worktree", "add", "-b", "topic", path);
	await mkdir(join(path, "nested"));
	const alias = join(home, "alias");
	await symlink(join(path, "nested"), alias);
	git("-C", "main", "config", "worktrees.dir", pool);
	return { home, root, path, alias, git };
}

async function setup(t, events = {}, stepped = true) {
	const { home, root, path, alias, git } = await prepareCheckout(t);
	const signal = AbortSignal.timeout(30000);
	const hooks = new Map(),
		live = new Map();
	const session = { id: "one", cwd: root };
	live.set(session.id, session);
	const agent = { id: session.id, status: "idle", session, runMaintenance: (fn) => fn(signal) };
	const ctx = {
		on: (name, fn) => {
			hooks.set(name, fn);
			return () => hooks.delete(name);
		},
		effect: () => {},
		...events,
		agents: { get: () => agent },
		sessions: { list: () => [...live.values()], get: (id) => live.get(id) },
		workingDirectory: {
			get: (s) => s.cwd,
			set: async (a, path) => {
				a.session.cwd = path;
				return path;
			},
		},
		workspaceRegistry: { archivedSessionIds: [] },
		sessionQuery: { listSessions: async () => [] },
		sandboxPolicy: { resolve: () => ({ mode: "danger-full-access" }) },
	};
	const provider = {
		program: process.env.WORKTREE_HELPER,
		alias: "helper",
		args: ["provider"],
		launchDir: home,
	};
	const rows = new Map();
	const ops = worktrees({
		ctx,
		providers: [provider],
		table: { get: (key) => rows.get(key), put: async (key, value) => rows.set(key, value) },
		lifetime: signal,
		projection: { stateOf: () => ({ started: stepped, stepped, official: false }) },
	});
	const run = (action, fields = {}) => ops.run({ kind: "owner" }, agent, { action, ...fields }, signal);
	const preview = async () => {
		const { revision } = await run("list");
		const res = await run("previewRemove", { revision, path });
		assert.ok(res.previewId, JSON.stringify(res));
		return { revision, previewId: res.previewId };
	};
	return { ops, hooks, ctx, live, path, session, run, root, git, alias, preview };
}
const integration = {};
test(
	"a confirmation rechecks live sessions including aliases and consumes the preview",
	integration,
	async (t) => {
		const { live, run, alias, preview, git } = await setup(t);
		const token = await preview();
		live.set("two", { id: "two", cwd: alias });
		assert.match((await run("confirmRemove", token)).error, /occup|session/i);
		live.delete("two");
		assert.match((await run("confirmRemove", token)).error, /preview/i);
		assert.equal(git("-C", "pool/topic", "branch", "--show-current"), "topic");
	},
);

test(
	"announcement and directory changes cannot enter during a write, and release after it",
	integration,
	async (t) => {
		const { ctx, hooks, path, alias, run, preview, git } = await setup(t);
		const token = await preview();
		const access = hooks.get("working-directory/access");
		const created = hooks.get("session/created");
		const request = { path: alias, agent: { session: { cwd: path } } };
		let blocked = false;
		ctx.sessionQuery.listSessions = async () => {
			assert.throws(() => created({ cwd: alias }), /progress/);
			await assert.rejects(
				access(request, () => assert.fail("entered")),
				/progress/,
			);
			blocked = true;
			return [];
		};
		assert.equal((await run("confirmRemove", token)).result, "removed");
		assert.equal(blocked, true);
		assert.ok(git("-C", "main", "rev-parse", "refs/heads/topic"));
		assert.equal(await access(request, async () => 1), 1);
	},
);

test(
	"reject a stale preview, a policy downgrade, a cold session or unverified occupancy",
	integration,
	async (t) => {
		const { ctx, run, preview, alias, root, path } = await setup(t);
		const confirm = (token) => run("confirmRemove", token);
		const first = await preview();
		await writeFile(join(path, "edit"), "new");
		assert.ok((await confirm(first)).error);
		await unlink(join(path, "edit"));
		const second = await preview();
		ctx.sessionProjections = { getProjectionsFromCache: () => ({ values: { workingDirectory: alias } }) };
		ctx.sessionQuery.listSessions = async () => [{ header: { id: "cold" } }];
		assert.match((await confirm(second)).error, /session/i);
		ctx.sessionQuery.listSessions = async () => {
			throw new Error("offline");
		};
		const item = async () => (await run("list")).trees.find((tree) => tree.path === path);
		assert.equal((await item()).canRemove, false);
		ctx.sessionQuery.listSessions = async () => [];
		const last = await preview();
		ctx.sandboxPolicy.resolve = () => ({ mode: "workspace-write", workspaceRoot: join(root, ".git") });
		assert.match((await confirm(last)).error, /policy/i);
		ctx.sandboxPolicy.resolve = () => ({ mode: "danger-full-access" });
		assert.equal(await realpath(path), path);
	},
);

test(
	"a cold session with a missing directory protects its containing worktree only",
	integration,
	async (t) => {
		const { ctx, path, alias, run } = await setup(t);
		let missing = join(path, "..", "gone", "sub");
		ctx.sessionProjections = { getProjectionsFromCache: () => ({ values: { workingDirectory: missing } }) };
		ctx.sessionQuery.listSessions = async () => [{ header: { id: "cold" } }];
		const item = async () => (await run("list")).trees.find((tree) => tree.path === path);
		assert.equal((await item()).canRemove, true);
		missing = join(alias, "gone");
		assert.equal((await item()).otherSessionCount, 1);
	},
);

test("cancelling discards a preview and cannot confirm it later", integration, async (t) => {
	const { run, preview, path } = await setup(t);
	for (const action of ["cancelRemove"]) {
		const token = await preview();
		assert.deepEqual((await run(action, action === "list" ? {} : token)).error, undefined);
		assert.match((await run("confirmRemove", token)).error, /preview/i);
		assert.equal(await realpath(path), path);
	}
});

test(
	"a failed confirmation cannot be reused when the original branch is restored",
	integration,
	async (t) => {
		const { run, preview, git } = await setup(t);
		const token = await preview();
		git("-C", "pool/topic", "branch", "-m", "other");
		assert.match((await run("confirmRemove", token)).error, /changed/i);
		git("-C", "pool/topic", "branch", "-m", "topic");
		assert.match((await run("confirmRemove", token)).error, /preview/i);
	},
);

test("moving away and back through another tool invalidates a removal preview", integration, async (t) => {
	const { run, preview, hooks, session, path } = await setup(t);
	const token = await preview();
	for (const destination of [path, session.cwd]) {
		await hooks.get("working-directory/access")(
			{ path: destination, agent: { id: session.id, session } },
			async () => {
				session.cwd = destination;
				return destination;
			},
		);
	}
	assert.match((await run("confirmRemove", token)).error, /preview/i);
});

test(
	"Cordis unload retains the directory guard until the active removal settles",
	{ skip: integration.skip || !process.env.DSH_INSTALL_DIR },
	async (t) => {
		const { Context } = createRequire(join(process.env.DSH_INSTALL_DIR, "package.json"))(
			"@deepseek-ai/cordis",
		);
		const host = new Context();
		const ready = Promise.withResolvers();
		const fiber = host.plugin((ctx) => {
			ready.resolve(setup(t, { on: ctx.on.bind(ctx), effect: ctx.effect.bind(ctx) }));
		});
		const { ctx, path, alias, run, preview } = await ready.promise;
		const token = await preview();
		const request = { path: alias, agent: { session: { id: "two", cwd: path } } };
		const enter = async () => host.waterfall("working-directory/access", request, async () => "entered");
		let unloading,
			protectedDuringUnload = false;
		ctx.sessionQuery.listSessions = async () => {
			await assert.rejects(enter(), /progress/);
			unloading = fiber.dispose();
			await new Promise((resolve) => setImmediate(resolve));
			await assert.rejects(enter(), /progress/);
			protectedDuringUnload = true;
			return [];
		};
		await run("confirmRemove", token);
		await unloading;
		assert.equal(protectedDuringUnload, true);
		assert.equal(await enter(), "entered");
	},
);

test(
	"an outdated cold projection cannot authorize removal from an occupied checkout",
	integration,
	async (t) => {
		const { ctx, run, preview, path, session } = await setup(t);
		const token = await preview();
		ctx.sessionProjections = {
			getProjectionsFromCache: () => ({ values: { workingDirectory: session.cwd } }),
		};
		ctx.sessionQuery.listSessions = async () => [{ header: { id: "cold" } }];
		let disposed = false;
		ctx.sessionQuery.observeSession = async () => ({
			projections: { values: { workingDirectory: path } },
			[Symbol.dispose]() {
				disposed = true;
			},
		});
		assert.match((await run("confirmRemove", token)).error, /session/i);
		assert.equal(disposed, true);
	},
);

test(
	"an archived session can be unarchived without a directory event, so its checkout stays protected",
	integration,
	async (t) => {
		const { ctx, run, preview, path } = await setup(t);
		const token = await preview();
		ctx.workspaceRegistry.archivedSessionIds = ["archived"];
		ctx.sessionQuery.listSessions = async () => [{ header: { id: "archived" } }];
		ctx.sessionQuery.observeSession = async () => ({
			projections: { values: { workingDirectory: path } },
			[Symbol.dispose]() {},
		});
		assert.match((await run("confirmRemove", token)).error, /session/i);
	},
);

test(
	"a partial provider checkout is reported without entering it",
	{ skip: !process.env.WORKTREE_HELPER },
	async (t) => {
		const { git, run, root, session } = await setup(t);
		git("-C", "main", "config", "worktrees.createProvider", "helper");
		await writeFile(join(root, ".worktreeinclude"), "../outside");
		const result = await run("create", {
			revision: (await run("list")).revision,
			base: "HEAD",
			branch: "partial",
		});
		assert.match(result.error, /partial:/);
		assert.equal(result.path, join(root, "../pool/partial"));
		assert.equal(session.cwd, root);
		const state = await run("list");
		assert.equal(state.trees.length, 3);
		assert.equal((await run("enter", { revision: state.revision, path: result.path })).path, result.path);
	},
);

for (const create of [false, true])
	for (const remove of [false, true])
		test(
			`project overrides create=${create}, delete=${remove}`,
			{ skip: !process.env.WORKTREE_HELPER },
			async (t) => {
				const { git, run, path, preview, root } = await setup(t);
				if (create) git("-C", "main", "config", "--local", "worktrees.createProvider", "helper");
				if (remove) git("-C", "main", "config", "--local", "worktrees.deleteProvider", "helper");
				await writeFile(join(root, ".worktreeinclude"), "local.txt\n");
				await writeFile(join(root, "local.txt"), "from source");
				const settings = await run("list");
				assert.equal(settings.createProvider, create ? "helper" : undefined);
				assert.equal(settings.deleteProvider, remove ? "helper" : undefined);
				const result = await run("confirmRemove", await preview());
				assert.equal(result.result, remove ? "accepted" : "removed", JSON.stringify(result));
				if (remove) {
					const list = await run("list");
					assert.equal(list.trees.find((tree) => tree.path === path).branch, "dropped/topic");
					assert.equal((await run("enter", { revision: list.revision, path })).path, path);
					assert.equal((await run("back", { revision: (await run("list")).revision })).path, root);
				} else assert.ok(git("-C", "main", "rev-parse", "refs/heads/topic"));
				const response = await run("create", {
					revision: (await run("list")).revision,
					base: "HEAD",
					branch: "topic-two",
				});
				assert.equal(response.path, join(root, "../pool/topic-two"), JSON.stringify(response));
				assert.equal(response.error, undefined);
				assert.equal(
					await realpath(join(response.path, "local.txt")).then(
						() => true,
						() => false,
					),
					create,
				);
				if (remove) assert.equal(git("-C", "pool/topic", "branch", "--show-current"), "dropped/topic");
			},
		);

test("choosing an existing checkout cancels a pending new-worktree choice before submission", async (t) => {
	const { run, path } = await setup(t, {}, false);
	const arm = async () => {
		const selected = await run("arm", {
			revision: (await run("list")).revision,
			enabled: true,
			base: "HEAD",
		});
		assert.equal(selected.first.enabled, true);
	};
	await arm();
	assert.equal((await run("enter", { revision: (await run("list")).revision, path })).path, path);
	assert.equal((await run("list")).first.enabled, false);
	await arm();
	assert.ok((await run("back", { revision: (await run("list")).revision })).path);
	assert.equal((await run("list")).first.enabled, false);
});

test("a list during a directory change cannot consume its navigation intent", async (t) => {
	const { run, ctx, root, path } = await setup(t);
	const change = ctx.workingDirectory.set;
	ctx.workingDirectory.set = async (...args) => {
		assert.equal((await run("list")).root, root);
		return change(...args);
	};
	assert.deepEqual(await run("enter", { revision: (await run("list")).revision, path }), { path });
	assert.deepEqual((await run("list")).back, { path: root, valid: true });
});
test("an external checkout lost before archive requires explicit selection on restore", async (t) => {
	const { run, ctx, hooks, session, root, path, git, ops } = await setup(t);
	assert.deepEqual(await run("enter", { revision: (await run("list")).revision, path }), { path });
	git("-C", root, "worktree", "remove", "--", path);
	ctx.workspaceRegistry.archivedSessionIds.push(session.id);
	await hooks.get("workspace/session-archived")({ sessionId: session.id });
	await ops.drain();
	ctx.workspaceRegistry.archivedSessionIds.length = 0;
	const listing = await run("list");
	assert.equal(listing.restore, true, JSON.stringify(listing));
	assert.deepEqual(await run("enter", { revision: listing.revision, path: root }), { path: root });
});
