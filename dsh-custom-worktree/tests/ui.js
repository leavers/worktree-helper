import assert from "node:assert/strict";
import { join } from "node:path";
import { chromium } from "playwright-core";

async function openPage(browser, url, home, touch) {
	const page = await browser.newPage({
		viewport: { width: touch ? 360 : 1280, height: 800 },
		hasTouch: touch,
		colorScheme: touch ? "light" : "dark",
		locale: "en-US",
	});
	const errors = [];
	page.on("pageerror", (e) => errors.push(e.message));
	page.on("console", (msg) => {
		if (/slot entry crashed|dsh-custom-worktree|failed to load.*plugin/i.test(msg.text()))
			errors.push(msg.text().slice(0, 350));
	});
	page.setDefaultTimeout(8000);
	await page.route("**/*", (route) =>
		new URL(route.request().url()).origin === new URL(url).origin ? route.continue() : route.abort(),
	);
	const wt = (name) => page.locator(`[data-wt="${name}"]`);
	const click = (locator) => (touch ? locator.tap() : locator.click());
	const row = (name) => page.locator(`[data-wt=row][data-path="${join(home, name)}"]`);
	const capture = async (name) => {
		if (process.env.WORKTREE_SHOTS)
			await page.screenshot({
				path: join(process.env.WORKTREE_SHOTS, `${name}.png`),
				animations: "disabled",
			});
	};
	const checkFit = async () =>
		assert(
			await wt("dialog").evaluate((el) => {
				const rect = el.getBoundingClientRect();
				return (
					rect.left >= 0 &&
					rect.right <= innerWidth &&
					rect.bottom <= innerHeight &&
					el.scrollWidth <= el.clientWidth + 1
				);
			}),
		);
	const active = page.locator(`[data-wt=${touch ? "header" : "hero"}][data-session=test-session]`);
	return { page, touch, wt, row, click, capture, checkFit, errors, active };
}

async function openSelector({ page, touch, active, click, row, wt, checkFit }, url) {
	await page.goto(url);
	for (const name of ["Continue", "Close"]) {
		const control = page.getByRole("button", { name, exact: true });
		if (
			await control.waitFor({ timeout: 2000 }).then(
				() => true,
				() => false,
			)
		)
			await click(control);
	}
	if (!(await active.isVisible())) {
		if (touch) await click(page.getByRole("button", { name: "Open sidebar" }));
		const workspace = page.getByRole("treeitem", { name: /Example/ }).first();
		const tail = page.locator("[data-wt=trailing][data-session=test-session]");
		if (!(await tail.isVisible())) await click(workspace);
		if (touch) await click(page.getByRole("treeitem").filter({ has: tail }).last());
	}
	await active.waitFor();
	assert.equal(await active.count(), 1);
	await click(active);
	await row("outside").waitFor();
	await wt("dialog").locator("progress").waitFor({ state: "detached" });
	await checkFit();
	assert.equal(await wt("dialog").getAttribute("data-layout"), touch ? "picker" : "drawer");
	if (!touch) await checkDrawer(page, wt);
}

async function checkDrawer(page, wt) {
	const panel = await wt("dialog").boundingBox();
	const composer = await page.locator("[contenteditable=true]:visible").first().boundingBox();
	const body = await page.locator('[data-conversation-variant="main"]:visible').boundingBox();
	assert(panel && composer && body);
	const gap = body.x + body.width - panel.x - panel.width;
	assert(gap >= 0 && gap <= 20, `Drawer at x=${panel.x} width=${panel.width} in ${body.width}`);
	assert(panel.y >= body.y && panel.y <= body.y + 20, "Drawer must start below the conversation header");
	assert(panel.y + panel.height >= body.y + body.height - 20, "Drawer must fill the conversation height");
	assert(composer.x + composer.width <= panel.x, "Drawer covers the composer");
	assert(!(await wt("dialog").evaluate((el) => el.matches(":modal"))));
}

