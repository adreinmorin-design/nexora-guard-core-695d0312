import { createContext, useContext } from "react";

export type WorkspaceInfo = { orgId: string; orgName: string; roles: string[] };

const WorkspaceContext = createContext<WorkspaceInfo | null>(null);

export const WorkspaceProvider = WorkspaceContext.Provider;

/**
 * The signed-in member's workspace as resolved server-side by ensureWorkspace.
 * Used only to choose what to show; every server function re-checks roles.
 */
export function useWorkspace(): WorkspaceInfo | null {
  return useContext(WorkspaceContext);
}

export function hasAnyRole(ws: WorkspaceInfo | null, roles: string[]): boolean {
  return Boolean(ws?.roles.some((r) => roles.includes(r)));
}
