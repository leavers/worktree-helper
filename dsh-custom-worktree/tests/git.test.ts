import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { commitRemoval, createTree, gitRoot, inspectProject, previewRemoval, readBranch } from "../git.ts";
import { request } from "../provider.ts";
import type { Provider } from "../types.ts";

function fixture(t: TestContext) {
	const parent = realpathSync(tmpdir());
	const base = mkdtempSync(join(parent, "git-engine-"));
	t.after(() => {
		assert.equal(dirname(realpathSync(base)), parent);
		assert.equal(realpathSync(base), base);
		rmSync(base, { recursive: true });
	});
	const main = join(base, "main repo");
	const git = (cwd: string, ...args: string[]) =>
		execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			env: { PATH: "/usr/bin:/bin", HOME: base, GIT_CONFIG_NOSYSTEM: "1", LANG: "C" },
		}).trimEnd();
	git(base, "init", "-q", "-b", "main", main);
	git(main, "config", "user.name", "Test");
	git(main, "config", "user.email", "test@example.invalid");
	writeFileSync(join(main, "tracked"), "original");
	writeFileSync(join(main, ".gitignore"), "ignored\n");
	git(main, "add", ".");
	git(main, "commit", "-qm", "initial");
	const head = git(main, "rev-parse", "HEAD");
	const other = join(base, "外部\ncheckout");
	git(main, "worktree", "add", "-q", "-b", "dropped/demo", other, head);
	return { main, base, git, other, head, signal: t.signal };
}

test("discovers nested paths, lists registered worktrees and pins local branch tips", async (t) => {
	const { main, base, git, other, head, signal } = fixture(t);
	const sub = join(other, "docs");
	mkdirSync(sub);
	git(main, "worktree", "lock", "--reason", "parked", other);
	await assert.rejects(gitRoot(base, signal));
	assert.equal(await readBranch(sub, signal), "dropped/demo");
	const state = await inspectProject([], sub, signal);
	assert.equal(state.root, other);
	assert.equal(state.commonDir, join(main, ".git"));
	assert.equal(state.createRoot, join(main, ".agents/worktrees"));
	assert.equal(state.branches["dropped/demo"], head);
	assert.deepEqual(
		state.trees.map((tree) => [tree.path, tree.main, tree.locked, tree.lockReason, tree.stamp.length]),
		[
			[main, true, false, undefined, 2],
			[other, false, true, "parked", 2],
		],
	);
});

test("distinguishes ignored files from dirty and potentially hidden tracked changes", async (t) => {
	const { main, other, git, signal } = fixture(t);
	const current = async () => (await inspectProject([], main, signal)).trees[1];
	writeFileSync(join(other, "ignored"), "secret");
	const ignored = await current();
	assert.equal(ignored.ignored, true);
	assert.equal(ignored.dirty, false);
	git(other, "update-index", "--assume-unchanged", "tracked");
	writeFileSync(join(other, "tracked"), "changed");
	assert.equal((await current()).dirty, true);
	git(other, "update-index", "--no-assume-unchanged", "tracked");
	git(other, "update-index", "--skip-worktree", "tracked");
	assert.equal((await current()).dirty, true);
	git(other, "update-index", "--no-skip-worktree", "tracked");
	writeFileSync(join(other, "extra"), "untracked");
	assert.equal((await current()).modifiedCount, 2);
});

test("uses the main checkout to resolve configured pools and rejects redirects into Git metadata", async (t) => {
	const { main, base, other, git, signal } = fixture(t);
	const inspect = () => inspectProject([], other, signal);
	git(main, "config", "gtr.worktrees.dir", "../fallback");
	assert.equal((await inspect()).createRoot, join(base, "fallback"));
	symlinkSync(base, join(main, "link"));
	git(main, "config", "worktrees.dir", "link/new");
	assert.equal((await inspect()).createRoot, join(base, "new"));
	git(main, "config", "worktrees.dir", join(main, ".git", "objects"));
	assert.match((await inspect()).createError ?? "", /Git/);
	git(main, "config", "worktrees.dir", "bad-link/new");
	symlinkSync("missing", join(main, "bad-link"));
	assert.ok((await inspect()).createError);
	git(main, "config", "--unset", "worktrees.dir");
	git(main, "config", "--unset", "gtr.worktrees.dir");
	symlinkSync(base, join(main, ".agents"));
	assert.ok((await inspect()).createError);
});

