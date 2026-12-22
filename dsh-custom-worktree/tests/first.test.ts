import assert from "node:assert/strict";
import test from "node:test";
import { type Creation, firstProjection, firstSend } from "../host/first.ts";
import type { Snapshot, Tree } from "../types.ts";

function repository() {
	const main: Tree = {
		path: "/main",
		gitDir: "/main/.git",
		head: "a".repeat(40),
		branch: "main",
		stamp: ["a"],
		main: true,
		locked: false,
		unavailable: false,
		dirty: false,
		modifiedCount: 0,
		ignored: false,
	};
	const snapshot: Snapshot = {
		root: main.path,
		commonDir: main.gitDir,
		createRoot: "/trees",
		trees: [main],
		branches: { main: main.head, dev: "b".repeat(40) },
	};
	const faults = { create: null as Error | null, switch: false, inspect: () => {}, prepare: () => {} };
	async function start({ snapshot: snap, branch, commit, created }: Creation) {
		faults.inspect();
		if (faults.create) throw faults.create;
		const tree = {
			...main,
			main: false,
			head: commit,
			branch,
			path: `/trees/${branch}`,
			gitDir: `/main/.git/worktrees/${branch}`,
			stamp: ["b"],
		};
		snap.trees.push(tree);
		snap.branches[branch] = commit;
		await created(tree);
		if (faults.switch) throw Object.assign(new Error("could not enter"), { indeterminate: true });
		return tree.path;
	}
	return { snapshot, faults, start };
}

function createInbox(events: unknown[], discard: (message: unknown) => void) {
	const nextTurn: any[] = [],
		nextStep: any[] = [];
	return {
		nextTurn,
		nextStep,
		remove(id: string) {
			for (const target of ["next-step", "next-turn"]) {
				const index = (target === "next-turn" ? nextTurn : nextStep).findIndex((item) => item.id === id);
				if (index !== -1) {
					this.splice(target, index, 1, []);
					return true;
				}
			}
			return false;
		},
		clear() {
			this.splice("next-step", 0, nextStep.length, []);
			this.splice("next-turn", 0, nextTurn.length, []);
		},
		splice(target: string, offset: number, count: number, inserted: any[]) {
			const removed = (target === "next-turn" ? nextTurn : nextStep).splice(offset, count, ...inserted);
			events.push({
				type: "agent/inbox/spliced",
				data: {
					target,
					start: offset,
					inserted,
					removedCount: removed.length,
					...(removed.length ? { outcome: "canceled" } : {}),
				},
			});
			for (const message of removed) discard(message);
			return removed;
		},
	};
}

async function* namingStream(options: any) {
	if (options.messages[0].content[0].text.endsWith("fix the parser"))
		yield { type: "text-delta", text: "fix/parser" };
	yield { type: "finish", reason: { kind: "stop" } };
}

function createHost() {
	const events: unknown[] = [];
	const sessions = { cwd: "/main/src", readEvents: async () => events };
	const lifetime = new AbortController();
	let preStep: any;
	let onCreated: any;
	let onDiscarded: any;
	let owner = new AbortController();
	let wake = false;
	const agent = {
		id: "session",
		session: sessions,
		model: { current: () => ({ provider: "mock", model: "test" }) },
		followup(message: unknown) {
			agent.inbox.nextTurn.push(message);
			wake = true;
		},
		async runMaintenance(job: (signal: AbortSignal) => Promise<unknown>) {
			const result = await job(lifetime.signal);
			if (wake) {
				wake = false;
				await send([...agent.inbox.nextStep.splice(0), agent.inbox.nextTurn.shift()]);
			}
			return result;
		},
		inbox: createInbox(events, (message) => onDiscarded?.({ agent, message })),
	};
	const ctx = {
		on(name: string, fn: unknown) {
			if (name === "agent/pre-step") preStep = fn;
			if (name === "agent/created") onCreated = fn;
			if (name === "agent/inbox/discarded") onDiscarded = fn;
		},
		workingDirectory: { get: () => sessions.cwd },
		llm: { stream: namingStream },
	};
	const projection = firstProjection({ object: () => ({}), boolean: () => ({}) });
	let state = projection.init();
	function event(type: string, data = {}) {
		state = projection.apply(state, { type, data });
	}
	const calls: string[] = [];
	const message = {
		role: "user",
		source: { kind: "user" },
		id: "first",
		content: [{ type: "text", text: "fix the parser" }],
	};
	async function send(messages = [message], signal = lifetime.signal) {
		event("turn/start");
		return preStep({ agent, messages, step: 1, signal }, async () => {
			calls.push(sessions.cwd);
			return { kind: "enter", messages, startsRequestSeries: true };
		});
	}
	const publish = (source: string) => onCreated({ agent, source, signal: owner.signal });
	return {
		agent,
		ctx,
		events,
		lifetime,
		calls,
		message,
		send,
		event,
		publish,
		projection: { stateOf: () => state },
		shutdown() {
			owner.abort();
			agent.inbox.clear();
		},
		async resume(source: string) {
			owner = new AbortController();
			await publish(source);
		},
	};
}

