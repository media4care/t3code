import * as Schema from "effect/Schema";
import { NonNegativeInt, PositiveInt, ProjectId } from "./baseSchemas.ts";

const GitExplorerScope = {
  projectId: ProjectId,
  worktreePath: Schema.optional(Schema.String),
  // Relative to the selected worktree; nested submodules join their paths with "/".
  submodulePath: Schema.optional(
    Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4096)),
  ),
};
const GitExplorerHash = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/));
export const GitExplorerOverviewInput = Schema.Struct(GitExplorerScope);
export type GitExplorerOverviewInput = typeof GitExplorerOverviewInput.Type;
export const GitExplorerRef = Schema.Struct({
  name: Schema.String,
  shortName: Schema.String,
  kind: Schema.Literals(["local", "remote", "tag"]),
  hash: GitExplorerHash,
  upstream: Schema.NullOr(Schema.String),
  ahead: Schema.NullOr(NonNegativeInt),
  behind: Schema.NullOr(NonNegativeInt),
  upstreamMissing: Schema.Boolean,
});
export type GitExplorerRef = typeof GitExplorerRef.Type;
export const GitExplorerWorktree = Schema.Struct({
  path: Schema.String,
  headHash: Schema.NullOr(GitExplorerHash),
  branch: Schema.NullOr(Schema.String),
  bare: Schema.Boolean,
  locked: Schema.Boolean,
});
export type GitExplorerWorktree = typeof GitExplorerWorktree.Type;
export const GitExplorerStash = Schema.Struct({
  name: Schema.String,
  hash: GitExplorerHash,
  subject: Schema.String,
  createdAt: Schema.String,
});
export type GitExplorerStash = typeof GitExplorerStash.Type;
export const GitExplorerSubmodule = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  url: Schema.NullOr(Schema.String),
  recordedHash: Schema.NullOr(GitExplorerHash),
  headHash: Schema.NullOr(GitExplorerHash),
  state: Schema.Literals(["in-sync", "out-of-sync", "uninitialized", "conflicted"]),
});
export type GitExplorerSubmodule = typeof GitExplorerSubmodule.Type;
export const GitExplorerOverviewResult = Schema.Struct({
  repositoryPath: Schema.String,
  selectedWorktreePath: Schema.String,
  headHash: Schema.NullOr(GitExplorerHash),
  headBranch: Schema.NullOr(Schema.String),
  worktrees: Schema.Array(GitExplorerWorktree),
  refs: Schema.Array(GitExplorerRef),
  stashes: Schema.Array(GitExplorerStash),
  // Optional so clients keep working against servers that predate submodules.
  submodules: Schema.optional(Schema.Array(GitExplorerSubmodule)),
  remotes: Schema.optional(Schema.Array(Schema.String)),
  lastFetchAt: Schema.NullOr(Schema.String),
  snapshotId: Schema.String,
});
export type GitExplorerOverviewResult = typeof GitExplorerOverviewResult.Type;
const GitExplorerMergeAssessment = {
  mergeStatus: Schema.Literals(["merged", "equivalent", "unmerged", "unknown"]),
  reason: Schema.NullOr(
    Schema.Literals([
      "missing-base",
      "shallow",
      "merge-commits",
      "limit",
      "unrelated",
      "read-failed",
    ]),
  ),
};
export const GitExplorerBranchStatus = Schema.Struct({
  name: Schema.String,
  hash: GitExplorerHash,
  ...GitExplorerMergeAssessment,
  targetRef: Schema.NullOr(Schema.String),
  targetHash: Schema.NullOr(GitExplorerHash),
  upstream: Schema.optional(
    Schema.Struct({
      name: Schema.String,
      hash: GitExplorerHash,
      ...GitExplorerMergeAssessment,
    }),
  ),
  deleteBlockedReason: Schema.NullOr(
    Schema.Literals(["checked-out", "protected", "unmerged", "unknown"]),
  ),
  // Linked worktree holding the branch. When deletion is not blocked, deleting removes it too.
  checkedOutAt: Schema.optional(Schema.String),
});
export type GitExplorerBranchStatus = typeof GitExplorerBranchStatus.Type;
const GitExplorerLocalBranch = Schema.String.check(
  Schema.isPattern(/^refs\/heads\/.+/),
  Schema.isMaxLength(1024),
);
export const GitExplorerBranchStatusesInput = Schema.Struct({
  ...GitExplorerScope,
  snapshotId: Schema.String,
  branches: Schema.Array(GitExplorerLocalBranch).check(Schema.isMaxLength(32)),
});
export type GitExplorerBranchStatusesInput = typeof GitExplorerBranchStatusesInput.Type;
export const GitExplorerBranchStatusesResult = Schema.Struct({
  branches: Schema.Array(GitExplorerBranchStatus),
});
export type GitExplorerBranchStatusesResult = typeof GitExplorerBranchStatusesResult.Type;
export const GitExplorerDeleteBranchInput = Schema.Struct({
  ...GitExplorerScope,
  branchName: GitExplorerLocalBranch,
  expectedHash: GitExplorerHash,
  expectedTargetRef: Schema.NullOr(Schema.String),
  expectedTargetHash: Schema.NullOr(GitExplorerHash),
  allowEquivalent: Schema.Boolean,
  force: Schema.optional(Schema.Boolean),
  // The reviewed `checkedOutAt` worktree, removed before the branch. Without it a checkout blocks deletion.
  removeWorktree: Schema.optional(Schema.String),
});
export type GitExplorerDeleteBranchInput = typeof GitExplorerDeleteBranchInput.Type;
export const GitExplorerRunActionInput = Schema.Struct({
  ...GitExplorerScope,
  expectedHead: Schema.NullOr(GitExplorerHash),
  expectedBranch: Schema.NullOr(Schema.String),
  action: Schema.Literals([
    "push",
    "pull",
    "fetch",
    "stash",
    "apply-stash",
    "pop-stash",
    "drop-stash",
    "switch",
    "rename",
    "stage",
    "unstage",
    "discard",
    "commit",
    "reset",
    "merge",
    "release",
    "create-tag",
    "push-tag",
    "delete-tag",
  ]),
  message: Schema.optional(Schema.String.check(Schema.isMaxLength(10000))),
  stashHash: Schema.optional(GitExplorerHash),
  restoreIndex: Schema.optional(Schema.Boolean),
  // `switch` also takes a remote-tracking branch, checking out the local branch that tracks it.
  branchName: Schema.optional(
    Schema.String.check(Schema.isPattern(/^refs\/(heads|remotes)\/.+/), Schema.isMaxLength(1024)),
  ),
  branchHash: Schema.optional(GitExplorerHash),
  newName: Schema.optional(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(1024))),
  filePaths: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4096))).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(2000),
    ),
  ),
  fileStage: Schema.optional(Schema.Literals(["unstaged", "untracked"])),
  changeToken: Schema.optional(Schema.String),
  // Discarding several files: one stage and reviewed patch token per `filePaths` entry.
  fileStages: Schema.optional(
    Schema.Array(Schema.Literals(["unstaged", "untracked"])).check(Schema.isMaxLength(2000)),
  ),
  changeTokens: Schema.optional(Schema.Array(Schema.String).check(Schema.isMaxLength(2000))),
  indexVersion: Schema.optional(Schema.String),
  amend: Schema.optional(Schema.Boolean),
  // Push with --force-with-lease.
  force: Schema.optional(Schema.Boolean),
  tagName: Schema.optional(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(1024))),
  revision: Schema.optional(GitExplorerHash),
  resetMode: Schema.optional(Schema.Literals(["soft", "mixed", "hard"])),
  // Merge this local or remote-tracking branch (full ref), which must still point at `revision`.
  mergeRef: Schema.optional(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(1024))),
  remote: Schema.optional(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(1024))),
  // Release `mergeRef` at `revision` as the reviewed plan's `tagName`, built on `releaseBase`.
  releaseChannel: Schema.optional(Schema.Literals(["beta", "production"])),
  releaseBase: Schema.optional(GitExplorerHash),
});
export type GitExplorerRunActionInput = typeof GitExplorerRunActionInput.Type;
export const GitExplorerRunActionResult = Schema.Struct({
  message: Schema.String,
  // Set when a merge stopped with conflicts and is still in progress.
  conflictedPaths: Schema.optional(Schema.Array(Schema.String)),
});
export type GitExplorerRunActionResult = typeof GitExplorerRunActionResult.Type;

