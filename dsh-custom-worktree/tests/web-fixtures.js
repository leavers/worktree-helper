import { execFileSync, spawn } from "node:child_process";
import { join } from "node:path";

export function startWeb(home, phase, env = {}) {
	return spawn(
		process.execPath,
		[
			join(process.env.DSH_INSTALL_DIR, "lib/bin.js"),
			"web",
			"--patch",
			join(home, "overlay.yml"),
			"--host",
			"127.0.0.1",
			"--port",
			"0",
			"--no-open",
		],
		{
			cwd: home,
			stdio: ["ignore", "pipe", "pipe"],
			env: { HOME: home, PATH: process.env.PATH, DSH_HOME: join(home, ".dsh"), TEST_PHASE: phase, ...env },
		},
	);
}

export async function stopWeb(child, closed) {
	child.kill("SIGTERM");
	const timer = setTimeout(() => child.kill("SIGKILL"), 4000);
	try {
		await closed;
	} finally {
		clearTimeout(timer);
	}
}

export function fixtureGit(home, path = process.env.PATH) {
	const env = { HOME: home, PATH: path, GIT_CONFIG_NOSYSTEM: "1" };
	return (...args) => execFileSync("git", args, { cwd: home, env, stdio: "pipe", encoding: "utf8" }).trim();
}

export function emptyCommit(git, directory, message, author = "Example") {
	git(
		"-C",
		directory,
		"-c",
		`user.name=${author}`,
		"-c",
		"user.email=test@example.org",
		"commit",
		"--allow-empty",
		"-m",
		message,
	);
}
