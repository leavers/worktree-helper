import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { contribution } from "./contract.ts";
import { firstProjection } from "./host/first.ts";
import { worktrees } from "./host/operations.ts";
import type { Agent, Host, Provider, Request } from "./types.ts";

// Use the running CLI's Cordis, schema and storage instances, including under pnpm.
const loader = createRequire(realpathSync(process.argv[1]));
// Forge can import the same ESM packages concurrently at startup.
const host = (name: string) => import(pathToFileURL(loader.resolve(name)).href);
const { TypertRemoteService } = await host("@deepseek-ai/dsh-typert-protocol");
const { defineDomain, domainTable } = await host("@deepseek-ai/dsh-storage-domain");
const { Service } = await host("@deepseek-ai/cordis");
const schema = loader("@deepseek-ai/schemastery");
const { z } = await host("zod");
const history = defineDomain({
	name: "custom_worktree",
	version: 1,
	tables: { moves: domainTable(z.object({ json: z.string() })) },
});

/** Expose owner-only worktree operations and drain outstanding requests before closing storage. */
export default class ProjectWorktrees extends TypertRemoteService {
	static inject = [
		"typert",
		"storageDomain",
		"agents",
		"sessions",
		"sessionQuery",
		"sessionProjections",
		"workspaceRegistry",
		"workingDirectory",
		"sandboxPolicy",
		"llm",
	];
	static Config = schema.object({
		providers: schema
			.array(
				schema.object({
					alias: schema.string().required(),
					program: schema.string().required(),
					args: schema.array(schema.string()).default([]),
					launchDir: schema.string().required(),
				}),
			)
			.default([]),
	});

	private providers: Provider[];
	private pending: Set<Promise<unknown>>;
	private ops!: ReturnType<typeof worktrees>;
	constructor(ctx: Host, config: { providers: Provider[] }) {
		super(ctx, "customWorktree");
		this.providers = config.providers;
		this.pending = new Set();
	}

	async [Service.init]() {
		const { ctx } = this;
		const lifetime = new AbortController();
		const store = await ctx.storageDomain.open(history);
		const projection = await ctx.sessionProjections.register(firstProjection(z));
		this.ops = worktrees({
			ctx,
			providers: this.providers,
			table: store.table("moves"),
			lifetime: lifetime.signal,
			projection,
		});
		ctx.effect(() => async () => {
			lifetime.abort();
			await Promise.allSettled([...this.pending]);
			await this.ops.drain();
			await store.close();
		});
		ctx.typert.register({
			package: contribution.package,
			face: "host",
			schemas: [],
			model: { services: [], events: [], objects: [] },
			invocations: contribution.descriptors,
		});
	}

	async track<T>(request: Promise<T>) {
		this.pending.add(request);
		try {
			return await request;
		} finally {
			this.pending.delete(request);
		}
	}

	run(agent: Agent, input: Request, signal: AbortSignal) {
		return this.track(this.ops.run(this.ctx.invocation?.peer.principal, agent, input, signal));
	}

	badge(sessionId: string, signal: AbortSignal) {
		return this.track(this.ops.badge(this.ctx.invocation?.peer.principal, sessionId, signal));
	}
}