test("only direct local aliases select trusted providers and each action fails independently", async (t) => {
	const { main, base, git, signal } = fixture(t);
	const provider: Provider = { alias: "helper", program: process.execPath, args: [], launchDir: base };
	const inspect = (providers = [provider]) => inspectProject(providers, main, signal);
	writeFileSync(join(main, "config"), "[worktrees]\n createProvider = helper\n");
	git(main, "config", "include.path", join(main, "config"));
	git(main, "config", "worktrees.deleteProvider", "helper");
	const state = await inspect();
	assert.equal(state.createProvider, undefined);
	assert.deepEqual(state.deleteProvider, provider);
	git(main, "config", "worktrees.createProvider", "/bin/bash");
	assert.ok((await inspect()).createError);
	assert.equal((await inspect()).deleteError, undefined);
	git(main, "config", "worktrees.createProvider", "helper");
	assert.ok((await inspect([])).createError);
	assert.ok((await inspect([provider, provider])).deleteError);
	assert.ok((await inspect([{ ...provider, program: "relative" }])).createError);
	git(main, "config", "--add", "worktrees.createProvider", "helper");
	assert.ok((await inspect()).createError);
});

test("creates a new branch at the pinned commit, rejecting conflicts and stale paths before writing", async (t) => {
	const { main, base, other, git, signal, head } = fixture(t);
	git(main, "config", "worktrees.dir", "../pool");
	git(main, "commit", "--allow-empty", "-qm", "later");
	const state = await inspectProject([], main, signal);
	const create = (branch: string, commit = head) =>
		createTree(state, { branch, commit, signal, recheck() {} });
	const created = await create("ui/new");
	assert.equal(created.path, join(base, "pool/ui-new"));
	assert.equal(created.head, head);
	assert.equal(await readBranch(created.path, signal), "ui/new");
	await assert.rejects(create("ui/new"), { conflict: true });
	await assert.rejects(create("ui-new"), { conflict: true });
	await assert.rejects(create("dropped/demo"), { conflict: true });
	await assert.rejects(create("../malformed"));
	await assert.rejects(create("invalid", "HEAD"));
	assert.equal(await readBranch(other, signal), "dropped/demo");
	git(main, "config", "worktrees.dir", "../other");
	await assert.rejects(create("stale"));
	assert.equal((await inspectProject([], main, signal)).branches.stale, undefined);
});

test("creation keeps the original branch if the caller reuses its options during validation", async (t) => {
	const { main, head, signal } = fixture(t);
	const state = await inspectProject([], main, signal);
	const options = { branch: "first", commit: head, signal, recheck() {} };
	const pending = createTree(state, options);
	options.branch = "second";
	const created = await pending;
	assert.equal(await readBranch(created.path, signal), "first");
});

test("never follows a dangling branch when creating a worktree", async (t) => {
	const { main, git, signal, head } = fixture(t);
	git(main, "symbolic-ref", "refs/heads/dangling", "refs/heads/unborn");
	const state = await inspectProject([], main, signal);
	await assert.rejects(createTree(state, { branch: "dangling", commit: head, signal, recheck() {} }));
	assert.equal(git(main, "branch", "--list", "unborn"), "");
	assert.equal(git(main, "symbolic-ref", "refs/heads/dangling"), "refs/heads/unborn");
});

test("manual removal keeps unmerged branches, requires a fresh preview and distinguishes archive", async (t) => {
	const { main, other, git, signal } = fixture(t);
	git(other, "commit", "--allow-empty", "-qm", "unmerged");
	const inspect = () => inspectProject([], main, signal);
	const state = await inspect();
	const target = state.trees[1];
	const preview = await previewRemoval(state, target, signal);
	const removal = { tree: target, preview, signal, recheck() {} };
	await assert.rejects(commitRemoval(state, { ...removal, protectedRoots: [join(other, "nested")] }));
	writeFileSync(join(other, "ignored"), "artifact");
	await assert.rejects(commitRemoval(state, { ...removal, protectedRoots: [] }));
	const next = await inspect();
	await assert.rejects(previewRemoval(next, next.trees[1], signal, true));
	const updated = await previewRemoval(next, next.trees[1], signal);
	assert.match(updated.effect, /忽略/);
	const outcome = await commitRemoval(next, {
		tree: next.trees[1],
		preview: updated,
		protectedRoots: [],
		signal,
		recheck() {},
	});
	assert.equal(outcome.result, "removed");
	const after = await inspect();
	assert.equal(after.trees.length, 1);
	assert.equal(after.branches["dropped/demo"], target.head);
});

