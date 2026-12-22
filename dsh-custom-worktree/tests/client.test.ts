import assert from "node:assert/strict";
import { test } from "node:test";
import { en, hostMessage, zh } from "../client/messages.ts";
import { Controller } from "../client/state.ts";
import type { Response } from "../types.ts";

function session() {
	let block: { reason: string } | undefined;
	const listeners = new Set<() => void>();
	const blocks = {
		storeFor: () => ({
			getSnapshot: () => block,
			subscribe: (fn: () => void) => {
				listeners.add(fn);
				return () => listeners.delete(fn);
			},
		}),
		set(_id: string, value: typeof block) {
			block = value;
			for (const fn of listeners) fn();
		},
	};
	const result: Response = {
		restore: true,
		revision: "v1",
		trees: [],
		first: { enabled: false, phase: "done", base: "HEAD" },
	};
	const model = new Controller({
		id: "session",
		api: {
			async run(_id, input) {
				return { ok: true, value: input.action === "list" ? { ...result } : {} };
			},
			async badge() {
				return { ok: true, value: {} };
			},
		},
		blocks,
		t: (key) => en[key],
		branch: () => {},
	});
	return { model, result, blocks, reason: () => block?.reason };
}

test("restoring a missing directory keeps the composer blocked until a confirmed selection", async () => {
	const { model, reason, result } = session();
	await model.run({ action: "list" });
	assert.equal(reason(), en.restore);
	model.close();
	assert.equal(model.snapshot().open, false);
	assert.equal(reason(), en.restore);
	result.error = "list unavailable";
	await model.run({ action: "list" });
	assert.equal(reason(), en.restore);
	delete result.error;
	await model.run({ action: "list" });
	result.restore = false;
	await model.run({ action: "enter", path: "/main" });
	assert.equal(reason(), undefined);
});

test("composer blocks owned by other plugins are respected and restored in order", async () => {
	const { model, reason, blocks } = session();
	blocks.set("session", { reason: "Choose a model" });
	await model.run({ action: "list" });
	assert.equal(reason(), "Choose a model");
	blocks.set("session", undefined);
	assert.equal(reason(), en.restore);
	blocks.set("session", { reason: "Other reason" });
	model.dispose();
	assert.equal(reason(), "Other reason");
	blocks.set("session", undefined);
	assert.equal(reason(), undefined);
});

test("the file policy error keeps both paths and uses the interface language", () => {
	const text = "文件策略不允许创建。请检查 /work/共享 和 项目/.git 和 /work/pool $& 的写权限。";
	assert.equal(
		hostMessage((k) => en[k], text),
		"File policy prevents creation. Check write access to /work/共享 和 项目/.git and /work/pool $&.",
	);
	assert.equal(
		hostMessage((k) => zh[k], text),
		text,
	);
	assert.equal(zh.retry, "重试");
	assert.equal(
		hostMessage((k) => en[k], "project-specific error"),
		"project-specific error",
	);
});
