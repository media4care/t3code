import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { resolveGitExplorerSearch } from "./chatThreadActions";

describe("chatThreadActions", () => {
  it("opens the selected chat's repository and worktree in its own environment", () => {
    const activeThread = {
      environmentId: EnvironmentId.make("remote"),
      projectId: ProjectId.make("selected-project"),
      worktreePath: "/worktrees/selected-chat",
    };
    expect(resolveGitExplorerSearch({ activeThread, activeDraftThread: null })).toEqual(
      activeThread,
    );
  });

  it("follows draft chats and drops the previous worktree when switching to a local chat", () => {
    const project = {
      environmentId: EnvironmentId.make("local"),
      projectId: ProjectId.make("another-project"),
    };
    const activeDraftThread = { ...project, worktreePath: "/worktrees/draft" };
    expect(resolveGitExplorerSearch({ activeThread: null, activeDraftThread })).toEqual(
      activeDraftThread,
    );
    expect(
      resolveGitExplorerSearch({
        activeThread: { ...project, worktreePath: null },
        activeDraftThread,
      }),
    ).toEqual(project);
    expect(resolveGitExplorerSearch({ activeThread: null, activeDraftThread: null })).toEqual({});
  });
});
