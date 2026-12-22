import type { RefObject } from "react";
import type { Listing, Preview, Row } from "../types.ts";
import { hostMessage, type Translator } from "./messages.ts";
import type { Action, Controller, State } from "./state.ts";
import type { ReactApi } from "./types.ts";

/** The host renderer and locale stay bound to this plugin registration. */
type UI = { React: ReactApi; t: Translator };

/** Trigger state shared by the wide drawer and narrow modal. */
type Props = {
	state: State;
	model: Controller;
	hero: boolean;
	trigger: RefObject<HTMLButtonElement | null>;
	busy: boolean;
	narrow: boolean;
};
/** The listing is required only once loading succeeds. */
type Content = Props & { ui: UI; data: Listing };

/** Use a short commit ID to distinguish detached worktrees. */
function name(tree: Row, t: Translator) {
	return tree.branch ?? `${t("detached")} · ${tree.head.slice(0, 8)}`;
}

/** Keep unknown or unavailable Git status distinct from a clean checkout. */
function status(tree: Row, t: Translator) {
	return [
		tree.isCurrent && t("current"),
		tree.main && t("main"),
		tree.locked && t("locked"),
		tree.unavailable
			? t("unavailable")
			: tree.dirty === null
				? t("unknown")
				: tree.dirty
					? `${tree.modifiedCount ?? ""} ${t("dirty")}`
					: !tree.main && t("clean"),
	]
		.filter(Boolean)
		.join(" · ");
}

/** Keep a vanished base visible so the user can explicitly replace it. */
function Base({
	ui,
	value,
	select,
	data,
	disabled,
}: {
	ui: UI;
	value: string;
	select: (value: string) => void;
	data: Listing;
	disabled: boolean;
}) {
	const { React, t } = ui;
	const options = ["HEAD", ...data.branches.filter((branch) => branch !== "HEAD")];
	const stale = !options.includes(value);
	return (
		<React.Fragment>
			<label>
				{t("from")}
				<select
					data-wt="base"
					value={value}
					disabled={disabled}
					onChange={(event) => select(event.target.value)}
				>
					{stale && (
						<option value={value} disabled>
							{value}
						</option>
					)}
					{options.map((branch) => (
						<option key={branch} value={branch}>
							{branch}
						</option>
					))}
				</select>
			</label>
			{stale && <p role="alert">{t("stale")}</p>}
			<code>
				{data.createProvider && `${data.createProvider} · `}
				{data.createRoot}
			</code>
		</React.Fragment>
	);
}

/** Keep manual branch and task drafts until creation succeeds. */
function Create({ ui, data, state, busy, model }: Content) {
	const { React, t } = ui;
	const [base, setBase] = React.useState("HEAD");
	const [branch, setBranch] = React.useState("");
	const [task, setTask] = React.useState("");
	const disabled = busy || !!state.pending || !data.canCreate || !!state.preview;
	return (
		<details>
			<summary data-wt="new">+ {t("new")}</summary>
			<fieldset disabled={disabled}>
				<Base ui={ui} data={data} disabled={disabled} value={base} select={setBase} />
				<label>
					{t("branch")}
					<input data-wt="branch" value={branch} onChange={(event) => setBranch(event.target.value)} />
				</label>
				<details>
					<summary>{t("suggest")}</summary>
					<label>
						{t("task")}
						<input data-wt="task" value={task} onChange={(event) => setTask(event.target.value)} />
					</label>
					<button
						type="button"
						data-wt="suggest"
						disabled={!task.trim()}
						onClick={async () => {
							const result = await model.run({ action: "suggest", task });
							if (result?.branch) setBranch(result.branch);
						}}
					>
						{t("suggest")}
					</button>
				</details>
				<button
					type="button"
					className="primary"
					data-wt="create"
					disabled={!branch.trim() || (base !== "HEAD" && !data.branches.includes(base))}
					onClick={async () => {
						if (await model.run({ action: "create", branch: branch.trim(), base })) {
							setTask("");
							setBranch("");
							setBase("HEAD");
						}
					}}
				>
					{t("create")}
				</button>
			</fieldset>
		</details>
	);
}

/** Buttons that submit an immediate command share the same dispatch and native button semantics. */
function Command({
	React,
	model,
	input,
	...props
}: {
	React: ReactApi;
	model: Controller;
	input: Action;
	disabled: boolean;
	className?: string;
	children: string;
}) {
	return React.createElement("button", { ...props, type: "button", onClick: () => void model.run(input) });
}

