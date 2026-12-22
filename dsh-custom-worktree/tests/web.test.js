import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { emptyCommit, fixtureGit, startWeb, stopWeb } from "./web-fixtures.js";

const cli = process.env.DSH_INSTALL_DIR;
const root = process.env.WORKTREE_PACKAGE || fileURLToPath(new URL("../", import.meta.url));
const clean = (text) => text.replace(/\?token=\S+/g, "");
async function boot(home, phase, setCreateRoot) {
	const child = startWeb(home, phase);
	const exit = once(child, "exit");
	let log = "";
	for (const stream of [child.stdout, child.stderr])
		stream.on("data", (bytes) => {
			log += bytes;
		});
	try {
		const deadline = Date.now() + 20000;
		let ready = false;
		while (Date.now() < deadline && child.exitCode == null) {
			const url = log.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=\S+/)?.[0];
			if (url && !ready) {
				ready = true;
				await writeFile(join(home, `${phase}.ready`), "");
			}
			const result = log.match(/^TEST_RESULT (.+)$/m);
			if (url && result) {
				const data = JSON.parse(result[1]);
				assert.ifError(data.error);
				await (await import("./ui.js")).inspectUI(url, home, phase, setCreateRoot);
				return data;
			}
			await delay(100);
		}
		throw new Error("Web startup failed");
	} catch (err) {
		throw new Error(clean(`${err.stack}\n${log.slice(-3500)}`));
	} finally {
		await stopWeb(child, exit);
	}
}

async function preparePlugins(home) {
	const modules = join(home, "node_modules");
	await mkdir(modules);
	await symlink(fileURLToPath(new URL("./fixture", import.meta.url)), join(modules, "dsh-worktree-fixture"));
	await symlink(root, join(modules, "dsh-custom-worktree"));
	const forge = await realpath(join(cli, "../dsh-experimental-forge-bundle"));
	const bundle = await readFile(join(forge, "cordis.patch.yml"), "utf8");
	await mkdir(join(modules, "@deepseek-ai"));
	for (const [, name] of bundle.matchAll(/name: '(@deepseek-ai\/[^']+)'/g))
		await symlink(await realpath(join(forge, "../../", name)), join(modules, name));
	const patch = await readFile(join(root, "cordis.patch.yml"), "utf8");
	await writeFile(
		join(home, "overlay.yml"),
		`${bundle}\n${patch}- insert:\n    - id: worktree-fixture\n      name: dsh-worktree-fixture\n`,
	);
}

async function prepareRepository(home, git) {
	git("init", "-b", "main", "main");
	emptyCommit(git, "main", "seed");
	git("-C", "main", "config", "worktrees.dir", "../pool");
	await mkdir(join(home, "pool"));
	await mkdir(join(home, "notes"));
	git("-C", "main", "worktree", "add", "-b", "outside", "../outside");
	await mkdir(join(home, "outside/nested"));
	emptyCommit(git, "outside", "alternative base");
	git("-C", "main", "worktree", "add", "-b", "discard", "../pool/discard");
	emptyCommit(git, "pool/discard", "unmerged");
	const tip = git("-C", "pool/discard", "rev-parse", "HEAD");
	await mkdir(join(home, "main/.git/info"), { recursive: true });
	await writeFile(join(home, "main/.git/info/exclude"), "cache.tmp\n");
	await writeFile(join(home, "pool/discard/cache.tmp"), "ignored by Git");
	return tip;
}

test(
	"a Web session creates, enters and returns across a Host restart",
	{
		skip:
			!process.env.WORKTREE_CHROMIUM &&
			process.env.npm_lifecycle_event !== "test:web" &&
			"Run pnpm test:web with DSH_INSTALL_DIR and WORKTREE_CHROMIUM",
	},
	async () => {
		for (const path of [cli, process.env.WORKTREE_CHROMIUM]) assert.ok(path && isAbsolute(path));
		const home = await mkdtemp(join(await realpath(tmpdir()), "worktree-web-"));
		try {
			await preparePlugins(home);
			const git = fixtureGit(home);
			const tip = await prepareRepository(home, git);
			await boot(home, "seed", (dir) => git("-C", "main", "config", "worktrees.dir", dir));
			assert.equal(git("-C", "main", "rev-parse", "refs/heads/discard"), tip);
			await assert.rejects(realpath(join(home, "pool/discard")), { code: "ENOENT" });
			assert.equal(git("-C", "pool/fix-selector", "branch", "--show-current"), "fix/selector");
			assert.equal(
				git("-C", "pool/fix-selector", "rev-parse", "HEAD"),
				git("-C", "outside", "rev-parse", "HEAD"),
			);
			assert.equal((await boot(home, "restore")).cwd, join(home, "pool/fix-selector"));
		} finally {
			assert.equal(await realpath(home), home);
			await rm(home, { recursive: true });
		}
	},
);
