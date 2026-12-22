import assert from "node:assert/strict";
import test from "node:test";
import { contribution } from "../contract.ts";

test("only the explicit UI actions and session identity cross the gateway", () => {
	const [run, badge] = contribution.descriptors;
	assert.equal(run.method, "run");
	assert.equal(run.parameters[0].lookup, "agent");
	assert.equal(badge.parameters[0].source, "json");
	const input = run.parameters[1].codec.create();
	for (const action of ["queue", "drain", "remove", "exec"]) assert.throws(() => input.parse({ action }));
	assert.throws(() => input.parse({ action: "create", branch: "abc", revision: "v", cwd: "/" }));
	assert.throws(() => input.parse({ action: "create", branch: "abc" }));
	assert.throws(() => input.parse({ action: "suggest", task: "  ", revision: "v" }));
	assert.throws(() => input.parse({ action: "enter", path: 42, revision: "v" }));
	assert.deepEqual(input.parse({ action: "list" }), { action: "list" });
	assert.equal(
		input.parse({ action: "create", revision: "v", base: "main", branch: "fix/ui" }).branch,
		"fix/ui",
	);
});

test("only a preview token can authorize a removal, never raw client flags", () => {
	const input = contribution.descriptors[0].parameters[1].codec.create();
	const preview = { action: "previewRemove", path: "/pool/x", revision: "r" };
	const confirm = { action: "confirmRemove", previewId: "x", revision: "r" };
	for (const mode of ["queue", "drain", "remove"]) assert.throws(() => input.parse({ ...preview, mode }));
	assert.deepEqual(input.parse(preview), preview);
	assert.deepEqual(input.parse(confirm), confirm);
	assert.throws(() => input.parse({ ...preview, mode: "force" }));
	assert.throws(() => input.parse({ ...confirm, path: preview.path }));
	assert.throws(() => input.parse({ ...confirm, protectedRoots: [] }));
});

test("arm requires an explicit boolean and a local base, no client executable", () => {
	const input = contribution.descriptors[0].parameters[1].codec.create();
	const arm = { action: "arm", revision: "r", enabled: true, base: "HEAD" };
	assert.deepEqual(input.parse(arm), arm);
	for (const patch of [{ enabled: 1 }, { base: "" }, { program: "run" }])
		assert.throws(() => input.parse({ ...arm, ...patch }));
});