/** Show the exact host preview and require its identifier to confirm deletion. */
function Removal(props: Pick<Content, "ui" | "model" | "state"> & { preview: Preview; disabled: boolean }) {
	const { ui, preview, model, state, disabled } = props;
	const { React, t } = ui;
	const { pending } = state;
	return (
		<section data-wt="preview" className="note">
			<b>{preview.branch}</b>
			<code>{preview.path}</code>
			<code title={preview.head}>{preview.head.slice(0, 12)}</code>
			<p>{preview.effect}</p>
			{preview.ignored && (
				<p className="warn" data-wt="ignored">
					{t("ignored")}
				</p>
			)}
			<div className="actions">
				<button type="button" data-wt="cancel" disabled={!!pending} onClick={model.cancelPreview}>
					{t("cancel")}
				</button>
				<Command
					React={React}
					model={model}
					data-wt="confirm"
					className="danger"
					disabled={disabled}
					input={{ action: "confirmRemove", previewId: preview.previewId }}
				>
					{t("confirm")}
				</Command>
			</div>
		</section>
	);
}

/** Restoration takes precedence over the first-message workflow. */
function FirstMessage(props: Content) {
	const { ui, data, model, state, busy } = props;
	const { React, t } = ui;
	const { first, restore } = data;
	const { pending } = state;
	return restore ? (
		<output data-wt="restore">{t("restore")}</output>
	) : first.phase === "failed" ? (
		<section className="note" data-wt="failed">
			<p role="alert">{first.error ? hostMessage(t, first.error) : t("failed")}</p>
			<div className="actions">
				{first.retry !== false && (
					<Command
						React={React}
						model={model}
						data-wt="retry"
						className="primary"
						disabled={busy || !!pending}
						input={{ action: "retry" }}
					>
						{t("retry")}
					</Command>
				)}
				<Command
					React={React}
					model={model}
					data-wt="original"
					disabled={busy || !!pending}
					input={{ action: "original" }}
				>
					{t("original")}
				</Command>
			</div>
		</section>
	) : first.phase === "pending" || first.phase === "official" ? (
		<output>{t(first.phase)}</output>
	) : null;
}

/** Only offer actions allowed for the selected row and current recovery state. */
function Details(props: Pick<Content, "ui" | "model" | "data"> & { selected?: Row; disabled: boolean }) {
	const { ui, selected, disabled, model, data } = props;
	const { React, t } = ui;
	const { restore } = data;
	return !selected ? (
		<p>{t("empty")}</p>
	) : (
		<section className="note" data-wt="details">
			<strong>{name(selected, t)}</strong>
			<code>{selected.path}</code>
			<small>
				{t("other")} · {selected.otherSessionCount ?? t("unknown")}
			</small>
			{selected.lockReason && <p>{selected.lockReason}</p>}
			{!selected.isCurrent && (
				<div className="actions">
					<Command
						React={React}
						model={model}
						data-wt="enter"
						className="primary"
						disabled={disabled || selected.unavailable}
						input={{ action: "enter", path: selected.path }}
					>
						{t("select")}
					</Command>
					{!selected.main && !restore && (
						<Command
							React={React}
							model={model}
							data-wt="remove"
							className="danger"
							disabled={disabled || !selected.canRemove}
							input={{ action: "previewRemove", path: selected.path }}
						>
							{t("remove")}
						</Command>
					)}
				</div>
			)}
			{!selected.main && !selected.isCurrent && !restore && selected.removalWarning && (
				<p className="warn">{selected.removalWarning}</p>
			)}
		</section>
	);
}

/** Filter locally while retaining the session selection when it is still visible. */
function useRows({ ui, data, state }: Content) {
	const { trees } = data;
	const [query, setQuery] = ui.React.useState("");
	const matches = trees.filter((tree) =>
		`${tree.branch ?? ""} ${tree.path}`.toLowerCase().includes(query.trim().toLowerCase()),
	);
	const selected =
		matches.find((item) => item.path === state.selected) ??
		matches.find((item) => item.isCurrent) ??
		matches[0];
	return { query, setQuery, matches, selected };
}

