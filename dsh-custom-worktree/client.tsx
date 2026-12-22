import type { ComponentType, ReactNode } from "react";
import { badges } from "./client/badges.ts";
import { en, type Translator, zh } from "./client/messages.ts";
import { panel } from "./client/panel.tsx";
import { type Blocks, Controller } from "./client/state.ts";
import { css } from "./client/style.ts";
import type { CreatePortal, ReactApi, Remote, SessionProps } from "./client/types.ts";
import { contribution } from "./contract.ts";

export type { ReactApi, Remote, SessionProps } from "./client/types.ts";

const id = "dsh-custom-worktree";

/** The sidebar and conversation slots can mount in either order. */
function selection(ctx: any) {
	const listeners = new Set<() => void>();
	let target: string | undefined;
	/** Notify all mounted entries when the pending session changes. */
	function select(next?: string) {
		target = next;
		for (const listener of listeners) listener();
	}
	/** Observe a pending open request until its conversation becomes active. */
	function subscribe(fn: () => void) {
		listeners.add(fn);
		return () => {
			listeners.delete(fn);
		};
	}
	return {
		subscribe,
		requested: (sessionId: string) => target === sessionId,
		clear: () => select(),
		open(sessionId: string) {
			select(sessionId);
			ctx.uiWorkspace.openSession(sessionId);
			ctx.timeout(() => {
				if (target === sessionId) select();
			}, 10000);
		},
	};
}

/** Services shared by the slots of one plugin registration. */
type UI = {
	React: ReactApi;
	createPortal: CreatePortal;
	Branch: ComponentType;
	t: Translator;
	selection: ReturnType<typeof selection>;
	badges: ReturnType<typeof badges>;
	Panel: ReturnType<typeof panel>;
	api: Remote;
	blocks: Blocks;
};

/** The trailing badge is informational. The hover action also opens the session. */
function Sidebar(props: SessionProps & { hover: boolean; ui: UI }) {
	const {
		Branch,
		React,
		t,
		selection,
		badges: { useBadge },
	} = props.ui;
	const value = useBadge(props);
	if (value === undefined) return null;
	const label = value ?? t("detached");
	const title = `${t("list")} · ${label}`;
	const attrs = {
		title,
		"data-session": props.sessionId,
		style: {
			display: "inline-flex",
			alignItems: "center",
			gap: 2,
			maxWidth: 76,
			color: "var(--dsw-alias-brand-primary)",
			fontSize: 11,
		},
	};
	const content = (
		<React.Fragment>
			<Branch />
			<span style={{ overflow: "hidden", whiteSpace: "nowrap", textOverflow: "ellipsis" }}>{label}</span>
		</React.Fragment>
	);
	return props.hover ? (
		<button
			type="button"
			{...attrs}
			data-wt="side"
			aria-label={title}
			onClick={() => selection.open(props.sessionId)}
		>
			{content}
		</button>
	) : (
		<span {...attrs} data-wt="trailing">
			{content}
		</span>
	);
}

/** Observe the entire session frame. Reserving space shrinks the composer, never this frame. */
function useTrigger(React: ReactApi, visible: boolean, sessionId: string) {
	const { useRef, useState, useLayoutEffect } = React;
	const trigger = useRef<HTMLButtonElement>(null);
	const [dock, setDock] = useState<HTMLElement | null>(null);
	const [width, measure] = useState(0);
	useLayoutEffect(() => {
		const button = trigger.current;
		if (!visible || !button) return;
		const scope = `[data-conversation-variant="main"][data-conversation-session="${CSS.escape(sessionId)}"]`;
		const frame = button.ownerDocument.querySelector<HTMLElement>(`${scope} .dwt-dock`);
		setDock(frame);
		if (!frame) return;
		const resize = () => measure(frame.clientWidth);
		const observer = new ResizeObserver(resize);
		observer.observe(frame);
		resize();
		return () => observer.disconnect();
	}, [visible, sessionId]);
	return { trigger, dock, narrow: !dock || width < 800 };
}

/** A keyed entry owns the controller for one session and one display location. */
type EntryProps = SessionProps & { hero: boolean; ui: UI };

/** Refresh on session changes and consume sidebar requests only once the session opens. */
function useConversation(props: EntryProps) {
	const { sessionId, ui } = props;
	const {
		React,
		api,
		blocks,
		t,
		badges: { publish },
		selection,
	} = ui;
	const { useLayoutEffect, useMemo, useSyncExternalStore } = React;
	const active = props.useSession((s) => s.sessionId === sessionId && !s.removed && s.openState === "open");
	const running = props.useSession((s) => s.running);
	const permission = props.useProjection("permissions")?.currentValue;
	const cwd = props.useSessions(
		(s) => s.projectionsBySession[sessionId]?.values.workingDirectory ?? s.byId[sessionId]?.cwd,
	);
	const model = useMemo(
		() => new Controller({ id: sessionId, api, blocks, t, branch: (b) => publish(sessionId, b) }),
		[sessionId],
	);
	const state = useSyncExternalStore(model.subscribe, model.snapshot);
	const requested = useSyncExternalStore(selection.subscribe, () => selection.requested(sessionId));
	useLayoutEffect(() => () => model.dispose(), [model]);
	useLayoutEffect(() => {
		if (active) void model.run({ action: "list" });
	}, [active, model, cwd, running, permission]);
	useLayoutEffect(() => {
		if (requested && active) {
			selection.clear();
			model.open();
		}
	}, [active, model, requested]);
	return { model, state, busy: running || !active || !!state.data?.busy };
}

