import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitExplorer from "./GitExplorer.ts";

const projectId = ProjectId.make("git-explorer-test");
const scope = { projectId };
const layer = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-git-explorer-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-explorer-repo-" });
  const git = Effect.fn("GitExplorer.test.git")(function* (args: readonly string[]) {
    return (yield* driver.execute({ operation: "GitExplorer.test", cwd, args })).stdout.trim();
  });
  const write = (name: string, contents: string) =>
    fs.writeFileString(path.join(cwd, name), contents);
  yield* git(["init", "--initial-branch=main"]);
  yield* git(["config", "user.email", "test@example.com"]);
  yield* git(["config", "user.name", "Test Author"]);
  yield* git(["config", "core.autocrlf", "false"]);
  yield* write("hello.txt", "first\n");
  yield* git(["add", "."]);
  yield* git(["commit", "-m", "root"]);
  const root = yield* git(["rev-parse", "HEAD"]);
  const projectStore = Layer.mock(ProjectStore.ProjectStoreV2)({
    get: (id) =>
      Effect.succeed(
        id === projectId
          ? Option.some({
              projectId,
              title: "Git",
              hasCustomTitle: false,
              workspaceRoot: cwd,
              defaultModelSelection: null,
              defaultThreadEnvMode: null,
              autoPull: false,
              pinnedAt: null,
              archivedAt: null,
              faviconPath: null,
              projectIcon: null,
              scripts: [],
              trackedFolders: [],
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              deletedAt: null,
            })
          : Option.none(),
      ),
  });
  const explorer = yield* GitExplorer.GitExplorer.pipe(
    Effect.provide(GitExplorer.layer.pipe(Layer.provide(projectStore))),
  );
  return { fs, path, cwd, git, write, root, explorer, projectStore };
});

