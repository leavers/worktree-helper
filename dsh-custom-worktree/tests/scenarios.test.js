import assert from "node:assert/strict";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startWeb, stopWeb } from "./web-fixtures.js";

const cli = process.env.DSH_INSTALL_DIR;
const root = fileURLToPath(new URL("../", import.meta.url));

async function prepare(home) {
	const modules = join(home, "node_modules");
	const plugin = join(modules, "dsh-custom-worktree");
	const fixture = join(modules, "dsh-worktree-fixture");
	await mkdir(plugin, { recursive: true });
	await mkdir(fixture);
	await copyFile(join(root, "package.json"), join(plugin, "package.json"));
	const { build } = await import("esbuild");
	await build({
		entryPoints: [join(root, "index.ts")],
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node22",
		outfile: join(plugin, "dist/index.js"),
	});
	await copyFile(join(root, "tests/fixture/package.json"), join(fixture, "package.json"));
	await copyFile(join(root, "tests/scenarios/index.js"), join(fixture, "index.js"));
	const host = createRequire(join(cli, "package.json"));
	const forge = host.resolve("@deepseek-ai/dsh-experimental-forge-bundle/package.json");
	const fromForge = createRequire(forge);
	const bundle = await readFile(join(dirname(forge), "cordis.patch.yml"), "utf8");
	await mkdir(join(modules, "@deepseek-ai"));
	for (const [, name] of bundle.matchAll(/name: '(@deepseek-ai\/[^']+)'/g))
		await symlink(dirname(fromForge.resolve(`${name}/package.json`)), join(modules, name));
	const patch = await readFile(join(root, "cordis.patch.yml"), "utf8");
	await writeFile(
		join(home, "overlay.yml"),
		`${bundle}\n${patch}\n- insert:\n    - id: worktree-fixture\n      name: dsh-worktree-fixture\n`,
	);
}

async function boot(home, phase) {
	const child = startWeb(home, phase, { GIT_CONFIG_NOSYSTEM: "1" });
	const closed = once(child, "close");
	const result = Promise.withResolvers();
	const stop = () => result.reject(new Error("DSH scenario interrupted"));
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	const timeout = setTimeout(() => result.reject(new Error("Timed out waiting for DSH")), 45000);
	let log = "";
	for (const input of [child.stdout, child.stderr]) {
		createInterface({ input }).on("line", (line) => {
			if (line.startsWith("SCENARIO ")) result.resolve(line.slice("SCENARIO ".length));
			else log = `${log}${line.replace(/\?token=\S+/g, "")}\n`.slice(-3000);
		});
	}
	closed.then(() => result.reject(new Error("DSH exited early")), result.reject);
	try {
		const message = await result.promise;
		if (message !== "ok") throw new Error(JSON.parse(message));
	} catch (error) {
		throw new Error(`${phase}: ${error.message}\n${log}`);
	} finally {
		clearTimeout(timeout);
		try {
			await stopWeb(child, closed);
		} finally {
			process.off("SIGINT", stop);
			process.off("SIGTERM", stop);
		}
	}
}

test(
	"DSH resumes first messages once, honors Forge requests and reclaims only clean owned checkouts",
	{ skip: !cli && "Set DSH_INSTALL_DIR to the DSH CLI package" },
	async () => {
		const home = await mkdtemp(join(await realpath(tmpdir()), "worktree-scenarios-"));
		try {
			await prepare(home);
			await boot(home, "fail");
			await boot(home, "recover");
			await boot(home, "reopen");
		} finally {
			assert.equal(await realpath(home), home);
			await rm(home, { recursive: true });
		}
	},
);