function fixture() {
	const { snapshot, faults, start } = repository();
	const host = createHost();
	const { agent, ctx, lifetime, projection } = host;
	const saved = new Map<string, { json: string }>();
	const table = {
		get: (key: string) => saved.get(key),
		put: async (key: string, value: { json: string }) => saved.set(key, value),
	};
	const install = () =>
		firstSend({
			ctx,
			table,
			lifetime: lifetime.signal,
			projection,
			async prepare() {
				faults.prepare();
				return snapshot;
			},
			async start(request) {
				const path = await start(request);
				agent.session.cwd = path;
				return path;
			},
			async enter(_agent, _snapshot, tree) {
				agent.session.cwd = tree.path;
				return tree.path;
			},
		});
	const api = install();
	void host.publish("startup");
	const arm = (base = "HEAD") =>
		api.handle(agent, { action: "arm", base, enabled: true, revision: "1" }, snapshot, lifetime.signal);
	const recover = (action: "retry" | "original") =>
		install().handle(agent, { action, revision: "1" }, snapshot, lifetime.signal);
	return {
		...host,
		api,
		arm,
		install,
		saved,
		snapshot,
		faults,
		recover,
		async resume(source = "resume") {
			install();
			await host.resume(source);
		},
	};
}

test("orderly DSH shutdown discards the inbox, so resume restores only the parked task from the session log", async () => {
	const f = fixture();
	await f.arm();
	f.faults.create = new Error("disk full");
	await f.send();
	f.shutdown();
	await f.resume();
	await f.resume();
	assert.deepEqual(f.agent.inbox.nextTurn, [f.message]);
	assert.deepEqual(f.calls, []);
	await f.recover("original");
	await f.resume();
	assert.deepEqual(f.agent.inbox.nextTurn, []);
	assert.deepEqual(f.calls, ["/main/src"]);
});

test("discarding or clearing a parked task releases the next message and never restores the old one", async () => {
	for (const mode of ["remove", "clear"]) {
		const f = fixture();
		await f.arm();
		f.faults.create = new Error("disk full");
		await f.send();
		if (mode === "remove") assert.equal(f.agent.inbox.remove(f.message.id), true);
		else f.agent.inbox.clear();
		assert.equal(f.api.status(f.agent).phase, "ready");
		f.shutdown();
		await f.resume();
		assert.deepEqual(f.agent.inbox.nextTurn, []);
		await assert.rejects(f.recover("retry"));
		await f.send([{ ...f.message, id: "replacement" }]);
		assert.deepEqual(f.calls, ["/main/src"]);
	}
});

test("a missing task or cleared session cannot leave a stale request blocking new activity", async () => {
	for (const mode of ["missing", "clear"]) {
		const f = fixture();
		await f.arm();
		f.faults.create = new Error("disk full");
		await f.send();
		f.shutdown();
		if (mode === "missing") f.events.length = 0;
		await f.resume(mode === "clear" ? "clear" : "resume");
		assert.deepEqual(f.agent.inbox.nextTurn, []);
		await f.send([{ ...f.message, id: "fresh" }]);
		assert.deepEqual(f.calls, ["/main/src"]);
	}
});

test("discarding a partial or uncertain task never retries or cleans up checkouts", async () => {
	for (const partial of [false, true]) {
		const f = fixture();
		await f.arm();
		if (partial) f.faults.switch = true;
		else f.faults.create = Object.assign(new Error("timeout"), { indeterminate: true });
		await f.send();
		f.agent.inbox.nextTurn.push({ ...f.message, id: "later" });
		f.agent.inbox.remove("later");
		assert.equal(f.api.status(f.agent).phase, "failed");
		f.agent.inbox.remove(f.message.id);
		await f.send([{ ...f.message, id: "fresh" }]);
		assert.deepEqual(f.calls, ["/main/src"]);
		assert.equal(f.snapshot.trees.length, partial ? 2 : 1);
		await f.resume();
		assert.deepEqual(f.agent.inbox.nextTurn, []);
		await assert.rejects(f.recover("retry"));
	}
});

test("removing a parked message during retry preparation cancels the pending create", async () => {
	const f = fixture();
	await f.arm();
	f.faults.create = new Error("failed");
	await f.send();
	f.faults.create = null;
	f.faults.prepare = () => f.agent.inbox.clear();
	await assert.rejects(f.recover("retry"));
	assert.equal(f.snapshot.trees.length, 1);
	assert.equal(f.api.status(f.agent).phase, "ready");
	await f.resume();
	assert.deepEqual(f.agent.inbox.nextTurn, []);
});