it.layer(layer)("GitExplorer", (it) => {
  it.effect.each(["soft", "mixed", "hard"] as const)(
    "resets the current branch with %s semantics and keeps its previous tip recoverable",
    (resetMode) =>
      Effect.gen(function* () {
        const { explorer, git, write, root, fs, path, cwd } = yield* fixture;
        yield* git(["branch", "other"]);
        yield* write("hello.txt", "second\n");
        yield* git(["commit", "-am", "second"]);
        const head = yield* git(["rev-parse", "HEAD"]);
        yield* write("hello.txt", "staged\n");
        yield* git(["add", "hello.txt"]);
        yield* write("hello.txt", "working\n");
        yield* write("untracked.txt", "keep me\n");
        yield* explorer.runAction({
          ...scope,
          action: "reset",
          expectedHead: head,
          expectedBranch: "main",
          revision: root,
          resetMode,
        });
        const overview = yield* explorer.overview(scope);
        assert.equal(overview.headHash, root);
        assert.equal(overview.headBranch, "main");
        assert.equal(yield* git(["rev-parse", "refs/heads/other"]), root);
        assert.equal(yield* git(["rev-parse", "ORIG_HEAD"]), head);
        assert.equal(yield* git(["rev-parse", "main@{1}"]), head);
        assert.equal(yield* git(["show", ":hello.txt"]), resetMode === "soft" ? "staged" : "first");
        assert.equal(
          yield* fs.readFileString(path.join(cwd, "hello.txt")),
          resetMode === "hard" ? "first\n" : "working\n",
        );
        assert.equal(yield* fs.readFileString(path.join(cwd, "untracked.txt")), "keep me\n");
      }),
  );

  it.effect("resets only the branch in the selected linked worktree", () =>
    Effect.gen(function* () {
      const { explorer, git, write, root, fs, path } = yield* fixture;
      yield* write("hello.txt", "second\n");
      yield* git(["commit", "-am", "second"]);
      const head = yield* git(["rev-parse", "HEAD"]);
      const worktreePath = path.join(yield* fs.makeTempDirectoryScoped(), "linked");
      yield* git(["worktree", "add", "-b", "topic", worktreePath]);
      yield* explorer.runAction({
        ...scope,
        worktreePath,
        action: "reset",
        revision: root,
        resetMode: "hard",
        expectedHead: head,
        expectedBranch: "topic",
      });
      assert.equal(yield* git(["rev-parse", "refs/heads/topic"]), root);
      assert.equal(yield* git(["rev-parse", "HEAD"]), head);
      assert.equal(yield* fs.readFileString(path.join(worktreePath, "hello.txt")), "first\n");
    }),
  );

  it.effect(
    "rejects reset requests with stale HEAD or branch, detached HEAD, missing modes and non-commit targets",
    () =>
      Effect.gen(function* () {
        const { explorer, git, write, root } = yield* fixture;
        yield* write("hello.txt", "second\n");
        yield* git(["commit", "-am", "second"]);
        const head = yield* git(["rev-parse", "HEAD"]);
        const target = {
          ...scope,
          action: "reset" as const,
          expectedHead: head,
          expectedBranch: "main",
          revision: root,
          resetMode: "hard" as const,
        };
        for (const request of [
          { ...target, expectedHead: root },
          { ...target, expectedBranch: "other" },
        ])
          assert.equal(
            (yield* explorer.runAction(request).pipe(Effect.flip)).reason,
            "worktree-changed",
          );
        assert.equal(
          (yield* explorer.runAction({ ...target, resetMode: undefined }).pipe(Effect.flip)).reason,
          "invalid-reset",
        );
        const blob = yield* git(["rev-parse", "HEAD:hello.txt"]);
        for (const revision of [blob, "f".repeat(40), undefined]) {
          assert.equal(
            (yield* explorer.runAction({ ...target, revision }).pipe(Effect.flip)).reason,
            "invalid-revision",
          );
        }
        assert.equal(yield* git(["rev-parse", "HEAD"]), head);
        yield* git(["checkout", "--detach", head]);
        assert.equal(
          (yield* explorer.runAction({ ...target, expectedBranch: null }).pipe(Effect.flip)).reason,
          "invalid-reset",
        );
        assert.equal(yield* git(["rev-parse", "HEAD"]), head);
      }),
  );

  it.effect(
    "creates tags at selected commits and pushes only the selected tag to a configured remote",
    () =>
      Effect.gen(function* () {
        const { explorer, git, write, root, fs, path, cwd } = yield* fixture;
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "t3-explorer-tags-" });
        yield* git(["init", "--bare", remote]);
        yield* git(["remote", "add", "publish", remote]);
        yield* write("hello.txt", "second\n");
        yield* git(["commit", "-am", "second"]);
        const head = yield* git(["rev-parse", "HEAD"]);
        const target = { ...scope, expectedHead: head, expectedBranch: "main", revision: root };
        yield* git(["config", "tag.gpgSign", "true"]);
        yield* explorer.runAction({ ...target, action: "create-tag", tagName: "v1.0" });
        assert.equal(yield* git(["rev-parse", "refs/tags/v1.0"]), root);
        yield* explorer.runAction({
          ...target,
          action: "create-tag",
          tagName: "v1.1",
          message: "Release notes",
        });
        assert.equal(yield* git(["cat-file", "-t", "refs/tags/v1.1"]), "tag");
        assert.include(yield* git(["cat-file", "-p", "refs/tags/v1.1"]), "Release notes");
        assert.deepEqual((yield* explorer.overview(scope)).remotes, ["publish"]);
        yield* explorer.runAction({
          ...target,
          action: "create-tag",
          tagName: "unrelated",
          message: "Keep local",
        });
        yield* git(["config", "push.followTags", "true"]);
        yield* fs.writeFileString(path.join(cwd, ".git/hooks/pre-push"), "#!/bin/sh\nexit 1\n", {
          mode: 0o755,
        });
        yield* explorer.runAction({
          ...target,
          action: "push-tag",
          tagName: "v1.1",
          remote: "publish",
        });
        assert.equal(
          yield* git(["--git-dir", remote, "rev-parse", "refs/tags/v1.1^{commit}"]),
          root,
        );
        assert.equal(
          yield* git(["--git-dir", remote, "for-each-ref", "--format=%(refname)"]),
          "refs/tags/v1.1",
        );
        assert.equal(
          yield* git(["--git-dir", remote, "rev-parse", "refs/tags/v1.1"]),
          yield* git(["rev-parse", "refs/tags/v1.1"]),
        );
        yield* explorer.runAction({ ...target, action: "delete-tag", tagName: "v1.1" });
        assert.equal(yield* git(["tag", "--list"]), "unrelated\nv1.0");
        assert.equal(
          yield* git(["--git-dir", remote, "rev-parse", "refs/tags/v1.1^{commit}"]),
          root,
        );
        assert.equal(yield* git(["rev-parse", "HEAD"]), head);
      }),
  );

  it.effect(
    "rejects invalid, duplicate and moved tags and keeps local tags after a rejected push",
    () =>
      Effect.gen(function* () {
        const { explorer, git, write, root, fs } = yield* fixture;
        const target = { ...scope, expectedHead: root, expectedBranch: "main", revision: root };
        for (const tagName of ["--bad", "bad..name", "bad:name"]) {
          const failure = yield* explorer
            .runAction({ ...target, action: "create-tag", tagName })
            .pipe(Effect.flip);
          assert.equal(failure._tag, "GitExplorerError");
        }
        yield* explorer.runAction({ ...target, action: "create-tag", tagName: "release" });
        assert.isTrue(
          yield* explorer
            .runAction({ ...target, action: "create-tag", tagName: "release" })
            .pipe(Effect.isFailure),
        );
        assert.isTrue(
          yield* explorer
            .runAction({
              ...target,
              action: "push-tag",
              tagName: "release",
              remote: "not-configured",
            })
            .pipe(Effect.isFailure),
        );
        yield* write("hello.txt", "new\n");
        yield* git(["commit", "-am", "new"]);
        const head = yield* git(["rev-parse", "HEAD"]);
        const current = { ...target, expectedHead: head };
        yield* git(["tag", "--no-sign", "-f", "release", head]);
        assert.isTrue(
          yield* explorer
            .runAction({ ...current, action: "delete-tag", tagName: "release" })
            .pipe(Effect.isFailure),
        );
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "t3-explorer-tags-rejected-" });
        yield* git(["init", "--bare", remote]);
        yield* git(["remote", "add", "origin", remote]);
        yield* git(["push", "origin", `${root}:refs/tags/release`]);
        assert.isTrue(
          yield* explorer
            .runAction({
              ...current,
              revision: head,
              action: "push-tag",
              tagName: "release",
              remote: "origin",
            })
            .pipe(Effect.isFailure),
        );
        assert.equal(yield* git(["rev-parse", "refs/tags/release"]), head);
        assert.equal(yield* git(["--git-dir", remote, "rev-parse", "refs/tags/release"]), root);
      }),
  );
  it.effect(
    "pops the selected stash after its list position changes and restores staged files",
    () =>
      Effect.gen(function* () {
        const { explorer, git, write, root, fs, path, cwd } = yield* fixture;
        const target = { ...scope, expectedHead: root, expectedBranch: "main" };
        yield* write("hello.txt", "saved staged\n");
        yield* git(["add", "hello.txt"]);
        yield* write("saved.txt", "saved untracked\n");
        yield* git(["stash", "push", "-u", "-m", "selected"]);
        const selected = yield* git(["rev-parse", "refs/stash"]);
        yield* write("newer.txt", "newer stash\n");
        yield* git(["stash", "push", "-u", "-m", "newer"]);
        const newer = yield* git(["rev-parse", "refs/stash"]);
        yield* explorer.runAction({ ...target, action: "pop-stash", stashHash: selected });
        assert.equal(yield* git(["show", ":hello.txt"]), "saved staged");
        assert.equal(yield* fs.readFileString(path.join(cwd, "saved.txt")), "saved untracked\n");
        assert.deepEqual(
          (yield* explorer.overview(scope)).stashes.map((stash) => stash.hash),
          [newer],
        );
      }),
  );

  it.effect("applies a stash without restoring the index when requested", () =>
    Effect.gen(function* () {
      const { explorer, git, write, root } = yield* fixture;
      yield* write("hello.txt", "saved staged\n");
      yield* git(["add", "hello.txt"]);
      yield* git(["stash", "push", "-m", "staged"]);
      const stashHash = yield* git(["rev-parse", "refs/stash"]);
      yield* explorer.runAction({
        ...scope,
        expectedHead: root,
        expectedBranch: "main",
        action: "apply-stash",
        stashHash,
        restoreIndex: false,
      });
      assert.equal(yield* git(["diff", "--cached", "--name-only"]), "");
      assert.include(yield* git(["diff"]), "saved staged");
      assert.equal((yield* explorer.overview(scope)).stashes[0]?.hash, stashHash);
    }),
  );

  it.effect("keeps a stash when pop encounters conflicts", () =>
    Effect.gen(function* () {
      const { explorer, git, write } = yield* fixture;
      yield* write("hello.txt", "stash edit\n");
      yield* git(["stash", "push", "-m", "conflicting"]);
      const stashHash = yield* git(["rev-parse", "refs/stash"]);
      yield* write("hello.txt", "branch edit\n");
      yield* git(["commit", "-am", "diverge"]);
      const expectedHead = yield* git(["rev-parse", "HEAD"]);
      const error = yield* explorer
        .runAction({
          ...scope,
          expectedHead,
          expectedBranch: "main",
          action: "pop-stash",
          stashHash,
          restoreIndex: false,
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "GitExplorerError");
      if (error._tag === "GitExplorerError") assert.equal(error.reason, "stash-apply-failed");
      assert.include(yield* git(["diff", "--name-only", "--diff-filter=U"]), "hello.txt");
      assert.equal((yield* explorer.overview(scope)).stashes[0]?.hash, stashHash);
    }),
  );

  it.effect("drops only the selected stash and rejects an already removed stash", () =>
    Effect.gen(function* () {
      const { explorer, git, write, root, fs, path, cwd } = yield* fixture;
      const target = { ...scope, expectedHead: root, expectedBranch: "main" };
      yield* write("hello.txt", "older\n");
      yield* git(["stash", "push", "-m", "older"]);
      const older = yield* git(["rev-parse", "refs/stash"]);
      yield* write("hello.txt", "newer\n");
      yield* git(["stash", "push", "-m", "newer"]);
      const newer = yield* git(["rev-parse", "refs/stash"]);
      yield* write("hello.txt", "keep working edit\n");
      yield* explorer.runAction({ ...target, action: "drop-stash", stashHash: older });
      assert.deepEqual(
        (yield* explorer.overview(scope)).stashes.map((stash) => stash.hash),
        [newer],
      );
      assert.equal(yield* fs.readFileString(path.join(cwd, "hello.txt")), "keep working edit\n");
      const error = yield* explorer
        .runAction({ ...target, action: "drop-stash", stashHash: older })
        .pipe(Effect.flip);
      assert.equal(error._tag, "GitExplorerError");
      if (error._tag === "GitExplorerError") assert.equal(error.reason, "stash-unavailable");
      yield* explorer.runAction({ ...target, action: "drop-stash", stashHash: newer });
      assert.isEmpty((yield* explorer.overview(scope)).stashes);
    }),
  );

  it.effect("searches snapshot history by message, author, hash and literal path", () =>
    Effect.gen(function* () {
      const { explorer, git, write, root } = yield* fixture;
      yield* write("[release].txt", "release\n");
      yield* git(["add", "."]);
      yield* git(["commit", "--author=Release Bot <release@example.com>", "-m", "Ship [release]"]);
      const release = yield* git(["rev-parse", "HEAD"]);
      yield* git(["switch", "-c", "feature", root]);
      yield* git(["commit", "--allow-empty", "-m", "feature only"]);
      const feature = yield* git(["rev-parse", "HEAD"]);
      yield* git(["switch", "main"]);
      yield* git(["commit", "--allow-empty", "-m", "Ship next"]);
      const latest = yield* git(["rev-parse", "HEAD"]);
      const { snapshotId } = yield* explorer.overview(scope);
      for (const [searchField, search] of [
        ["message", "SHIP [release]"],
        ["author", "RELEASE@EXAMPLE.COM"],
        ["hash", release.slice(0, 10)],
        ["path", "[release].txt"],
      ] as const) {
        const result = yield* explorer.history({ ...scope, snapshotId, searchField, search });
        assert.deepEqual(
          result.commits.map((commit) => commit.hash),
          [release],
        );
      }
      const current = yield* explorer.history({ ...scope, snapshotId, historyScope: "current" });
      assert.sameMembers(
        current.commits.map((commit) => commit.hash),
        [latest, release, root],
      );
      const excluded = yield* explorer.history({
        ...scope,
        snapshotId,
        historyScope: "current",
        searchField: "hash",
        search: feature.slice(0, 10),
      });
      assert.isEmpty(excluded.commits);
      const branch = yield* explorer.history({
        ...scope,
        snapshotId,
        historyScope: "refs/heads/feature",
      });
      assert.deepEqual(
        branch.commits.map((commit) => commit.hash),
        [feature, root],
      );
      const missing = yield* explorer.history({
        ...scope,
        snapshotId,
        historyScope: "refs/heads/deleted",
      });
      assert.isEmpty(missing.commits);
      const included = yield* explorer.history({
        ...scope,
        snapshotId,
        searchField: "hash",
        search: feature,
      });
      assert.deepEqual(
        included.commits.map((commit) => commit.hash),
        [feature],
      );
      const page = yield* explorer.history({
        ...scope,
        snapshotId,
        searchField: "message",
        search: "Ship",
        limit: 1,
      });
      assert.equal(page.commits[0]?.hash, latest);
      assert.equal(page.nextCursor, 1);
      const next = yield* explorer.history({
        ...scope,
        snapshotId,
        searchField: "message",
        search: "Ship",
        cursor: page.nextCursor!,
      });
      assert.deepEqual(
        next.commits.map((commit) => commit.hash),
        [release],
      );
      yield* git(["switch", "feature"]);
      const stable = yield* explorer.history({ ...scope, snapshotId, historyScope: "current" });
      assert.deepEqual(stable.commits, current.commits);
    }),
  );

  it.effect(
    "stages literal paths, commits only the index and amends without staging other edits",
    () =>
      Effect.gen(function* () {
        const { explorer, git, write, root } = yield* fixture;
        const target = { ...scope, expectedHead: root, expectedBranch: "main" };
        yield* write("hello.txt", "staged value\n");
        yield* write("[new].txt", "literal path\n");
        yield* write("unrelated.txt", "leave untracked\n");
        yield* explorer.runAction({
          ...target,
          action: "stage",
          filePaths: ["hello.txt", "[new].txt"],
        });
        yield* write("hello.txt", "unstaged value\n");
        const review = yield* explorer.details({ ...scope, revision: null });
        yield* explorer.runAction({
          ...target,
          action: "commit",
          message: "Commit selection",
          indexVersion: review.indexVersion,
        });
        const head = yield* git(["rev-parse", "HEAD"]);
        assert.equal(yield* git(["show", "HEAD:hello.txt"]), "staged value");
        assert.include(yield* git(["status", "--porcelain"]), "unrelated.txt");
        const after = yield* explorer.details({ ...scope, revision: null });
        yield* explorer.runAction({
          ...target,
          expectedHead: head,
          action: "commit",
          amend: true,
          message: "Amended message",
          indexVersion: after.indexVersion,
        });
        assert.equal(yield* git(["log", "-1", "--format=%s"]), "Amended message");
        assert.equal(yield* git(["rev-parse", "HEAD^"]), root);
        assert.equal(yield* git(["show", "HEAD:hello.txt"]), "staged value");
        assert.include(yield* git(["diff"]), "unstaged value");
      }),
  );

  it.effect("unstages renames and unborn files without changing working files", () =>
    Effect.gen(function* () {
      const { explorer, git, fs, path, cwd, root } = yield* fixture;
      const target = { ...scope, expectedHead: root, expectedBranch: "main" };
      yield* git(["mv", "hello.txt", "renamed.txt"]);
      yield* explorer.runAction({ ...target, action: "unstage", filePaths: ["renamed.txt"] });
      assert.equal(yield* git(["diff", "--cached", "--name-only"]), "");
      assert.equal(yield* fs.readFileString(path.join(cwd, "renamed.txt")), "first\n");
      yield* git(["switch", "--orphan", "unborn"]);
      yield* git(["add", "renamed.txt"]);
      yield* explorer.runAction({
        ...target,
        expectedHead: null,
        expectedBranch: "unborn",
        action: "unstage",
        filePaths: ["renamed.txt"],
      });
      assert.equal(yield* git(["ls-files"]), "");
      assert.equal(yield* fs.readFileString(path.join(cwd, "renamed.txt")), "first\n");
    }),
  );

  it.effect(
    "discards only reviewed unstaged edits and refuses stale patches or a changed index",
    () =>
      Effect.gen(function* () {
        const { explorer, git, write, fs, path, cwd, root } = yield* fixture;
        const target = { ...scope, expectedHead: root, expectedBranch: "main" };
        yield* write("hello.txt", "staged\n");
        yield* git(["add", "hello.txt"]);
        const review = yield* explorer.details({ ...scope, revision: null });
        yield* write("hello.txt", "unstaged\n");
        const patch = yield* explorer.patch({
          ...scope,
          revision: null,
          path: "hello.txt",
          stage: "unstaged",
        });
        yield* write("hello.txt", "newer\n");
        assert.equal(
          (yield* explorer
            .runAction({
              ...target,
              action: "discard",
              filePaths: ["hello.txt"],
              fileStage: "unstaged",
              changeToken: patch.changeToken,
            })
            .pipe(Effect.flip))._tag,
          "GitExplorerError",
        );
        const latest = yield* explorer.patch({
          ...scope,
          revision: null,
          path: "hello.txt",
          stage: "unstaged",
        });
        yield* explorer.runAction({
          ...target,
          action: "discard",
          filePaths: ["hello.txt"],
          fileStage: "unstaged",
          changeToken: latest.changeToken,
        });
        assert.equal(yield* fs.readFileString(path.join(cwd, "hello.txt")), "staged\n");
        assert.equal(yield* git(["show", ":hello.txt"]), "staged");
        yield* write("hello.txt", "different index\n");
        yield* git(["add", "hello.txt"]);
        assert.equal(
          (yield* explorer
            .runAction({
              ...target,
              action: "commit",
              message: "stale",
              indexVersion: review.indexVersion,
            })
            .pipe(Effect.flip))._tag,
          "GitExplorerError",
        );
        assert.equal(yield* git(["rev-parse", "HEAD"]), root);
      }),
  );

  it.effect("discards a reviewed untracked file without deleting its siblings", () =>
    Effect.gen(function* () {
      const { explorer, git, write, root } = yield* fixture;
      yield* write("[new].txt", "remove\n");
      yield* write("n.txt", "keep\n");
      const patch = yield* explorer.patch({
        ...scope,
        revision: null,
        path: "[new].txt",
        stage: "untracked",
      });
      yield* explorer.runAction({
        ...scope,
        expectedHead: root,
        expectedBranch: "main",
        action: "discard",
        filePaths: ["[new].txt"],
        fileStage: "untracked",
        changeToken: patch.changeToken,
      });
      assert.equal(yield* git(["ls-files", "--others", "--exclude-standard"]), "n.txt");
    }),
  );
  it.effect("discards several reviewed files together and fetches a moved submodule's commit", () =>
    Effect.gen(function* () {
      const { explorer, git, write, fs, path, cwd } = yield* fixture;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const gitIn = (directory: string, args: readonly string[]) =>
        driver
          .execute({
            operation: "GitExplorer.test",
            cwd: directory,
            args: ["-c", "protocol.file.allow=always", ...args],
          })
          .pipe(Effect.map((result) => result.stdout.trim()));
      const library = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-explorer-library-" });
      yield* gitIn(library, ["init", "--initial-branch=main"]);
      for (const message of ["first", "second"])
        yield* gitIn(library, [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "--allow-empty",
          "-m",
          message,
        ]);
      yield* git(["-c", "protocol.file.allow=always", "submodule", "add", library, "lib"]);
      yield* git(["commit", "-m", "add submodule"]);
      // The branch then records a library commit this checkout's submodule never fetched.
      yield* gitIn(library, [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--allow-empty",
        "-m",
        "third",
      ]);
      const recorded = yield* gitIn(library, ["rev-parse", "HEAD"]);
      yield* git(["update-index", "--cacheinfo", `160000,${recorded},lib`]);
      yield* git(["commit", "-m", "bump submodule"]);
      const head = yield* git(["rev-parse", "HEAD"]);
      const submodule = path.join(cwd, "lib");
      yield* gitIn(submodule, ["config", "protocol.file.allow", "always"]);
      yield* write("hello.txt", "changed\n");
      yield* write("new.txt", "remove\n");
      const files = [
        { path: "hello.txt", stage: "unstaged" },
        { path: "lib", stage: "unstaged" },
        { path: "new.txt", stage: "untracked" },
      ] as const;
      const tokens = yield* Effect.forEach(files, (file) =>
        explorer
          .patch({ ...scope, revision: null, ...file })
          .pipe(Effect.map((patch) => patch.changeToken ?? "")),
      );
      const discard = (changeTokens: string[]) =>
        explorer
          .runAction({
            ...scope,
            expectedHead: head,
            expectedBranch: "main",
            action: "discard",
            filePaths: files.map((file) => file.path),
            fileStages: files.map((file) => file.stage),
            changeTokens,
          })
          .pipe(
            Effect.flip,
            Effect.map((error) => error.reason),
          );
      assert.equal(yield* discard([tokens[0]!, tokens[1]!, "stale"]), "changes-changed");
      yield* fs.writeFileString(path.join(submodule, "scratch.txt"), "inside\n");
      assert.equal(yield* discard(tokens), "submodule-has-changes");
      assert.equal(yield* git(["status", "--porcelain"]), "M hello.txt\n M lib\n?? new.txt");
      yield* fs.remove(path.join(submodule, "scratch.txt"));

      yield* explorer.runAction({
        ...scope,
        expectedHead: head,
        expectedBranch: "main",
        action: "discard",
        filePaths: files.map((file) => file.path),
        fileStages: files.map((file) => file.stage),
        changeTokens: tokens,
      });
      assert.equal(yield* git(["status", "--porcelain"]), "");
      assert.equal(yield* gitIn(submodule, ["rev-parse", "HEAD"]), recorded);
    }),
  );
  it.effect("switches existing branches and renames without losing local changes or upstream", () =>
    Effect.gen(function* () {
      const { explorer, git, write, root } = yield* fixture;
      yield* git(["branch", "feature/old"]);
      yield* git(["config", "branch.feature/old.remote", "."]);
      yield* git(["config", "branch.feature/old.merge", "refs/heads/main"]);
      yield* write("hello.txt", "keep local edits\n");
      const target = {
        ...scope,
        expectedHead: root,
        expectedBranch: "main",
        branchName: "refs/heads/feature/old",
        branchHash: root,
      };
      yield* explorer.runAction({ ...target, action: "switch" });
      assert.equal(yield* git(["branch", "--show-current"]), "feature/old");
      yield* explorer.runAction({
        ...target,
        expectedBranch: "feature/old",
        action: "rename",
        newName: "feature/new",
      });
      assert.equal(yield* git(["branch", "--show-current"]), "feature/new");
      assert.equal(yield* git(["config", "branch.feature/new.merge"]), "refs/heads/main");
      assert.include(yield* git(["diff"]), "keep local edits");
      yield* git(["config", "remote.origin.url", "."]);
      yield* git(["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
      yield* git(["update-ref", "refs/remotes/origin/topic", root]);
      const remote = {
        ...target,
        expectedBranch: "feature/new",
        branchName: "refs/remotes/origin/topic",
      };
      yield* explorer.runAction({ ...remote, action: "switch" });
      assert.equal(yield* git(["branch", "--show-current"]), "topic");
      assert.equal(yield* git(["config", "branch.topic.merge"]), "refs/heads/topic");
      yield* git(["branch", "-m", "topic", "renamed-topic"]);
      yield* git(["switch", "main"]);
      yield* explorer.runAction({ ...remote, expectedBranch: "main", action: "switch" });
      assert.equal(yield* git(["branch", "--show-current"]), "renamed-topic");
      assert.include(yield* git(["diff"]), "keep local edits");
    }),
  );

  it.effect("rejects stale branch actions, invalid names and branches checked out elsewhere", () =>
    Effect.gen(function* () {
      const { explorer, git, cwd, path, root } = yield* fixture;
      yield* git(["branch", "feature"]);
      const target = {
        ...scope,
        expectedHead: root,
        expectedBranch: "main",
        branchName: "refs/heads/feature",
        branchHash: root,
      };
      assert.equal(
        (yield* explorer
          .runAction({ ...target, branchHash: "a".repeat(40), action: "switch" })
          .pipe(Effect.flip))._tag,
        "GitExplorerError",
      );
      assert.equal(
        (yield* explorer
          .runAction({ ...target, action: "rename", newName: "--bad" })
          .pipe(Effect.flip))._tag,
        "GitExplorerError",
      );
      yield* git(["worktree", "add", path.join(cwd, "other"), "feature"]);
      assert.equal(
        (yield* explorer
          .runAction({ ...target, action: "rename", newName: "other-name" })
          .pipe(Effect.flip))._tag,
        "GitExplorerError",
      );
      assert.equal(
        (yield* explorer.runAction({ ...target, action: "switch" }).pipe(Effect.flip))._tag,
        "GitExplorerError",
      );
      yield* git(["update-ref", "refs/remotes/origin/feature", root]);
      assert.equal(
        (yield* explorer
          .runAction({ ...target, branchName: "refs/remotes/origin/feature", action: "switch" })
          .pipe(Effect.flip)).reason,
        "branch-exists",
      );
      assert.equal(
        (yield* explorer
          .runAction({ ...target, branchName: "refs/remotes/origin/feature", action: "rename" })
          .pipe(Effect.flip)).reason,
        "invalid-branch",
      );
      assert.equal(yield* git(["branch", "--show-current"]), "main");
      assert.equal(yield* git(["rev-parse", "refs/heads/feature"]), root);
    }),
  );

  it.effect(
    "stashes tracked and untracked changes and restores the index without dropping the stash",
    () =>
      Effect.gen(function* () {
        const { explorer, git, write, root } = yield* fixture;
        yield* write("hello.txt", "staged\n");
        yield* git(["add", "hello.txt"]);
        yield* write("hello.txt", "unstaged\n");
        yield* write("new.txt", "untracked\n");
        const before = yield* git(["status", "--porcelain"]);
        const target = { ...scope, expectedHead: root, expectedBranch: "main" };
        yield* explorer.runAction({ ...target, action: "stash", message: "Save test changes" });
        assert.equal(yield* git(["status", "--porcelain"]), "");
        const saved = (yield* explorer.overview(scope)).stashes[0]!;
        assert.include(saved.subject, "Save test changes");
        yield* explorer.runAction({ ...target, action: "apply-stash", stashHash: saved.hash });
        assert.equal(yield* git(["status", "--porcelain"]), before);
        assert.equal(yield* git(["show", ":hello.txt"]), "staged");
        assert.lengthOf((yield* explorer.overview(scope)).stashes, 1);
      }),
  );

  it.effect("refuses stale action targets and stashes that are no longer listed", () =>
    Effect.gen(function* () {
      const { explorer, git, write, root } = yield* fixture;
      yield* write("hello.txt", "changed\n");
      yield* git(["switch", "-c", "other"]);
      const target = { ...scope, expectedHead: root, expectedBranch: "main" };
      assert.equal(
        (yield* explorer.runAction({ ...target, action: "stash" }).pipe(Effect.flip))._tag,
        "GitExplorerError",
      );
      assert.include(yield* git(["status", "--porcelain"]), "hello.txt");
      assert.equal(
        (yield* explorer
          .runAction({ ...target, expectedBranch: "other", action: "apply-stash", stashHash: root })
          .pipe(Effect.flip))._tag,
        "GitExplorerError",
      );
    }),
  );

  it.effect(
    "keeps local branches, their upstreams, and the newest refs when a remote has thousands",
    () =>
      Effect.gen(function* () {
        const { explorer, git, cwd, root } = yield* fixture;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.execute({
          operation: "GitExplorer.test.old-commit",
          cwd,
          args: ["fast-import", "--quiet"],
          stdin: `commit refs/remotes/upstream/old\ncommitter Test <test@example.com> 1700000000 +0000\ndata 4\nold\n\n`,
        });
        const old = yield* git(["rev-parse", "refs/remotes/upstream/old"]);
        yield* driver.execute({
          operation: "GitExplorer.test.many-refs",
          cwd,
          args: ["update-ref", "--stdin"],
          stdin: Array.from(
            { length: 2100 },
            (_, index) => `create refs/remotes/upstream/topic-${index} ${old}\n`,
          ).join(""),
        });
        yield* git(["remote", "add", "origin", cwd]);
        yield* git(["update-ref", "refs/remotes/origin/zzz-tracked", old]);
        yield* git(["update-ref", "refs/remotes/upstream/newest", root]);
        yield* git(["branch", "--set-upstream-to=origin/zzz-tracked", "main"]);
        const overview = yield* explorer.overview(scope);
        const names = overview.refs.map((ref) => ref.name);
        assert.isAtMost(names.length, 2048);
        assert.includeMembers(names, [
          "refs/heads/main",
          "refs/remotes/origin/zzz-tracked",
          "refs/remotes/upstream/newest",
        ]);
        const main = overview.refs.find((ref) => ref.name === "refs/heads/main");
        assert.equal(main?.upstreamMissing, false);
        assert.equal(main?.behind, 1);
      }),
  );

  it.effect(
    "pushes, fetches without moving HEAD, and pulls by fast-forward from a local remote",
    () =>
      Effect.gen(function* () {
        const { explorer, git, write, fs, root } = yield* fixture;
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "t3-explorer-remote-" });
        yield* git(["init", "--bare", remote]);
        yield* git(["remote", "add", "origin", remote]);
        const target = { ...scope, expectedHead: root, expectedBranch: "main" };
        yield* explorer.runAction({ ...target, action: "push" });
        assert.equal(yield* git(["rev-parse", "@{upstream}"]), root);
        yield* write("hello.txt", "remote change\n");
        yield* git(["commit", "-am", "remote update"]);
        const updated = yield* git(["rev-parse", "HEAD"]);
        yield* git(["push"]);
        yield* git(["reset", "--hard", root]);
        yield* git(["update-ref", "refs/remotes/origin/main", root]);
        yield* explorer.runAction({ ...target, action: "fetch" });
        assert.equal(yield* git(["rev-parse", "HEAD"]), root);
        assert.equal(yield* git(["rev-parse", "origin/main"]), updated);
        yield* explorer.runAction({ ...target, action: "pull" });
        assert.equal(yield* git(["rev-parse", "HEAD"]), updated);
      }),
  );

  it.effect("reviews root commits and paginates immutable tips across concurrent commits", () =>
    Effect.gen(function* () {
      const { explorer, git, write, root } = yield* fixture;
      const details = yield* explorer.details({ ...scope, revision: root });
      assert.equal(details.comparisonParent, null);
      assert.equal(details.files[0]?.status, "added");
      assert.equal(details.files[0]?.additions, 1);
      const patch = yield* explorer.patch({
        ...scope,
        revision: root,
        path: "hello.txt",
        stage: "committed",
      });
      assert.include(patch.patch, "+first");
      yield* write("hello.txt", "second\n");
      yield* git(["commit", "-am", "second"]);
      const overview = yield* explorer.overview(scope);
      const first = yield* explorer.history({
        ...scope,
        snapshotId: overview.snapshotId,
        limit: 1,
      });
      yield* write("hello.txt", "third\n");
      yield* git(["commit", "-am", "third"]);
      const second = yield* explorer.history({
        ...scope,
        snapshotId: overview.snapshotId,
        cursor: first.nextCursor!,
        limit: 1,
      });
      assert.equal(first.commits[0]?.subject, "second");
      assert.equal(second.commits[0]?.hash, root);
      assert.equal(second.nextCursor, null);
    }),
  );

  it.effect(
    "separates staged, unstaged, untracked and binary changes without touching the index",
    () =>
      Effect.gen(function* () {
        const { explorer, git, write, fs, path, cwd } = yield* fixture;
        yield* write("hello.txt", "staged\n");
        yield* git(["add", "hello.txt"]);
        yield* write("hello.txt", "unstaged\n");
        yield* write("untracked.txt", "new\n");
        yield* fs.writeFile(path.join(cwd, "binary.dat"), new Uint8Array([0, 1, 2]));
        const before = yield* fs.readFile(path.join(cwd, ".git", "index"));
        const details = yield* explorer.details({ ...scope, revision: null });
        assert.sameMembers(
          details.files.filter((file) => file.path === "hello.txt").map((file) => file.stage),
          ["staged", "unstaged"],
        );
        assert.equal(
          details.files.find((file) => file.path === "untracked.txt")?.stage,
          "untracked",
        );
        const patch = yield* explorer.patch({
          ...scope,
          revision: null,
          path: "untracked.txt",
          stage: "untracked",
        });
        assert.include(patch.patch, "+new");
        const binary = yield* explorer.patch({
          ...scope,
          revision: null,
          path: "binary.dat",
          stage: "untracked",
        });
        assert.isTrue(binary.binary);
        assert.deepEqual(yield* fs.readFile(path.join(cwd, ".git", "index")), before);
      }),
  );

  it.effect("rejects unrelated worktrees, path traversal and revision option injection", () =>
    Effect.gen(function* () {
      const { explorer, fs, root } = yield* fixture;
      const other = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-explorer-other-" });
      assert.equal(
        (yield* explorer.overview({ ...scope, worktreePath: other }).pipe(Effect.flip)).reason,
        "invalid-worktree",
      );
      assert.equal(
        (yield* explorer
          .patch({ ...scope, revision: null, path: "../secret", stage: "untracked" })
          .pipe(Effect.flip)).reason,
        "invalid-path",
      );
      assert.equal(
        (yield* explorer.details({ ...scope, revision: "--all" }).pipe(Effect.flip)).reason,
        "invalid-revision",
      );
      assert.equal(
        (yield* explorer
          .patch({ ...scope, revision: root, path: ":(glob)*", stage: "committed" })
          .pipe(Effect.flip)).reason,
        "invalid-path",
      );
    }),
  );
  it.effect(
    "uses upstream ancestry for diverged, synchronized, missing and unconfigured branches",
    () =>
      Effect.gen(function* () {
        const { explorer, git, write, root } = yield* fixture;
        yield* git(["config", "remote.origin.url", "https://invalid.example/never-contact.git"]);
        yield* git(["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
        yield* git(["switch", "-c", "remote-work"]);
        yield* write("remote.txt", "remote\n");
        yield* git(["add", "."]);
        yield* git(["commit", "-m", "remote-only"]);
        const remote = yield* git(["rev-parse", "HEAD"]);
        yield* git(["update-ref", "refs/remotes/origin/main", remote]);
        yield* git(["switch", "main"]);
        yield* write("local.txt", "local\n");
        yield* git(["add", "."]);
        yield* git(["commit", "-m", "local-only"]);
        const local = yield* git(["rev-parse", "HEAD"]);
        yield* git(["branch", "--set-upstream-to=origin/main", "main"]);
        yield* git(["branch", "synced", remote]);
        yield* git(["branch", "--set-upstream-to=origin/main", "synced"]);
        yield* git(["branch", "unconfigured", root]);
        yield* git(["branch", "missing", root]);
        yield* git(["config", "branch.missing.remote", "origin"]);
        yield* git(["config", "branch.missing.merge", "refs/heads/gone"]);
        const overview = yield* explorer.overview(scope);
        const main = overview.refs.find((ref) => ref.shortName === "main")!;
        assert.equal(main.ahead, 1);
        assert.equal(main.behind, 1);
        assert.equal(overview.refs.find((ref) => ref.shortName === "synced")?.ahead, 0);
        assert.equal(overview.refs.find((ref) => ref.shortName === "synced")?.behind, 0);
        assert.equal(overview.refs.find((ref) => ref.shortName === "unconfigured")?.upstream, null);
        assert.isTrue(overview.refs.find((ref) => ref.shortName === "missing")!.upstreamMissing);
        assert.equal(overview.lastFetchAt, null);
        assert.equal((yield* explorer.overview(scope)).snapshotId, overview.snapshotId);
        const history = yield* explorer.history({ ...scope, snapshotId: overview.snapshotId });
        assert.equal(
          history.commits.find((commit) => commit.hash === local)?.upstreamStatus,
          "local-only",
        );
        assert.equal(
          history.commits.find((commit) => commit.hash === remote)?.upstreamStatus,
          "upstream-only",
        );
        assert.equal(
          history.commits.find((commit) => commit.hash === root)?.upstreamStatus,
          "shared",
        );
      }),
  );

  it.effect(
    "includes detached worktree HEADs and isolates working tree review without checkout",
    () =>
      Effect.gen(function* () {
        const { explorer, git, write, root, fs, path, cwd } = yield* fixture;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktreeParent = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-git-explorer-worktree-",
        });
        const worktree = path.join(worktreeParent, "linked");
        yield* git(["worktree", "add", "--detach", worktree, root]);
        yield* fs.writeFileString(path.join(worktree, "detached.txt"), "detached\n");
        yield* driver.execute({ operation: "GitExplorer.test", cwd: worktree, args: ["add", "."] });
        yield* driver.execute({
          operation: "GitExplorer.test",
          cwd: worktree,
          args: ["commit", "-m", "detached commit"],
        });
        yield* write("main-only.txt", "main\n");
        yield* fs.writeFileString(path.join(worktree, "linked-only.txt"), "linked\n");
        const main = yield* explorer.overview(scope);
        const history = yield* explorer.history({ ...scope, snapshotId: main.snapshotId });
        assert.isTrue(history.commits.some((commit) => commit.subject === "detached commit"));
        const selected = yield* explorer.overview({ ...scope, worktreePath: worktree });
        assert.equal(selected.headBranch, null);
        assert.equal(selected.worktrees.length, 2);
        assert.notEqual(selected.headHash, main.headHash);
        const details = yield* explorer.details({
          ...scope,
          worktreePath: worktree,
          revision: null,
        });
        assert.sameMembers(
          details.files.map((file) => file.path),
          ["linked-only.txt"],
        );
        assert.equal(yield* git(["rev-parse", "HEAD"]), root);
        assert.equal(yield* git(["symbolic-ref", "--short", "HEAD"]), "main");
        const mainDetails = yield* explorer.details({
          ...scope,
          worktreePath: cwd,
          revision: null,
        });
        assert.sameMembers(
          mainDetails.files.map((file) => file.path),
          ["main-only.txt"],
        );
      }),
  );

  it.effect("preserves rename paths and compares merge commits to their first parent", () =>
    Effect.gen(function* () {
      const { explorer, git, write, fs, path, cwd } = yield* fixture;
      const oldName = "old\tname.txt";
      const newName = "new\nname.txt";
      const lines = Array.from({ length: 20 }, (_, i) => `line ${i}\n`).join("");
      yield* write(oldName, lines);
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "before rename"]);
      yield* fs.rename(path.join(cwd, oldName), path.join(cwd, newName));
      yield* write(newName, lines + "added line\n");
      yield* git(["add", "-A"]);
      yield* git(["commit", "-m", "rename"]);
      const renamed = yield* git(["rev-parse", "HEAD"]);
      const details = yield* explorer.details({ ...scope, revision: renamed });
      assert.equal(details.files[0]?.status, "renamed");
      assert.equal(details.files[0]?.oldPath, oldName);
      assert.equal(details.files[0]?.path, newName);
      assert.equal(details.files[0]?.additions, 1);
      const patch = yield* explorer.patch({
        ...scope,
        revision: renamed,
        stage: "committed",
        path: newName,
      });
      assert.include(patch.patch, "rename from");
      assert.include(patch.patch, "+added line");
      assert.notInclude(patch.patch, "+line 0");
      yield* git(["switch", "-c", "topic"]);
      yield* write("topic.txt", "topic\n");
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "topic"]);
      yield* git(["switch", "main"]);
      yield* git(["merge", "--no-ff", "topic", "-m", "merge topic"]);
      const merge = yield* git(["rev-parse", "HEAD"]);
      const merged = yield* explorer.details({ ...scope, revision: merge });
      assert.equal(merged.commit?.parents.length, 2);
      assert.equal(merged.stash, null);
      assert.equal(merged.comparisonParent, renamed);
      assert.sameMembers(
        merged.files.map((file) => file.path),
        ["topic.txt"],
      );
    }),
  );

  it.effect("bounds large patches and disables external diff helpers", () =>
    Effect.gen(function* () {
      const { explorer, git, write, fs, path, cwd } = yield* fixture;
      yield* write("huge.txt", "x".repeat(600_000));
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "large"]);
      const revision = yield* git(["rev-parse", "HEAD"]);
      const large = yield* explorer.patch({
        ...scope,
        revision,
        stage: "committed",
        path: "huge.txt",
      });
      assert.isTrue(large.truncated);
      assert.equal(large.patch, "");
      yield* git(["config", "diff.external", "this-executable-must-never-run"]);
      yield* git(["config", "log.showSignature", "true"]);
      yield* write("hello.txt", "changed\n");
      const patch = yield* explorer.patch({
        ...scope,
        revision: null,
        stage: "unstaged",
        path: "hello.txt",
      });
      assert.include(patch.patch, "+changed");
      const overview = yield* explorer.overview(scope);
      const history = yield* explorer.history({ ...scope, snapshotId: overview.snapshotId });
      assert.equal(history.commits.length, 2);
      assert.isFalse(yield* fs.exists(path.join(cwd, ".git", "index.lock")));
    }),
  );

  it.effect("represents an unborn repository without inventing commits", () =>
    Effect.gen(function* () {
      const { explorer, git, write } = yield* fixture;
      yield* git(["switch", "--orphan", "unborn"]);
      yield* git(["branch", "-D", "main"]);
      const overview = yield* explorer.overview(scope);
      assert.equal(overview.headHash, null);
      assert.equal(overview.headBranch, "unborn");
      assert.deepEqual(
        (yield* explorer.history({ ...scope, snapshotId: overview.snapshotId })).commits,
        [],
      );
      yield* write("new.txt", "new\n");
      yield* git(["add", "new.txt"]);
      const details = yield* explorer.details({ ...scope, revision: null });
      assert.equal(details.files[0]?.status, "added");
      const patch = yield* explorer.patch({
        ...scope,
        revision: null,
        stage: "staged",
        path: "new.txt",
      });
      assert.include(patch.patch, "+new");
    }),
  );
  it.effect("reports gitlink changes instead of hiding submodule revisions", () =>
    Effect.gen(function* () {
      const { explorer, git, root } = yield* fixture;
      yield* git(["update-index", "--add", "--cacheinfo", `160000,${root},dependency`]);
      yield* git(["commit", "-m", "add gitlink"]);
      const revision = yield* git(["rev-parse", "HEAD"]);
      const details = yield* explorer.details({ ...scope, revision });
      assert.equal(details.files.find((file) => file.path === "dependency")?.status, "added");
      const patch = yield* explorer.patch({
        ...scope,
        revision,
        stage: "committed",
        path: "dependency",
      });
      assert.include(patch.patch, `+Subproject commit ${root}`);
    }),
  );

  it.effect("lists submodule states and opens checked-out submodules as repositories", () =>
    Effect.gen(function* () {
      const { explorer, git, fs, path, cwd } = yield* fixture;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const gitIn = (directory: string, args: readonly string[]) =>
        driver
          .execute({
            operation: "GitExplorer.test",
            cwd: directory,
            args: ["-c", "protocol.file.allow=always", ...args],
          })
          .pipe(Effect.map((result) => result.stdout.trim()));
      const library = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-explorer-library-" });
      yield* gitIn(library, ["init", "--initial-branch=main"]);
      yield* gitIn(library, [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--allow-empty",
        "-m",
        "library",
      ]);
      const recorded = yield* gitIn(library, ["rev-parse", "HEAD"]);
      yield* git(["-c", "protocol.file.allow=always", "submodule", "add", library, "libs/lib"]);
      yield* git(["-c", "protocol.file.allow=always", "submodule", "add", library, "other"]);
      yield* git(["commit", "-m", "add submodules"]);
      const checkout = path.join(cwd, "libs", "lib");
      yield* gitIn(checkout, ["submodule", "add", library, "inner"]);
      yield* gitIn(checkout, [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "nest",
      ]);
      const moved = yield* gitIn(checkout, ["rev-parse", "HEAD"]);
      yield* git(["submodule", "deinit", "other"]);

      assert.deepEqual(
        (yield* explorer.overview(scope)).submodules?.map(({ path, state, headHash }) => ({
          path,
          state,
          headHash,
        })),
        [
          { path: "libs/lib", state: "out-of-sync", headHash: moved },
          { path: "other", state: "uninitialized", headHash: null },
        ],
      );
      const submodule = yield* explorer.overview({ ...scope, submodulePath: "libs/lib" });
      assert.equal(submodule.selectedWorktreePath, yield* fs.realPath(checkout));
      assert.equal(submodule.headHash, moved);
      assert.deepEqual(
        submodule.submodules?.map(({ path, state }) => ({ path, state })),
        [{ path: "inner", state: "in-sync" }],
      );
      const history = yield* explorer.history({
        ...scope,
        submodulePath: "libs/lib",
        snapshotId: submodule.snapshotId,
      });
      assert.deepEqual(
        history.commits.map((commit) => commit.hash),
        [moved, recorded],
      );
      assert.equal(
        (yield* explorer.overview({ ...scope, submodulePath: "libs/lib/inner" })).headHash,
        recorded,
      );
      for (const submodulePath of ["other", "libs", "hello.txt", "../outside", "."]) {
        assert.equal(
          (yield* explorer.overview({ ...scope, submodulePath }).pipe(Effect.flip)).reason,
          "invalid-submodule",
        );
      }
    }),
  );

  it.effect("merges without fast-forward and leaves a conflicted merge in progress", () =>
    Effect.gen(function* () {
      const { explorer, git, write, root } = yield* fixture;
      yield* write("main.txt", "main\n");
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "main"]);
      const main = yield* git(["rev-parse", "HEAD"]);
      yield* git(["switch", "-c", "topic", root]);
      const merge = {
        ...scope,
        action: "merge" as const,
        expectedHead: root,
        expectedBranch: "topic",
        mergeRef: "refs/heads/main",
        revision: main,
      };
      assert.equal(
        (yield* explorer.runAction({ ...merge, revision: root }).pipe(Effect.flip)).reason,
        "branch-changed",
      );
      const result = yield* explorer.runAction(merge);
      assert.equal(result.conflictedPaths, undefined);
      assert.equal(yield* git(["rev-parse", "HEAD^1", "HEAD^2"]), `${root}\n${main}`);
      assert.equal(yield* git(["log", "-1", "--format=%s"]), "Merge branch 'main' into topic");

      yield* write("hello.txt", "topic\n");
      yield* git(["commit", "-am", "topic"]);
      const topic = yield* git(["rev-parse", "HEAD"]);
      yield* git(["switch", "main"]);
      yield* write("hello.txt", "main again\n");
      yield* git(["commit", "-am", "main again"]);
      const next = yield* git(["rev-parse", "HEAD"]);
      yield* git(["switch", "topic"]);
      const conflicted = { ...merge, expectedHead: topic, mergeRef: undefined, revision: next };
      assert.deepEqual((yield* explorer.runAction(conflicted)).conflictedPaths, ["hello.txt"]);
      assert.equal(yield* git(["rev-parse", "MERGE_HEAD"]), next);
      assert.equal(
        (yield* explorer.runAction(conflicted).pipe(Effect.flip)).reason,
        "merge-in-progress",
      );
    }),
  );

  it.effect("releases main into the newest release branch and tags it on origin", () =>
    Effect.gen(function* () {
      const { explorer, git, write, root, fs, path, cwd } = yield* fixture;
      const remote = yield* fs.makeTempDirectoryScoped({ prefix: "t3-explorer-release-" });
      const origin = (args: readonly string[]) => git(["--git-dir", remote, ...args]);
      yield* git(["init", "--bare", remote]);
      yield* git(["remote", "add", "origin", remote]);
      yield* git(["branch", "v26.8"]);
      yield* git(["branch", "v26.10"]);
      yield* git(["push", "origin", "main", "v26.8", "v26.10", `${root}:refs/tags/26.10.4`]);
      yield* git(["branch", "-D", "v26.10"]);
      yield* write("feature.txt", "feature\n");
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "feature"]);
      const main = yield* git(["rev-parse", "HEAD"]);
      const fromMain = { ...scope, sourceRef: "refs/heads/main", revision: main };

      const plan = yield* explorer.releasePlan({ ...fromMain, channel: "production" });
      assert.deepInclude(plan, {
        releaseBranch: "v26.10",
        base: root,
        tag: "26.10.5",
        tagCommit: null,
        unpublished: 0,
        blocked: null,
      });
      assert.equal(plan.previousRelease?.tag, "26.10.4");
      assert.deepEqual(plan.changes, { commits: [{ hash: main, subject: "feature" }], total: 1 });
      assert.deepEqual(plan.merge, {
        commits: [{ hash: main, subject: "feature" }],
        total: 1,
        inWorktree: false,
      });
      const release = {
        ...scope,
        action: "release" as const,
        expectedHead: main,
        expectedBranch: "main",
        mergeRef: "refs/heads/main",
        revision: main,
        releaseChannel: "production" as const,
        releaseBase: root,
      };
      assert.equal(
        (yield* explorer.runAction({ ...release, tagName: "26.10.4" }).pipe(Effect.flip)).reason,
        "release-changed",
      );
      yield* explorer.runAction({ ...release, tagName: "26.10.5" });
      const merge = yield* origin(["rev-parse", "refs/heads/v26.10"]);
      assert.equal(yield* origin(["rev-parse", "refs/tags/26.10.5"]), merge);
      assert.equal(yield* git(["rev-parse", `${merge}^1`, `${merge}^2`]), `${root}\n${main}`);
      assert.equal(
        yield* git(["log", "-1", "--format=%s", merge]),
        "Merge branch 'main' into v26.10",
      );
      const again = yield* explorer.releasePlan({ ...fromMain, channel: "beta" });
      assert.equal(again.tag, "26.10.6-beta");
      assert.match(again.blocked ?? "", /^v26\.10 already contains main\./);

      // Checked out here, a conflicting merge stays in progress and nothing is tagged.
      yield* git(["switch", "v26.10"]);
      yield* write("hello.txt", "release fix\n");
      yield* git(["commit", "-am", "release fix"]);
      const fix = yield* git(["rev-parse", "HEAD"]);
      yield* git(["switch", "main"]);
      yield* write("hello.txt", "main change\n");
      yield* git(["commit", "-am", "main change"]);
      const change = yield* git(["rev-parse", "HEAD"]);
      yield* git(["switch", "v26.10"]);
      const conflicting = yield* explorer.releasePlan({
        ...fromMain,
        revision: change,
        channel: "beta",
      });
      assert.deepInclude(conflicting, { base: fix, tag: "26.10.6-beta", unpublished: 1 });
      assert.isTrue(conflicting.merge?.inWorktree);
      const stopped = yield* explorer.runAction({
        ...release,
        expectedHead: fix,
        expectedBranch: "v26.10",
        revision: change,
        releaseChannel: "beta",
        releaseBase: fix,
        tagName: "26.10.6-beta",
      });
      assert.deepEqual(stopped.conflictedPaths, ["hello.txt"]);
      assert.equal(yield* git(["tag", "-l", "26.10.6*"]), "");
      yield* git(["merge", "--abort"]);

      // A rejected push removes the tag, so releasing again picks the same version.
      const fromBranch = {
        ...release,
        expectedHead: fix,
        expectedBranch: "v26.10",
        mergeRef: "refs/heads/v26.10",
        revision: fix,
        releaseChannel: "beta" as const,
        releaseBase: fix,
        tagName: "26.10.6-beta",
      };
      const hook = path.join(remote, "hooks", "pre-receive");
      yield* fs.writeFileString(hook, "#!/bin/sh\nexit 1\n");
      yield* fs.chmod(hook, 0o755);
      assert.isTrue(yield* explorer.runAction(fromBranch).pipe(Effect.isFailure));
      assert.equal(yield* git(["tag", "-l", "26.10.6*"]), "");
      yield* fs.remove(hook);
      // The stream reports each step and what a slow pre-push hook prints.
      yield* git(["config", "core.hooksPath", ".git/hooks"]);
      yield* fs.makeDirectory(path.join(cwd, ".git", "hooks"), { recursive: true });
      const prePush = path.join(cwd, ".git", "hooks", "pre-push");
      yield* fs.writeFileString(
        prePush,
        "#!/bin/sh\nprintf '\\033[32mchecking release\\033[0m\\n'\n",
      );
      yield* fs.chmod(prePush, 0o755);
      const events = Array.from(yield* Stream.runCollect(explorer.release(fromBranch)));
      assert.deepEqual(
        events.flatMap((event) => (event._tag === "step" ? [event.step] : [])),
        ["fetch", "tag", "push"],
      );
      assert.deepInclude(events, { _tag: "hook", hookName: "pre-push" });
      assert.deepInclude(events, { _tag: "output", text: "checking release" });
      assert.equal(events.at(-1)?._tag, "done");
      assert.equal(
        yield* origin(["rev-parse", "refs/heads/v26.10", "refs/tags/26.10.6-beta"]),
        `${fix}\n${fix}`,
      );
      const published = yield* explorer.releasePlan({
        ...scope,
        sourceRef: "refs/heads/v26.10",
        revision: fix,
        channel: "production",
      });
      assert.deepInclude(published, { tag: "26.10.6", tagCommit: fix });
      assert.deepEqual(published.changes, {
        commits: [{ hash: fix, subject: "release fix" }],
        total: 1,
      });
      assert.match(published.blocked ?? "", /^v26\.10 is already on origin at this commit\./);
    }),
  );

  it.effect("keeps conflicted paths unique and renders the working file against ours", () =>
    Effect.gen(function* () {
      const { explorer, git, write, cwd } = yield* fixture;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* git(["switch", "-c", "topic"]);
      yield* write("hello.txt", "topic\n");
      yield* git(["commit", "-am", "topic"]);
      yield* git(["switch", "main"]);
      yield* write("hello.txt", "main\n");
      yield* git(["commit", "-am", "main"]);
      yield* driver.execute({
        operation: "GitExplorer.test",
        cwd,
        args: ["merge", "topic"],
        allowNonZeroExit: true,
      });
      const details = yield* explorer.details({ ...scope, revision: null });
      const unstaged = details.files.filter((file) => file.stage === "unstaged");
      assert.equal(unstaged.length, 1);
      assert.equal(unstaged[0]?.status, "unmerged");
      const patch = yield* explorer.patch({
        ...scope,
        revision: null,
        stage: "unstaged",
        path: "hello.txt",
      });
      assert.include(patch.patch, "diff --git a/hello.txt b/hello.txt");
      assert.include(patch.patch, "+<<<<<<< HEAD");
    }),
  );

  it.effect("expires inactive snapshots and reports only locally observed fetch timestamps", () =>
    Effect.gen(function* () {
      const { explorer, fs, path, cwd } = yield* fixture;
      const overview = yield* explorer.overview(scope);
      assert.equal(overview.lastFetchAt, null);
      yield* fs.writeFileString(
        path.join(cwd, ".git", "FETCH_HEAD"),
        "recorded by a different git process\n",
      );
      const refreshed = yield* explorer.overview(scope);
      assert.isNotNull(refreshed.lastFetchAt);
      assert.equal(refreshed.snapshotId, overview.snapshotId);
      yield* TestClock.adjust("31 minutes");
      const expired = yield* explorer
        .history({ ...scope, snapshotId: overview.snapshotId })
        .pipe(Effect.flip);
      assert.equal(expired.reason, "snapshot-expired");
      const renewed = yield* explorer.overview(scope);
      assert.notEqual(renewed.snapshotId, overview.snapshotId);
      assert.equal(
        (yield* explorer.history({ ...scope, snapshotId: renewed.snapshotId })).commits.length,
        1,
      );
    }),
  );
  it.effect("invalidates ancestry snapshots when shallow history deepens with unchanged tips", () =>
    Effect.gen(function* () {
      const { explorer, git, write, root, fs, path, cwd } = yield* fixture;
      yield* write("hello.txt", "second\n");
      yield* git(["commit", "-am", "second"]);
      const boundary = yield* git(["rev-parse", "HEAD"]);
      yield* write("hello.txt", "third\n");
      yield* git(["commit", "-am", "third"]);
      yield* git(["config", "remote.origin.url", "https://invalid.example/never-contact.git"]);
      yield* git(["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
      yield* git(["update-ref", "refs/remotes/origin/main", root]);
      yield* git(["branch", "--set-upstream-to=origin/main", "main"]);
      yield* fs.writeFileString(path.join(cwd, ".git", "shallow"), `${boundary}\n`);
      const shallow = yield* explorer.overview(scope);
      assert.equal(shallow.refs.find((ref) => ref.shortName === "main")?.behind, 1);
      const before = yield* explorer.history({ ...scope, snapshotId: shallow.snapshotId });
      assert.equal(
        before.commits.find((commit) => commit.hash === root)?.upstreamStatus,
        "upstream-only",
      );
      assert.deepEqual(before.commits.find((commit) => commit.hash === boundary)?.parents, []);
      yield* fs.remove(path.join(cwd, ".git", "shallow"));
      assert.equal(
        (yield* explorer.history({ ...scope, snapshotId: shallow.snapshotId }).pipe(Effect.flip))
          .reason,
        "snapshot-expired",
      );
      const complete = yield* explorer.overview(scope);
      assert.equal(complete.headHash, shallow.headHash);
      assert.notEqual(complete.snapshotId, shallow.snapshotId);
      assert.equal(complete.refs.find((ref) => ref.shortName === "main")?.behind, 0);
      const after = yield* explorer.history({ ...scope, snapshotId: complete.snapshotId });
      assert.equal(after.commits.find((commit) => commit.hash === root)?.upstreamStatus, "shared");
      assert.deepEqual(after.commits.find((commit) => commit.hash === boundary)?.parents, [root]);
    }),
  );

  it.effect.each([false, true])(
    "bounds worktree HEAD rereads during concurrent commits (continuous=%s)",
    (continuous) =>
      Effect.gen(function* () {
        const { cwd, projectStore } = yield* fixture;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        let worktreeReads = 0;
        const racingDriver = Layer.succeed(GitVcsDriver.GitVcsDriver, {
          ...driver,
          execute: Effect.fn("GitExplorer.test.concurrentCommit")(function* (input) {
            const result = yield* driver.execute(input);
            if (input.args.includes("worktree") && input.args.includes("list")) {
              worktreeReads++;
              if (continuous || worktreeReads === 1)
                yield* driver.execute({
                  operation: "GitExplorer.test",
                  cwd,
                  args: ["commit", "--allow-empty", "-m", "concurrent"],
                });
            }
            return result;
          }),
        });
        const explorer = yield* GitExplorer.GitExplorer.pipe(
          Effect.provide(
            GitExplorer.layer.pipe(Layer.provide(Layer.merge(projectStore, racingDriver))),
          ),
        );
        if (continuous) {
          assert.equal(
            (yield* explorer.overview(scope).pipe(Effect.flip)).operation,
            "concurrent-head-change",
          );
        } else {
          const overview = yield* explorer.overview(scope);
          assert.equal(
            overview.headHash,
            overview.refs.find((ref) => ref.shortName === "main")?.hash,
          );
        }
        assert.equal(worktreeReads, 2);
      }),
  );

  it.effect("does not report an empty FETCH_HEAD from a failed fetch as a known fetch", () =>
    Effect.gen(function* () {
      const { explorer, fs, path, cwd } = yield* fixture;
      yield* fs.writeFileString(path.join(cwd, ".git", "FETCH_HEAD"), "");
      assert.equal((yield* explorer.overview(scope)).lastFetchAt, null);
    }),
  );
  it.effect("shows peeled commit tags and tagged-only history while skipping non-commit tags", () =>
    Effect.gen(function* () {
      const { explorer, git, write, root } = yield* fixture;
      const original = yield* explorer.overview(scope);
      yield* git(["tag", "lightweight", root]);
      yield* git(["tag", "-a", "annotated", root, "-m", "release"]);
      yield* git(["tag", "-a", "nested", "annotated", "-m", "nested tag"]);
      const blob = yield* git(["rev-parse", "HEAD:hello.txt"]);
      const tree = yield* git(["rev-parse", "HEAD^{tree}"]);
      yield* git(["tag", "blob", blob]);
      yield* git(["tag", "-a", "annotated-blob", blob, "-m", "blob tag"]);
      yield* git(["tag", "tree", tree]);
      yield* git(["switch", "--orphan", "tag-only"]);
      yield* write("release.txt", "release\n");
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "tag-only history"]);
      const taggedOnly = yield* git(["rev-parse", "HEAD"]);
      yield* git(["tag", "release-only", taggedOnly]);
      yield* git(["switch", "main"]);
      yield* git(["branch", "-D", "tag-only"]);
      const overview = yield* explorer.overview(scope);
      assert.notEqual(overview.snapshotId, original.snapshotId);
      assert.deepEqual(overview.stashes, []);
      const tags = overview.refs.filter((ref) => ref.kind === "tag");
      assert.sameMembers(
        tags.map((ref) => ref.shortName),
        ["lightweight", "annotated", "nested", "release-only"],
      );
      for (const tag of tags.filter((ref) => ref.shortName !== "release-only"))
        assert.equal(tag.hash, root);
      assert.isTrue(
        tags.every((tag) => tag.upstream === null && tag.ahead === null && tag.behind === null),
      );
      const history = yield* explorer.history({ ...scope, snapshotId: overview.snapshotId });
      assert.isTrue(history.commits.some((commit) => commit.hash === taggedOnly));
      assert.sameMembers(
        history.commits.map((commit) => commit.hash),
        [root, taggedOnly],
      );
    }),
  );

  it.effect(
    "reviews multiple stashes and their saved untracked objects without touching Git state",
    () =>
      Effect.gen(function* () {
        const { explorer, git, write, root, fs, path, cwd } = yield* fixture;
        yield* write("hello.txt", "staged version\n");
        yield* git(["add", "hello.txt"]);
        yield* write("hello.txt", "saved working version\n");
        yield* write("loose.txt", "saved untracked version\n");
        yield* fs.writeFile(path.join(cwd, "loose.bin"), new Uint8Array([0, 1, 2]));
        yield* git(["stash", "push", "--include-untracked", "-m", "first stash"]);
        const first = yield* git(["rev-parse", "refs/stash"]);
        yield* write("hello.txt", "second stash version\n");
        yield* git(["stash", "push", "-m", "second stash"]);
        const second = yield* git(["rev-parse", "refs/stash"]);
        yield* write("hello.txt", "current working version\n");
        yield* write("loose.txt", "current untracked version\n");
        const indexBefore = yield* fs.readFile(path.join(cwd, ".git", "index"));
        const stashLogBefore = yield* fs.readFile(path.join(cwd, ".git", "logs", "refs", "stash"));
        const refsBefore = yield* git(["show-ref"]);
        const statusBefore = yield* git(["--no-optional-locks", "status", "--porcelain=v2", "-z"]);
        const overview = yield* explorer.overview(scope);
        assert.deepEqual(
          overview.stashes.map((stash) => [stash.name, stash.hash]),
          [
            ["stash@{0}", second],
            ["stash@{1}", first],
          ],
        );
        assert.include(overview.stashes[1]!.subject, "first stash");
        assert.match(overview.stashes[0]!.createdAt, /^\d{4}-/);
        const history = yield* explorer.history({ ...scope, snapshotId: overview.snapshotId });
        assert.deepEqual(
          history.commits.map((commit) => commit.hash),
          [root],
        );
        const details = yield* explorer.details({ ...scope, revision: first });
        assert.equal(details.stash?.hash, first);
        assert.equal(details.stash?.name, "stash@{1}");
        assert.equal(details.comparisonParent, root);
        assert.equal(details.files.find((file) => file.path === "hello.txt")?.stage, "committed");
        const loose = details.files.find((file) => file.path === "loose.txt");
        assert.equal(loose?.stage, "stash-untracked");
        assert.equal(loose?.status, "untracked");
        assert.equal(loose?.additions, 1);
        const trackedPatch = yield* explorer.patch({
          ...scope,
          revision: first,
          stage: "committed",
          path: "hello.txt",
        });
        assert.include(trackedPatch.patch, "+saved working version");
        assert.notInclude(trackedPatch.patch, "current working version");
        assert.notInclude(trackedPatch.patch, "staged version");
        const loosePatch = yield* explorer.patch({
          ...scope,
          revision: first,
          stage: "stash-untracked",
          path: "loose.txt",
        });
        assert.include(loosePatch.patch, "+saved untracked version");
        assert.notInclude(loosePatch.patch, "current untracked version");
        assert.isTrue(
          (yield* explorer.patch({
            ...scope,
            revision: first,
            stage: "stash-untracked",
            path: "loose.bin",
          })).binary,
        );
        assert.equal((yield* explorer.details({ ...scope, revision: second })).files.length, 1);
        assert.equal((yield* explorer.details({ ...scope, revision: root })).stash, null);
        assert.equal(
          (yield* explorer
            .patch({ ...scope, revision: root, stage: "stash-untracked", path: "hello.txt" })
            .pipe(Effect.flip)).reason,
          "invalid-path",
        );
        assert.deepEqual(yield* fs.readFile(path.join(cwd, ".git", "index")), indexBefore);
        assert.deepEqual(
          yield* fs.readFile(path.join(cwd, ".git", "logs", "refs", "stash")),
          stashLogBefore,
        );
        assert.equal(yield* git(["show-ref"]), refsBefore);
        assert.equal(
          yield* git(["--no-optional-locks", "status", "--porcelain=v2", "-z"]),
          statusBefore,
        );
      }),
  );

  it.effect("keeps stash selection pinned to its hash through reflog reordering and removal", () =>
    Effect.gen(function* () {
      const { explorer, git, write } = yield* fixture;
      yield* write("loose.txt", "original saved content\n");
      yield* git(["stash", "push", "--include-untracked", "-m", "original"]);
      const first = yield* git(["rev-parse", "refs/stash"]);
      yield* write("hello.txt", "newer\n");
      yield* git(["stash", "push", "-m", "newer"]);
      const initial = yield* explorer.overview(scope);
      yield* git(["stash", "drop", "stash@{0}"]);
      const reordered = yield* explorer.overview(scope);
      assert.notEqual(reordered.snapshotId, initial.snapshotId);
      const details = yield* explorer.details({ ...scope, revision: first });
      assert.equal(details.stash?.name, "stash@{0}");
      assert.equal(details.stash?.hash, first);
      yield* git(["stash", "drop", "stash@{0}"]);
      const removed = yield* explorer.overview(scope);
      assert.deepEqual(removed.stashes, []);
      const captured = yield* explorer.details({ ...scope, revision: first });
      assert.equal(captured.stash?.hash, first);
      assert.include(
        (yield* explorer.patch({
          ...scope,
          revision: first,
          stage: "stash-untracked",
          path: "loose.txt",
        })).patch,
        "+original saved content",
      );
    }),
  );
});

