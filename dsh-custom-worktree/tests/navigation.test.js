import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { navigation } from "../host/navigation.ts";

function stamp(path) {
	const { dev, ino, birthtimeNs } = statSync(path, { bigint: true });
	return `${dev}:${ino}:${birthtimeNs}`;
}

function session(t) {
	const base = mkdtempSync(join(realpathSync(tmpdir()), "worktree-navigation-"));
	t.after(() => rmSync(base, { recursive: true }));
	const commonDir = join(base, "A", ".git");
	const trees = ["A", "B", "C"].map((branch) => {
		const path = join(base, branch);
		const gitDir = branch === "A" ? commonDir : join(commonDir, "worktrees", branch);
		mkdirSync(path);
		mkdirSync(gitDir, { recursive: true });
		const head = "1".repeat(40);
		const identity = [path, branch, head, gitDir, stamp(path), stamp(gitDir)];
		return {
			path,
			branch,
			head,
			gitDir,
			identity,
			stamp: identity.slice(4),
			unavailable: false,
		};
	});
	const [a, b, c] = trees.map((tree) => tree.path);
	const nested = join(a, "sub directory");
	mkdirSync(nested);
	const rows = new Map();
	const table = { get: (key) => rows.get(key), put: async (key, row) => rows.set(key, row) };
	const state = { cwd: nested };
	const open = (options = {}) =>
		navigation({
			table,
			trees,
			commonDir,
			sessionId: "session",
			cwd: state.cwd,
			root: state.cwd === nested ? a : state.cwd,
			setCwd: async (path) => {
				state.cwd = path;
				return path;
			},
			...options,
		});
	return { a, b, c, nested, state, trees, open, table };
}

test("reopening after each move returns through B to the original subdirectory of A", async (t) => {
	const { a, b, c, nested, open, state } = session(t);
	const first = await open();
	assert.equal(first.back, undefined);
	assert.equal(typeof first.revision, "string");
	assert.equal(await first.move("enter", a), nested);
	assert.equal((await open()).revision, first.revision);
	await (await open()).move("enter", b);
	assert.notEqual((await open()).revision, first.revision);
	await (await open()).move("enter", c);
	assert.equal((await open({ sessionId: "copy" })).back, undefined);
	assert.deepEqual((await open()).back, { path: b, valid: true });
	await (await open()).move("back");
	assert.equal(state.cwd, b);
	assert.deepEqual((await open()).back, { path: nested, valid: true });
	await (await open()).move("back");
	assert.equal(state.cwd, nested);
	assert.equal((await open()).back, undefined);
});

test("after losing the final write, recover enter and back exactly once without moving again", async (t) => {
	const { b, c, nested, state, open, table } = session(t);
	await (await open()).move("enter", b);
	const crash = async (path) => {
		state.cwd = path;
		table.put = async () => {
			throw new Error("disk full");
		};
		return path;
	};
	const put = table.put;
	for (const [action, path, expected, back] of [
		["enter", c, c, b],
		["back", undefined, b, nested],
	]) {
		await assert.rejects((await open({ setCwd: crash })).move(action, path), /disk full/);
		assert.equal(state.cwd, expected);
		table.put = put;
		const recovered = await open({ setCwd: assert.fail });
		assert.deepEqual(recovered.back, { path: back, valid: true });
		assert.equal((await open()).revision, recovered.revision);
	}
	await (await open()).move("back");
	assert.equal((await open()).back, undefined);
});

test("failed back keeps its source, pauses on external moves, then cancels the intent there", async (t) => {
	const { b, c, nested, state, open } = session(t);
	await (await open()).move("enter", b);
	const failed = await open({
		setCwd: async () => {
			throw new Error("busy");
		},
	});
	await assert.rejects(failed.move("back"), /busy/);
	state.cwd = c;
	await assert.rejects(open(), /directory/);
	state.cwd = b;
	assert.equal((await open()).back.path, nested);
	state.cwd = nested;
	await assert.rejects(open(), /directory/);
	state.cwd = b;
	await (await open()).move("back");
	assert.equal(state.cwd, nested);
});

test("registered checkouts stay selectable after a project rename, unavailable ones cannot be selected", async (t) => {
	const { a, b, trees, open } = session(t);
	trees[1].branch = "dropped/old";
	await (await open()).move("enter", b);
	trees[0].unavailable = true;
	const nav = await open();
	assert.equal(nav.back.valid, false);
	await assert.rejects(nav.move("enter", a), /unavailable/);
});

test("a replaced Git directory must be skipped, a renamed branch and new commit remain valid", async (t) => {
	const { b, c, nested, trees, state, open } = session(t);
	await (await open()).move("enter", b);
	await (await open()).move("enter", c);
	const [first, second] = trees;
	first.identity[1] = first.branch = "renamed";
	first.identity[2] = first.head = "2".repeat(40);
	renameSync(second.gitDir, `${second.gitDir}.old`);
	mkdirSync(second.gitDir);
	second.identity[5] = second.stamp[1] = stamp(second.gitDir);
	const nav = await open({ setCwd: assert.fail });
	assert.deepEqual(nav.back, { path: b, valid: false });
	assert.ok(nav.warning);
	await assert.rejects(nav.move("back"), /unavailable/);
	await nav.move("skip");
	assert.equal(state.cwd, c);
	assert.deepEqual((await open()).back, { path: nested, valid: true });
	await assert.rejects((await open()).move("skip"), /valid/);
	await (await open()).move("back");
	assert.equal(state.cwd, nested);
});

