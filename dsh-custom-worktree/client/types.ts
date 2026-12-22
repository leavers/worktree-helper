import type { ComponentType, ReactNode } from "react";
import type { Request, Response } from "../types.ts";

/** React supplied by the Web module loader so every slot uses the host renderer. */
export type ReactApi = typeof import("react");
/** Render inside a slot in the same conversation document. */
export type CreatePortal = (children: ReactNode, target: HTMLElement) => ReactNode;
/** Web modules provided by the DSH client. */
interface ClientRequire {
	(name: "react"): ReactApi;
	(name: "react-dom"): { createPortal: CreatePortal };
}
/** Remote calls can fail before a worktree command returns its own response. */
type Result = { ok: true; value: Response } | { ok: false; error: { message: string } };
/** Worktree commands and the lightweight sidebar lookup exposed by the host. */
export interface Remote {
	run(session: string, request: Request, signal: AbortSignal): Promise<Result>;
	badge(session: string, signal: AbortSignal): Promise<Result>;
}
/** Session selectors and document portal shared by the conversation and sidebar slots. */
export interface SessionProps {
	sessionId: string;
	useProjection(key: "permissions"): { currentValue: string } | undefined;
	useSession<T>(
		read: (snapshot: { running: boolean; removed: boolean; openState: string; sessionId: string }) => T,
	): T;
	useSessions<T>(
		read: (snapshot: {
			byId: Record<string, { cwd: string }>;
			projectionsBySession: Record<string, { values: { workingDirectory?: string } }>;
		}) => T,
	): T;
	useDocumentPortal(): ComponentType<{ children: ReactNode }>;
}

declare global {
	/** The Web host registers client factories lazily and provides their runtime dependencies. */
	interface Window {
		__ModuleLoader__: {
			load(plugin: { id: string; factory: (require: ClientRequire) => unknown }): void;
		};
	}
}