const branchFixture = Effect.gen(function* () {
  const setup = yield* fixture;
  const { git, write, root, explorer } = setup;
  yield* git(["config", "remote.origin.url", "https://invalid.example/never-contact.git"]);
  yield* git(["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
  yield* git(["switch", "-c", "rebased"]);
  yield* write("feature.txt", "feature\n");
  yield* git(["add", "."]);
  yield* git(["commit", "-m", "feature before rebase"]);
  const original = yield* git(["rev-parse", "HEAD"]);
  yield* git(["switch", "main"]);
  yield* write("base.txt", "base advanced\n");
  yield* git(["add", "."]);
  yield* git(["commit", "-m", "base advance"]);
  yield* git(["cherry-pick", original]);
  const target = yield* git(["rev-parse", "HEAD"]);
  yield* git(["update-ref", "refs/remotes/origin/main", target]);
  yield* git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  yield* git(["branch", "done", root]);
  yield* git(["switch", "-c", "pending", root]);
  yield* write("pending.txt", "not merged\n");
  yield* git(["add", "."]);
  yield* git(["commit", "-m", "not merged"]);
  const pending = yield* git(["rev-parse", "HEAD"]);
  yield* git(["update-ref", "refs/remotes/origin/pending", pending]);
  yield* git(["branch", "--set-upstream-to=origin/pending", "pending"]);
  yield* git(["switch", "main"]);
  const statuses = Effect.fn("GitExplorer.test.branchStatuses")(function* (names: string[]) {
    const overview = yield* explorer.overview(scope);
    return (yield* explorer.branchStatuses({
      ...scope,
      snapshotId: overview.snapshotId,
      branches: names.map((name) => `refs/heads/${name}`),
    })).branches;
  });
  return { ...setup, original, target, pending, statuses };
});

it.layer(layer)("GitExplorer branch review", (it) => {
  it.effect(
    "reuses unchanged merge comparisons after deletion while refreshing checkout protection",
    () =>
      Effect.gen(function* () {
        const { git, projectStore, root, target } = yield* branchFixture;
        yield* git(["switch", "-c", "merge-only", "rebased"]);
        yield* git(["merge", "--no-ff", "--no-edit", "pending"]);
        yield* git(["switch", "main"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        let comparisons = 0;
        const explorer = yield* GitExplorer.GitExplorer.pipe(
          Effect.provide(
            GitExplorer.layer.pipe(
              Layer.provide(projectStore),
              Layer.provide(
                Layer.succeed(GitVcsDriver.GitVcsDriver, {
                  ...driver,
                  execute: (input) => {
                    if (input.args.includes("merge-base")) comparisons++;
                    return driver.execute(input);
                  },
                }),
              ),
            ),
          ),
        );
        const branches = ["refs/heads/rebased", "refs/heads/pending", "refs/heads/merge-only"];
        const before = yield* explorer.overview(scope);
        const reviewed = yield* explorer.branchStatuses({
          ...scope,
          snapshotId: before.snapshotId,
          branches,
        });
        const initialComparisons = comparisons;
        assert.isAbove(initialComparisons, 0);
        assert.equal(reviewed.branches[2]?.reason, "merge-commits");
        yield* explorer.deleteBranch({
          ...scope,
          branchName: "refs/heads/done",
          expectedHash: root,
          expectedTargetRef: "refs/remotes/origin/main",
          expectedTargetHash: target,
          allowEquivalent: false,
        });
        const afterDeletionComparisons = comparisons;
        const after = yield* explorer.overview(scope);
        assert.notEqual(after.snapshotId, before.snapshotId);
        assert.deepEqual(
          yield* explorer.branchStatuses({ ...scope, snapshotId: after.snapshotId, branches }),
          reviewed,
        );
        assert.equal(comparisons, afterDeletionComparisons);

        yield* git(["switch", "pending"]);
        const checkedOut = yield* explorer.overview(scope);
        const updated = yield* explorer.branchStatuses({
          ...scope,
          snapshotId: checkedOut.snapshotId,
          branches,
        });
        assert.equal(updated.branches[1]?.deleteBlockedReason, "checked-out");
        assert.equal(comparisons, afterDeletionComparisons);

        yield* git(["update-ref", "refs/remotes/origin/main", root]);
        const moved = yield* explorer.overview(scope);
        const changed = yield* explorer.branchStatuses({
          ...scope,
          snapshotId: moved.snapshotId,
          branches,
        });
        assert.equal(changed.branches[0]?.mergeStatus, "unmerged");
        assert.isAbove(comparisons, afterDeletionComparisons);
      }),
  );

  it.effect("reports a rebased upstream as merged independently of the old local tip", () =>
    Effect.gen(function* () {
      const { explorer, git, statuses, target, original, pending } = yield* branchFixture;
      yield* git(["update-ref", "refs/remotes/origin/rebased", target]);
      yield* git(["branch", "--set-upstream-to=origin/rebased", "rebased"]);
      const [rebased] = yield* statuses(["rebased"]);
      assert.equal(rebased?.hash, original);
      assert.equal(rebased?.mergeStatus, "equivalent");
      assert.deepEqual(rebased?.upstream, {
        name: "refs/remotes/origin/rebased",
        hash: target,
        mergeStatus: "merged",
        reason: null,
      });

      yield* git(["update-ref", "refs/remotes/origin/pending", target]);
      const [localOnly] = yield* statuses(["pending"]);
      assert.equal(localOnly?.mergeStatus, "unmerged");
      assert.equal(localOnly?.deleteBlockedReason, "unmerged");
      assert.equal(localOnly?.upstream?.mergeStatus, "merged");
      assert.equal(
        (yield* explorer
          .deleteBranch({
            ...scope,
            branchName: "refs/heads/pending",
            expectedHash: pending,
            expectedTargetRef: "refs/remotes/origin/main",
            expectedTargetHash: target,
            allowEquivalent: true,
          })
          .pipe(Effect.flip)).reason,
        "branch-not-merged",
      );
    }),
  );

  it.effect("reports upstream ancestry when the old local patch comparison exceeds the limit", () =>
    Effect.gen(function* () {
      const { git, write, statuses, target } = yield* branchFixture;
      yield* git(["switch", "pending"]);
      yield* write("large.txt", `${"x".repeat(2 * 1024 * 1024)}\n`);
      yield* git(["add", "large.txt"]);
      yield* git(["commit", "-m", "local backup exceeding comparison limit"]);
      yield* git(["update-ref", "refs/remotes/origin/pending", target]);
      yield* git(["switch", "main"]);
      const [status] = yield* statuses(["pending"]);
      assert.equal(status?.mergeStatus, "unknown");
      assert.equal(status?.reason, "limit");
      assert.equal(status?.upstream?.mergeStatus, "merged");
    }),
  );

  it.effect("refreshes upstream merge status when the tracked tip moves or disappears", () =>
    Effect.gen(function* () {
      const { explorer, git, statuses, pending, target } = yield* branchFixture;
      const [initial] = yield* statuses(["pending"]);
      assert.equal(initial?.upstream?.hash, pending);
      assert.equal(initial?.upstream?.mergeStatus, "unmerged");
      yield* git(["update-ref", "refs/remotes/origin/pending", target]);
      assert.equal((yield* statuses(["pending"]))[0]?.upstream?.mergeStatus, "merged");
      yield* git(["update-ref", "-d", "refs/remotes/origin/pending"]);
      const [missing, unconfigured] = yield* statuses(["pending", "done"]);
      assert.isUndefined(missing?.upstream);
      assert.isUndefined(unconfigured?.upstream);
      const overview = yield* explorer.overview(scope);
      assert.isTrue(overview.refs.find((ref) => ref.shortName === "pending")?.upstreamMissing);
      assert.isNull(overview.refs.find((ref) => ref.shortName === "done")?.upstream);
    }),
  );

  it.effect("checks the upstream against the branch's configured release base", () =>
    Effect.gen(function* () {
      const { git, statuses, original } = yield* branchFixture;
      yield* git(["update-ref", "refs/remotes/origin/rebased", original]);
      yield* git(["update-ref", "refs/remotes/origin/v2", original]);
      yield* git(["branch", "--set-upstream-to=origin/rebased", "rebased"]);
      yield* git(["config", "branch.rebased.t3-merge-base-ref", "refs/remotes/origin/v2"]);
      const [status] = yield* statuses(["rebased"]);
      assert.equal(status?.targetRef, "refs/remotes/origin/v2");
      assert.equal(status?.upstream?.mergeStatus, "merged");
    }),
  );

  it.effect(
    "force-deletes reviewed unmerged and unverified branches only with explicit opt-in",
    () =>
      Effect.gen(function* () {
        const { explorer, git, pending, target, root, statuses } = yield* branchFixture;
        yield* git(["switch", "-c", "backup/with-merge", root]);
        yield* git(["merge", "--no-ff", "rebased", "-m", "backup merge"]);
        const backup = yield* git(["rev-parse", "HEAD"]);
        yield* git(["switch", "main"]);
        assert.equal((yield* statuses(["backup/with-merge"]))[0]?.reason, "merge-commits");
        for (const [name, hash] of [
          ["pending", pending],
          ["backup/with-merge", backup],
        ]) {
          const request = {
            ...scope,
            branchName: `refs/heads/${name}`,
            expectedHash: hash!,
            expectedTargetRef: "refs/remotes/origin/main",
            expectedTargetHash: target,
            allowEquivalent: false,
          };
          assert.equal(
            (yield* explorer.deleteBranch(request).pipe(Effect.flip)).reason,
            "branch-not-merged",
          );
          yield* explorer.deleteBranch({ ...request, force: true });
          assert.equal(yield* git(["branch", "--list", name!]), "");
        }
        assert.equal(yield* git(["rev-parse", "refs/remotes/origin/pending"]), pending);
        assert.equal(yield* git(["symbolic-ref", "HEAD"]), "refs/heads/main");
      }),
  );

  it.effect(
    "force-deletes without a comparison branch while preserving the checked-out branch",
    () =>
      Effect.gen(function* () {
        const { explorer, git, root } = yield* fixture;
        yield* git(["branch", "backup/no-base"]);
        yield* git(["config", "remote.origin.url", "https://invalid.example/never-contact.git"]);
        const request = {
          ...scope,
          branchName: "refs/heads/backup/no-base",
          expectedHash: root,
          expectedTargetRef: null,
          expectedTargetHash: null,
          allowEquivalent: false,
        };
        assert.equal(
          (yield* explorer.deleteBranch(request).pipe(Effect.flip)).reason,
          "branch-not-merged",
        );
        yield* explorer.deleteBranch({ ...request, force: true });
        assert.equal(yield* git(["branch", "--list", "backup/no-base"]), "");
        assert.equal(yield* git(["rev-parse", "main"]), root);
      }),
  );

  it.effect("force deletion still rejects protected, checked-out and changed branches", () =>
    Effect.gen(function* () {
      const { explorer, git, pending, target, root, fs, path } = yield* branchFixture;
      const request = {
        ...scope,
        branchName: "refs/heads/pending",
        expectedHash: pending,
        expectedTargetRef: "refs/remotes/origin/main",
        expectedTargetHash: target,
        allowEquivalent: false,
        force: true,
      };
      assert.equal(
        (yield* explorer
          .deleteBranch({ ...request, branchName: "refs/heads/main", expectedHash: target })
          .pipe(Effect.flip)).reason,
        "branch-protected",
      );
      assert.equal(
        (yield* explorer.deleteBranch({ ...request, expectedHash: root }).pipe(Effect.flip)).reason,
        "branch-changed",
      );
      assert.equal(
        (yield* explorer.deleteBranch({ ...request, expectedTargetHash: root }).pipe(Effect.flip))
          .reason,
        "branch-changed",
      );
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-force-delete-worktree-" });
      yield* git(["worktree", "add", path.join(directory, "linked"), "pending"]);
      assert.equal(
        (yield* explorer.deleteBranch(request).pipe(Effect.flip)).reason,
        "branch-checked-out",
      );
      assert.equal(yield* git(["rev-parse", "pending"]), pending);
    }),
  );

  it.effect("removes a clean linked worktree before deleting the merged branch it holds", () =>
    Effect.gen(function* () {
      const { explorer, git, statuses, target, root, cwd, fs, path } = yield* branchFixture;
      const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-delete-worktree-" });
      const linked = path.join(parent, "linked");
      yield* git(["worktree", "add", linked, "done"]);
      yield* fs.symlink(cwd, path.join(linked, "node_modules"));
      const [reviewed] = yield* statuses(["done"]);
      assert.equal(reviewed?.deleteBlockedReason, null);
      assert.equal(yield* fs.realPath(reviewed?.checkedOutAt ?? ""), yield* fs.realPath(linked));
      const request = {
        ...scope,
        branchName: "refs/heads/done",
        expectedHash: root,
        expectedTargetRef: "refs/remotes/origin/main",
        expectedTargetHash: target,
        allowEquivalent: false,
      };
      assert.equal(
        (yield* explorer.deleteBranch(request).pipe(Effect.flip)).reason,
        "branch-checked-out",
      );
      const removeWorktree = reviewed!.checkedOutAt!;
      for (const [file, contents] of [
        ["scratch.txt", "untracked\n"],
        ["hello.txt", "modified\n"],
      ] as const) {
        const original = yield* fs.readFileString(path.join(linked, file)).pipe(Effect.option);
        yield* fs.writeFileString(path.join(linked, file), contents);
        assert.equal((yield* statuses(["done"]))[0]?.deleteBlockedReason, "checked-out");
        assert.equal(
          (yield* explorer.deleteBranch({ ...request, removeWorktree }).pipe(Effect.flip)).reason,
          "branch-checked-out",
        );
        yield* Option.isSome(original)
          ? fs.writeFileString(path.join(linked, file), original.value)
          : fs.remove(path.join(linked, file));
      }
      yield* git(["worktree", "lock", linked]);
      assert.equal((yield* statuses(["done"]))[0]?.deleteBlockedReason, "checked-out");
      yield* git(["worktree", "unlock", linked]);
      const viewing = yield* explorer.overview({ ...scope, worktreePath: linked });
      const fromLinked = yield* explorer.branchStatuses({
        ...scope,
        worktreePath: linked,
        snapshotId: viewing.snapshotId,
        branches: ["refs/heads/done"],
      });
      assert.equal(fromLinked.branches[0]?.deleteBlockedReason, "checked-out");
      assert.isTrue(yield* fs.exists(linked));

      yield* explorer.deleteBranch({ ...request, removeWorktree });
      assert.isFalse(yield* fs.exists(linked));
      assert.equal(yield* git(["branch", "--list", "done"]), "");
      assert.isTrue(yield* fs.exists(path.join(cwd, "hello.txt")));
    }),
  );

  it.effect("protects a merged branch reserved by detached rebase and bisect operations", () =>
    Effect.gen(function* () {
      const { explorer, git, target, root, cwd, fs, path } = yield* branchFixture;
      yield* git(["switch", "--detach"]);
      const request = {
        ...scope,
        branchName: "refs/heads/done",
        expectedHash: root,
        expectedTargetRef: "refs/remotes/origin/main",
        expectedTargetHash: target,
        allowEquivalent: false,
      };
      for (const relative of ["rebase-merge/head-name", "rebase-apply/head-name", "BISECT_START"]) {
        const file = path.join(cwd, ".git", relative);
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(
          file,
          relative === "BISECT_START" ? "done\n" : "refs/heads/done\n",
        );
        assert.equal(
          (yield* explorer.deleteBranch(request).pipe(Effect.flip)).reason,
          "branch-checked-out",
        );
        assert.equal(yield* git(["rev-parse", "done"]), root);
        assert.isFalse(yield* fs.exists(path.join(cwd, ".git", "HEAD.lock")));
        yield* fs.remove(file);
      }
    }),
  );

  it.effect(
    "preserves another process's HEAD lock and releases only locks acquired by deletion",
    () =>
      Effect.gen(function* () {
        const { explorer, git, target, original, cwd, fs, path } = yield* branchFixture;
        const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-branch-lock-" });
        const linked = path.join(parent, "linked");
        yield* git(["worktree", "add", "-b", "active-other", linked]);
        const existingLock = path.join(cwd, ".git", "worktrees", "linked", "HEAD.lock");
        yield* fs.writeFileString(existingLock, "another process");
        assert.equal(
          (yield* explorer
            .deleteBranch({
              ...scope,
              branchName: "refs/heads/rebased",
              expectedHash: original,
              expectedTargetRef: "refs/remotes/origin/main",
              expectedTargetHash: target,
              allowEquivalent: true,
            })
            .pipe(Effect.flip)).reason,
          "write-failed",
        );
        assert.equal(yield* fs.readFileString(existingLock), "another process");
        assert.isFalse(yield* fs.exists(path.join(cwd, ".git", "HEAD.lock")));
        assert.equal(yield* git(["rev-parse", "rebased"]), original);
      }),
  );

  it.effect("deletes an unrelated branch when a registered worktree directory is missing", () =>
    Effect.gen(function* () {
      const { explorer, git, pending, target, root, fs, path, cwd } = yield* branchFixture;
      const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-missing-worktree-" });
      const linked = path.join(parent, "linked");
      yield* git(["worktree", "add", "-b", "unavailable", linked, root]);
      yield* fs.remove(linked, { recursive: true });
      const request = {
        ...scope,
        expectedTargetRef: "refs/remotes/origin/main",
        expectedTargetHash: target,
        allowEquivalent: false,
        force: true,
      };
      assert.equal(
        (yield* explorer
          .deleteBranch({
            ...request,
            branchName: "refs/heads/unavailable",
            expectedHash: root,
          })
          .pipe(Effect.flip)).reason,
        "branch-checked-out",
      );
      yield* explorer.deleteBranch({
        ...request,
        branchName: "refs/heads/pending",
        expectedHash: pending,
      });
      assert.equal(yield* git(["branch", "--list", "pending"]), "");
      assert.equal(yield* git(["rev-parse", "unavailable"]), root);
      assert.isTrue(yield* fs.exists(path.join(cwd, ".git", "worktrees", "linked", "HEAD")));
      assert.isFalse(yield* fs.exists(path.join(cwd, ".git", "worktrees", "linked", "HEAD.lock")));
      assert.isFalse(yield* fs.exists(linked));
    }),
  );

  it.effect("holds every registered worktree HEAD lock until the ref transaction completes", () =>
    Effect.gen(function* () {
      const { projectStore, git, target, original, cwd, fs, path } = yield* branchFixture;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-branch-checkout-" });
      const linked = path.join(parent, "linked");
      yield* git(["worktree", "add", "--detach", linked]);
      let blockedCheckout = false;
      const guardedDriver = GitVcsDriver.GitVcsDriver.of({
        ...driver,
        execute: (input) =>
          Effect.gen(function* () {
            if (input.operation === "GitExplorer.deleteBranch") {
              assert.isTrue(
                yield* fs.exists(path.join(cwd, ".git", "HEAD.lock")).pipe(Effect.orDie),
              );
              assert.isTrue(
                yield* fs
                  .exists(path.join(cwd, ".git", "worktrees", "linked", "HEAD.lock"))
                  .pipe(Effect.orDie),
              );
              const checkout = yield* driver.execute({
                operation: "GitExplorer.test.checkout",
                cwd: linked,
                args: ["switch", "rebased"],
                allowNonZeroExit: true,
              });
              blockedCheckout = checkout.exitCode !== 0 && checkout.stderr.includes("HEAD.lock");
            }
            return yield* driver.execute(input);
          }),
      });
      const explorer = yield* GitExplorer.GitExplorer.pipe(
        Effect.provide(
          GitExplorer.layer.pipe(
            Layer.provide(projectStore),
            Layer.provide(Layer.succeed(GitVcsDriver.GitVcsDriver, guardedDriver)),
          ),
        ),
      );
      yield* explorer.deleteBranch({
        ...scope,
        branchName: "refs/heads/rebased",
        expectedHash: original,
        expectedTargetRef: "refs/remotes/origin/main",
        expectedTargetHash: target,
        allowEquivalent: true,
      });
      assert.isTrue(blockedCheckout);
      assert.isFalse(yield* fs.exists(path.join(cwd, ".git", "HEAD.lock")));
      assert.isFalse(yield* fs.exists(path.join(cwd, ".git", "worktrees", "linked", "HEAD.lock")));
      assert.equal(yield* git(["symbolic-ref", "HEAD"]), "refs/heads/main");
    }),
  );

  it.effect("does not consider whitespace-changing Python patches equivalent or deletable", () =>
    Effect.gen(function* () {
      const { explorer, git, write } = yield* fixture;
      yield* write("example.py", "def f(x):\n    if x:\n        return 1\n    return 2\n");
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "python base"]);
      yield* git(["switch", "-c", "python-feature"]);
      yield* write("example.py", "def f(x):\n    if x:\n        return 1\n    return 3\n");
      yield* git(["commit", "-am", "return three outside if"]);
      const branch = yield* git(["rev-parse", "HEAD"]);
      yield* git(["switch", "main"]);
      yield* write("example.py", "def f(x):\n    if x:\n        return 1\n        return 3\n");
      yield* git(["commit", "-am", "unreachable return inside if"]);
      const target = yield* git(["rev-parse", "HEAD"]);
      const overview = yield* explorer.overview(scope);
      assert.equal(
        (yield* explorer.branchStatuses({
          ...scope,
          snapshotId: overview.snapshotId,
          branches: ["refs/heads/python-feature"],
        })).branches[0]?.mergeStatus,
        "unmerged",
      );
      assert.equal(
        (yield* explorer
          .deleteBranch({
            ...scope,
            branchName: "refs/heads/python-feature",
            expectedHash: branch,
            expectedTargetRef: "refs/heads/main",
            expectedTargetHash: target,
            allowEquivalent: true,
          })
          .pipe(Effect.flip)).reason,
        "branch-not-merged",
      );
      assert.equal(yield* git(["rev-parse", "python-feature"]), branch);
    }),
  );

  it.effect(
    "does not cache transient read failures and rejects refs changed during deletion review",
    () =>
      Effect.gen(function* () {
        const { cwd, pending, original, target, projectStore } = yield* branchFixture;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        let failAncestry = true;
        let moveBeforeMutation = false;
        const guardedDriver = GitVcsDriver.GitVcsDriver.of({
          ...driver,
          execute: (input) =>
            Effect.gen(function* () {
              if (input.args.includes("merge-base") && failAncestry) {
                failAncestry = false;
                return yield* driver.execute({
                  ...input,
                  args: ["rev-parse", "--verify", "missing-test-ref"],
                });
              }
              if (moveBeforeMutation && input.operation === "GitExplorer.deleteBranch") {
                moveBeforeMutation = false;
                yield* driver.execute({
                  operation: "GitExplorer.test.concurrent",
                  cwd,
                  args: ["update-ref", "refs/heads/rebased", pending],
                });
              }
              return yield* driver.execute(input);
            }),
        });
        const explorer = yield* GitExplorer.GitExplorer.pipe(
          Effect.provide(
            GitExplorer.layer.pipe(
              Layer.provide(projectStore),
              Layer.provide(Layer.succeed(GitVcsDriver.GitVcsDriver, guardedDriver)),
            ),
          ),
        );
        const overview = yield* explorer.overview(scope);
        const input = {
          ...scope,
          snapshotId: overview.snapshotId,
          branches: ["refs/heads/rebased"],
        };
        assert.equal((yield* explorer.branchStatuses(input)).branches[0]?.reason, "read-failed");
        assert.equal(
          (yield* explorer.branchStatuses(input)).branches[0]?.mergeStatus,
          "equivalent",
        );
        moveBeforeMutation = true;
        assert.equal(
          (yield* explorer
            .deleteBranch({
              ...scope,
              branchName: "refs/heads/rebased",
              expectedHash: original,
              expectedTargetRef: "refs/remotes/origin/main",
              expectedTargetHash: target,
              allowEquivalent: true,
            })
            .pipe(Effect.flip)).reason,
          "branch-changed",
        );
        assert.equal(
          (yield* driver.execute({
            operation: "GitExplorer.test.verify",
            cwd,
            args: ["rev-parse", "refs/heads/rebased"],
          })).stdout.trim(),
          pending,
        );
      }),
  );

  it.effect(
    "bounds patch comparisons and reports unrelated histories without permitting deletion",
    () =>
      Effect.gen(function* () {
        const { explorer, git, root, cwd, statuses } = yield* branchFixture;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const commits = Array.from(
          { length: 4001 },
          (_, index) =>
            `commit refs/heads/long-branch\ncommitter Test <test@example.com> ${1700000000 + index} +0000\ndata 4\nlong\n${index === 0 ? `from ${root}\n` : ""}\n`,
        ).join("");
        yield* driver.execute({
          operation: "GitExplorer.test.long-history",
          cwd,
          args: ["fast-import", "--quiet"],
          stdin: commits,
        });
        const [long] = yield* statuses(["long-branch"]);
        assert.equal(long?.reason, "limit");
        assert.equal(long?.deleteBlockedReason, "unknown");
        yield* git(["checkout", "--orphan", "unrelated"]);
        yield* git(["commit", "-m", "unrelated root"]);
        yield* git(["switch", "main"]);
        assert.equal((yield* statuses(["unrelated"]))[0]?.reason, "unrelated");
        const overview = yield* explorer.overview(scope);
        assert.equal(
          (yield* explorer
            .branchStatuses({
              ...scope,
              snapshotId: overview.snapshotId,
              branches: ["refs/remotes/origin/main"],
            })
            .pipe(Effect.flip)).reason,
          "invalid-branch",
        );
        assert.equal(
          (yield* explorer
            .branchStatuses({
              ...scope,
              snapshotId: overview.snapshotId,
              branches: Array.from({ length: 33 }, () => "refs/heads/main"),
            })
            .pipe(Effect.flip)).reason,
          "too-large",
        );
      }),
  );

  it.effect("deletes a topic at the base tip while preserving the actual base branch", () =>
    Effect.gen(function* () {
      const { explorer, git, target } = yield* branchFixture;
      yield* git(["branch", "empty-topic", target]);
      const overview = yield* explorer.overview(scope);
      const result = yield* explorer.branchStatuses({
        ...scope,
        snapshotId: overview.snapshotId,
        branches: ["refs/heads/empty-topic"],
      });
      assert.equal(result.branches[0]?.mergeStatus, "merged");
      assert.equal(result.branches[0]?.deleteBlockedReason, null);
      yield* explorer.deleteBranch({
        ...scope,
        branchName: "refs/heads/empty-topic",
        expectedHash: target,
        expectedTargetRef: "refs/remotes/origin/main",
        expectedTargetHash: target,
        allowEquivalent: false,
      });
      assert.equal(yield* git(["rev-parse", "main"]), target);
      assert.notInclude(
        yield* git(["for-each-ref", "--format=%(refname)", "refs/heads"]),
        "refs/heads/empty-topic",
      );
    }),
  );

  it.effect("deletes a merged local branch when the comparison branch is checked out", () =>
    Effect.gen(function* () {
      const { explorer, git, root } = yield* fixture;
      yield* git(["branch", "finished"]);
      const overview = yield* explorer.overview(scope);
      const { branches } = yield* explorer.branchStatuses({
        ...scope,
        snapshotId: overview.snapshotId,
        branches: ["refs/heads/finished"],
      });
      assert.equal(branches[0]?.targetRef, "refs/heads/main");
      assert.equal(branches[0]?.deleteBlockedReason, null);
      yield* explorer.deleteBranch({
        ...scope,
        branchName: "refs/heads/finished",
        expectedHash: root,
        expectedTargetRef: "refs/heads/main",
        expectedTargetHash: root,
        allowEquivalent: false,
      });
      assert.equal(yield* git(["branch", "--list", "finished"]), "");
      assert.equal(yield* git(["symbolic-ref", "HEAD"]), "refs/heads/main");
    }),
  );

  it.effect(
    "detects ancestry and rebased patches against origin's base, not a synced upstream",
    () =>
      Effect.gen(function* () {
        const { statuses, target, git, fs, path, cwd } = yield* branchFixture;
        const index = yield* fs.readFile(path.join(cwd, ".git", "index"));
        const refs = yield* git(["show-ref"]);
        const initialStatuses = yield* statuses(["done", "rebased", "pending", "main"]);
        const [done, rebased, pending, main] = initialStatuses;
        assert.equal(done?.mergeStatus, "merged");
        assert.equal(rebased?.mergeStatus, "equivalent");
        assert.equal(rebased?.targetRef, "refs/remotes/origin/main");
        assert.equal(rebased?.targetHash, target);
        assert.equal(pending?.mergeStatus, "unmerged");
        assert.equal(pending?.deleteBlockedReason, "unmerged");
        assert.equal(main?.deleteBlockedReason, "protected");
        assert.deepEqual(yield* statuses(["done", "rebased", "pending", "main"]), initialStatuses);
        assert.deepEqual(yield* fs.readFile(path.join(cwd, ".git", "index")), index);
        assert.equal(yield* git(["show-ref"]), refs);
      }),
  );

  it.effect(
    "invalidates configured bases and refuses equivalence with unique merge commits or shallow history",
    () =>
      Effect.gen(function* () {
        const { statuses, git, explorer, target, root, fs, path, cwd } = yield* branchFixture;
        const before = yield* explorer.overview(scope);
        yield* git(["config", "branch.pending.t3-merge-base-ref", "refs/remotes/origin/pending"]);
        const after = yield* explorer.overview(scope);
        assert.notEqual(before.snapshotId, after.snapshotId);
        const [configured] = yield* statuses(["pending"]);
        assert.equal(configured?.mergeStatus, "merged");
        assert.equal(configured?.deleteBlockedReason, "protected");
        yield* git(["switch", "-c", "with-merge", root]);
        yield* git(["merge", "--no-ff", "rebased", "-m", "merge feature"]);
        yield* git(["switch", "main"]);
        assert.equal((yield* statuses(["with-merge"]))[0]?.reason, "merge-commits");
        yield* fs.writeFileString(path.join(cwd, ".git", "shallow"), `${target}\n`);
        assert.equal((yield* statuses(["rebased"]))[0]?.reason, "shallow");
      }),
  );

  it.effect(
    "uses a local base only without remotes and reports ambiguous or missing remote bases",
    () =>
      Effect.gen(function* () {
        const { explorer, git, root } = yield* fixture;
        yield* git(["branch", "done"]);
        let overview = yield* explorer.overview(scope);
        const request = { ...scope, branches: ["refs/heads/done"] };
        const local = (yield* explorer.branchStatuses({
          ...request,
          snapshotId: overview.snapshotId,
        })).branches[0];
        assert.equal(local?.targetRef, "refs/heads/main");
        assert.equal(local?.mergeStatus, "merged");
        yield* git(["config", "remote.origin.url", "https://invalid.example/never-contact.git"]);
        overview = yield* explorer.overview(scope);
        const unknown = (yield* explorer.branchStatuses({
          ...request,
          snapshotId: overview.snapshotId,
        })).branches[0];
        assert.equal(unknown?.reason, "missing-base");
        yield* git(["update-ref", "refs/remotes/origin/main", root]);
        yield* git(["update-ref", "refs/remotes/origin/master", root]);
        overview = yield* explorer.overview(scope);
        assert.equal(
          (yield* explorer.branchStatuses({ ...request, snapshotId: overview.snapshotId }))
            .branches[0]?.reason,
          "missing-base",
        );
      }),
  );

  it.effect("deletes an ancestor against the reviewed base and invalidates cached refs", () =>
    Effect.gen(function* () {
      const { explorer, git, target, original, root, cwd, fs, path } = yield* branchFixture;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* git(["branch", "integrated", target]);
      yield* git(["update-ref", "refs/remotes/origin/integrated", root]);
      yield* git(["branch", "--set-upstream-to=origin/integrated", "integrated"]);
      yield* git(["commit", "--allow-empty", "-m", "after integration"]);
      const base = yield* git(["rev-parse", "HEAD"]);
      yield* git(["update-ref", "refs/remotes/origin/main", base]);
      yield* git(["reset", "--hard", root]);
      const before = yield* explorer.overview(scope);
      yield* driver.listRefs({ cwd });
      const index = yield* fs.readFile(path.join(cwd, ".git", "index"));
      yield* explorer.deleteBranch({
        ...scope,
        branchName: "refs/heads/integrated",
        expectedHash: target,
        expectedTargetRef: "refs/remotes/origin/main",
        expectedTargetHash: base,
        allowEquivalent: false,
      });
      assert.notInclude(
        yield* git(["for-each-ref", "--format=%(refname)", "refs/heads"]),
        "refs/heads/integrated",
      );
      assert.notInclude(
        (yield* driver.listRefs({ cwd })).refs.map((ref) => ref.name),
        "integrated",
      );
      assert.equal(yield* git(["rev-parse", "rebased"]), original);
      assert.equal(yield* git(["symbolic-ref", "HEAD"]), "refs/heads/main");
      assert.deepEqual(yield* fs.readFile(path.join(cwd, ".git", "index")), index);
      assert.notEqual((yield* explorer.overview(scope)).snapshotId, before.snapshotId);
      assert.equal(
        yield* git(["config", "remote.origin.url"]),
        "https://invalid.example/never-contact.git",
      );
    }),
  );

  it.effect(
    "requires explicit equivalent deletion and rejects stale branch, stale base, protected and unmerged requests",
    () =>
      Effect.gen(function* () {
        const { explorer, git, target, original, pending, root } = yield* branchFixture;
        const request = {
          ...scope,
          branchName: "refs/heads/rebased",
          expectedHash: original,
          expectedTargetRef: "refs/remotes/origin/main",
          expectedTargetHash: target,
          allowEquivalent: false,
        };
        assert.equal(
          (yield* explorer.deleteBranch(request).pipe(Effect.flip)).reason,
          "branch-not-merged",
        );
        assert.equal(
          (yield* explorer
            .deleteBranch({ ...request, expectedHash: root, allowEquivalent: true })
            .pipe(Effect.flip)).reason,
          "branch-changed",
        );
        assert.equal(
          (yield* explorer
            .deleteBranch({ ...request, expectedTargetHash: root, allowEquivalent: true })
            .pipe(Effect.flip)).reason,
          "branch-changed",
        );
        assert.equal(
          (yield* explorer
            .deleteBranch({ ...request, branchName: "refs/heads/main", expectedHash: target })
            .pipe(Effect.flip)).reason,
          "branch-protected",
        );
        assert.equal(
          (yield* explorer
            .deleteBranch({
              ...request,
              branchName: "refs/heads/pending",
              expectedHash: pending,
              allowEquivalent: true,
            })
            .pipe(Effect.flip)).reason,
          "branch-not-merged",
        );
        assert.equal(
          (yield* explorer
            .deleteBranch({ ...request, branchName: "refs/remotes/origin/main" })
            .pipe(Effect.flip)).reason,
          "invalid-branch",
        );
        assert.equal(
          (yield* explorer
            .deleteBranch({ ...request, branchName: "refs/heads/../main" })
            .pipe(Effect.flip)).reason,
          "invalid-branch",
        );
        yield* explorer.deleteBranch({ ...request, allowEquivalent: true });
        assert.notInclude(
          yield* git(["for-each-ref", "--format=%(refname)", "refs/heads"]),
          "refs/heads/rebased",
        );
      }),
  );

  it.effect("refuses branches checked out in any worktree and validates repository scope", () =>
    Effect.gen(function* () {
      const { explorer, git, target, original, fs, path } = yield* branchFixture;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-branch-worktree-" });
      yield* git(["worktree", "add", path.join(directory, "linked"), "rebased"]);
      const request = {
        ...scope,
        branchName: "refs/heads/rebased",
        expectedHash: original,
        expectedTargetRef: "refs/remotes/origin/main",
        expectedTargetHash: target,
        allowEquivalent: true,
      };
      assert.equal(
        (yield* explorer.deleteBranch(request).pipe(Effect.flip)).reason,
        "branch-checked-out",
      );
      assert.equal(
        (yield* explorer.deleteBranch({ ...request, worktreePath: directory }).pipe(Effect.flip))
          .reason,
        "invalid-worktree",
      );
      assert.equal(yield* git(["rev-parse", "rebased"]), original);
    }),
  );
});
