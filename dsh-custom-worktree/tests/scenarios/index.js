import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const inject = [
	"agents",
	"workspaceRegistry",
	"workingDirectory",
	"llm",
	"sandboxPolicy",
	"typertGateway",
	"appReady",
	"customWorktree",
	"forgePanel",
];
export function apply(ctx) {
	const { HOME, DSH_HOME, TEST_PHASE } = process.env;
	if (!TEST_PHASE || HOME !== process.cwd() || DSH_HOME !== join(HOME, ".dsh")) return;
	ctx.effect(() =>
		ctx.appReady.onReady(() => {
			run(ctx, HOME, TEST_PHASE).then(
				() => console.log("SCENARIO ok"),
				(error) => console.log(`SCENARIO ${JSON.stringify(error.stack ?? String(error))}`),
			);
		}),
	);
}

function setup(ctx, home) {
	const { LlmAdapter, createUserMessage } = createRequire(process.argv[1])("@deepseek-ai/dsh-llm");
	const calls = [];
	const agentOptions = { provider: "test-worktrees", model: "test-only" };
	class Local extends LlmAdapter {
		async *stream(request) {
			const text = request.purpose === "worktree-name" ? "fix/sidebar" : "Ready";
			// DSH also requests session titles and the plugin suggests a branch.
			if (!request.purpose)
				calls.push({
					id: request.sessionId,
					cwd: ctx.workingDirectory.get(ctx.agents.get(request.sessionId).session),
				});
			yield { type: "block-start", index: 0, blockType: "text" };
			yield { type: "text-delta", index: 0, text };
			yield { type: "block-end", index: 0, block: { type: "text", text } };
			yield { type: "finish", reason: { kind: "stop" } };
		}
	}
	ctx.llm.registerAdapter([agentOptions.provider], new Local());
	const main = join(home, "main");
	const git = (...args) => execFileSync("git", args, { cwd: main, stdio: "pipe", encoding: "utf8" }).trim();
	const peer = {
		id: "fixture",
		ctx,
		principal: { kind: "owner" },
		signal: AbortSignal.timeout(40000),
		interactions: "none",
	};
	const invoke = (agent, input) =>
		ctx.typertGateway.invoke({
			peer,
			namespace: "customWorktree",
			method: "run",
			args: { agentId: agent.id, input },
		});
	async function action(agent, name, fields = {}) {
		const input = { action: name, ...fields };
		if (name !== "list") input.revision = (await action(agent, "list")).revision;
		const result = await invoke(agent, input);
		assert.ok(!result.error, `${agent.id}/${name}: ${result.error}`);
		return result;
	}
	return { ctx, main, agentOptions, createUserMessage, calls, action, invoke, peer, git };
}

async function reopen({ ctx, main, agentOptions, createUserMessage, calls, action }) {
	const { agent } = await ctx.agents.resume({ resumeSessionId: "retry", agentOptions });
	const state = await action(agent, "list");
	assert.equal(state.restore, true);
	const missing = ctx.workingDirectory.get(agent.session);
	assert.equal(existsSync(missing), false);
	// A client can submit a task while the restored session still needs a checkout.
	const pending = createUserMessage({
		source: { kind: "user" },
		content: [{ type: "text", text: "Continue the sidebar work" }],
	});
	agent.followup(pending);
	await agent.whenIdle();
	assert.deepEqual(calls, []);
	assert.equal(ctx.workingDirectory.get(agent.session), missing);
	assert.deepEqual(agent.inbox.nextTurn, [pending]);
	await action(agent, "enter", { path: main });
	await agent.whenIdle();
	assert.equal(ctx.workingDirectory.get(agent.session), main);
	assert.equal((await action(agent, "list")).restore, false);
	assert.deepEqual(calls, [{ id: agent.id, cwd: main }]);
	assert.equal(agent.inbox.nextTurn.length, 0);
	assert.equal(agent.session.deriveMessages().filter((message) => message.id === pending.id).length, 1);
}

async function failCreation({ ctx, main, agentOptions, createUserMessage, calls, action, peer, git }) {
	execFileSync("git", ["init", "-b", "main", main], { stdio: "pipe" });
	await writeFile(join(main, ".gitignore"), "*.cache\n");
	git("add", ".gitignore");
	git("-c", "user.name=Example", "-c", "user.email=test@example.org", "commit", "-m", "seed");
	await ctx.workspaceRegistry.create(main, "Example");
	for (const sessionId of ["retry", "original", "cancel"]) {
		const { agent } = await ctx.agents.create({ sessionId, meta: { cwd: main }, agentOptions });
		await action(agent, "arm", { enabled: true, base: "HEAD" });
		// Change the project after arming so creation fails during the real first turn.
		git("config", "worktrees.createProvider", "unbound");
		const message = createUserMessage({
			source: { kind: "user" },
			content: [{ type: "text", text: "Fix the sidebar" }],
		});
		agent.followup(message);
		await agent.whenIdle();
		const { first } = await action(agent, "list");
		assert.equal(first.phase, "failed", JSON.stringify(first));
		assert.deepEqual(calls, []);
		assert.deepEqual(agent.inbox.nextTurn, [message]);
		assert.equal(ctx.workingDirectory.get(agent.session), main);
		if (sessionId === "cancel") assert.equal(agent.inbox.remove(message.id), true);
		git("config", "--unset", "worktrees.createProvider");
	}
	const { agent } = await ctx.agents.create({ sessionId: "legacy", meta: { cwd: main }, agentOptions });
	await action(agent, "arm", { enabled: true, base: "HEAD" });
	// Simulate an existing Forge client that still exposes its own creation control.
	await ctx.forgePanel.requestWorktree(agent.session, null, "legacy-request", peer.signal);
}