test("replacing the contents of a pending message with the same ID retains the recovery gate", async () => {
	const f = fixture();
	await f.arm();
	f.faults.create = new Error("disk full");
	await f.send();
	const updated = { ...f.message, content: [{ type: "text", text: "updated" }] };
	f.agent.inbox.splice("next-turn", 0, 1, [updated]);
	assert.equal(f.api.status(f.agent).phase, "failed");
	await f.recover("original");
	assert.deepEqual(f.calls, ["/main/src"]);
});

test("a next-step user hint never replaces the original next-turn task when recovering a failure", async () => {
	const f = fixture();
	await f.arm();
	const hint = { ...f.message, id: "hint", content: [{ type: "text", text: "include tests" }] };
	f.faults.create = new Error("disk full");
	await f.send([hint, f.message]);
	f.faults.create = null;
	await f.recover("retry");
	assert.deepEqual(f.calls, ["/trees/fix/parser"]);
});

test("a requested first task starts in its named checkout at the selected local commit", async () => {
	const f = fixture();
	await f.arm("dev");
	const decision = await f.send();
	assert.deepEqual(f.calls, ["/trees/fix/parser"]);
	assert.equal(f.snapshot.branches["fix/parser"], "b".repeat(40));
	assert.deepEqual(decision, { kind: "enter", messages: [f.message], startsRequestSeries: true });
	assert.equal(f.api.status(f.agent).phase, "done");
	assert.doesNotMatch(JSON.stringify([...f.saved]), /fix the parser/);
});

test("arming accepts only HEAD or a local branch before the first step", async () => {
	const f = fixture();
	assert.deepEqual(f.api.status(f.agent), { phase: "ready", enabled: false, base: "HEAD" });
	await assert.rejects(f.arm("origin/missing"));
	await assert.rejects(f.arm("constructor"));
	await f.send();
	assert.deepEqual(f.calls, ["/main/src"]);
	f.event("step/start");
	await assert.rejects(f.arm());
});

test("timeout releases a stalled naming provider but cancelling the turn keeps the task blocked", async (t) => {
	const timer = new AbortController();
	t.mock.method(AbortSignal, "timeout", () => timer.signal);
	for (const cancel of [true, false]) {
		const f = fixture();
		const turn = new AbortController();
		await f.arm();
		f.ctx.llm.stream = async function* () {
			queueMicrotask(() => (cancel ? turn : timer).abort());
			await new Promise(() => {});
			yield { type: "finish", reason: { kind: "stop" } };
		};
		await f.send([f.message], turn.signal);
		if (cancel) {
			assert.deepEqual(f.calls, []);
			assert.deepEqual(f.agent.inbox.nextTurn, [f.message]);
			assert.equal(f.api.status(f.agent).phase, "failed");
		} else assert.match(f.calls[0], /^\/trees\/wt-/);
	}
});

test("directory notice is included in the very first step alongside the original decision", async () => {
	const f = fixture();
	await f.arm();
	const notice = { ...f.message, id: "notice", source: { kind: "working-directory" } };
	const other = { ...f.message, id: "other" };
	f.faults.inspect = () => {
		f.agent.inbox.nextStep.push(notice, other);
	};
	assert.deepEqual(await f.send(), {
		kind: "enter",
		messages: [f.message, notice],
		startsRequestSeries: true,
	});
	assert.deepEqual(f.agent.inbox.nextStep, [other]);
});

test("failure parks the original task in the inbox and further wakes cannot bypass recovery", async () => {
	const f = fixture();
	await f.arm();
	f.faults.create = new Error("disk full");
	assert.deepEqual(await f.send(), { kind: "reject" });
	assert.equal(f.api.status(f.agent).phase, "failed");
	assert.equal(f.api.status(f.agent).error, "disk full");
	assert.deepEqual(f.agent.inbox.nextTurn, [f.message]);
	f.faults.create = null;
	const reopened = f.install();
	assert.equal(reopened.status(f.agent).phase, "failed");
	const parked = f.agent.inbox.nextTurn.shift();
	assert.ok(parked);
	assert.deepEqual(await f.send([parked]), { kind: "reject" });
	assert.deepEqual(f.agent.inbox.nextTurn, [f.message]);
	assert.deepEqual(f.calls, []);
	assert.equal(f.snapshot.trees.length, 1);
});