test("removal verifies the confirmed tree even if the caller selects another one", async (t) => {
	const { main, signal } = fixture(t);
	const state = await inspectProject([], main, signal);
	const tree = state.trees[1];
	const preview = await previewRemoval(state, tree, signal);
	const options = { tree, preview, protectedRoots: [], signal, recheck() {} };
	const pending = commitRemoval(state, options);
	options.tree = state.trees[0];
	assert.equal((await pending).result, "removed");
	assert.deepEqual(
		(await inspectProject([], main, signal)).trees.map((item) => item.path),
		[main],
	);
});

test("provider removal cannot claim success when the branch disappears", async (t) => {
	const { main, base, git, signal } = fixture(t);
	git(main, "config", "worktrees.deleteProvider", "custom");
	const script = `const req=JSON.parse(require('fs').readFileSync(0,'utf8'));
 if(req.action==='delete'){
 const git=(...args)=>require('child_process').execFileSync('git',['-C',req.source,...args]);
 git('worktree','remove','--',req.path);
 git('branch','-d','--',req.branch);
 }
 console.log(JSON.stringify({protocol:req.protocol,ok:true,actions:['previewDelete','delete'],effect:'Keep the branch',status:'removed',path:req.path,branch:req.branch}))`;
	const state = await inspectProject(
		[{ alias: "custom", program: process.execPath, launchDir: base, args: ["-e", script] }],
		main,
		signal,
	);
	const tree = state.trees[1];
	const preview = await previewRemoval(state, tree, signal);
	const result = await commitRemoval(state, { tree, preview, protectedRoots: [], signal, recheck() {} });
	assert.equal(git(main, "branch", "--list", "dropped/demo"), "");
	assert.equal(result.result, "unknown");
});

test("allow a retry only on an explicit provider refusal and unchanged Git state", async (t) => {
	const { main, base, git, signal, head } = fixture(t);
	git(main, "config", "worktrees.createProvider", "custom");
	const script = `const req=JSON.parse(require('fs').readFileSync(0,'utf8'));
 if(req.action==='capabilities') console.log(JSON.stringify({protocol:req.protocol,ok:true,actions:['create']}));
 else {
 if(req.branch==='late') require('child_process').execFileSync('git',['-C',req.source,'branch',req.branch]);
 console.log(JSON.stringify({protocol:req.protocol,ok:false,error:'busy',notStarted:req.branch!=='uncertain'}));process.exitCode=1;}`;
	const state = await inspectProject(
		[{ alias: "custom", program: process.execPath, launchDir: base, args: ["-e", script] }],
		main,
		signal,
	);
	for (const name of ["busy", "uncertain", "late"])
		await assert.rejects(
			createTree(state, { branch: name, commit: head, signal, recheck() {} }),
			(e: Error & { indeterminate?: boolean }) =>
				e.message.includes("busy") && !!e.indeterminate === (name !== "busy"),
		);
});

test("contradictory create results never authorize selecting an existing tree", async (t) => {
	const { main, base, signal } = fixture(t);
	const state = await inspectProject([], main, signal);
	const fields = { path: join(base, "topic"), branch: "topic" };
	for (const ok of [false, true]) {
		const reply = {
			protocol: "worktree-provider/1",
			ok,
			error: "busy",
			...fields,
			notStarted: true,
			created: fields,
		};
		const program = {
			alias: "custom",
			program: process.execPath,
			launchDir: base,
			args: ["-e", `console.log(JSON.stringify(${JSON.stringify(reply)}));process.exitCode=${ok ? 0 : 1}`],
		};
		await assert.rejects(request(program, state, { action: "create", fields, signal }), /conflicting/i);
	}
});
