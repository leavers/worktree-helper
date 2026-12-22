import { spawn } from "node:child_process";

/** Execution limits and cancellation apply to the entire process group. */
interface RunOptions {
	cwd: string;
	signal: AbortSignal;
	input?: string;
	timeout?: number;
}

/** Run a one-shot program with bounded I/O and a clean environment that excludes session overrides. */
export async function run(
	program: string,
	args: string[],
	{ cwd, signal, input, timeout = 10_000 }: RunOptions,
) {
	signal.throwIfAborted();
	const limit = input ? 1024 * 1024 : 16 * 1024 * 1024;
	if (input && Buffer.byteLength(input) > limit) throw new Error("Provider input too large");
	const env = {
		PATH: "/usr/bin:/bin",
		HOME: process.env.HOME,
		XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
		LANG: "C.UTF-8",
		GIT_OPTIONAL_LOCKS: "0",
		GIT_TERMINAL_PROMPT: "0",
		GIT_NO_LAZY_FETCH: "1",
		PYTHONNOUSERSITE: "1",
		PYTHONSAFEPATH: "1",
		PYTHONDONTWRITEBYTECODE: "1",
	};
	const chunks: Buffer[] = [];
	let diagnostics = 0;
	const code = await new Promise<number | null>((resolve, reject) => {
		const child = spawn(program, args, { cwd, env, detached: true, stdio: "pipe" });
		let failure: unknown;
		let output = 0;
		/** Kill descendants even on normal exit so inherited pipes cannot keep the request open. */
		function stopGroup() {
			if (!child.pid) return;
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ESRCH") failure = error;
			}
		}
		/** Terminate once and let the close handler report the failure after cleanup. */
		function stop(error: unknown) {
			if (failure) return;
			failure = error;
			stopGroup();
			for (const stream of child.stdio) stream?.destroy();
		}
		const abort = () => stop(signal.reason || new Error("Worktree operation cancelled"));
		signal.addEventListener("abort", abort, { once: true });
		const timer = setTimeout(() => stop(new Error("Worktree operation timed out")), timeout);
		child.on("error", stop);
		child.once("exit", stopGroup);
		for (const stream of child.stdio) stream?.on("error", stop);
		child.stdout.on("data", (chunk: Buffer) => {
			output += chunk.length;
			if (output > limit) stop(new Error("Worktree output too large"));
			else chunks.push(chunk);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			diagnostics += chunk.length;
			if (diagnostics > 65536) stop(new Error("Worktree diagnostics too large"));
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			signal.removeEventListener("abort", abort);
			if (failure) reject(failure);
			else resolve(code);
		});
		child.stdin.end(input);
	});
	return { code, diagnostics, text: new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)) };
}

/** Preserve Git's exit status and diagnostic byte count for callers that distinguish absent and invalid data. */
export async function command(cwd: string, signal: AbortSignal, ...args: string[]) {
	return run("git", ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], {
		cwd,
		signal,
		timeout: args[0] === "worktree" && args[1] !== "list" ? 60_000 : 10_000,
	});
}

/** Require success and strip only Git's final newline so path whitespace survives. */
export async function git(cwd: string, signal: AbortSignal, ...args: string[]) {
	const { code, text } = await command(cwd, signal, ...args);
	if (code !== 0) throw new Error(`Git ${args[0]} failed in ${cwd}`);
	return text.replace(/\n$/, "");
}
