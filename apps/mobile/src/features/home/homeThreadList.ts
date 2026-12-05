import * as HomeProjectScopes from "@t3tools/client-runtime/state/home-project-scopes";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, SidebarProjectGroupingMode } from "@t3tools/contracts";

import { m, type MessageResolver } from "../../i18n/messages";
import type { ThreadListV2PinnedProject } from "../threads/threadListV2";

export {
  findHomeProjectScope,
  homeProjectIconFallbacksByKey,
  resolveHomeProjectFilterScope,
  sortHomeProjectScopes,
  type HomeProjectScope,
  type HomeProjectSortOrder,
} from "@t3tools/client-runtime/state/home-project-scopes";

export function buildHomeProjectScopes(
  input: {
    readonly projects: ReadonlyArray<EnvironmentProject>;
    readonly environmentId: EnvironmentId | null;
    readonly projectGroupingMode: SidebarProjectGroupingMode;
  },
  resolve: MessageResolver = m,
): ReadonlyArray<HomeProjectScopes.HomeProjectScope> {
  return HomeProjectScopes.buildHomeProjectScopes(input, resolve);
}

/** Pinned, unarchived scopes for the thread list's Pinned projects section. */
export function pinnedHomeProjectScopes(
  scopes: ReadonlyArray<HomeProjectScopes.HomeProjectScope>,
): ReadonlyArray<ThreadListV2PinnedProject> {
  return scopes
    .filter((scope) => scope.pinned && !scope.archived)
    .map((scope) => ({ key: scope.key, title: scope.title, project: scope.representative }));
}
