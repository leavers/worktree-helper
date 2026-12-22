import type { Agent, Host } from "../types.ts";

/** Accept a single branch name only after the session model finishes normally. */
export async function suggest(ctx: Host, agent: Agent, task: string, signal: AbortSignal) {
	const model = agent.model.current();
	if (!model?.provider || !model.model) throw new Error("Choose a session model or enter a branch manually.");
	let branch = "",
		finished = false;
	for await (const part of ctx.llm.stream({
		...model,
		sessionId: agent.id,
		purpose: "worktree-name",
		signal,
		messages: [
			{
				role: "user",
				content: [
					{
						type: "text",
						text:
							"Suggest one short lowercase ASCII Git branch like fix/sidebar. Output the name alone, no markdown. Task: " +
							task,
					},
				],
			},
		],
	})) {
		if (part.type === "text-delta") branch += part.text;
		if (part.type === "finish") finished = part.reason.kind === "stop";
		if (branch.length > 240) break;
	}
	branch = branch.trim();
	if (!finished || !/^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/.test(branch)) {
		throw new Error("No valid suggestion. Enter a branch manually.");
	}
	return branch;
}