async function inspectTouch({ page, active, wt, row, click, capture, checkFit }) {
	assert.match(await active.innerText(), /fix\/selector/);
	assert.equal(await wt("arm").count(), 0);
	await click(row("main"));
	assert.equal(await wt("remove").count(), 0);
	await capture("mobile");
	await click(wt("close"));
	await click(page.getByRole("button", { name: "Open sidebar" }));
	await click(page.getByRole("button", { name: /new session.*Example/i }));
	await wt("hero").waitFor();
	assert.equal(await wt("arm").count(), 1);
	assert.equal(await wt("header").count(), 0);
	await capture("mobile-empty");
	await click(wt("hero"));
	await page.locator("[data-layout=picker]").waitFor();
	await wt("dialog").locator("progress").waitFor({ state: "detached" });
	assert.equal(await wt("arm").isDisabled(), true);
	await checkFit();
	await capture("mobile-touch");
}

async function inspectResizeAndRefresh({ page, active, click, row, wt, checkFit, capture }) {
	assert.equal(await wt("arm").count(), 1);
	assert.equal(await wt("new").count(), 0);
	assert.equal(await wt("header").count(), 0);
	await page.setViewportSize({ width: 1104, height: 750 });
	await checkDrawer(page, wt);
	await capture("small-desktop");
	await page.setViewportSize({ width: 360, height: 800 });
	await page.locator("[data-layout=picker]").waitFor();
	await checkFit();
	await capture("mobile-hero");
	await page.setViewportSize({ width: 1280, height: 800 });
	await page.locator("[data-layout=drawer]").waitFor();
	await checkDrawer(page, wt);
	await page.route(
		"**/api/customWorktree/run",
		(route) => route.fulfill({ json: { ok: true, value: { error: "Temporary list failure" } } }),
		{ times: 1 },
	);
	await click(wt("refresh"));
	await wt("error").waitFor();
	await click(wt("close"));
	await click(active);
	await row("outside").waitFor();
}

async function visitOutside({ page, active, click, row, wt, capture }) {
	const composer = page.locator("[contenteditable=true]:visible").first();
	await composer.fill("Improve the selector");
	await wt("dialog").waitFor();
	await click(row("outside"));
	assert.match(await wt("details").innerText(), /Other sessions · 1/);
	await capture("desktop");
	await click(wt("enter"));
	await active.filter({ hasText: "outside" }).waitFor();
	await click(wt("back"));
	await active.filter({ hasText: "main" }).waitFor();
	return composer;
}

async function removeDiscard({ click, row, wt, capture }) {
	const discard = row("pool/discard");
	await click(discard);
	await click(wt("remove"));
	await wt("preview").waitFor();
	assert.match(await wt("preview").innerText(), /discard/);
	assert.match(await wt("ignored").innerText(), /Ignored files/);
	await capture("desktop-delete");
	await click(wt("cancel"));
	await click(wt("remove"));
	await wt("preview").waitFor();
	await click(wt("refresh"));
	await discard.waitFor();
	assert.equal(await wt("confirm").count(), 0);
	await click(wt("remove"));
	await click(wt("confirm"));
	await discard.waitFor({ state: "detached" });
	await wt("notice").waitFor();
}

async function retryFirstMessage({ page, active, click, wt, capture }, composer, setCreateRoot) {
	await click(wt("arm"));
	await wt("base").selectOption("outside");
	await active.filter({ hasText: "outside" }).waitFor();
	assert.equal(await wt("base").inputValue(), "outside");
	await capture("desktop-arm");
	await click(wt("close"));
	assert.match(await composer.innerText(), /Improve the selector/);
	// Change policy eligibility between saving the intent and actually sending it.
	setCreateRoot("../unauthorized");
	await composer.press("Enter");
	await wt("failed").waitFor();
	await page.locator("[data-wt=retry]:enabled").waitFor();
	assert.equal(await wt("original").count(), 1);
	await capture("retry");
	setCreateRoot("../pool");
	await click(wt("refresh"));
	await click(wt("retry"));
	await page.getByText("Ready", { exact: true }).first().waitFor({ timeout: 20000 });
	await wt("header").filter({ hasText: "fix/selector" }).waitFor();
	if (await wt("dialog").isVisible()) await click(wt("close"));
	await page
		.locator("[data-wt=trailing][data-session=test-session]")
		.filter({ hasText: "fix/selector" })
		.waitFor();
	await capture("first-message");
	await click(wt("header"));
	await wt("details").waitFor();
	await wt("dialog").locator("progress").waitFor({ state: "detached" });
	await checkDrawer(page, wt);
	await capture("desktop-header");
	const editor = page.locator("[contenteditable=true]:visible").first();
	const docked = await editor.boundingBox();
	await click(wt("close"));
	await wt("dialog").waitFor({ state: "detached" });
	await page.waitForFunction(
		(edge) => document.querySelector("[contenteditable=true]").getBoundingClientRect().right > edge,
		docked.x + docked.width,
	);
	await page
		.getByRole("treeitem")
		.filter({ has: wt("trailing") })
		.last()
		.hover();
	await click(page.locator("[data-wt=side][data-session=test-session]"));
	await wt("details").waitFor();
	await checkDrawer(page, wt);
	await click(wt("close"));
}

