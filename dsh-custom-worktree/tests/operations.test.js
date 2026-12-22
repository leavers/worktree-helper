import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { worktrees } from "../host/operations.ts";

test("owner-only writes, even if a caller knows the method and session", async () => {
	let status = "idle";
	const agent = {
		id: "one",
		get status() {
			return status;
		},
		session: { events: [], deriveMessages: () => [] },
		runMaintenance: () => assert.fail("write attempted"),
	};
	const ctx = {
		on: () => () => {},
		effect: () => {},
		sessions: { list: () => [] },
		agents: { get: () => agent },
		workspaceRegistry: { archivedSessionIds: [] },
		sandboxPolicy: { resolve: () => ({ mode: "read-only" }) },
		workingDirectory: { get: () => "/repo" },
	};
	const ops = worktrees({
		ctx,
		providers: [],
		table: { get: () => undefined, put: async () => {} },
		lifetime: new AbortController().signal,
		projection: { stateOf: () => ({ stepped: false, started: false, official: false }) },
	});
	const invoke = (kind) =>
		ops.run({ kind }, agent, { action: "create", branch: "fix", revision: "1" }, AbortSignal.timeout(1000));
	assert.match((await invoke("visitor")).error, /owner/i);
	assert.match((await invoke("owner")).error, /read-only/i);
	status = "running";
	assert.match((await invoke("owner")).error, /busy/i);
	assert.deepEqual(await ops.badge({ kind: "viewer" }, agent.id, AbortSignal.timeout(1000)), {});
});

test("a nested Git repository invalidates a saved directory without blocking skip", {}, async (t) => {
	const main = await mkdtemp(join(await realpath(tmpdir()), "worktree-scope-"));
	t.after(() => rm(main, { recursive: true }));
	const git = (...args) =>
		execFileSync("git", args, {
			cwd: main,
			stdio: "pipe",
			env: { HOME: main, PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1" },
		});
	git("init", "-b", "main");
	git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-m", "seed");
	git("worktree", "add", "-b", "other", "linked");
	const sub = join(main, "sub"),
		linked = join(main, "linked");
	await mkdir(sub);
	let cwd = sub;
	const lifetime = AbortSignal.timeout(15000);
	const agent = {
		id: "session",
		session: { events: [], deriveMessages: () => [] },
		status: "idle",
		runMaintenance: (callback) => callback(lifetime),
	};
	const ctx = {
		on: () => () => {},
		effect: () => {},
		sessions: { list: () => [] },
		agents: { get: () => agent },
		workingDirectory: {
			get: () => cwd,
			set: async (_, path) => {
				cwd = path;
				return path;
			},
		},
		workspaceRegistry: { archivedSessionIds: [] },
		sessionQuery: { listSessions: async () => [] },
		sandboxPolicy: { resolve: () => ({ mode: "read-only" }) },
	};
	const entries = new Map();
	const table = { get: (key) => entries.get(key), put: async (key, row) => entries.set(key, row) };
	const ops = worktrees({
		ctx,
		providers: [],
		table,
		lifetime,
		projection: { stateOf: () => ({ stepped: false, started: false, official: false }) },
	});
	const run = (action, revision, path) =>
		ops.run({ kind: "owner" }, agent, { action, revision, path }, lifetime);
	const list = await run("list");
	assert.equal(list.git, true, JSON.stringify(list));
	assert.equal(list.canCreate, false);
	assert.equal(list.trees.length, 2);
	assert.deepEqual(await run("enter", (await run("list")).revision, linked), { path: linked });
	assert.deepEqual((await run("list")).back, { path: sub, valid: true });
	git("-C", sub, "init", "-b", "nested");
	const stale = await run("list");
	assert.deepEqual(stale.back, { path: sub, valid: false });
	assert.match((await run("back", stale.revision)).error, /unavailable/i);
	git("-C", sub, "config", "core.bare", "true");
	assert.deepEqual((await run("list")).back, { path: sub, valid: false });
	assert.deepEqual(await run("skip", stale.revision), { path: linked });
	assert.equal((await run("list")).back, undefined);
	assert.equal(cwd, linked);
});