test("after a failed directory switch a retry must verify and enter only the original created tree", async () => {
	const f = fixture();
	await f.arm();
	f.faults.switch = true;
	await f.send();
	assert.deepEqual(f.calls, []);
	f.snapshot.trees[1].stamp = ["replaced"];
	await assert.rejects(f.recover("retry"));
	assert.deepEqual(f.calls, []);
	f.snapshot.trees[1].stamp = ["b"];
	await f.recover("retry");
	assert.equal(f.snapshot.trees.length, 2);
	assert.deepEqual(f.calls, ["/trees/fix/parser"]);
});

test("crash or unknown creation result never issues a duplicate create, even before the failure is saved", async () => {
	const f = fixture();
	await f.arm();
	let phase = "",
		recovered: unknown;
	f.faults.inspect = () => {
		phase = f.api.status(f.agent).phase;
		recovered = f.install().status(f.agent);
	};
	f.faults.create = Object.assign(new Error("timeout"), { indeterminate: true });
	await f.send();
	assert.equal(phase, "pending");
	assert.partialDeepStrictEqual(recovered, { phase: "failed", retry: false });
	assert.equal(f.api.status(f.agent).retry, false);
	f.faults.create = null;
	await assert.rejects(f.recover("retry"));
	await f.recover("original");
	assert.deepEqual(f.calls, ["/main/src"]);
});

test("explicit retry resumes the pending task once on the pinned commit, before later messages", async () => {
	const f = fixture();
	await f.arm("dev");
	f.faults.create = new Error("disk full");
	await f.send();
	f.snapshot.branches.dev = "c".repeat(40);
	f.faults.create = null;
	const second = { ...f.message, id: "second" };
	f.agent.inbox.nextTurn.push(second);
	await f.recover("retry");
	assert.deepEqual(f.calls, ["/trees/fix/parser"]);
	assert.equal(f.snapshot.branches["fix/parser"], "b".repeat(40));
	assert.deepEqual(f.agent.inbox.nextTurn, [second]);
	await assert.rejects(f.recover("retry"));
});

test("if waking the driver fails, another retry uses the entered tree and the original task", async () => {
	const f = fixture();
	await f.arm();
	f.faults.create = new Error("disk full");
	await f.send();
	f.faults.create = null;
	const followup = f.agent.followup;
	f.agent.followup = () => {
		throw new Error("inbox write failed");
	};
	await assert.rejects(f.recover("retry"));
	assert.equal(f.api.status(f.agent).phase, "failed");
	assert.deepEqual(f.agent.inbox.nextTurn, [f.message]);
	f.agent.followup = followup;
	await f.recover("retry");
	assert.equal(f.snapshot.trees.length, 2);
	assert.deepEqual(f.calls, ["/trees/fix/parser"]);
});

test("an explicit original-directory decision checks the checkout identity and releases the task there", async () => {
	const f = fixture();
	await f.arm();
	f.faults.create = new Error("cannot write");
	await f.send();
	f.snapshot.trees[0].stamp = ["different"];
	await assert.rejects(f.recover("original"));
	assert.deepEqual(f.calls, []);
	f.snapshot.trees[0].stamp = ["a"];
	await f.recover("original");
	assert.deepEqual(f.calls, ["/main/src"]);
	assert.equal(f.snapshot.trees.length, 1);
});

test("outstanding Forge requests have priority, including when Forge handles creation before this hook", async () => {
	const f = fixture();
	const forge = "plugin:client-ui-forge/worktree";
	f.event(forge, { action: "request", from: null });
	assert.equal(f.api.status(f.agent).phase, "official");
	await assert.rejects(f.arm());
	f.event(forge, { action: "cancel" });
	await f.arm();
	f.event(forge, { action: "request", from: "main" });
	f.event("turn/start");
	f.event(forge, { action: "cancel" });
	assert.equal(f.api.status(f.agent).phase, "official");
	f.event("plugin:worktree/created");
	await f.send();
	assert.equal(f.snapshot.trees.length, 1);
	assert.equal(f.api.status(f.agent).phase, "done");
});

test("missing model, invalid name, conflicting local refs, and confirmed races all fall back to unique short branches", async () => {
	const names = new Set();
	for (const reason of ["missing", "invalid", "taken", "race"]) {
		const f = fixture();
		await f.arm();
		if (reason === "missing")
			f.agent.model.current = () => {
				throw new Error("model unavailable");
			};
		if (reason === "invalid") f.message.content[0].text = "different task";
		if (reason === "taken") f.snapshot.branches["fix/parser"] = "b".repeat(40);
		if (reason === "race") {
			let first = true;
			f.faults.inspect = () => {
				f.faults.create = first ? Object.assign(new Error("taken"), { conflict: true }) : null;
				first = false;
			};
		}
		await f.send();
		assert.equal(f.calls.length, 1, reason);
		const branch = f.snapshot.trees[1].branch ?? "";
		assert.match(branch, /^[a-z0-9-]{5,20}$/);
		names.add(branch);
	}
	assert.equal(names.size, 4);
});