// Releases follow one convention: `master` (or `main`) merges into the newest `vX.Y` branch,
// and a `vX.Y` tip is tagged `X.Y.N` for production or `X.Y.N-betaM` for beta.
export const GIT_EXPLORER_RELEASE_REMOTE = "origin";
const RELEASE_MAIN_BRANCHES = new Set(["master", "main"]);
const RELEASE_BRANCH = /^v(\d{1,4})\.(\d{1,4})$/;

/** The version of a `vX.Y` release branch, or null for any other name. */
export function gitExplorerReleaseBranchVersion(name: string) {
  const match = RELEASE_BRANCH.exec(name);
  return match ? ([Number(match[1]), Number(match[2])] as const) : null;
}

/** The branch name a release can start from, given a branch's name without `origin/`. */
export function gitExplorerReleaseSourceKind(name: string) {
  return RELEASE_MAIN_BRANCHES.has(name)
    ? "main"
    : gitExplorerReleaseBranchVersion(name)
      ? "release-branch"
      : null;
}

export const GitExplorerReleaseChannel = Schema.Literals(["beta", "production"]);
export type GitExplorerReleaseChannel = typeof GitExplorerReleaseChannel.Type;
export const GitExplorerReleasePlanInput = Schema.Struct({
  ...GitExplorerScope,
  channel: GitExplorerReleaseChannel,
  // A local or `origin/` branch (full ref) that must still point at `revision`.
  sourceRef: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(1024)),
  revision: GitExplorerHash,
});
export type GitExplorerReleasePlanInput = typeof GitExplorerReleasePlanInput.Type;
export const GitExplorerReleasePlanResult = Schema.Struct({
  channel: GitExplorerReleaseChannel,
  source: Schema.String,
  releaseBranch: Schema.String,
  // The release branch commit the plan builds on; the release refuses to run if it moved.
  base: GitExplorerHash,
  tag: Schema.String,
  previousRelease: Schema.NullOr(Schema.Struct({ tag: Schema.String, createdAt: Schema.String })),
  // Set when the source is merged into the release branch first.
  merge: Schema.NullOr(
    Schema.Struct({
      commits: Schema.Array(Schema.Struct({ hash: GitExplorerHash, subject: Schema.String })),
      total: NonNegativeInt,
      // The release branch is checked out here, so conflicts stop in this worktree.
      inWorktree: Schema.Boolean,
    }),
  ),
  // Commits the release ships since the previous release, newest first and capped; null for a first release.
  changes: Schema.NullOr(
    Schema.Struct({
      commits: Schema.Array(Schema.Struct({ hash: GitExplorerHash, subject: Schema.String })),
      total: NonNegativeInt,
    }),
  ),
  // The commit tagged when nothing is merged.
  tagCommit: Schema.NullOr(GitExplorerHash),
  // Commits the push publishes to the release branch besides a merge it creates.
  unpublished: NonNegativeInt,
  // Why this release cannot run now.
  blocked: Schema.NullOr(Schema.String),
});
export type GitExplorerReleasePlanResult = typeof GitExplorerReleasePlanResult.Type;
// Releases `mergeRef` at `revision` as the reviewed plan's `tagName`, built on `releaseBase`.
export const GitExplorerReleaseInput = Schema.Struct({
  ...GitExplorerScope,
  expectedHead: Schema.NullOr(GitExplorerHash),
  expectedBranch: Schema.NullOr(Schema.String),
  mergeRef: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(1024)),
  revision: GitExplorerHash,
  releaseChannel: GitExplorerReleaseChannel,
  tagName: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(1024)),
  releaseBase: GitExplorerHash,
});
export type GitExplorerReleaseInput = typeof GitExplorerReleaseInput.Type;
export const GitExplorerReleaseStep = Schema.Literals(["fetch", "merge", "tag", "push"]);
export type GitExplorerReleaseStep = typeof GitExplorerReleaseStep.Type;
export const GitExplorerReleaseEvent = Schema.Union([
  Schema.TaggedStruct("step", { step: GitExplorerReleaseStep }),
  // A local Git hook started, or null once it finished.
  Schema.TaggedStruct("hook", { hookName: Schema.NullOr(Schema.String) }),
  Schema.TaggedStruct("output", { text: Schema.String }),
  Schema.TaggedStruct("done", { result: GitExplorerRunActionResult }),
]);
export type GitExplorerReleaseEvent = typeof GitExplorerReleaseEvent.Type;
export const GitExplorerHistoryInput = Schema.Struct({
  ...GitExplorerScope,
  snapshotId: Schema.String,
  cursor: Schema.optional(NonNegativeInt.check(Schema.isLessThanOrEqualTo(1_000_000))),
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(200))),
  // A ref name limits history to that one branch.
  historyScope: Schema.optional(
    Schema.Union([
      Schema.Literals(["all", "current"]),
      Schema.String.check(
        Schema.isPattern(/^refs\/(?:heads|remotes)\/.+/),
        Schema.isMaxLength(1024),
      ),
    ]),
  ),
  searchField: Schema.optional(Schema.Literals(["message", "author", "hash", "path"])),
  search: Schema.optional(Schema.String.check(Schema.isMaxLength(256))),
});
export type GitExplorerHistoryInput = typeof GitExplorerHistoryInput.Type;
export const GitExplorerCommit = Schema.Struct({
  hash: GitExplorerHash,
  parents: Schema.Array(GitExplorerHash),
  subject: Schema.String,
  authorName: Schema.String,
  authorEmail: Schema.String,
  authoredAt: Schema.String,
  committedAt: Schema.String,
  upstreamStatus: Schema.Literals(["local-only", "upstream-only", "shared", "other", "unknown"]),
});
export type GitExplorerCommit = typeof GitExplorerCommit.Type;
export const GitExplorerHistoryResult = Schema.Struct({
  commits: Schema.Array(GitExplorerCommit),
  nextCursor: Schema.NullOr(NonNegativeInt),
});
export type GitExplorerHistoryResult = typeof GitExplorerHistoryResult.Type;
export const GitExplorerDetailsInput = Schema.Struct({
  ...GitExplorerScope,
  revision: Schema.NullOr(GitExplorerHash),
});
export type GitExplorerDetailsInput = typeof GitExplorerDetailsInput.Type;
export const GitExplorerFileStage = Schema.Literals([
  "committed",
  "staged",
  "unstaged",
  "untracked",
  "stash-untracked",
]);
export type GitExplorerFileStage = typeof GitExplorerFileStage.Type;
export const GitExplorerFile = Schema.Struct({
  path: Schema.String,
  oldPath: Schema.NullOr(Schema.String),
  status: Schema.Literals([
    "added",
    "modified",
    "deleted",
    "renamed",
    "copied",
    "unmerged",
    "untracked",
  ]),
  stage: GitExplorerFileStage,
  additions: Schema.NullOr(NonNegativeInt),
  deletions: Schema.NullOr(NonNegativeInt),
  binary: Schema.Boolean,
});
export type GitExplorerFile = typeof GitExplorerFile.Type;
export const GitExplorerDetailsResult = Schema.Struct({
  indexVersion: Schema.optional(Schema.String),
  stash: Schema.NullOr(GitExplorerStash),
  commit: Schema.NullOr(Schema.Struct({ ...GitExplorerCommit.fields, body: Schema.String })),
  comparisonParent: Schema.NullOr(GitExplorerHash),
  files: Schema.Array(GitExplorerFile),
  truncated: Schema.Boolean,
});
export type GitExplorerDetailsResult = typeof GitExplorerDetailsResult.Type;
export const GitExplorerPatchInput = Schema.Struct({
  ...GitExplorerDetailsInput.fields,
  path: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4096)),
  stage: GitExplorerFileStage,
});
export type GitExplorerPatchInput = typeof GitExplorerPatchInput.Type;
export const GitExplorerPatchResult = Schema.Struct({
  changeToken: Schema.optional(Schema.String),
  patch: Schema.String,
  binary: Schema.Boolean,
  truncated: Schema.Boolean,
});
export type GitExplorerPatchResult = typeof GitExplorerPatchResult.Type;
export class GitExplorerError extends Schema.TaggedError<GitExplorerError>()("GitExplorerError", {
  operation: Schema.String,
  reason: Schema.Literals([
    "project-not-found",
    "invalid-worktree",
    "invalid-submodule",
    "invalid-revision",
    "invalid-path",
    "snapshot-expired",
    "read-failed",
    "too-large",
    "invalid-branch",
    "branch-changed",
    "branch-checked-out",
    "branch-protected",
    "branch-not-merged",
    "write-failed",
    "worktree-changed",
    "stash-unavailable",
    "stash-apply-failed",
    "stash-drop-failed",
    "stash-pop-drop-failed",
    "branch-in-use",
    "branch-exists",
    "invalid-branch-name",
    "changes-changed",
    "commit-message-required",
    "invalid-reset",
    "merge-in-progress",
    "release-changed",
    "release-conflicts",
    "invalid-tag",
    "tag-changed",
    "invalid-remote",
    "submodule-has-changes",
  ]),
  /** For `branch-in-use`: the worktree that has the branch checked out. */
  worktreePath: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "project-not-found":
        return "The selected project is unavailable.";
      case "invalid-worktree":
        return "The selected worktree does not belong to this repository.";
      case "invalid-submodule":
        return "The selected submodule is not checked out in this worktree.";
      case "invalid-revision":
        return "The selected commit is unavailable in this repository.";
      case "invalid-path":
        return "The selected file is unavailable in this comparison.";
      case "snapshot-expired":
        return "History has expired. Refresh Git Explorer to continue.";
      case "too-large":
        return "This repository view is too large to load.";
      case "read-failed":
        return "Git Explorer could not read this repository.";
      case "invalid-branch":
        return "The selected local branch is unavailable.";
      case "branch-changed":
        return "The branch or its comparison base changed. Refresh and review it again.";
      case "branch-checked-out":
        return "This branch is checked out in a worktree and cannot be deleted.";
      case "branch-protected":
        return "The repository's base branch cannot be deleted from Git Explorer.";
      case "branch-not-merged":
        return "This branch has changes that are not confirmed merged into its base.";
      case "worktree-changed":
        return "The worktree branch or HEAD changed. Refresh Git Explorer and try again.";
      case "stash-unavailable":
        return "This stash is no longer available. Refresh Git Explorer and try again.";
      case "stash-apply-failed":
        return "Git could not fully apply this stash. The saved stash was kept. Check the working tree for conflicts or existing changes before trying again.";
      case "stash-drop-failed":
        return "Git could not delete this stash. Refresh Git Explorer and try again.";
      case "stash-pop-drop-failed":
        return "The stash was applied, but Git could not delete the saved entry. Refresh and delete it separately; do not apply it again.";
      case "branch-in-use":
        return this.worktreePath
          ? `This branch is checked out in the worktree at ${this.worktreePath}. Switch that worktree to another branch first, or work in it there.`
          : "This branch is checked out in another worktree.";
      case "branch-exists":
        return "A local branch with this name already exists and tracks something else.";
      case "invalid-branch-name":
        return "Enter a valid Git branch name.";
      case "changes-changed":
        return "The changes have changed since you reviewed them. Refresh and review them again.";
      case "commit-message-required":
        return "Enter a commit message.";
      case "invalid-reset":
        return "Choose a reset mode and a commit for the checked-out branch.";
      case "merge-in-progress":
        return "A merge is already in progress. Conclude or abort it before merging again.";
      case "release-changed":
        return "The release changed since you reviewed it. Review it again.";
      case "release-conflicts":
        return "The merge into the release branch has conflicts. Check out the release branch and release again to resolve them with an agent.";
      case "invalid-tag":
        return "Enter a valid Git tag name and select a commit.";
      case "tag-changed":
        return "This tag changed or was removed. Refresh Git Explorer and try again.";
      case "invalid-remote":
        return "Choose a configured Git remote.";
      case "submodule-has-changes":
        return "A submodule has uncommitted changes. Commit or discard them inside the submodule first.";
      case "write-failed":
        return "Git Explorer could not delete this branch.";
    }
  }
}