test("opaque provider identities do not mask replaced subdirectories or checkout directories", async (t) => {
	const { b, c, nested, open, trees } = session(t);
	for (const tree of trees) tree.identity = ["opaque token"];
	await (await open()).move("enter", b);
	trees[0].identity = ["changed token"];
	assert.equal((await open()).back.valid, true);
	renameSync(nested, `${nested}.old`);
	assert.equal((await open()).back.valid, false);
	mkdirSync(nested);
	assert.equal((await open()).back.valid, false);
	await (await open()).move("enter", c);
	renameSync(b, `${b}.old`);
	mkdirSync(b);
	await assert.rejects((await open()).move("enter", b), /unavailable/);
	trees[1].stamp[0] = stamp(b);
	assert.equal((await open()).back.valid, false);
});

test("revalidate the target after writing intent and before setting the working directory", async (t) => {
	const { b, c, nested, state, open, table } = session(t);
	await (await open()).move("enter", b);
	const nav = await open();
	const put = table.put;
	table.put = async (...args) => {
		await put(...args);
		renameSync(nested, `${nested}.old`);
		symlinkSync(c, nested);
		table.put = put;
	};
	await assert.rejects(nav.move("back"), /unavailable/);
	assert.equal(state.cwd, b);
	assert.equal((await open()).back.valid, false);
});

test("a stale view cannot overwrite another move and failed intent writes never move cwd", async (t) => {
	const { b, c, nested, state, open, table } = session(t);
	const stale = await open();
	const full = await open({
		table: {
			...table,
			put: async () => {
				throw new Error("disk full");
			},
		},
	});
	await assert.rejects(full.move("enter", b), /disk full/);
	assert.equal(state.cwd, nested);
	await (await open()).move("enter", b);
	await assert.rejects(stale.move("enter", c), /changed/);
	assert.equal(state.cwd, b);
	assert.equal((await open()).back.path, nested);
});

test("do not replay or overwrite a pending move from the wrong revision", async (t) => {
	const { b, open, table } = session(t);
	const crash = await open({
		setCwd: async () => {
			throw new Error("interrupted");
		},
	});
	await assert.rejects(crash.move("enter", b), /interrupted/);
	const corrupted = {
		get(key) {
			const record = JSON.parse(table.get(key).json);
			record.pending.revision = -1;
			return { json: JSON.stringify(record) };
		},
		put: assert.fail,
	};
	await assert.rejects(open({ table: corrupted }), /invalid/i);
	await assert.rejects(open({ table: corrupted, root: b, cwd: b }), /invalid/i);
});

test("check storage before creation without changing revision, pass expected root for every switch", async (t) => {
	const { a, b, nested, state, open, table } = session(t);
	const calls = [];
	const setCwd = async (path, root) => {
		calls.push([path, root]);
		state.cwd = path;
		return path;
	};
	const nav = await open({ setCwd });
	const put = table.put;
	table.put = async () => {
		throw new Error("read-only");
	};
	await assert.rejects(nav.checkWritable(), /read-only/);
	table.put = put;
	await nav.checkWritable();
	assert.equal((await open()).revision, nav.revision);
	await nav.move("enter", b);
	await (await open({ setCwd })).move("back");
	assert.deepEqual(calls, [
		[b, b],
		[nested, a],
	]);
});

test("a different directory returned by the host cannot finalize a move", async (t) => {
	const { b, nested, open } = session(t);
	await (await open()).move("enter", b);
	const nav = await open({ setCwd: async () => b });
	await assert.rejects(nav.move("back"), /directory/);
	assert.deepEqual((await open()).back, { path: nested, valid: true });
});

test("after skipping B in A to B to A, interrupted back within A recovers to its subdirectory", async (t) => {
	const { a, b, nested, state, open, trees } = session(t);
	await (await open()).move("enter", b);
	await (await open()).move("enter", a);
	trees[1].unavailable = true;
	await (await open()).move("skip");
	const nav = await open({
		setCwd: async (path) => {
			state.cwd = path;
			throw new Error("interrupted");
		},
	});
	await assert.rejects(nav.move("back"), /interrupted/);
	assert.equal(state.cwd, nested);
	assert.equal((await open()).back, undefined);
});

test("old two-part stamps still support return after upgrading", async (t) => {
	const { open, b, nested, table } = session(t);
	await (await open()).move("enter", b);
	const read = table.get;
	table.get = (key) => ({ json: read(key).json.replace(/(\d+:\d+):\d+/g, "$1") });
	assert.deepEqual((await open()).back, { path: nested, valid: true });
});
