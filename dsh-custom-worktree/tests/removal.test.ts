import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { inspectProject } from "../git.ts";
import { archive } from "../host/archive.ts";
import { removals } from "../host/removal.ts";
import type { Host, Occupancy, Policy, Provider, Table } from "../types.ts";

function fixture(t: TestContext) {
	const parent = realpathSync(tmpdir());
	const home = mkdtempSync(join(parent, "worktree-lifecycle-"));
	t.after(() => {
		assert.equal(realpathSync(home), home);
		assert.equal(dirname(home), parent);
		rmSync(home, { recursive: true });
	});
	const root = join(home, "repo"),
		target = join(home, "tree"),
		alias = join(home, "alias");
	const git = (...args: string[]) =>
		execFileSync("git", args, {
			cwd: home,
			encoding: "utf8",
			env: { HOME: home, PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", LANG: "C" },
		}).trimEnd();
	git("init", "-q", "-b", "main", root);
	git("-C", root, "config", "user.name", "Test");
	git("-C", root, "config", "user.email", "test@example.invalid");
	writeFileSync(join(root, ".gitignore"), "secret\n");
	git("-C", root, "add", ".");
	git("-C", root, "commit", "-qm", "seed");
	git("-C", root, "worktree", "add", "-qb", "topic", target);
	mkdirSync(join(target, "nested"));
	symlinkSync(join(target, "nested"), alias);
	const session = { id: "one", cwd: root, header: { cwd: root } };
	const agent = { id: session.id, status: "idle", session };
	const hooks = new Map<string, (...args: any[]) => any>();
	const policy: Policy = { mode: "danger-full-access" };
	const ctx = {
		on: (name: string, fn: (...args: any[]) => any) => {
			hooks.set(name, fn);
			return () => hooks.delete(name);
		},
		sessions: { list: () => [session], get: (id: string) => (id === session.id ? session : undefined) },
		agents: { get: (id: string) => (id === session.id ? agent : undefined) },
		workingDirectory: { get: (s: typeof session) => s.cwd, defaultDirectory: root },
		workspaceRegistry: { archivedSessionIds: [] as string[] },
		sandboxPolicy: { resolve: () => policy },
	};
	const event = (name: string, ...args: any[]) => {
		const listener = hooks.get(name);
		assert.ok(listener, name);
		return listener(...args);
	};
	const occupancy: Occupancy = async (_, { trees }) => new Map(trees.map((tree) => [tree.path, 0]));
	const rows = new Map<string, { json: string }>();
	const table: Table = { get: (key) => rows.get(key), put: async (key, value) => rows.set(key, value) };
	const removalRequest = (sessionId: string, revision: string) => ({
		sessionId,
		revision,
		cwd: root,
		signal: t.signal,
		policy: () => policy,
		recheck: () => t.signal.throwIfAborted(),
	});
	const openArchive = (host: Host = ctx, providers: Provider[] = [], removal = removals(host, occupancy)) =>
		archive(host, { providers, table, removal, lifetime: t.signal });
	return {
		root,
		target,
		alias,
		agent,
		session,
		ctx,
		event,
		occupancy,
		git,
		policy,
		openArchive,
		removalRequest,
	};
}

async function archiveWithProvider(t: TestContext, alias: string, script: string) {
	const { root, target, session, ctx, event, openArchive, git } = fixture(t);
	const providers = [{ alias, program: process.execPath, args: ["-e", script], launchDir: root }];
	git("-C", root, "config", "worktrees.deleteProvider", alias);
	const service = openArchive(ctx, providers);
	const snapshot = await inspectProject(providers, root, t.signal);
	await service.record(session.id, snapshot, snapshot.trees[1]);
	ctx.workspaceRegistry.archivedSessionIds.push(session.id);
	await event("workspace/session-archived", { sessionId: session.id });
	await service.drain();
	return { root, target, session, event, openArchive, git, service };
}

test("only another verified, writable, clean and unused checkout can be removed", async (t) => {
	const { root, target, ctx, policy, occupancy } = fixture(t);
	const service = removals(ctx, occupancy);
	const snapshot = await inspectProject([], root, t.signal);
	const [main, topic] = snapshot.trees;
	assert.equal(service.choices(snapshot, topic, 0, policy).canRemove, true);
	assert.equal(service.choices(snapshot, main, 0, policy).canRemove, false);
	assert.equal(service.choices({ ...snapshot, root: target }, topic, 0, policy).canRemove, false);
	assert.equal(service.choices(snapshot, topic, 1, policy).canRemove, false);
	assert.equal(service.choices(snapshot, topic, undefined, policy).canRemove, false);
	assert.equal(
		service.choices(snapshot, topic, 0, { mode: "workspace-write", workspaceRoot: target }).canRemove,
		false,
	);
	for (const changes of [
		{ branch: null },
		{ dirty: true },
		{ dirty: null },
		{ ignored: null },
		{ locked: true },
		{ unavailable: true },
		{ stamp: [] },
	])
		assert.equal(service.choices(snapshot, { ...topic, ...changes }, 0, policy).canRemove, false);
});

test("confirmation binds the ignored-file warning and cannot reuse a stale or consumed preview", async (t) => {
	const { root, target, ctx, removalRequest, occupancy, session, git } = fixture(t);
	const service = removals(ctx, occupancy);
	const request = removalRequest(session.id, "list-1");
	const preview = async () => {
		const result = await service.handle({
			...request,
			snapshot: await inspectProject([], root, t.signal),
			input: { action: "previewRemove", revision: request.revision, path: target },
		});
		assert.ok(result.previewId);
		return result;
	};
	const confirm = async (previewId: string) =>
		service.handle({
			...request,
			snapshot: await inspectProject([], root, t.signal),
			input: { action: "confirmRemove", revision: request.revision, previewId },
			prior: service.take(session.id, previewId),
		});
	const first = await preview();
	assert.equal(first.ignored, false);
	assert.ok(first.previewId);
	writeFileSync(join(target, "secret"), "preview changed");
	await assert.rejects(confirm(first.previewId), /preview/i);
	await assert.rejects(confirm(first.previewId), /preview/i);
	const second = await preview();
	assert.equal(second.ignored, true);
	assert.ok(second.previewId);
	assert.equal(realpathSync(target), target);
	assert.equal((await confirm(second.previewId)).result, "removed");
	assert.equal(git("-C", root, "branch", "--list", "topic").trim(), "topic");
});

test("directory changes and cold sessions cannot enter the target during removal, even through an alias", async (t) => {
	const { ctx, event, target, alias, occupancy, agent, root } = fixture(t);
	const service = removals(ctx, occupancy);
	const access = (path: string, next: () => Promise<string>) =>
		event("working-directory/access", { agent, path }, next);
	await service.exclusive(target, async () => {
		assert.throws(() => event("session/created", { id: "cold", cwd: alias }), /removal in progress/i);
		await assert.rejects(
			access(alias, async () => assert.fail("entered")),
			/removal in progress/i,
		);
		assert.equal(await access(root, async () => root), root);
	});
	assert.equal(await access(alias, async () => alias), alias);
	await access(target, async () => {
		await assert.rejects(
			service.exclusive(target, async () => assert.fail("removed")),
			/access in progress/i,
		);
		return target;
	});
});

test("archiving a selected tree leaves it in place and a later missing directory blocks work until selection", async (t) => {
	const { root, target, agent, session, ctx, event, openArchive, git } = fixture(t);
	session.cwd = join(target, "nested");
	const service = openArchive();
	ctx.workspaceRegistry.archivedSessionIds.push(session.id);
	const request = { sessionId: session.id };
	await event("workspace/session-archived", request);
	await service.drain();
	assert.equal(realpathSync(target), target);
	assert.equal(service.status(session.id).source, undefined);
	// Simulate a project removing the checkout after the archive completed.
	assert.equal(realpathSync(target), target);
	git("-C", root, "worktree", "remove", target);
	const restarted = openArchive();
	await event("workspace/session-unarchiving", request);
	ctx.workspaceRegistry.archivedSessionIds = [];
	assert.equal(restarted.status(session.id).source, root);
	const step = () => event("agent/pre-step", { agent }, async () => ({ kind: "enter" }));
	assert.deepEqual(await step(), { kind: "reject" });
	await assert.rejects(
		event("working-directory/access", { agent, path: null }, async () =>
			assert.fail("silently moved to original project"),
		),
		/select/i,
	);
	assert.equal(session.cwd, join(target, "nested"));
	session.cwd = root;
	const snapshot = await inspectProject([], root, t.signal);
	await restarted.selected(session.id, snapshot, snapshot.trees[0], root);
	assert.equal(restarted.status(session.id).source, undefined);
	assert.deepEqual(await step(), { kind: "enter" });
});

test("durable ownership never authorizes archive removal after a branch change or with ignored files", async (t) => {
	const { root, target, ctx, event, openArchive, git, session } = fixture(t);
	const other = join(dirname(root), "other");
	git("-C", root, "worktree", "add", "-qb", "other", other);
	const before = openArchive();
	const snapshot = await inspectProject([], root, t.signal);
	for (const tree of snapshot.trees.filter((tree) => !tree.main))
		await before.record(session.id, snapshot, tree);
	writeFileSync(join(target, "secret"), "keep");
	git("-C", other, "branch", "-m", "new-branch");
	const after = openArchive();
	ctx.workspaceRegistry.archivedSessionIds.push(session.id);
	await event("workspace/session-archived", { sessionId: session.id });
	await after.drain();
	const notes = after.status(session.id).archiveNotes?.join("\n") ?? "";
	assert.match(notes, /ignored/i);
	assert.match(notes, /identity|branch/i);
	assert.equal(realpathSync(join(target, "secret")), join(target, "secret"));
	assert.equal(realpathSync(other), other);
});

test("archive reclaims each owned clean worktree, including an unmerged current tree, preserving local branches", async (t) => {
	const { root, target, session, ctx, event, openArchive, git } = fixture(t);
	const other = join(dirname(root), "other");
	git("-C", root, "worktree", "add", "-qb", "other", other);
	const service = openArchive();
	const initial = await inspectProject([], root, t.signal);
	for (const tree of initial.trees.filter((tree) => !tree.main))
		await service.record(session.id, initial, tree);
	git("-C", target, "commit", "--allow-empty", "-qm", "new work");
	const tip = git("-C", target, "rev-parse", "HEAD");
	session.cwd = target;
	ctx.workspaceRegistry.archivedSessionIds.push(session.id);
	assert.equal(realpathSync(target), target);
	assert.equal(realpathSync(other), other);
	await event("workspace/session-archived", { sessionId: session.id });
	await service.drain();
	const after = await inspectProject([], root, t.signal);
	assert.deepEqual(
		after.trees.map((tree) => tree.path),
		[root],
		JSON.stringify(service.status(session.id)),
	);
	assert.equal(after.branches.topic, tip);
	assert.equal(after.branches.other, initial.branches.other);
	assert.equal(service.status(session.id).source, root);
	git("-C", root, "worktree", "add", "-q", target, "topic");
	assert.equal(service.status(session.id).source, root, "a replacement checkout must be explicitly selected");
});

test("a project-accepted deletion remains delegated across sessions and removal of the override", async (t) => {
	const { root, target, session, ctx, event, occupancy, openArchive, git, removalRequest } = fixture(t);
	const script = `const input=JSON.parse(require('node:fs').readFileSync(0,'utf8'))
 console.log(JSON.stringify({...input,ok:true,actions:['previewDelete','delete'],effect:'Project will handle this checkout',status:'accepted'}))`;
	const providers = [{ alias: "project", program: process.execPath, args: ["-e", script], launchDir: root }];
	git("-C", root, "config", "worktrees.deleteProvider", "project");
	const snapshot = await inspectProject(providers, root, t.signal);
	const service = removals(ctx, occupancy);
	const history = openArchive(ctx, providers, service);
	await history.record(session.id, snapshot, snapshot.trees[1]);
	const request = { ...removalRequest("other", "A"), snapshot };
	const { previewId, effect } = await service.handle({
		...request,
		input: { action: "previewRemove", revision: "A", path: target },
	});
	assert.ok(previewId);
	assert.equal(effect, "Project will handle this checkout");
	const result = await service.handle({
		...request,
		prior: service.take(request.sessionId, previewId),
		input: { action: "confirmRemove", revision: "A", previewId },
	});
	assert.equal(result.result, "accepted");
	git("-C", root, "config", "--unset", "worktrees.deleteProvider");
	const restarted = openArchive();
	ctx.workspaceRegistry.archivedSessionIds.push(session.id);
	await event("workspace/session-archived", { sessionId: session.id });
	await restarted.drain();
	assert.match(restarted.status(session.id).archiveNotes?.join("\n") ?? "", /delegated/i);
	assert.equal(realpathSync(target), target);
});

test("unarchiving during a usage check prevents a pending removal from starting", async (t) => {
	const { root, target, session, ctx, event, occupancy, openArchive } = fixture(t);
	const checked = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>();
	const pause: Occupancy = async (...args) => {
		checked.resolve();
		await release.promise;
		return occupancy(...args);
	};
	const service = openArchive(ctx, [], removals(ctx, pause));
	const snapshot = await inspectProject([], root, t.signal);
	await service.record(session.id, snapshot, snapshot.trees[1]);
	ctx.workspaceRegistry.archivedSessionIds.push(session.id);
	const request = { sessionId: session.id };
	await event("workspace/session-archived", request);
	await checked.promise;
	const waiting = event("workspace/session-unarchiving", request);
	release.resolve();
	await waiting;
	assert.equal(realpathSync(target), target);
});

test("cold owners use their durable sandbox mode and fail closed on unknown policy", async (t) => {
	const { root, target, session, ctx, event, openArchive } = fixture(t);
	let mode: string | undefined;
	const cold = {
		...ctx,
		agents: { get: () => undefined },
		sessions: { list: () => [], get: () => undefined },
		sessionQuery: {
			observeSession: async () => ({
				projections: { values: { workingDirectory: target, sandboxMode: mode } },
				[Symbol.dispose]() {},
			}),
		},
	};
	const service = openArchive(cold);
	const snapshot = await inspectProject([], root, t.signal);
	await service.record(session.id, snapshot, snapshot.trees[1]);
	ctx.workspaceRegistry.archivedSessionIds.push(session.id);
	for (mode of [undefined, "read-only", "danger-full-access"]) {
		await event("workspace/session-archived", { sessionId: session.id });
		await service.drain();
		if (mode !== "danger-full-access") assert.equal(realpathSync(target), target);
	}
	assert.equal(service.status(session.id).source, root, JSON.stringify(service.status(session.id)));
});

test("an observation failure retains a known selection while detecting subsequent replacement", async (t) => {
	const { root, target, session, ctx, event, openArchive, git } = fixture(t);
	const host = {
		...ctx,
		sessionQuery: {
			observeSession: async () => {
				throw new Error("Observation failed");
			},
		},
	};
	const service = openArchive(host);
	const snapshot = await inspectProject([], root, t.signal);
	const tree = snapshot.trees[1];
	await service.record(session.id, snapshot, tree);
	session.cwd = target;
	await service.selected(session.id, snapshot, tree, target);
	ctx.workspaceRegistry.archivedSessionIds.push(session.id);
	await event("workspace/session-archived", { sessionId: session.id });
	await service.drain();
	assert.match(service.status(session.id).archiveNotes?.join("\n") ?? "", /Observation failed/);
	assert.equal(realpathSync(target), target);
	assert.equal(service.status(session.id).source, undefined);
	git("-C", root, "worktree", "remove", target);
	assert.equal(service.status(session.id).source, root);
});

test("a missing active checkout before archival still requires explicit recovery and reports why cleanup stopped", async (t) => {
	const { root, target, session, ctx, event, openArchive, git } = fixture(t);
	const service = openArchive();
	const snapshot = await inspectProject([], root, t.signal);
	await service.record(session.id, snapshot, snapshot.trees[1]);
	session.cwd = target;
	assert.equal(realpathSync(target), target);
	git("-C", root, "worktree", "remove", target);
	ctx.workspaceRegistry.archivedSessionIds.push(session.id);
	await event("workspace/session-archived", { sessionId: session.id });
	await service.drain();
	assert.equal(service.status(session.id).source, root);
	assert.ok(service.status(session.id).archiveNotes?.length);
});

test("archiving with a manual-only provider never falls back to Git or the manual action", async (t) => {
	const script = `const input=JSON.parse(require('node:fs').readFileSync(0,'utf8'))
 if(input.action!=='capabilities')process.exit(1)
 console.log(JSON.stringify({...input,ok:true,actions:['previewDelete','delete']}))`;
	const { service, session, target } = await archiveWithProvider(t, "manual", script);
	assert.match(service.status(session.id).archiveNotes?.join("\n") ?? "", /must support archive/i);
	assert.equal(realpathSync(target), target);
});

test("pending previews expire when the session is replaced or changes its directory", async (t) => {
	const { root, target, agent, session, ctx, event, occupancy, removalRequest } = fixture(t);
	const snapshot = await inspectProject([], root, t.signal);
	const service = removals(ctx, occupancy);
	const request = { ...removalRequest(session.id, "A"), snapshot };
	const preview = () =>
		service.handle({ ...request, input: { action: "previewRemove", revision: "A", path: target } });
	const first = await preview();
	assert.ok(first.previewId);
	event("session/created", { id: session.id, cwd: root });
	assert.equal(service.take(session.id, first.previewId), undefined);
	const second = await preview();
	assert.ok(second.previewId);
	await event("working-directory/access", { agent, path: target }, async () => {
		session.cwd = target;
		return target;
	});
	assert.equal(service.take(session.id, second.previewId), undefined);
});

test("unreadable cold session retains the tree and reports why it was skipped", async (t) => {
	const { root, target, session, ctx, event, openArchive } = fixture(t);
	const cold = {
		...ctx,
		sessions: { get: () => undefined },
		sessionQuery: {
			observeSession: async () => {
				throw new Error("Session log unavailable");
			},
		},
	};
	const service = openArchive(cold);
	const snapshot = await inspectProject([], root, t.signal);
	await service.record(session.id, snapshot, snapshot.trees[1]);
	ctx.workspaceRegistry.archivedSessionIds.push(session.id);
	await event("workspace/session-archived", { sessionId: session.id });
	await service.drain();
	assert.match(service.status(session.id).archiveNotes?.join("\n") ?? "", /session log unavailable/i);
	assert.equal(realpathSync(target), target);
});

test("an inconclusive archive call survives restart and removing the provider", async (t) => {
	const script = `const req=JSON.parse(require('fs').readFileSync(0,'utf8'));
 if(req.action==='capabilities')console.log(JSON.stringify({...req,ok:true,actions:['archive']}));
 else console.log('invalid result');`;
	const { root, target, session, event, openArchive, git, service } = await archiveWithProvider(
		t,
		"custom",
		script,
	);
	assert.match(service.status(session.id).archiveNotes?.join("") ?? "", /invalid result/);
	git("-C", root, "config", "--unset", "worktrees.deleteProvider");
	const restarted = openArchive();
	await event("workspace/session-archived", { sessionId: session.id });
	await restarted.drain();
	assert.match(restarted.status(session.id).archiveNotes?.join("") ?? "", /delegated/i);
	assert.equal(realpathSync(target), target);
});