async function inspectNonGit({ page, wt, click, capture }) {
	await page.getByRole("treeitem", { name: /Notes/ }).first().hover();
	const [probe] = await Promise.all([
		// A refresh of the preceding session may still be in flight.
		page.waitForResponse((response) => {
			if (!response.url().endsWith("/api/customWorktree/run")) return false;
			const args = response.request().postDataJSON()?.payload?.args;
			return args?.input?.action === "list" && args.agentId !== "test-session";
		}),
		click(page.getByRole("button", { name: /new session.*Notes/i })),
	]);
	assert.match(await probe.text(), /"git"\s*:\s*false/);
	await wt("header").waitFor({ state: "hidden" });
	assert.equal(await wt("hero").count(), 0);
	await capture("non-git");
}

async function inspectPermissions({ page, click, wt }) {
	// A fresh session has no extra write access to the pool outside the checkout.
	await page
		.getByRole("treeitem", { name: /Example/ })
		.first()
		.hover();
	await click(page.getByRole("button", { name: /new session.*Example/i }));
	await wt("arm").waitFor();
	assert.equal(await wt("arm").isDisabled(), true);
	const workspace = page.getByText("Workspace Write", { exact: true });
	const full = page.getByText("Full access", { exact: true });
	await click(workspace);
	await click(full);
	await click(page.getByText(/I understand the risks/));
	await click(page.getByRole("button", { name: "Enable Full access" }));
	await full.waitFor();
	await click(wt("arm"));
	await wt("base").waitFor();
	assert.equal(await wt("arm").isChecked(), true);
	await click(wt("arm"));
	await wt("base").waitFor({ state: "detached" });
	await click(full);
	await click(workspace);
	await workspace.waitFor();
	await page.locator("[data-wt=arm]:disabled").waitFor();
	await wt("dialog").locator("progress").waitFor({ state: "detached" });
	assert.equal(await wt("arm").isDisabled(), true);
	await click(wt("close"));
}

async function inspectDesktop(ui, setCreateRoot) {
	await inspectResizeAndRefresh(ui);
	const composer = await visitOutside(ui);
	await removeDiscard(ui);
	await retryFirstMessage(ui, composer, setCreateRoot);
	await inspectPermissions(ui);
	await inspectNonGit(ui);
}

export async function inspectUI(url, home, phase, setCreateRoot) {
	const browser = await chromium.launch({ executablePath: process.env.WORKTREE_CHROMIUM, headless: true });
	const touch = phase === "restore";
	const ui = await openPage(browser, url, home, touch);
	const { page, capture, errors } = ui;
	try {
		await openSelector(ui, url);
		if (touch) {
			await inspectTouch(ui);
			assert.deepEqual(errors, []);
			return;
		}
		await inspectDesktop(ui, setCreateRoot);
	} catch (error) {
		await capture(`failure-${phase}`);
		throw new Error(
			`${error.message}\n${errors.join("\n")}\n${(await page.locator("body").innerText()).slice(0, 1100)}`,
		);
	} finally {
		await browser.close();
	}
	assert.deepEqual(errors, []);
}
