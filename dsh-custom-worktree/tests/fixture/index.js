import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

export const inject = ["agents", "workspaceRegistry", "workingDirectory", "llm", "sandboxPolicy"];
export function apply(ctx) {
	const { HOME, DSH_HOME, TEST_PHASE } = process.env;
	if (!TEST_PHASE || HOME !== process.cwd() || DSH_HOME !== join(HOME, ".dsh")) return;
	ctx.effect(() => {
		const timer = setInterval(() => {
			if (!existsSync(join(HOME, `${TEST_PHASE}.ready`))) return;
			clearInterval(timer);
			seed(ctx, HOME, TEST_PHASE).then(
				(data) => console.log(`TEST_RESULT ${JSON.stringify(data)}`),
				(error) => console.log(`TEST_RESULT ${JSON.stringify({ error: error.stack })}`),
			);
		}, 50);
		return () => clearInterval(timer);
	});
}
async function seed(ctx, home, phase) {
	assert.ok(ctx.get("customWorktree"), "Worktree service not installed");
	assert.ok(
		ctx
			.get("typert")
			.local.list()
			.some((d) => d.namespace === "customWorktree"),
		"Worktree API not registered",
	);
	const { LlmAdapter } = createRequire(process.argv[1])("@deepseek-ai/dsh-llm");
	const agentOptions = { provider: "test-worktrees", model: "test-only" };
	class Local extends LlmAdapter {
		async *stream(request) {
			assert.equal(request.model, agentOptions.model);
			const text = request.purpose === "worktree-name" ? "fix/selector" : "Ready";
			yield { type: "block-start", index: 0, blockType: "text" };
			yield { type: "text-delta", index: 0, text };
			yield { type: "block-end", index: 0, block: { type: "text", text } };
			yield { type: "finish", reason: { kind: "stop" } };
		}
	}
	ctx.llm.registerAdapter([agentOptions.provider], new Local());
	const sessionId = "test-session";
	const cwd = join(home, "main");
	if (phase === "seed") await ctx.workspaceRegistry.create(join(home, "notes"), "Notes");
	const workspace = await ctx.workspaceRegistry.create(cwd, "Example");
	const { agent } =
		phase === "seed"
			? await ctx.agents.create({ sessionId, meta: { cwd }, agentOptions })
			: await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions });
	ctx.sandboxPolicy.registerWritableRoot(agent.session, join(home, "pool"));
	ctx.sandboxPolicy.registerWritableRoot(agent.session, join(cwd, ".git"));
	if (phase === "seed") {
		await workspace.attachSession(sessionId);
		await ctx.agents.create({
			sessionId: "test-other",
			meta: { cwd: join(home, "outside/nested") },
			agentOptions,
		});
	}
	if (phase === "restore") assert.match(JSON.stringify(agent.session.deriveMessages()), /Ready/);
	assert.doesNotMatch(JSON.stringify(agent.session.deriveMessages()), /fix\/selector|silent branch task/);
	return { cwd: ctx.workingDirectory.get(agent.session) };
}