/** Use the same trigger in the hero and header, with first-message controls in the hero only. */
function Entry(props: EntryProps) {
	const {
		sessionId,
		hero,
		ui: { React, t, Panel, Branch, createPortal },
	} = props;
	const Portal = props.useDocumentPortal();
	const { model, state, busy } = useConversation(props);
	const { open, data, error, pending } = state;
	const visible = !!(data || error || open);
	const { trigger, dock, narrow } = useTrigger(React, visible, sessionId);
	if (!visible) return null;
	const sheet = open && (
		<Panel state={state} model={model} hero={hero} trigger={trigger} busy={busy} narrow={narrow} />
	);
	const current = data?.trees.find((tree) => tree.isCurrent);
	const first = data?.first;
	const ready = hero && first?.phase === "ready" && !data?.restore;
	const label = state.needsTree
		? t("pickTree")
		: ready && first.enabled
			? first.base
			: current
				? (current.branch ?? t("detached"))
				: t("list");
	return (
		<div className="dwt trigger" data-narrow={narrow}>
			<style>{css}</style>
			<button
				ref={trigger}
				type="button"
				data-session={sessionId}
				data-wt={hero ? "hero" : "header"}
				title={state.needsTree ? t("restore") : `${t("list")} · ${label}`}
				aria-haspopup="dialog"
				aria-expanded={open}
				onClick={() => (open ? model.close() : model.open())}
			>
				<Branch />
				<span className="clip">{label}</span>
				{hero && "⌄"}
			</button>
			{ready && (
				<label title={t("new")}>
					<input
						type="checkbox"
						data-wt="arm"
						aria-label={t("new")}
						checked={first.enabled}
						disabled={busy || !!pending || !!state.preview || (!data?.canCreate && !first.enabled)}
						onChange={(event) =>
							void model.run({ action: "arm", enabled: event.target.checked, base: first.base })
						}
					/>
					{t(narrow ? "short" : "new")}
				</label>
			)}
			{open && (dock ? createPortal(sheet, dock) : <Portal>{sheet}</Portal>)}
		</div>
	);
}

/** Register stable slot components and share pending selections across them. */
function register(ctx: any, React: ReactApi, createPortal: CreatePortal) {
	ctx.effect(() => ctx.locale.register(id, { zh, en }));
	const t: Translator = ctx.locale.bind(id);
	const api: Remote = ctx.remote.customWorktree;
	/** Label the trigger and sidebar badge with the same decorative branch glyph. */
	function Branch() {
		return (
			<svg
				width="16"
				height="16"
				viewBox="0 0 20 20"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.6"
				aria-hidden="true"
			>
				<circle cx="5" cy="4" r="2.2" />
				<circle cx="5" cy="16" r="2.2" />
				<circle cx="15" cy="5" r="2.2" />
				<path d="M5 6.2v7.6M15 7.2c0 5-8 3-10 6.6" />
			</svg>
		);
	}

	const ui: UI = {
		Branch,
		React,
		createPortal,
		t,
		api,
		blocks: ctx.conversation.blocks,
		selection: selection(ctx),
		badges: badges(React, api),
		Panel: panel(React, t),
	};
	/** Give the hero the Forge-compatible slot identity and priority. */
	function slot(name: string, component: ComponentType<SessionProps>, hero = false) {
		ctx.slots.inject(name, () =>
			ctx.slots.register(
				{
					name,
					id: hero ? "forge-panel.worktree" : id,
					priority: hero ? -100 : 0,
					order: -20,
					locale: id,
				},
				component,
			),
		);
	}
	// Keep the scroll body as a direct flex item in every phase, including an active chat.
	const frame = "conversation.hero.frame";
	ctx.slots.inject(frame, () =>
		ctx.slots.register({ name: frame, id }, ({ children }: { children: ReactNode }) => (
			<React.Fragment>
				{children}
				<div className="dwt-dock" style={{ position: "absolute", inset: 0, pointerEvents: "none" }} />
			</React.Fragment>
		)),
	);
	slot("conversation.hero.options", (props) => <Entry key={props.sessionId} {...props} ui={ui} hero />, true);
	slot("conversation.session.header.actions", (props) => (
		<Entry key={props.sessionId} {...props} ui={ui} hero={false} />
	));
	slot("sidebar.session.row.trailing", (props) => <Sidebar {...props} ui={ui} hover={false} />);
	slot("sidebar.workspaces.session.row.action", (props) => <Sidebar {...props} ui={ui} hover />);
}

window.__ModuleLoader__.load({
	id,
	factory(require) {
		const React = require("react");
		const { createPortal } = require("react-dom");
		return {
			inject: ["slots", "remote", "uiWorkspace", "conversation", "locale", "timer"],
			async apply(ctx: any) {
				await ctx.remote.$mount(contribution);
				ctx.inject(["remote.customWorktree"], (ctx: any) => register(ctx, React, createPortal));
			},
		};
	},
});