/** Place the first-message controls above the list when horizontal space is limited. */
function Trees(props: Content) {
	const { ui, data, state, model, hero, narrow, busy } = props;
	const { React, t } = ui;
	const { first, trees, restore, back } = data;
	const { preview, pending } = state;
	const { query, setQuery, matches, selected } = useRows(props);
	const blocked = !restore && ["pending", "failed", "official"].includes(first.phase);
	const disabled = busy || !!pending || blocked;
	if (preview) return <Removal ui={ui} preview={preview} model={model} state={state} disabled={disabled} />;
	const source = !restore && first.phase === "ready" && hero && (
		<div className="note">
			<b>{t("first")}</b>
			<p>{t(!data.canCreate ? "unavailableCreate" : first.enabled ? "auto" : "default")}</p>
			{first.enabled && (
				<Base
					ui={ui}
					value={first.base}
					data={data}
					disabled={disabled}
					select={(base) => void model.run({ action: "arm", enabled: true, base })}
				/>
			)}
		</div>
	);
	return (
		<React.Fragment>
			<FirstMessage {...props} />
			{narrow && source}
			{back && !restore && (
				<button
					type="button"
					data-wt={back.valid ? "back" : "skip"}
					title={back.path}
					disabled={disabled}
					onClick={() => void model.run({ action: back.valid ? "back" : "skip" })}
				>
					← {t(back.valid ? "back" : "skip")}
				</button>
			)}
			<div className="group">
				{t("checkedOut")} · {matches.length}
			</div>
			{(trees.length > 5 || query) && (
				<input
					type="search"
					data-wt="search"
					aria-label={t("search")}
					placeholder={t("search")}
					value={query}
					onChange={(event) => setQuery(event.target.value)}
				/>
			)}
			<div className="rows">
				{matches.map((row) => (
					<button
						type="button"
						key={row.path}
						data-wt="row"
						data-path={row.path}
						title={row.path}
						disabled={pending === "previewRemove"}
						aria-pressed={row === selected}
						onClick={() => model.choose(row.path)}
					>
						<span className="clip">{name(row, t)}</span>
						<small>{status(row, t)}</small>
					</button>
				))}
			</div>
			<Details ui={ui} selected={selected} disabled={disabled} model={model} data={data} />
			{!narrow && source}
			{!hero && !restore && first.phase === "done" && <Create {...props} />}
		</React.Fragment>
	);
}

/** Switch native dialog mode on resize and focus the safe action on each new preview. */
function useDialog(React: ReactApi, narrow: boolean, step?: string) {
	const { useLayoutEffect, useRef } = React;
	const dialog = useRef<HTMLDialogElement>(null);
	useLayoutEffect(() => {
		const node = dialog.current;
		if (!node) return;
		if (narrow) node.showModal();
		else node.show();
		return () => {
			node.close();
		};
	}, [narrow]);

	useLayoutEffect(() => {
		const node = dialog.current;
		if (!node) return;
		node.scrollTop = 0;
		if (step) node.querySelector<HTMLButtonElement>("[data-wt=cancel]")?.focus();
	}, [step]);
	return dialog;
}

/** Bind the dialog component once so ordinary store updates retain form and search state. */
export function panel(React: ReactApi, t: Translator) {
	const ui = { React, t };
	return function Panel(props: Props) {
		const { state, trigger, busy, narrow, model } = props;
		const { data, pending, error, notice, preview } = state;
		const dialog = useDialog(React, narrow, preview?.previewId);
		/** Escape cancels a preview first and returns focus to the trigger on dismissal. */
		function dismiss() {
			if (preview) {
				model.cancelPreview();
				return;
			}
			model.close();
			trigger.current?.focus();
		}
		return (
			<dialog
				ref={dialog}
				className="dwt sheet"
				data-wt="dialog"
				data-layout={narrow ? "picker" : "drawer"}
				aria-label={t("list")}
				onKeyDown={(event) => {
					if (event.key === "Escape") {
						event.stopPropagation();
						event.preventDefault();
						dismiss();
					}
				}}
				onCancel={(event) => {
					event.preventDefault();
					dismiss();
				}}
			>
				<header>
					<b>{t("list")}</b>
					<small className="clip" title={data?.root}>
						{data?.root.split("/").at(-1)}
					</small>
					<button
						type="button"
						data-wt="refresh"
						disabled={!!pending}
						onClick={() => void model.run({ action: "list" })}
					>
						{t("refresh")}
					</button>
					<button
						type="button"
						data-wt="close"
						disabled={!!pending && pending !== "list"}
						aria-label={t("close")}
						onClick={() => {
							model.close();
							trigger.current?.focus();
						}}
					>
						×
					</button>
				</header>
				{pending && <progress aria-label={t(pending === "list" ? "loading" : "saving")} />}
				{error && error !== data?.first.error && (
					<p role="alert" data-wt="error">
						{hostMessage(t, error)}
					</p>
				)}
				{notice && <output data-wt="notice">{notice}</output>}
				{busy && <output data-wt="busy">{t("busy")}</output>}
				{data?.warning && data.warning !== data.first.error && data.warning !== error && (
					<p className="warn">{hostMessage(t, data.warning)}</p>
				)}
				{data?.archiveNotes?.length ? <p data-wt="archive">{data.archiveNotes.join(" ")}</p> : null}
				{data && <Trees ui={ui} {...props} data={data} />}
			</dialog>
		);
	};
}