async function resumeCancelled({ ctx, main, agentOptions, createUserMessage, calls }) {
	// Explicitly removing a task must survive the same shutdown that parks the other two.
	const { agent: cancelled } = await ctx.agents.resume({ resumeSessionId: "cancel", agentOptions });
	await cancelled.whenIdle();
	assert.deepEqual(cancelled.inbox.nextTurn, []);
	assert.deepEqual(calls, []);
	const replacement = createUserMessage({
		source: { kind: "user" },
		content: [{ type: "text", text: "Start a different task" }],
	});
	cancelled.followup(replacement);
	await cancelled.whenIdle();
	assert.deepEqual(calls, [{ id: cancelled.id, cwd: main }]);
	assert.equal(
		cancelled.session.deriveMessages().filter((message) => message.id === replacement.id).length,
		1,
	);
	assert.deepEqual(cancelled.inbox.nextTurn, []);
	calls.length = 0;
}

async function resumePending({ ctx, main, agentOptions, calls, action, invoke, git }, mode) {
	const { agent } = await ctx.agents.resume({ resumeSessionId: mode, agentOptions });
	await agent.whenIdle();
	const { first, revision } = await action(agent, "list");
	assert.equal(first.phase, "failed");
	assert.equal(agent.inbox.nextTurn.length, 1);
	const pending = agent.inbox.nextTurn[0];
	assert.equal(pending.content[0].text, "Fix the sidebar");
	assert.deepEqual(calls, []);
	// Two UI submissions race with the same revision, as on a double click.
	const results = await Promise.all([
		invoke(agent, { action: mode, revision }),
		invoke(agent, { action: mode, revision }),
	]);
	assert.equal(results.filter((result) => !result.error).length, 1, JSON.stringify(results));
	await agent.whenIdle();
	const cwd = ctx.workingDirectory.get(agent.session);
	if (mode === "original") assert.equal(cwd, main);
	else assert.equal(git("-C", cwd, "branch", "--show-current"), "fix/sidebar");
	assert.deepEqual(calls, [{ id: mode, cwd }]);
	calls.length = 0;
	assert.equal(agent.inbox.nextTurn.length, 0);
	assert.equal(agent.session.deriveMessages().filter((message) => message.id === pending.id).length, 1);
	const state = await action(agent, "list");
	assert.equal(state.first.phase, "done");
	assert.equal(state.trees.length, mode === "original" ? 1 : 2);
}

async function resumeLegacy({ ctx, agentOptions, calls, action, createUserMessage, git }) {
	const { agent: legacy } = await ctx.agents.resume({ resumeSessionId: "legacy", agentOptions });
	assert.equal((await action(legacy, "list")).first.phase, "official");
	legacy.followup(
		createUserMessage({ source: { kind: "user" }, content: [{ type: "text", text: "Old request" }] }),
	);
	await legacy.whenIdle();
	const official = ctx.workingDirectory.get(legacy.session);
	assert.equal(git("-C", official, "branch", "--show-current"), "legacy-request");
	assert.deepEqual(calls, [{ id: "legacy", cwd: official }]);
	calls.length = 0;
	assert.equal((await action(legacy, "list")).trees.length, 3);
	return official;
}

async function archiveOwnedTrees({ ctx, main, action, git }, official) {
	const owner = ctx.agents.get("retry");
	ctx.sandboxPolicy.registerWritableRoot(owner.session, main);
	const firstTree = ctx.workingDirectory.get(owner.session);
	const tip = git("-C", firstTree, "rev-parse", "HEAD");
	await action(owner, "back");
	const { path: ignored } = await action(owner, "create", { branch: "keep-cache", base: "HEAD" });
	await writeFile(join(ignored, "local.cache"), "preserve me");
	await action(owner, "back");
	const { path: clean } = await action(owner, "create", { branch: "clean", base: "HEAD" });
	await ctx.workspaceRegistry.archiveSession(owner.id);
	// Unarchiving cancels pending cleanup. Wait for the last checkout to disappear.
	const deadline = Date.now() + 10000;
	while (existsSync(clean) && Date.now() < deadline) await delay(50);
	await ctx.workspaceRegistry.unarchiveSession(owner.id);
	const state = await action(owner, "list");
	assert.equal(existsSync(clean), false, JSON.stringify(state.archiveNotes));
	assert.equal(existsSync(firstTree), false, JSON.stringify(state.archiveNotes));
	assert.equal(git("rev-parse", "refs/heads/fix/sidebar"), tip);
	assert.equal(git("rev-parse", "refs/heads/clean"), tip);
	assert.equal(await readFile(join(ignored, "local.cache"), "utf8"), "preserve me");
	assert.ok(
		state.archiveNotes.some((note) => note.includes(ignored) && /ignored|忽略/i.test(note)),
		JSON.stringify(state.archiveNotes),
	);
	assert.equal(state.restore, true);
	assert.equal(ctx.workingDirectory.get(owner.session), clean);
	assert.equal(
		state.trees.some((tree) => tree.isCurrent),
		false,
	);
	assert.ok(state.trees.some((tree) => tree.path === ignored));
	assert.equal(git("-C", official, "branch", "--show-current"), "legacy-request");
}

async function run(ctx, home, phase) {
	const scenario = setup(ctx, home);
	if (phase === "reopen") return reopen(scenario);
	if (phase === "fail") return failCreation(scenario);
	await resumeCancelled(scenario);
	for (const mode of ["original", "retry"]) await resumePending(scenario, mode);
	const official = await resumeLegacy(scenario);
	await archiveOwnedTrees(scenario, official);
}
