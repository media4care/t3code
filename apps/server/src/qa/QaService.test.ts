// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  LOCAL_DEVICE_HOST_ID,
  ProjectId,
  QaRun,
  type DevicePool as DevicePoolSnapshot,
  type DevicePoolEntry,
  type DeviceSummary,
  type QaSuite,
  type QaCiReport,
  type QaScheduleConfiguration,
  type QaSnapshot,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SqlClient from "effect/sql/SqlClient";
import { ChildProcessSpawner } from "effect/process";
import * as ServerConfig from "../config.ts";
import * as DevicePool from "../device/DevicePool.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProcessRunner from "../processRunner.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Qa from "./QaService.ts";
import { SIMLOCK_NOT_INSTALLED } from "./simlockLease.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import {
  AuthSessionId,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
} from "@t3tools/contracts";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as Etag from "effect/http/Etag";
import * as QaHttp from "./http.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";

class QaTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.qa) {}

const projectId = ProjectId.make("qa-test");
// The fake simlock runs under node, so the service PATH must keep the host PATH.
const hostEnvironment = process.env;
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeRun = Schema.decodeUnknownEffect(QaRun);
const decodeSharedRecord = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const layer = Layer.mergeAll(Sqlite.layerMemory, ProcessRunner.layer).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const suite: QaSuite = {
  id: "unit",
  name: "Unit tests",
  component: "Backend",
  kind: "unit",
  command: "node run.cjs",
  report: "junit",
};

/** Pool devices start as listed, under the id they are listed by once running. */
const startDevice = (entry: DevicePoolEntry): Effect.Effect<DeviceSummary> =>
  Effect.succeed({
    hostId: entry.hostId,
    id: entry.deviceId,
    platform: entry.platform,
    name: entry.name,
    version: entry.version,
    booted: true,
    physical: entry.physical,
  });

const fixture = Effect.fn("Qa.test.fixture")(function* (
  script: string,
  suites: readonly QaSuite[] = [suite],
  options: { sharedResults?: boolean } = {},
  devices: {
    readonly pool?: ReadonlyArray<DevicePoolEntry>;
    readonly prepare?: DevicePool.DevicePool["Service"]["prepare"];
  } = {},
  settings: Partial<Pick<ServerSettings, "qaEnabled" | "qaDeviceSource">> = {},
  /** Gives the project a remote, which makes QA test its refs in QA's own checkout. */
  withRemote = false,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM qa_runs`;
  yield* sql`DELETE FROM qa_ref_schedules`;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-qa-test-" });
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-qa-state-" });
  const processes = yield* ProcessRunner.ProcessRunner;
  const git = (args: readonly string[]) => processes.run({ command: "git", args, cwd: root });
  yield* git(["init", "-q"]);
  yield* fs.writeFileString(path.join(root, "t3.json"), encodeJson({ qa: { suites, ...options } }));
  yield* fs.writeFileString(path.join(root, "run.cjs"), script);
  const remote = withRemote
    ? yield* fs.makeTempDirectoryScoped({ prefix: "t3-qa-remote-" })
    : undefined;
  /** Commits the project's files and pushes them to `ref` on the remote. */
  const push = (ref: string, options: { tag?: boolean } = {}) =>
    Effect.gen(function* () {
      yield* git(["add", "-A"]);
      yield* git(["-c", "user.name=QA", "-c", "user.email=qa@example.test", "commit", "-qm", ref]);
      if (options.tag) yield* git(["tag", "-f", ref]);
      yield* git([
        "push",
        "-qf",
        remote!,
        options.tag ? `refs/tags/${ref}` : `HEAD:refs/heads/${ref}`,
      ]);
      return (yield* git(["rev-parse", "HEAD"])).stdout.trim();
    });
  if (remote) {
    yield* processes.run({
      command: "git",
      args: ["init", "-q", "--bare", "--initial-branch=main", remote],
    });
    yield* push("main");
  }
  const projectLayer = Layer.mock(ProjectStore.ProjectStoreV2)({
    get: (id) =>
      Effect.succeed(
        id === projectId
          ? Option.some({
              projectId,
              hasCustomTitle: false,
              workspaceRoot: root,
              title: "QA",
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
  const registered = yield* Deferred.make<Effect.Effect<void>>();
  const schedulerLayer = Layer.succeed(
    Scheduler.Scheduler,
    Scheduler.Scheduler.of({
      register: Effect.fn("Qa.test.register")(function* <E, R>(
        _name: string,
        work: Effect.Effect<void, E, R>,
      ) {
        const context = yield* Effect.context<R>();
        yield* Deferred.succeed(
          registered,
          work.pipe(Effect.provideContext(context), Effect.orDie),
        );
      }),
    }),
  );
  // Holds claims like the real pool, so a test can hold a device for another suite and free it.
  const pool = yield* SubscriptionRef.make<DevicePoolSnapshot>({ entries: devices.pool ?? [] });
  const holding = (keys: ReadonlySet<string>, qaRun: DevicePoolEntry["qaRun"]) =>
    SubscriptionRef.update(pool, ({ entries }) => ({
      entries: entries.map((entry) => {
        if (!keys.has(entry.key)) return entry;
        const { qaRun: _previous, ...rest } = entry;
        return qaRun ? { ...rest, qaRun } : rest;
      }),
    }));
  /** Done once a run has listed the devices it picks from. */
  const listed = yield* Deferred.make<void>();
  const devicePoolLayer = Layer.mock(DevicePool.DevicePool)({
    stream: SubscriptionRef.changes(pool),
    refresh: SubscriptionRef.get(pool).pipe(Effect.tap(() => Deferred.succeed(listed, undefined))),
    prepare: devices.prepare ?? startDevice,
    // Hosts show running emulators, not physical devices.
    attachStream: (device) => Effect.succeed(device.id.startsWith("emulator-")),
    claim: (entries, run) => {
      const keys = new Set(entries.map((entry) => entry.key));
      return Effect.acquireRelease(
        SubscriptionRef.get(pool).pipe(
          Effect.flatMap((current) =>
            current.entries.some((entry) => keys.has(entry.key) && entry.qaRun)
              ? Effect.succeed(false)
              : holding(keys, run).pipe(Effect.as(true)),
          ),
        ),
        (claimed) => (claimed ? holding(keys, undefined) : Effect.void),
      );
    },
  });
  const identityLayer = Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
    resolve: () =>
      Effect.succeed(
        remote
          ? {
              // A fork: identity names the upstream, but QA tests the origin it pushes to.
              canonicalKey: "example.test/upstream",
              locator: {
                source: "git-remote" as const,
                remoteName: "upstream",
                remoteUrl: `${remote}-upstream-missing`,
              },
              origin: { canonicalKey: "example.test/qa", remoteUrl: remote },
            }
          : null,
      ),
  });
  const serviceLayer = Qa.layer.pipe(
    Layer.provide(projectLayer),
    Layer.provide(identityLayer),
    Layer.provide(schedulerLayer),
    Layer.provide(devicePoolLayer),
    Layer.provide(ServerConfig.layerTest(root, stateDir)),
    Layer.provide(ServerSettingsService.layerTest(settings)),
  );
  const context = yield* Layer.build(Layer.fresh(serviceLayer));
  return {
    service: Context.get(context, Qa.QaService),
    serviceLayer,
    root,
    fs,
    path,
    sql,
    git,
    pool,
    holding,
    listed,
    push,
    tick: yield* Deferred.await(registered),
  };
});

const completed = Effect.fn("Qa.test.completed")(function* (
  service: Qa.QaService["Service"],
  id: string,
) {
  const value = yield* service.subscribe({ projectId }).pipe(
    Stream.map((snapshot) =>
      snapshot.recentRuns.find((run) => run.id === id && run.status !== "running"),
    ),
    Stream.filter((run) => run !== undefined),
    Stream.runHead,
  );
  assert.isTrue(Option.isSome(value));
  return yield* service.details({ projectId, runId: id });
});

/** The first snapshot of `ref` that `done` accepts. */
const snapshotWhere = Effect.fn("Qa.test.snapshotWhere")(function* (
  service: Qa.QaService["Service"],
  ref: string,
  done: (snapshot: QaSnapshot) => boolean,
) {
  const value = yield* service
    .subscribe({ projectId, ref })
    .pipe(Stream.filter(done), Stream.runHead);
  assert.isTrue(Option.isSome(value));
  return Option.getOrThrow(value);
});

describe("QA runs", () => {
  it.live("tests a repository's branches and tags in QA's own checkout, with results per ref", () =>
    Effect.gen(function* () {
      const passing = `require('node:fs').writeFileSync(process.env.T3_QA_REPORT_PATH,
        '<testsuite><testcase name="works"/></testsuite>');`;
      const { service, serviceLayer, sql, root, fs, path, push } = yield* fixture(
        passing,
        [suite],
        {},
        {},
        {},
        true,
      );
      // The setup script from t3.json runs in QA's checkout, pointed at the project.
      yield* fs.writeFileString(
        path.join(root, "t3.json"),
        encodeJson({
          scripts: [
            {
              name: "Setup",
              command: `node -e "require('fs').writeFileSync('setup.txt', process.env.T3CODE_PROJECT_ROOT)"`,
              runOnWorktreeCreate: true,
            },
          ],
          qa: {
            apps: [{ id: "web", name: "Web", icon: "icon.png" }],
            suites: [{ ...suite, apps: ["web"] }],
          },
        }),
      );
      yield* fs.writeFileString(path.join(root, ".gitignore"), "setup.txt\n");
      yield* fs.writeFile(
        path.join(root, "icon.png"),
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );
      const main = yield* push("main");
      yield* fs.writeFileString(path.join(root, "run.cjs"), "process.exit(1)");
      const tag = yield* push("v26.10", { tag: true });
      // Uncommitted edits in the project never reach QA's checkout.
      yield* fs.writeFileString(path.join(root, "run.cjs"), "process.exit(2)");

      const ready = yield* snapshotWhere(
        service,
        "main",
        (snapshot) => snapshot.checkout?.state === "ready",
      );
      assert.equal(ready.ref, "main");
      assert.equal(ready.checkout?.state, "ready");
      assert.equal(ready.checkout?.commit, main);
      assert.notEqual(ready.workspaceRoot, root);
      assert.deepEqual(ready.icons, { web: "data:image/png;base64,iVBORw0KGgo=" });
      assert.equal(
        yield* fs.readFileString(path.join(ready.workspaceRoot, "setup.txt")),
        yield* fs.realPath(root),
      );

      const onMain = yield* service.start({ projectId, suiteId: "unit", ref: "main" });
      const mainRun = (yield* completed(service, onMain.id)).run;
      assert.include(mainRun, { status: "passed", ref: "main", branch: "main", commit: main });
      assert.isFalse(mainRun.dirty);
      // The checkout was already set up for this commit, so the run skips the setup script.
      assert.deepEqual(
        mainRun.steps?.map((step) => [step.id, step.status]),
        [
          ["checkout", "done"],
          ["setup", "skipped"],
          ["command", "done"],
          ["report", "done"],
        ],
      );

      yield* snapshotWhere(service, "v26.10", (snapshot) => snapshot.checkout?.state === "ready");
      const onTag = yield* service.start({ projectId, suiteId: "unit", ref: "v26.10" });
      const tagRun = (yield* snapshotWhere(service, "v26.10", (snapshot) =>
        snapshot.recentRuns.some((run) => run.id === onTag.id && run.status !== "running"),
      )).recentRuns.find((run) => run.id === onTag.id)!;
      assert.include(tagRun, { status: "failed", ref: "v26.10", branch: null, commit: tag });
      assert.deepEqual(
        tagRun.steps?.slice(2).map((step) => [step.id, step.status]),
        [
          ["command", "failed"],
          ["report", "failed"],
        ],
      );

      const compared = yield* service.snapshot({ projectId, ref: "main" });
      assert.deepEqual(
        compared.recentRuns.map((run) => run.id),
        [onMain.id],
      );
      assert.deepEqual(
        compared.refs?.map(({ ref, isDefault, results }) => ({
          ref,
          isDefault,
          statuses: results.map((result) => result.status),
        })),
        [
          { ref: "main", isDefault: true, statuses: ["passed"] },
          { ref: "v26.10", isDefault: false, statuses: ["failed"] },
        ],
      );

      const missing = yield* snapshotWhere(
        service,
        "nope",
        (snapshot) => snapshot.checkout?.state === "failed",
      );
      assert.include(missing.checkout?.error ?? "", "nope was not found");
      assert.isEmpty(missing.suites);

      yield* service.deleteCheckout({ projectId, ref: "v26.10" });
      const removed = yield* service.snapshot({ projectId, ref: "v26.10" });
      assert.equal(removed.checkout?.state, "missing");
      assert.isFalse(yield* fs.exists(removed.workspaceRoot));
      assert.deepEqual(
        removed.refs?.find((summary) => summary.ref === "v26.10")?.results.map((r) => r.status),
        ["failed"],
      );

      // A run and schedule saved per project before QA belonged to repositories move to the
      // repository, under the branch they ran on.
      const legacy = { ...mainRun, id: "legacy", startedAt: "2020-01-01T00:00:00.000Z" };
      delete (legacy as { ref?: string }).ref;
      yield* sql`INSERT INTO qa_runs (id, project_id, suite_id, started_at, status, run_json)
        VALUES ('legacy', ${projectId}, 'unit', ${legacy.startedAt}, 'passed', ${encodeJson(legacy)})`;
      const schedule = {
        configuration: {
          enabled: false,
          timing: { type: "fixed_time", timeOfDay: "09:00" },
          timeZone: "UTC",
          branch: "main",
          target: { type: "all" },
        } satisfies QaScheduleConfiguration,
        revision: "legacy",
        nextRunAt: null,
        lastRunAt: null,
        lastStatus: "never",
        note: null,
        runIds: [],
      };
      yield* sql`INSERT INTO qa_schedules VALUES (${projectId}, ${encodeJson(schedule)})`;
      const upgraded = Context.get(yield* Layer.build(Layer.fresh(serviceLayer)), Qa.QaService);
      const adopted = yield* upgraded.snapshot({ projectId, ref: "main" });
      assert.deepEqual(
        adopted.recentRuns.map((run) => run.id),
        [onMain.id, "legacy"],
      );
      assert.equal(adopted.schedule?.revision, "legacy");
      assert.isEmpty(yield* sql`SELECT * FROM qa_schedules`);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("streams a run's steps and output while it runs, setup script included", () =>
    Effect.gen(function* () {
      const { service, root, fs, path, push } = yield* fixture(
        "require('node:net').createServer().listen(0, '127.0.0.1', () => console.log('ready'));",
        [suite],
        {},
        {},
        {},
        true,
      );
      yield* fs.writeFileString(
        path.join(root, "t3.json"),
        encodeJson({
          scripts: [
            {
              name: "Setup",
              command: `node -e "console.error('installing dependencies')"`,
              runOnWorktreeCreate: true,
            },
          ],
          qa: { suites: [suite] },
        }),
      );
      yield* push("main");
      yield* snapshotWhere(service, "main", (snapshot) => snapshot.checkout?.state === "ready");
      // A new commit on the ref makes the run set its checkout up again.
      yield* fs.writeFileString(path.join(root, "changed.txt"), "changed");
      yield* push("main");
      const run = yield* service.start({ projectId, suiteId: "unit", ref: "main" });
      assert.deepEqual(
        run.steps?.map((step) => [step.id, step.status]),
        [
          ["checkout", "pending"],
          ["setup", "pending"],
          ["command", "pending"],
          ["report", "pending"],
        ],
      );
      const watched = service.watch({ projectId, runId: run.id }).pipe(
        Stream.mapAccum(
          () => "",
          (output, event) => {
            const next = event.reset ? event.output : output + event.output;
            return [next, [{ run: event.run, output: next }]] as const;
          },
        ),
      );
      const last = yield* watched.pipe(Stream.runLast, Effect.forkScoped);
      const live = Option.getOrThrow(
        yield* watched.pipe(
          Stream.filter((view) => view.output.includes("ready")),
          Stream.runHead,
        ),
      );
      assert.equal(live.run.status, "running");
      assert.deepEqual(
        live.run.steps?.map((step) => [step.id, step.status]),
        [
          ["checkout", "done"],
          ["setup", "done"],
          ["command", "running"],
          ["report", "pending"],
        ],
      );
      assert.include(live.output, "Running the setup script from t3.json");
      assert.include(live.output, "installing dependencies");
      assert.equal(live.output, (yield* service.details({ projectId, runId: run.id })).output);

      yield* service.cancel({ projectId, runId: run.id });
      // The stream of a run ends with the run, on the state it was saved in.
      const final = Option.getOrThrow(yield* Fiber.join(last));
      const saved = yield* service.details({ projectId, runId: run.id });
      assert.equal(final.run.status, "cancelled");
      assert.deepEqual(final.run, saved.run);
      assert.equal(final.output, saved.output);
      assert.deepEqual(
        final.run.steps?.slice(2).map((step) => [step.id, step.status]),
        [
          ["command", "failed"],
          ["report", "pending"],
        ],
      );
      // Watching a run that has ended sends what was saved and ends.
      const replayed = yield* service.watch({ projectId, runId: run.id }).pipe(Stream.runCollect);
      assert.deepEqual(
        replayed.map((event) => [event.run.status, event.reset, event.output]),
        [["cancelled", true, saved.output]],
      );
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("reuses a repository result in another checkout without local run history", () =>
    Effect.gen(function* () {
      const tracked = { ...suite, inputs: ["."] };
      const script = `require('node:fs').writeFileSync(process.env.T3_QA_REPORT_PATH,
        '<testsuite><testcase name="private test name"/></testsuite>');
        console.log('private command output');`;
      const first = yield* fixture(script, [tracked], { sharedResults: true });
      yield* first.fs.writeFileString(first.path.join(first.root, ".gitignore"), ".env\n");
      yield* first.fs.writeFileString(
        first.path.join(first.root, ".env"),
        "QA_FIXTURE_SECRET=original\n",
      );
      const run = yield* first.service.start({ projectId, suiteId: suite.id });
      const finished = yield* completed(first.service, run.id);
      const relative = "t3.qa-results/unit.json";
      const contents = yield* first.fs.readFileString(first.path.join(first.root, relative));
      assert.notInclude(contents, first.root);
      assert.notInclude(contents, "private command output");
      assert.notInclude(contents, "private test name");
      assert.notInclude(contents, script);
      assert.notInclude(contents, "QA_FIXTURE_SECRET");
      assert.isFalse((yield* first.service.snapshot({ projectId })).freshness?.[0]?.needsRun);
      yield* first.fs.writeFileString(
        first.path.join(first.root, "run.cjs"),
        "require('node:net').createServer().listen(0, '127.0.0.1');",
      );
      const cancelled = yield* first.service.start({ projectId, suiteId: suite.id });
      yield* first.service.cancel({ projectId, runId: cancelled.id });
      assert.equal(
        (yield* first.service.details({ projectId, runId: cancelled.id })).run.status,
        "cancelled",
      );
      assert.equal(yield* first.fs.readFileString(first.path.join(first.root, relative)), contents);

      const second = yield* fixture(script, [tracked], { sharedResults: true });
      yield* second.fs.writeFileString(second.path.join(second.root, ".gitignore"), ".env\n");
      yield* second.fs.writeFileString(
        second.path.join(second.root, ".env"),
        "QA_FIXTURE_SECRET=original\n",
      );
      yield* second.fs.makeDirectory(second.path.join(second.root, "t3.qa-results"));
      yield* second.fs.writeFileString(second.path.join(second.root, relative), contents);
      const snapshot = yield* second.service.snapshot({ projectId });
      assert.equal(snapshot.latestRuns[0]?.id, run.id);
      assert.deepEqual(snapshot.latestRuns[0]?.summary, finished.run.summary);
      assert.equal(snapshot.latestRuns[0]?.repositoryFile, relative);
      assert.equal(snapshot.freshness?.[0]?.state, "current");
      assert.isFalse(snapshot.freshness?.[0]?.needsRun);
      assert.deepEqual(yield* second.service.startAffected({ projectId }), []);
      assert.isEmpty(yield* second.sql`SELECT id FROM qa_runs`);
      const details = yield* second.service.details({ projectId, runId: run.id });
      assert.isNull(details.reportXml);
      assert.include(details.output, "execution environment");
      assert.include(
        (yield* second.service.tests({ projectId, runId: run.id })).unavailableReason ?? "",
        "execution environment",
      );
      yield* second.fs.writeFileString(
        second.path.join(second.root, ".env"),
        "QA_FIXTURE_SECRET=another-developer\n",
      );
      assert.isTrue((yield* second.service.snapshot({ projectId })).freshness?.[0]?.needsRun);
      yield* second.fs.writeFileString(
        second.path.join(second.root, ".env"),
        "QA_FIXTURE_SECRET=original\n",
      );
      assert.isFalse((yield* second.service.snapshot({ projectId })).freshness?.[0]?.needsRun);

      yield* second.fs.writeFileString(second.path.join(second.root, "run.cjs"), script + "\n");
      assert.isTrue((yield* second.service.snapshot({ projectId })).freshness?.[0]?.needsRun);
      yield* second.fs.writeFileString(second.path.join(second.root, "run.cjs"), script);
      yield* second.fs.writeFileString(
        second.path.join(second.root, "t3.json"),
        encodeJson({
          qa: {
            sharedResults: true,
            suites: [{ ...tracked, command: "node --no-warnings run.cjs" }],
          },
        }),
      );
      assert.isTrue((yield* second.service.snapshot({ projectId })).freshness?.[0]?.needsRun);

      yield* second.fs.writeFileString(
        second.path.join(second.root, "t3.json"),
        encodeJson({
          qa: { sharedResults: true, suites: [{ ...tracked, maxAgeHours: 0.000000001 }] },
        }),
      );
      assert.include(
        (yield* second.service.snapshot({ projectId })).freshness?.[0]?.reason ?? "",
        "freshness limit",
      );
      yield* second.fs.writeFileString(
        second.path.join(second.root, "t3.json"),
        encodeJson({
          qa: { sharedResults: true, suites: [tracked] },
        }),
      );
      yield* second.fs.writeFileString(
        second.path.join(second.root, "run.cjs"),
        script + "\nprocess.exitCode = 1;",
      );
      const failed = yield* second.service.start({ projectId, suiteId: suite.id });
      assert.equal((yield* completed(second.service, failed.id)).run.status, "failed");
      const failedSummary = yield* second.fs.readFileString(
        second.path.join(second.root, relative),
      );
      yield* second.fs.writeFileString(second.path.join(second.root, relative), contents);
      assert.equal((yield* second.service.snapshot({ projectId })).latestRuns[0]?.id, failed.id);
      yield* second.fs.writeFileString(second.path.join(second.root, relative), failedSummary);
      yield* second.sql`DELETE FROM qa_runs`;
      const sharedFailure = yield* second.service.snapshot({ projectId });
      assert.equal(sharedFailure.latestRuns[0]?.status, "failed");
      assert.equal(sharedFailure.freshness?.[0]?.state, "current");
      assert.isTrue(sharedFailure.freshness?.[0]?.needsRun);

      yield* second.fs.writeFileString(
        second.path.join(second.root, "t3.json"),
        encodeJson({
          qa: { sharedResults: false, suites: [tracked] },
        }),
      );
      assert.isEmpty((yield* second.service.snapshot({ projectId })).latestRuns);
      const disabled = yield* second.service.start({ projectId, suiteId: suite.id });
      yield* completed(second.service, disabled.id);
      assert.equal(
        yield* second.fs.readFileString(second.path.join(second.root, relative)),
        failedSummary,
      );
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live(
    "does not reuse unverifiable repository results or lose local outcomes when sharing fails",
    () =>
      Effect.gen(function* () {
        const tracked = { id: "unit", name: "Unit", command: "node run.cjs", inputs: ["."] };
        const { service, fs, path, root, sql } = yield* fixture("", [tracked], {
          sharedResults: true,
        });
        const run = yield* service.start({ projectId, suiteId: "unit" });
        yield* completed(service, run.id);
        const filename = path.join(root, "t3.qa-results/unit.json");
        const contents = yield* fs.readFileString(filename);
        const saved = yield* decodeSharedRecord(contents);
        yield* sql`DELETE FROM qa_runs`;
        yield* fs.writeFileString(filename, encodeJson({ ...saved, fingerprint: null }));
        const unverified = yield* service.snapshot({ projectId });
        assert.equal(unverified.latestRuns[0]?.status, "passed");
        assert.equal(unverified.freshness?.[0]?.state, "unknown");
        assert.isTrue(unverified.freshness?.[0]?.needsRun);
        for (const invalid of [
          "<<<<<<< merge conflict",
          " ".repeat(16 * 1024 + 1),
          encodeJson({ ...saved, version: 2 }),
          encodeJson({ ...saved, suiteId: "another-suite" }),
          encodeJson({ ...saved, exitCode: 1 }),
          encodeJson({ ...saved, summary: { tests: 1, failures: 1, skipped: 0 } }),
          encodeJson({
            ...saved,
            startedAt: "2099-01-01T00:00:00.000Z",
            finishedAt: "2099-01-02T00:00:00.000Z",
          }),
          encodeJson({ ...saved, finishedAt: "2000-01-01T00:00:00.000Z" }),
        ]) {
          yield* fs.writeFileString(filename, invalid);
          const state = yield* service.snapshot({ projectId });
          assert.isEmpty(state.latestRuns);
          assert.isTrue(state.freshness?.[0]?.needsRun);
          assert.isString(state.sharedResults?.warning);
        }
        const failedExport = yield* service.start({ projectId, suiteId: "unit" });
        const local = yield* completed(service, failedExport.id);
        assert.equal(local.run.status, "passed");
        assert.include(local.run.note ?? "", "repository summary could not be saved");
        yield* sql`DELETE FROM qa_runs`;
        yield* fs.remove(filename);
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: "t3-qa-external-" });
        const target = path.join(outside, "unit.json");
        yield* fs.writeFileString(target, contents);
        yield* fs.symlink(target, filename);
        assert.isEmpty((yield* service.snapshot({ projectId })).latestRuns);
        const linkedFile = yield* service.start({ projectId, suiteId: "unit" });
        assert.include(
          (yield* completed(service, linkedFile.id)).run.note ?? "",
          "could not be saved",
        );
        assert.equal(yield* fs.readFileString(target), contents);
        yield* fs.remove(filename);
        yield* fs.remove(path.join(root, "t3.qa-results"), { recursive: true });
        yield* fs.symlink(outside, path.join(root, "t3.qa-results"));
        yield* sql`DELETE FROM qa_runs`;
        assert.isEmpty((yield* service.snapshot({ projectId })).latestRuns);
        const linkedDirectory = yield* service.start({ projectId, suiteId: "unit" });
        assert.include(
          (yield* completed(service, linkedDirectory.id)).run.note ?? "",
          "could not be saved",
        );
        assert.equal(yield* fs.readFileString(target), contents);
      }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live(
    "runs due schedules once, records actual results, and keeps interval state across restarts",
    () =>
      Effect.gen(function* () {
        const { service, tick, sql, serviceLayer, git } = yield* fixture("process.exitCode = 1", [
          { id: "unit", name: "Unit", command: "node run.cjs", inputs: ["run.cjs"] },
        ]);
        const branch = (yield* git(["branch", "--show-current"])).stdout.trim();
        const configuration: QaScheduleConfiguration = {
          enabled: true,
          branch,
          timeZone: "Europe/Berlin",
          timing: { type: "interval", everyMs: 86_400_000 },
          target: { type: "all" },
        };
        yield* service.setSchedule({ projectId, configuration });
        yield* tick;
        assert.isEmpty((yield* service.snapshot({ projectId })).recentRuns);
        yield* sql`UPDATE qa_ref_schedules SET schedule_json = json_set(schedule_json, '$.nextRunAt', '2000-01-01T00:00:00.000Z')`;
        yield* tick;
        yield* tick;
        const finished = yield* service.subscribe({ projectId }).pipe(
          Stream.filter((value) => value.schedule?.lastStatus === "failed"),
          Stream.runHead,
        );
        assert.isTrue(Option.isSome(finished));
        const state = yield* service.snapshot({ projectId });
        assert.lengthOf(state.recentRuns, 1);
        assert.equal(state.recentRuns[0]?.status, "failed");
        assert.equal(state.recentRuns[0]?.source?.type, "schedule");
        assert.deepEqual(state.schedule?.runIds, [state.recentRuns[0]!.id]);
        assert.isNotNull(state.schedule?.nextRunAt);
        const restarted = Context.get(yield* Layer.build(Layer.fresh(serviceLayer)), Qa.QaService);
        assert.deepEqual((yield* restarted.snapshot({ projectId })).schedule, state.schedule);
        yield* restarted.setSchedule({
          projectId,
          configuration: { ...configuration, enabled: false },
        });
        assert.isNull((yield* restarted.snapshot({ projectId })).schedule?.nextRunAt);
        yield* restarted.setSchedule({ projectId, configuration });
        assert.isNotNull((yield* restarted.snapshot({ projectId })).schedule?.nextRunAt);
        yield* restarted.setSchedule({ projectId, configuration: null });
        assert.isNull((yield* restarted.snapshot({ projectId })).schedule);
      }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("skips missed fixed times, rejects wrong branches, and validates the time zone", () =>
    Effect.gen(function* () {
      const { service, tick, sql, fs, path, root } = yield* fixture("");
      const configuration: QaScheduleConfiguration = {
        enabled: true,
        branch: "wrong-branch",
        timeZone: "Europe/Berlin",
        timing: { type: "fixed_time", timeOfDay: "09:00" },
        target: { type: "all" },
      };
      assert.equal(
        (yield* service
          .setSchedule({ projectId, configuration: { ...configuration, timeZone: "Invalid/Zone" } })
          .pipe(Effect.flip)).reason,
        "schedule",
      );
      yield* service.setSchedule({ projectId, configuration });
      yield* sql`UPDATE qa_ref_schedules SET schedule_json = json_set(schedule_json, '$.nextRunAt', '2000-01-01T00:00:00.000Z')`;
      yield* tick;
      assert.equal((yield* service.snapshot({ projectId })).schedule?.lastStatus, "missed");
      yield* service.setSchedule({
        projectId,
        configuration: { ...configuration, timing: { type: "interval", everyMs: 60_000 } },
      });
      yield* sql`UPDATE qa_ref_schedules SET schedule_json = json_set(schedule_json, '$.nextRunAt', '2000-01-01T00:00:00.000Z')`;
      yield* tick;
      const state = yield* service.snapshot({ projectId });
      assert.equal(state.schedule?.lastStatus, "failed");
      assert.include(state.schedule?.note ?? "", "different branch");
      assert.isEmpty(state.recentRuns);
      yield* fs.writeFileString(path.join(root, "t3.json"), "{ invalid catalog");
      yield* service.setSchedule({
        projectId,
        configuration: { ...configuration, enabled: false },
      });
      assert.isFalse((yield* service.snapshot({ projectId })).schedule?.configuration.enabled);
      yield* service.setSchedule({ projectId, configuration: null });
      assert.isNull((yield* service.snapshot({ projectId })).schedule);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live(
    "waits for manual work and does not resurrect an edited schedule when an active run finishes",
    () =>
      Effect.gen(function* () {
        const { service, tick, sql, git } = yield* fixture(
          "require('node:net').createServer().listen(0, '127.0.0.1')",
          [{ id: "unit", name: "Unit", command: "node run.cjs" }],
        );
        const configuration: QaScheduleConfiguration = {
          enabled: true,
          branch: (yield* git(["branch", "--show-current"])).stdout.trim(),
          timeZone: "UTC",
          timing: { type: "interval", everyMs: 60_000 },
          target: { type: "all" },
        };
        yield* service.setSchedule({ projectId, configuration });
        yield* sql`UPDATE qa_ref_schedules SET schedule_json = json_set(schedule_json, '$.nextRunAt', '2000-01-01T00:00:00.000Z')`;
        const manual = yield* service.start({ projectId, suiteId: "unit" });
        yield* tick;
        assert.equal((yield* service.snapshot({ projectId })).schedule?.lastStatus, "never");
        yield* service.cancel({ projectId, runId: manual.id });
        yield* tick;
        yield* service.subscribe({ projectId }).pipe(
          Stream.filter((state) =>
            state.latestRuns.some(
              (run) => run.source?.type === "schedule" && run.status === "running",
            ),
          ),
          Stream.runHead,
        );
        yield* service.setSchedule({
          projectId,
          configuration: { ...configuration, enabled: false },
        });
        yield* service.cancelAffected({ projectId });
        yield* service.subscribe({ projectId }).pipe(
          Stream.filter((state) => state.schedule?.lastStatus !== "running"),
          Stream.runHead,
        );
        const state = yield* service.snapshot({ projectId });
        assert.isFalse(state.schedule?.configuration.enabled);
        assert.equal(state.schedule?.lastStatus, "interrupted");
        assert.isNull(state.schedule?.nextRunAt);
        assert.isFalse(state.batchRunning);
        assert.isFalse(state.latestRuns.some((run) => run.status === "running"));
      }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live(
    "imports CI reports idempotently without replacing local freshness or a newer CI run",
    () =>
      Effect.gen(function* () {
        const { service, sql, fs, path, root, serviceLayer } = yield* fixture("", [
          { id: "unit", name: "Unit", command: "node run.cjs", inputs: ["run.cjs"] },
        ]);
        const local = yield* service.start({ projectId, suiteId: "unit" });
        yield* completed(service, local.id);
        yield* fs.writeFileString(path.join(root, "run.cjs"), "changed");
        const report: QaCiReport = {
          suiteId: "unit",
          source: {
            type: "ci",
            provider: "GitHub Actions",
            runId: "100:1",
            environment: "ubuntu-latest",
          },
          commit: "a".repeat(40),
          branch: "main",
          startedAt: "2026-01-02T00:00:00.000Z",
          finishedAt: "2026-01-02T00:01:00.000Z",
          exitCode: 0,
          reportXml: "<testsuite><testcase/></testsuite>",
        };
        let allowed = false;
        const routes = HttpApiBuilder.layer(QaTestApi).pipe(
          Layer.provide(QaHttp.layer),
          Layer.provide(Layer.succeed(Qa.QaService, service)),
          Layer.provide(
            Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({
              enqueueCommand: (effect) => effect,
            }),
          ),
          Layer.provide(
            Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
              Effect.suspend(() =>
                effect.pipe(
                  Effect.provideService(EnvironmentAuthenticatedPrincipal, {
                    sessionId: AuthSessionId.make("qa-ci"),
                    subject: "ci",
                    method: "bearer-access-token",
                    scopes: new Set(allowed ? ["terminal:operate" as const] : []),
                  }),
                ),
              ),
            ),
          ),
          Layer.provide(HttpPlatform.layer),
          Layer.provide(Etag.layerWeak),
          Layer.provide(NodeServices.layer),
        );
        const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
        yield* Effect.addFinalizer(() => Effect.promise(dispose));
        const request = () =>
          new Request("http://localhost/api/qa/import", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: encodeJson({ projectId, report }),
          });
        assert.equal((yield* Effect.promise(() => handler(request()))).status, 403);
        assert.equal((yield* sql`SELECT * FROM qa_ci_imports`).length, 0);
        allowed = true;
        const response = yield* Effect.promise(() => handler(request()));
        assert.equal(response.status, 200);
        const imported = yield* decodeRun(yield* Effect.promise(() => response.json()));
        assert.equal(imported.status, "passed");
        assert.isNull(imported.dirty);
        assert.equal((yield* service.importReport({ projectId, report })).id, imported.id);
        assert.equal(
          (yield* service
            .importReport({ projectId, report: { ...report, exitCode: 1 } })
            .pipe(Effect.flip)).reason,
          "duplicate",
        );
        yield* service.importReport({
          projectId,
          report: {
            ...report,
            source: { ...report.source, runId: "99:1" },
            startedAt: "2026-01-01T00:00:00.000Z",
          },
        });
        const state = yield* service.snapshot({ projectId });
        assert.equal(state.latestRuns[0]?.id, local.id);
        assert.equal(state.latestCiRuns?.[0]?.id, imported.id);
        assert.equal(state.freshness?.[0]?.state, "stale");
        assert.equal((yield* sql`SELECT * FROM qa_ci_imports`).length, 2);
        const restarted = Context.get(yield* Layer.build(Layer.fresh(serviceLayer)), Qa.QaService);
        assert.equal(
          (yield* restarted.details({ projectId, runId: imported.id })).reportXml,
          report.reportXml,
        );
        for (const [xml, exitCode, status] of [
          ["<testsuite><testcase><failure/></testcase></testsuite>", 0, "failed"],
          ["<testsuite><testcase/></testsuite>", 1, "failed"],
          ["<testsuite/>", 0, "incomplete"],
          ["<testsuite><testcase><skipped/></testcase></testsuite>", 0, "incomplete"],
        ] as const) {
          const result = yield* service.importReport({
            projectId,
            report: {
              ...report,
              source: { ...report.source, runId: xml + exitCode },
              reportXml: xml,
              exitCode,
            },
          });
          assert.equal(result.status, status);
        }
        for (const invalid of [
          { reportXml: "<testsuite>" },
          { reportXml: "<!DOCTYPE x><testsuite/>" },
          { reportXml: "x".repeat(2 * 1024 * 1024 + 1) },
          { finishedAt: "2025-01-01T00:00:00.000Z" },
          { finishedAt: "2099-01-01T00:00:00.000Z" },
          { startedAt: "not a timestamp" },
          { finishedAt: "not a timestamp" },
        ])
          assert.equal(
            (yield* service
              .importReport({ projectId, report: { ...report, ...invalid } })
              .pipe(Effect.flip)).reason,
            "report",
          );
        assert.equal(
          (yield* service
            .importReport({ projectId: ProjectId.make("missing"), report })
            .pipe(Effect.flip)).reason,
          "project-not-found",
        );
      }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.live(
    "uses CI package impact rules for workspace dependencies and keeps unrelated package edits current",
    () =>
      Effect.gen(function* () {
        const { service, root, fs, path } = yield* fixture("", [
          { id: "unit", name: "Server", command: "node run.cjs", workspacePackage: "t3" },
        ]);
        yield* fs.writeFileString(
          path.join(root, "package.json"),
          encodeJson({ name: "@t3tools/monorepo" }),
        );
        yield* fs.writeFileString(
          path.join(root, "pnpm-workspace.yaml"),
          "packages:\n  - apps/*\n  - packages/*\n",
        );
        for (const [dir, name, deps] of [
          [
            "apps/server",
            "t3",
            { "@t3tools/contracts": "workspace:*", "@t3tools/web": "workspace:*" },
          ],
          ["apps/web", "@t3tools/web", { "@t3tools/contracts": "workspace:*" }],
          ["packages/contracts", "@t3tools/contracts", {}],
        ] as const) {
          yield* fs.makeDirectory(path.join(root, dir), { recursive: true });
          yield* fs.writeFileString(
            path.join(root, dir, "package.json"),
            encodeJson({ name, dependencies: deps }),
          );
          yield* fs.writeFileString(path.join(root, dir, "code.ts"), "original");
        }
        const run = yield* service.start({ projectId, suiteId: "unit" });
        yield* completed(service, run.id);
        assert.equal((yield* service.snapshot({ projectId })).freshness?.[0]?.state, "current");
        yield* fs.writeFileString(path.join(root, "apps/web/code.ts"), "unrelated web change");
        assert.equal((yield* service.snapshot({ projectId })).freshness?.[0]?.state, "current");
        yield* fs.writeFileString(
          path.join(root, "packages/contracts/code.ts"),
          "shared contract change",
        );
        assert.deepEqual((yield* service.snapshot({ projectId })).freshness?.[0]?.changedPaths, [
          "packages/contracts/code.ts",
        ]);
      }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.live(
    "tracks content, additions, deletions, shared lockfiles and configuration while ignoring unrelated edits",
    () =>
      Effect.gen(function* () {
        const tracked = {
          id: "unit",
          name: "Unit",
          command: "node run.cjs",
          inputs: ["src", "run.cjs"],
        };
        const { service, root, fs, path, git, sql, serviceLayer } = yield* fixture("", [tracked]);
        yield* fs.makeDirectory(path.join(root, "src"));
        yield* fs.writeFileString(path.join(root, "src/api.ts"), "original");
        yield* fs.writeFileString(path.join(root, ".gitignore"), "src/.generated/\n.env.local\n");
        yield* fs.makeDirectory(path.join(root, "src/.generated"));
        yield* fs.writeFileString(path.join(root, "src/.generated/types.ts"), "original");
        yield* fs.writeFileString(path.join(root, ".env.local"), "FIXTURE=original");
        yield* git(["add", "."]);
        yield* git([
          "-c",
          "user.name=QA",
          "-c",
          "user.email=qa@example.test",
          "commit",
          "-qm",
          "fixture",
        ]);
        const run = yield* service.start({ projectId, suiteId: "unit" });
        yield* completed(service, run.id);
        const check = Effect.fn("Qa.test.freshness")(function* () {
          return (yield* service.snapshot({ projectId })).freshness?.[0];
        });
        assert.equal((yield* check())?.state, "current");
        assert.isFalse((yield* check())?.needsRun);
        assert.isNotNull((yield* check())?.lastPassedAt);
        yield* fs.writeFileString(path.join(root, "README.md"), "unrelated");
        assert.equal((yield* check())?.state, "current");
        for (const [input, original] of [
          ["src/.generated/types.ts", "original"],
          [".env.local", "FIXTURE=original"],
        ] as const) {
          yield* fs.writeFileString(path.join(root, input), "changed");
          assert.deepEqual((yield* check())?.changedPaths, [input]);
          yield* fs.writeFileString(path.join(root, input), original);
          assert.equal((yield* check())?.state, "current");
        }
        for (const staged of [false, true]) {
          yield* fs.writeFileString(path.join(root, "src/api.ts"), "changed");
          if (staged) yield* git(["add", "."]);
          assert.deepEqual((yield* check())?.changedPaths, ["src/api.ts"]);
          yield* fs.writeFileString(path.join(root, "src/api.ts"), "original");
          assert.equal((yield* check())?.state, "current");
        }
        const added = "src/new\nname.ts";
        yield* fs.writeFileString(path.join(root, added), "new");
        assert.deepEqual((yield* check())?.changedPaths, [added]);
        yield* fs.remove(path.join(root, added));
        yield* fs.remove(path.join(root, "src/api.ts"));
        assert.deepEqual((yield* check())?.changedPaths, ["src/api.ts"]);
        yield* fs.writeFileString(path.join(root, "src/api.ts"), "original");
        yield* fs.writeFileString(path.join(root, "yarn.lock"), "dependencies changed");
        assert.deepEqual((yield* check())?.changedPaths, ["yarn.lock"]);
        yield* fs.remove(path.join(root, "yarn.lock"));
        yield* fs.writeFileString(
          path.join(root, "t3.json"),
          encodeJson({ qa: { suites: [{ ...tracked, name: "New label" }] } }),
        );
        assert.equal((yield* check())?.state, "current");
        yield* fs.writeFileString(
          path.join(root, "t3.json"),
          encodeJson({ qa: { suites: [{ ...tracked, command: "node --no-warnings run.cjs" }] } }),
        );
        assert.include((yield* check())?.reason ?? "", "configuration changed");
        yield* fs.writeFileString(
          path.join(root, "t3.json"),
          encodeJson({ qa: { suites: [tracked] } }),
        );
        const restarted = Context.get(yield* Layer.build(Layer.fresh(serviceLayer)), Qa.QaService);
        assert.equal((yield* restarted.snapshot({ projectId })).freshness?.[0]?.state, "current");
        yield* sql`DELETE FROM qa_run_inputs WHERE run_id = ${run.id}`;
        assert.equal((yield* check())?.state, "unknown");
        assert.isTrue((yield* check())?.needsRun);
      }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("keeps results visible when inputs changed during execution or a run has expired", () =>
    Effect.gen(function* () {
      const tracked = {
        id: "unit",
        name: "Unit",
        command: "node run.cjs",
        inputs: ["run.cjs", "src"],
      };
      const { service, root, fs, path, sql } = yield* fixture(
        "require('node:fs').writeFileSync('src/value', 'changed');",
        [tracked],
      );
      yield* fs.makeDirectory(path.join(root, "src"));
      yield* fs.writeFileString(path.join(root, "src/value"), "original");
      const run = yield* service.start({ projectId, suiteId: "unit" });
      assert.equal((yield* completed(service, run.id)).run.status, "passed");
      assert.equal((yield* service.snapshot({ projectId })).freshness?.[0]?.state, "stale");
      yield* fs.writeFileString(path.join(root, "src/value"), "original");
      assert.include(
        (yield* service.snapshot({ projectId })).freshness?.[0]?.reason ?? "",
        "during this run",
      );
      yield* fs.writeFileString(path.join(root, "run.cjs"), "");
      const next = yield* service.start({ projectId, suiteId: "unit" });
      yield* completed(service, next.id);
      yield* fs.writeFileString(
        path.join(root, "t3.json"),
        encodeJson({ qa: { suites: [{ ...tracked, maxAgeHours: 24 }] } }),
      );
      yield* sql`UPDATE qa_runs SET run_json = json_set(run_json, '$.startedAt', '2020-01-01T00:00:00.000Z') WHERE id = ${next.id}`;
      assert.include(
        (yield* service.snapshot({ projectId })).freshness?.[0]?.reason ?? "",
        "24-hour",
      );
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live(
    "requires explicit environment evidence for device suites and detects target changes",
    () =>
      Effect.gen(function* () {
        const device: QaSuite = {
          id: "unit",
          name: "Device",
          kind: "maestro",
          command: "node run.cjs",
          inputs: ["run.cjs"],
        };
        const { service, root, fs, path } = yield* fixture("", [device]);
        const run = yield* service.start({ projectId, suiteId: "unit" });
        yield* completed(service, run.id);
        assert.include(
          (yield* service.snapshot({ projectId })).freshness?.[0]?.reason ?? "",
          "identity is unknown",
        );
        yield* fs.writeFileString(path.join(root, ".gitignore"), "target.txt\n");
        yield* fs.writeFileString(path.join(root, "target.txt"), "installed build 1");
        yield* fs.writeFileString(
          path.join(root, "t3.json"),
          encodeJson({ qa: { suites: [{ ...device, environmentFile: "target.txt" }] } }),
        );
        const next = yield* service.start({ projectId, suiteId: "unit" });
        yield* completed(service, next.id);
        assert.equal((yield* service.snapshot({ projectId })).freshness?.[0]?.state, "current");
        yield* fs.writeFileString(path.join(root, "target.txt"), "installed build 2");
        assert.deepEqual((yield* service.snapshot({ projectId })).freshness?.[0]?.changedPaths, [
          "target.txt",
        ]);
        yield* fs.remove(path.join(root, "target.txt"));
        assert.equal((yield* service.snapshot({ projectId })).freshness?.[0]?.state, "unknown");
      }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live(
    "runs affected suites sequentially on the server and includes failures without rerunning current passes",
    () =>
      Effect.gen(function* () {
        const suites = ["current", "failed", "never"].map((id) => ({
          id,
          name: id,
          command: `node run.cjs ${id}`,
          inputs: ["run.cjs"],
        }));
        const { service, fs, path, root, sql } = yield* fixture(
          "const fs = require('node:fs'); fs.mkdirSync('exclusive'); fs.appendFileSync('order.txt', process.argv[2] + '\\n'); fs.rmdirSync('exclusive');",
          suites,
        );
        for (const suite of suites.slice(0, 2)) {
          const run = yield* service.start({ projectId, suiteId: suite.id });
          yield* completed(service, run.id);
          if (suite.id === "failed")
            yield* sql`UPDATE qa_runs SET status = 'failed', run_json = json_set(run_json, '$.status', 'failed') WHERE id = ${run.id}`;
        }
        yield* fs.writeFileString(path.join(root, "order.txt"), "");
        assert.deepEqual(yield* service.startAffected({ projectId }), ["failed", "never"]);
        const done = yield* service.subscribe({ projectId }).pipe(
          Stream.filter((value) => !value.batchRunning),
          Stream.runHead,
        );
        assert.isTrue(Option.isSome(done));
        assert.equal(yield* fs.readFileString(path.join(root, "order.txt")), "failed\nnever\n");
        assert.deepEqual(yield* service.startAffected({ projectId }), []);
      }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.live(
    "executes the configured command, captures its report, and retains history after rebuilding the service",
    () =>
      Effect.gen(function* () {
        const xml =
          '<testsuites><testsuite><testcase name="works"/><testcase name="later"><skipped/></testcase></testsuite></testsuites>';
        const { service, serviceLayer, sql } = yield* fixture(
          `require('node:fs').writeFileSync(process.env.T3_QA_REPORT_PATH, ${encodeJson(xml)}); console.log('suite finished');`,
        );
        const run = yield* service.start({ projectId, suiteId: "unit" });
        const result = yield* completed(service, run.id);
        assert.deepEqual((yield* service.snapshot({ projectId })).suites, [suite]);
        assert.deepEqual(result.run.suite, suite);
        assert.equal(result.run.status, "passed");
        assert.equal(result.run.exitCode, 0);
        assert.deepEqual(result.run.summary, { tests: 2, failures: 0, skipped: 1 });
        assert.include(result.output, "suite finished");
        assert.equal(result.reportXml, xml);
        assert.isNotNull(result.run.finishedAt);
        const restarted = Context.get(yield* Layer.build(Layer.fresh(serviceLayer)), Qa.QaService);
        assert.deepEqual(yield* restarted.details({ projectId, runId: run.id }), result);
        assert.equal((yield* restarted.snapshot({ projectId })).latestRuns[0]?.id, run.id);
        assert.equal((yield* sql`SELECT id FROM qa_runs`).length, 1);
        const tests = yield* restarted.tests({ projectId, runId: run.id });
        assert.deepEqual(
          tests.tests.map((test) => [test.name, test.status]),
          [
            ["works", "passed"],
            ["later", "skipped"],
          ],
        );
        assert.equal(tests.total, 2);
        assert.isNull(tests.unavailableReason);
      }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("keeps failing, missing, empty, and skipped reports from becoming passes", () =>
    Effect.gen(function* () {
      const { service, fs, path, root } = yield* fixture("");
      for (const [xml, exitCode, expected] of [
        ["<testsuite><testcase><failure/></testcase></testsuite>", 0, "failed"],
        ["<testsuite><testcase/></testsuite>", 1, "failed"],
        [null, 1, "failed"],
        [null, 0, "incomplete"],
        ["<testsuite/>", 0, "incomplete"],
        ["<testsuite><testcase><skipped/></testcase></testsuite>", 0, "incomplete"],
        ["<testsuite>", 0, "incomplete"],
      ] as const) {
        yield* fs.writeFileString(
          path.join(root, "run.cjs"),
          `${xml === null ? "" : `require('node:fs').writeFileSync(process.env.T3_QA_REPORT_PATH, ${encodeJson(xml)});`} console.error('Cannot connect to the Docker daemon'); process.exitCode = ${exitCode};`,
        );
        const run = yield* service.start({ projectId, suiteId: "unit" });
        const result = yield* completed(service, run.id);
        assert.equal(result.run.status, expected);
        assert.include(result.run.outputTail ?? "", "Cannot connect to the Docker daemon");
        const snapshot = yield* service.snapshot({ projectId });
        assert.equal(snapshot.latestRuns[0]?.outputTail, result.run.outputTail);
        assert.equal(snapshot.recentRuns[0]?.outputTail, result.run.outputTail);
        if (!result.reportXml) {
          const tests = yield* service.tests({ projectId, runId: run.id });
          assert.isEmpty(tests.tests);
          assert.isNotNull(tests.unavailableReason);
        }
      }
      assert.equal((yield* service.snapshot({ projectId })).recentRuns.length, 7);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live(
    "pages and filters stored test cases without losing duplicate names or crossing projects",
    () =>
      Effect.gen(function* () {
        const { service, sql } = yield* fixture("");
        const reportXml = `<testsuite name="Backend" file="auth.test.ts">${Array.from(
          { length: 127 },
          (_, index) =>
            `<testcase name="${index < 2 ? "same name" : `checks user ${index}`}" time="0.01">${index === 7 ? '<failure message="expected 401">token was accepted</failure>' : index === 3 ? '<skipped message="requires device"/>' : ""}</testcase>`,
        ).join("")}</testsuite>`;
        const run = yield* service.importReport({
          projectId,
          report: {
            suiteId: "unit",
            source: { type: "ci", provider: "CI", runId: "individual-tests", environment: "linux" },
            commit: "a".repeat(40),
            branch: "main",
            startedAt: "2026-01-01T09:00:00.000Z",
            finishedAt: "2026-01-01T09:01:00.000Z",
            exitCode: 1,
            reportXml,
          },
        });
        const first = yield* service.tests({ projectId, runId: run.id });
        assert.equal(first.total, 127);
        assert.equal(first.matched, 127);
        assert.lengthOf(first.tests, 50);
        assert.equal(first.nextOffset, 50);
        assert.deepEqual(
          first.tests.slice(0, 2).map((test) => [test.id, test.name]),
          [
            [0, "same name"],
            [1, "same name"],
          ],
        );
        const middle = yield* service.tests({ projectId, runId: run.id, offset: 50 });
        assert.lengthOf(middle.tests, 50);
        assert.equal(middle.tests[0]?.id, 50);
        const last = yield* service.tests({ projectId, runId: run.id, offset: 100 });
        assert.lengthOf(last.tests, 27);
        assert.isNull(last.nextOffset);
        const failed = yield* service.tests({
          projectId,
          runId: run.id,
          status: "failed",
          search: "BACKEND auth.test.ts",
        });
        assert.equal(failed.matched, 1);
        assert.equal(failed.tests[0]?.name, "checks user 7");
        assert.include(failed.tests[0]?.details ?? "", "token was accepted");
        assert.isNull(failed.nextOffset);
        assert.equal(
          (yield* service.tests({ projectId, runId: run.id, status: "skipped" })).matched,
          1,
        );
        assert.equal(
          (yield* service.tests({ projectId, runId: run.id, search: "not in report" })).matched,
          0,
        );
        assert.equal(
          (yield* service
            .tests({ projectId: ProjectId.make("another"), runId: run.id })
            .pipe(Effect.flip)).reason,
          "run-not-found",
        );
        yield* sql`UPDATE qa_runs SET report_xml = '<testsuite><testcase/></testsuite>broken' WHERE id = ${run.id}`;
        const corrupt = yield* service.tests({ projectId, runId: run.id });
        assert.isEmpty(corrupt.tests);
        assert.isNotNull(corrupt.unavailableReason);
      }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("retains the launch error when the shell cannot start", () =>
    Effect.gen(function* () {
      const {
        service: original,
        serviceLayer,
        fs,
        path,
        root,
      } = yield* fixture(
        "",
        [{ id: "unit", name: "Unit", command: "node run.cjs", inputs: ["run.cjs"] }],
        { sharedResults: true },
      );
      const passed = yield* original.start({ projectId, suiteId: "unit" });
      yield* completed(original, passed.id);
      const filename = path.join(root, "t3.qa-results/unit.json");
      const contents = yield* fs.readFileString(filename);
      const context = yield* Layer.build(
        Layer.fresh(serviceLayer).pipe(
          Layer.provide(Layer.succeed(HostProcess.Environment, { SHELL: "/t3-qa-missing-shell" })),
        ),
      );
      const service = Context.get(context, Qa.QaService);
      const run = yield* service.start({ projectId, suiteId: "unit" });
      const result = yield* completed(service, run.id);
      assert.equal(result.run.status, "incomplete");
      assert.include(result.output, "/t3-qa-missing-shell");
      assert.include(result.run.outputTail ?? "", "/t3-qa-missing-shell");
      assert.equal(yield* fs.readFileString(filename), contents);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("bounds noisy command output and supports commands without reports", () =>
    Effect.gen(function* () {
      const { service, sql, git } = yield* fixture(
        "console.log('x'.repeat(200000) + '\\n\\x1b[31mError: unsupported Node version\\x1b[0m');",
        [{ id: "unit", name: "Unit tests", command: "node run.cjs" }],
        { sharedResults: true },
      );
      yield* git(["add", "."]);
      yield* git([
        "-c",
        "user.name=QA",
        "-c",
        "user.email=qa@example.test",
        "commit",
        "-qm",
        "fixture",
      ]);
      const run = yield* service.start({ projectId, suiteId: "unit" });
      const result = yield* completed(service, run.id);
      assert.equal(result.run.status, "passed");
      assert.isNull(result.run.summary);
      assert.isTrue(result.outputTruncated);
      assert.isAtMost(result.output.length, 128 * 1024);
      assert.isUndefined(result.run.outputTail);
      assert.isFalse(result.run.dirty);
      // Older runs store only the captured output, without a dashboard excerpt.
      yield* sql`UPDATE qa_runs SET status = 'failed', run_json = json_set(run_json, '$.status', 'failed', '$.exitCode', 1) WHERE id = ${run.id}`;
      const snapshot = yield* service.snapshot({ projectId });
      const failed = yield* service.details({ projectId, runId: run.id });
      assert.isAtMost(snapshot.latestRuns[0]!.outputTail!.length, 2000);
      assert.include(snapshot.latestRuns[0]?.outputTail ?? "", "Error: unsupported Node version");
      assert.notInclude(snapshot.latestRuns[0]?.outputTail ?? "", "\u001b");
      assert.equal(snapshot.latestRuns[0]?.outputTail, failed.run.outputTail);
      assert.equal(snapshot.recentRuns[0]?.outputTail, failed.run.outputTail);
      const repeated = yield* service.start({ projectId, suiteId: "unit" });
      assert.isFalse((yield* completed(service, repeated.id)).run.dirty);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live(
    "rejects overlapping starts and wrong-project cancellation, then releases the project after cancellation",
    () =>
      Effect.gen(function* () {
        const { serviceLayer } = yield* fixture(
          "require('node:net').createServer().listen(0, '127.0.0.1', () => console.log('ready'));",
          [suite, { id: "later", name: "Later", command: "node -e 'process.exit(0)'" }],
        );
        const started = yield* Deferred.make<ChildProcessSpawner.ChildProcessHandle>();
        const actualSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) =>
          actualSpawner.spawn(command).pipe(
            Effect.map((handle) =>
              ChildProcessSpawner.makeHandle({
                ...handle,
                stdout: handle.stdout.pipe(Stream.tap(() => Deferred.succeed(started, handle))),
              }),
            ),
          ),
        );
        const context = yield* Layer.build(
          Layer.fresh(
            serviceLayer.pipe(
              Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
            ),
          ),
        );
        const service = Context.get(context, Qa.QaService);
        const run = yield* service.start({ projectId, suiteId: "unit" });
        const child = yield* Deferred.await(started);
        assert.equal(
          (yield* service.start({ projectId, suiteId: "unit" }).pipe(Effect.flip)).reason,
          "busy",
        );
        assert.equal(
          (yield* service.startAffected({ projectId }).pipe(Effect.flip)).reason,
          "busy",
        );
        assert.equal(
          (yield* service
            .cancel({ projectId: ProjectId.make("another"), runId: run.id })
            .pipe(Effect.flip)).reason,
          "run-not-found",
        );
        yield* service.cancel({ projectId, runId: run.id });
        assert.isFalse(yield* child.isRunning);
        assert.equal(
          (yield* service.details({ projectId, runId: run.id })).run.status,
          "cancelled",
        );
        const next = yield* service.start({ projectId, suiteId: "unit" });
        assert.notEqual(next.id, run.id);
        yield* service.cancel({ projectId, runId: next.id });
        assert.deepEqual(yield* service.startAffected({ projectId }), ["unit", "later"]);
        yield* service.subscribe({ projectId }).pipe(
          Stream.filter(
            (value) =>
              value.queuedSuiteIds?.length === 1 &&
              value.latestRuns.some((run) => run.status === "running"),
          ),
          Stream.runHead,
        );
        yield* service.cancelAffected({ projectId });
        const stopped = yield* service.snapshot({ projectId });
        assert.isFalse(stopped.batchRunning);
        assert.deepEqual(stopped.queuedSuiteIds, []);
        assert.isFalse(
          stopped.latestRuns.some((run) => run.status === "running" || run.suite.id === "later"),
        );
      }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live(
    "recovers orphaned running records and validates catalog and working-directory boundaries",
    () =>
      Effect.gen(function* () {
        const { service, serviceLayer, fs, path, root, sql } = yield* fixture("");
        const orphan = QaRun.make({
          id: "orphan",
          projectId,
          suite,
          cwd: root,
          startedAt: "2026-01-01T00:00:00.000Z",
          finishedAt: null,
          status: "running",
          exitCode: null,
          commit: null,
          branch: null,
          dirty: null,
          summary: null,
          note: null,
        });
        yield* sql`INSERT INTO qa_runs (id, project_id, suite_id, started_at, status, run_json)
      VALUES ('orphan', ${projectId}, 'unit', ${orphan.startedAt}, 'running', ${encodeJson(orphan)})`;
        const recovered = Context.get(yield* Layer.build(Layer.fresh(serviceLayer)), Qa.QaService);
        assert.equal(
          (yield* recovered.details({ projectId, runId: "orphan" })).run.status,
          "interrupted",
        );
        yield* fs.writeFileString(
          path.join(root, "t3.json"),
          encodeJson({ qa: { suites: [suite, suite] } }),
        );
        assert.isNotNull((yield* service.snapshot({ projectId })).configurationError);
        assert.equal(
          (yield* service.start({ projectId, suiteId: "unit" }).pipe(Effect.flip)).reason,
          "configuration",
        );
        yield* fs.writeFileString(
          path.join(root, "t3.json"),
          encodeJson({
            qa: {
              suites: [
                {
                  ...suite,
                  runPer: "device",
                  devices: [{ id: "phone", platform: "android" }],
                  variants: [{ id: "hw", name: "HW", devices: ["tablet"] }],
                },
              ],
            },
          }),
        );
        assert.isNotNull((yield* service.snapshot({ projectId })).configurationError);
        yield* fs.writeFileString(
          path.join(root, "t3.json"),
          encodeJson({ qa: { suites: [{ ...suite, cwd: ".." }] } }),
        );
        assert.equal(
          (yield* service.start({ projectId, suiteId: "unit" }).pipe(Effect.flip)).reason,
          "workspace",
        );
        assert.equal(
          (yield* service.start({ projectId, suiteId: "removed" }).pipe(Effect.flip)).reason,
          "suite-not-found",
        );
        yield* fs.remove(path.join(root, "t3.json"));
        assert.deepEqual((yield* service.snapshot({ projectId })).suites, []);
        assert.equal((yield* service.snapshot({ projectId })).recentRuns.length, 1);
      }).pipe(Effect.provide(layer), Effect.scoped),
  );
  it.live(
    "refuses runs and new schedules while QA is off, and still lets a schedule be removed",
    () =>
      Effect.gen(function* () {
        const { service, fs, path, root } = yield* fixture(
          "require('node:fs').writeFileSync('ran.txt', '')",
          [suite],
          {},
          {},
          { qaEnabled: false },
        );
        assert.equal(
          (yield* service.start({ projectId, suiteId: suite.id }).pipe(Effect.flip)).reason,
          "disabled",
        );
        assert.equal(
          (yield* service.startAffected({ projectId }).pipe(Effect.flip)).reason,
          "disabled",
        );
        const configuration: QaScheduleConfiguration = {
          enabled: true,
          branch: "main",
          timeZone: "Europe/Berlin",
          timing: { type: "fixed_time", timeOfDay: "09:00" },
          target: { type: "all" },
        };
        assert.equal(
          (yield* service.setSchedule({ projectId, configuration }).pipe(Effect.flip)).reason,
          "disabled",
        );
        yield* service.setSchedule({ projectId, configuration: null });
        assert.isFalse(yield* fs.exists(path.join(root, "ran.txt")));
      }).pipe(Effect.provide(layer), Effect.scoped),
  );
});

describe("QA devices", () => {
  const poolDevice = (
    value: Pick<DevicePoolEntry, "key" | "deviceId" | "name"> & Partial<DevicePoolEntry>,
  ): DevicePoolEntry => ({
    hostId: LOCAL_DEVICE_HOST_ID,
    platform: "android",
    version: "Android",
    physical: false,
    formFactor: "tablet",
    state: "stopped",
    inUse: false,
    lastSeenAt: null,
    ...value,
  });
  const emulator = poolDevice({ key: "avd", deviceId: "Pixel_Tablet", name: "Pixel_Tablet" });
  const tablet = poolDevice({
    key: "samsung",
    deviceId: "R52N51B9Y0L",
    name: "samsung SM-T515",
    version: "Android 11.0",
    physical: true,
    state: "connected",
  });
  const flows: QaSuite = {
    id: "flows",
    name: "Tablet flows",
    kind: "maestro",
    command: "node run.cjs",
    devices: [{ id: "tablet", platform: "android", formFactor: "tablet" }],
  };
  const script =
    "console.log(['ANDROID_SERIAL', 'T3_QA_DEVICE_ID', 'T3_QA_DEVICE_ID_TABLET', 'T3_QA_DEVICE_NAME'].map((name) => name + '=' + process.env[name]).join(' '));";

  it.live("starts the device QA picks, passes it to the command, and keeps a chosen device", () =>
    Effect.gen(function* () {
      const prepared: Array<string> = [];
      const { service, serviceLayer } = yield* fixture(
        script,
        [flows],
        {},
        {
          pool: [tablet, emulator],
          prepare: (entry) =>
            startDevice(entry).pipe(
              Effect.tap(() => Effect.sync(() => prepared.push(entry.name))),
              // An AVD is listed by its emulator serial once it runs.
              Effect.map((device) =>
                device.physical ? device : { ...device, id: "emulator-5554" },
              ),
            ),
        },
      );
      const first = yield* completed(
        service,
        (yield* service.start({ projectId, suiteId: flows.id })).id,
      );
      assert.equal(first.run.status, "passed");
      assert.include(
        first.output,
        "ANDROID_SERIAL=emulator-5554 T3_QA_DEVICE_ID=emulator-5554 T3_QA_DEVICE_ID_TABLET=emulator-5554 T3_QA_DEVICE_NAME=Pixel_Tablet",
      );
      assert.include(first.output, "Starting Pixel_Tablet for Android tablet…");
      assert.deepEqual(first.run.devices, [
        {
          requirement: "tablet",
          deviceId: "emulator-5554",
          name: "Pixel_Tablet",
          platform: "android",
          physical: false,
          version: "Android",
          hostId: LOCAL_DEVICE_HOST_ID,
        },
      ]);

      yield* service.setDevice({
        projectId,
        suiteId: flows.id,
        requirement: "tablet",
        deviceKey: tablet.key,
      });
      // The choice belongs to this environment and outlives a restart.
      const restarted = Context.get(yield* Layer.build(Layer.fresh(serviceLayer)), Qa.QaService);
      assert.deepEqual((yield* restarted.snapshot({ projectId })).deviceSelections, [
        { suiteId: flows.id, requirement: "tablet", deviceKey: tablet.key },
      ]);
      const second = yield* completed(
        restarted,
        (yield* restarted.start({ projectId, suiteId: flows.id })).id,
      );
      assert.include(second.output, "ANDROID_SERIAL=R52N51B9Y0L");
      assert.notInclude(second.output, "Starting");
      assert.deepEqual(prepared, ["Pixel_Tablet", "samsung SM-T515"]);

      yield* restarted.setDevice({
        projectId,
        suiteId: flows.id,
        requirement: "tablet",
        deviceKey: null,
      });
      assert.deepEqual((yield* restarted.snapshot({ projectId })).deviceSelections, []);
      assert.equal(
        (yield* restarted
          .setDevice({ projectId, suiteId: flows.id, requirement: "phone", deviceKey: tablet.key })
          .pipe(Effect.flip)).reason,
        "suite-not-found",
      );
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live(
    "waits for a device another suite's run holds, then holds it until its own run ends",
    () =>
      Effect.gen(function* () {
        const other = {
          projectId: ProjectId.make("qa-other"),
          suiteId: "b2c",
          suiteName: "Senior B2C",
        };
        const holders: Array<string | undefined> = [];
        const { service, pool, holding, listed } = yield* fixture(
          script,
          [flows],
          {},
          {
            pool: [{ ...tablet, qaRun: other }],
            prepare: (entry: DevicePoolEntry): Effect.Effect<DeviceSummary> =>
              SubscriptionRef.get(pool).pipe(
                Effect.tap(({ entries }: DevicePoolSnapshot) =>
                  Effect.sync(() =>
                    holders.push(entries.find(({ key }) => key === entry.key)?.qaRun?.suiteName),
                  ),
                ),
                Effect.andThen(startDevice(entry)),
              ),
          },
        );
        const { id } = yield* service.start({ projectId, suiteId: flows.id });
        // The run listed the device while it was held, so it waits until it is given back.
        yield* Deferred.await(listed);
        assert.deepEqual(holders, []);
        yield* holding(new Set([tablet.key]), undefined);
        const finished = yield* completed(service, id);
        assert.equal(finished.run.status, "passed");
        assert.include(
          finished.output,
          "[T3 QA] Waiting for samsung SM-T515, which Senior B2C is using…",
        );
        assert.include(finished.output, "ANDROID_SERIAL=R52N51B9Y0L");
        // Held before it was started, and given back when the run ended.
        assert.deepEqual(holders, ["Tablet flows"]);
        assert.isUndefined((yield* SubscriptionRef.get(pool)).entries[0]?.qaRun);
      }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("records a run as not run when no device fits or the device cannot start", () =>
    Effect.gen(function* () {
      const ran = "require('node:fs').writeFileSync('ran.txt', '')";
      const offline = { ...tablet, state: "offline" as const };
      const phone = {
        ...emulator,
        key: "phone",
        name: "Medium_Phone",
        formFactor: "phone" as const,
      };
      const blocked = yield* fixture(ran, [flows], {}, { pool: [offline, phone] });
      const notRun = yield* completed(
        blocked.service,
        (yield* blocked.service.start({ projectId, suiteId: flows.id })).id,
      );
      assert.equal(notRun.run.status, "incomplete");
      assert.isNull(notRun.run.exitCode);
      assert.equal(
        notRun.run.note,
        "Not run. No Android tablet is available. samsung SM-T515 is offline. Connect one with USB debugging on, or create an emulator in Android Studio.",
      );
      assert.isFalse(yield* blocked.fs.exists(blocked.path.join(blocked.root, "ran.txt")));

      const failing = yield* fixture(
        ran,
        [flows],
        {},
        {
          pool: [emulator],
          prepare: (entry) =>
            Effect.fail(
              new DevicePool.DevicePrepareError({
                device: entry.name,
                detail: "The disk is full.",
              }),
            ),
        },
      );
      const failed = yield* completed(
        failing.service,
        (yield* failing.service.start({ projectId, suiteId: flows.id })).id,
      );
      assert.equal(failed.run.status, "incomplete");
      assert.equal(failed.run.note, "Could not start Pixel_Tablet. The disk is full.");
      assert.isFalse(yield* failing.fs.exists(failing.path.join(failing.root, "ran.txt")));
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("runs each lane of a suite on its own, so one that cannot run leaves the others", () =>
    Effect.gen(function* () {
      const phones: QaSuite = {
        id: "phones",
        name: "Phone flows",
        kind: "maestro",
        command: "node run.cjs",
        runPer: "device",
        devices: [
          { id: "ios", platform: "ios", formFactor: "tablet" },
          { id: "android", platform: "android", formFactor: "tablet" },
        ],
        variants: [
          { id: "swOnly", name: "SW only" },
          { id: "swAndHw", name: "SW + HW", devices: ["android"] },
        ],
      };
      const { service } = yield* fixture(
        "console.log(['T3_QA_DEVICE_ID_ANDROID', 'T3_QA_DEVICE_ID_IOS', 'T3_QA_DEVICE_PLATFORM', 'T3_QA_VARIANT'].map((name) => name + '=' + process.env[name]).join(' '));",
        [phones],
        {},
        { pool: [emulator] },
      );
      const first = yield* service.start({ projectId, suiteId: phones.id });
      assert.equal(first.lane, "ios/swOnly");
      const snapshot = yield* service.subscribe({ projectId }).pipe(
        Stream.filter(
          (current) =>
            !current.batchRunning &&
            current.latestRuns.length === 3 &&
            current.latestRuns.every((run) => run.status !== "running"),
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      const runs = new Map(snapshot.latestRuns.map((run) => [run.lane, run]));
      assert.equal(runs.get("ios/swOnly")?.status, "incomplete");
      assert.equal(
        runs.get("ios/swOnly")?.note,
        "Not run. No iOS tablet is available. Create a simulator in Xcode.",
      );
      const android = yield* service.details({ projectId, runId: runs.get("android/swAndHw")!.id });
      assert.equal(android.run.status, "passed");
      assert.include(
        android.output,
        "T3_QA_DEVICE_ID_ANDROID=Pixel_Tablet T3_QA_DEVICE_ID_IOS=undefined T3_QA_DEVICE_PLATFORM=android T3_QA_VARIANT=swAndHw",
      );
      assert.deepEqual(
        android.run.devices?.map((device) => device.requirement),
        ["android"],
      );
      // The suite is not done until every lane passes.
      assert.isTrue(snapshot.freshness?.[0]?.needsRun);
      assert.isNull(snapshot.freshness?.[0]?.lastPassedAt);

      const again = yield* service.start({
        projectId,
        suiteId: phones.id,
        lanes: ["android/swOnly"],
      });
      assert.equal(again.lane, "android/swOnly");
      assert.equal((yield* completed(service, again.id)).run.status, "passed");
      const missing = yield* service
        .start({ projectId, suiteId: phones.id, lanes: ["ios/swAndHw"] })
        .pipe(Effect.flip);
      assert.equal(missing.reason, "suite-not-found");
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("runs a schedule for physical devices only where a suite declares one", () =>
    Effect.gen(function* () {
      const suites: ReadonlyArray<QaSuite> = [
        { id: "unit", name: "Unit", command: "node run.cjs" },
        {
          id: "tablets",
          name: "Tablet flows",
          command: "node run.cjs",
          runPer: "device",
          devices: [
            { id: "emulator", platform: "android", formFactor: "tablet" },
            { id: "samsung", platform: "android", formFactor: "tablet", type: "physical" },
          ],
        },
        { ...flows, id: "anyDevice" },
        {
          ...flows,
          id: "virtualOnly",
          runPer: "device",
          devices: [{ id: "emulator", platform: "android", type: "virtual" }],
        },
      ];
      const { service, tick, sql, git } = yield* fixture(
        "",
        suites,
        {},
        { pool: [tablet, emulator] },
      );
      yield* service.setSchedule({
        projectId,
        configuration: {
          enabled: true,
          branch: (yield* git(["branch", "--show-current"])).stdout.trim(),
          timeZone: "UTC",
          timing: { type: "interval", everyMs: 86_400_000 },
          target: { type: "all" },
          physicalOnly: true,
        },
      });
      yield* sql`UPDATE qa_ref_schedules SET schedule_json = json_set(schedule_json, '$.nextRunAt', '2000-01-01T00:00:00.000Z')`;
      yield* tick;
      const finished = yield* service.subscribe({ projectId }).pipe(
        Stream.filter((state) => state.schedule?.lastStatus === "passed"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.sameMembers(
        finished.recentRuns.map((run) => `${run.suite.id}:${run.lane ?? ""}`),
        ["unit:", "tablets:samsung"],
      );
      assert.isTrue(
        finished.recentRuns.find((run) => run.lane === "samsung")?.devices?.[0]?.physical,
      );
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("runs a lane per OS version on a device with that version", () =>
    Effect.gen(function* () {
      const versions: QaSuite = {
        ...flows,
        runPer: "device",
        devices: [{ id: "tablet", platform: "android", formFactor: "tablet", os: ["13", "15"] }],
      };
      const android13 = poolDevice({
        key: "a13",
        deviceId: "API_33",
        name: "API_33",
        version: "Android 13",
      });
      const android15 = poolDevice({
        key: "a15",
        deviceId: "API_35",
        name: "API_35",
        version: "Android 15",
      });
      const { service } = yield* fixture(script, [versions], {}, { pool: [android15, android13] });
      const run = yield* completed(
        service,
        (yield* service.start({ projectId, suiteId: versions.id, lanes: ["tablet@13"] })).id,
      );
      assert.include(run.run, { status: "passed", lane: "tablet@13" });
      assert.deepEqual(
        run.run.devices?.map((device) => device.name),
        ["API_33"],
      );
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  const fakeSimlock = (body: string) => `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(__dirname + "/args.json", JSON.stringify(process.argv.slice(2)));
${body}`;
  /** A service whose PATH finds a fake `simlock` in `bin`, or none with an empty `bin`. */
  const withSimlock = Effect.fn("Qa.test.withSimlock")(function* (
    setup: Effect.Success<ReturnType<typeof fixture>>,
    script: string | null,
  ) {
    const bin = yield* setup.fs.makeTempDirectoryScoped({ prefix: "t3-qa-simlock-" });
    if (script !== null) {
      yield* setup.fs.writeFileString(setup.path.join(bin, "simlock"), script);
      yield* setup.fs.chmod(setup.path.join(bin, "simlock"), 0o755);
    }
    const PATH = script === null ? bin : `${bin}${NodePath.delimiter}${hostEnvironment.PATH ?? ""}`;
    const context = yield* Layer.build(
      Layer.fresh(setup.serviceLayer).pipe(
        Layer.provide(Layer.succeed(HostProcess.Environment, { ...hostEnvironment, PATH })),
      ),
    );
    return { service: Context.get(context, Qa.QaService), bin };
  });

  it.live("leases each device from this machine's Simlock and releases it when the run ends", () =>
    Effect.gen(function* () {
      const setup = yield* fixture(
        "console.log(['ANDROID_SERIAL', 'T3_QA_DEVICE_ID_TABLET', 'SIMLOCK_IOS_DEVICE_SET'].map((name) => name + '=' + process.env[name]).join(' '));",
        [flows],
        {},
        // The pool's own devices are not used when Simlock serves QA.
        { pool: [emulator], prepare: () => Effect.die("QA used a pool device") },
        { qaDeviceSource: "simlock" },
      );
      const { service, bin } = yield* withSimlock(
        setup,
        fakeSimlock(`process.stderr.write(JSON.stringify({ push: "progress", stage: "booting" }) + "\\n");
process.stdout.write(JSON.stringify({
  device: { id: "dev_1", driverDeviceId: "sim-udid", address: "emulator-5556", physical: false, mode: "full",
    spec: { physical: false, platform: "android", model: "Pixel Tablet", osVersion: "15" } },
  environment: { SIMLOCK_IOS_DEVICE_SET: "/simlock/devices/ios" },
  lease: { id: "lse_1" },
}) + "\\n");
process.on("SIGTERM", () => { fs.writeFileSync(__dirname + "/released", ""); process.exit(0); });
setInterval(() => {}, 1000);`),
      );
      const { id } = yield* service.start({ projectId, suiteId: flows.id });
      const finished = yield* completed(service, id);
      assert.equal(finished.run.status, "passed");
      assert.include(
        finished.output,
        "ANDROID_SERIAL=emulator-5556 T3_QA_DEVICE_ID_TABLET=emulator-5556 SIMLOCK_IOS_DEVICE_SET=/simlock/devices/ios",
      );
      assert.include(finished.output, '[Simlock] {"push":"progress","stage":"booting"}');
      assert.deepEqual(finished.run.devices, [
        {
          requirement: "tablet",
          deviceId: "emulator-5556",
          name: "Pixel Tablet (Simlock lse_1)",
          platform: "android",
          physical: false,
          version: "15",
          hostId: LOCAL_DEVICE_HOST_ID,
        },
      ]);
      assert.deepEqual(
        JSON.parse(yield* setup.fs.readFileString(setup.path.join(bin, "args.json"))),
        [
          "--local",
          "lease",
          "--platform",
          "android",
          "--class",
          "tablet",
          "--agent-id",
          `t3-qa-${id}-tablet`,
          "--timeout",
          "30m",
        ],
      );
      assert.isTrue(yield* setup.fs.exists(setup.path.join(bin, "released")));
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("runs on a physical Android device Simlock leases without an address", () =>
    Effect.gen(function* () {
      const setup = yield* fixture(
        "console.log('ANDROID_SERIAL=' + process.env.ANDROID_SERIAL);",
        [flows],
        {},
        {},
        { qaDeviceSource: "simlock" },
      );
      const { service } = yield* withSimlock(
        setup,
        fakeSimlock(`process.stdout.write(JSON.stringify({
  device: { id: "dev_2", driverDeviceId: "R52N51B9Y0L", physical: true,
    spec: { physical: true, platform: "android", model: "SM-T515", osVersion: "11", class: "tablet" } },
  environment: { ANDROID_ADB_SERVER_PORT: "5037", ANDROID_SERIAL: "R52N51B9Y0L" },
  lease: { id: "lse_3" },
}) + "\\n");
setInterval(() => {}, 1000);`),
      );
      const finished = yield* completed(
        service,
        (yield* service.start({ projectId, suiteId: flows.id })).id,
      );
      assert.equal(finished.run.status, "passed");
      assert.include(finished.output, "ANDROID_SERIAL=R52N51B9Y0L");
      assert.deepInclude(finished.run.devices?.[0], { deviceId: "R52N51B9Y0L", physical: true });
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("leases the one unit a physical lane names by serial, by its model and OS", () =>
    Effect.gen(function* () {
      const setup = yield* fixture(
        "",
        [
          {
            ...flows,
            devices: [
              { id: "t515", platform: "android", type: "physical", defaultDevice: "R52N509YMQY" },
            ],
          },
        ],
        {},
        {},
        { qaDeviceSource: "simlock" },
      );
      const { service, bin } = yield* withSimlock(
        setup,
        fakeSimlock(`if (process.argv.includes("list")) {
  process.stdout.write(JSON.stringify([
    { driverDeviceId: "R52N51B9Y0L", physical: true, spec: { model: "SM-T515", osVersion: "30" } },
    { driverDeviceId: "R52N509YMQY", physical: true, spec: { model: "SM-T515", osVersion: "28" } },
  ]));
  process.exit(0);
}
process.stdout.write(JSON.stringify({
  device: { driverDeviceId: "R52N509YMQY", physical: true,
    spec: { platform: "android", model: "SM-T515", osVersion: "28" } },
  lease: { id: "lse_4" },
}) + "\\n");
setInterval(() => {}, 1000);`),
      );
      const { id } = yield* service.start({ projectId, suiteId: flows.id });
      const finished = yield* completed(service, id);
      assert.equal(finished.run.status, "passed");
      assert.deepEqual(
        JSON.parse(yield* setup.fs.readFileString(setup.path.join(bin, "args.json"))),
        [
          "--local",
          "lease",
          "--platform",
          "android",
          "--device",
          "SM-T515",
          "--os",
          "28",
          "--physical",
          "--agent-id",
          `t3-qa-${id}-t515`,
          "--timeout",
          "30m",
        ],
      );
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("records a run as not run when Simlock is missing or cannot lease a device", () =>
    Effect.gen(function* () {
      const ran = "require('node:fs').writeFileSync('ran.txt', '')";
      const setup = yield* fixture(ran, [flows], {}, {}, { qaDeviceSource: "simlock" });
      const missing = (yield* withSimlock(setup, null)).service;
      const notInstalled = yield* completed(
        missing,
        (yield* missing.start({ projectId, suiteId: flows.id })).id,
      );
      assert.equal(notInstalled.run.status, "incomplete");
      assert.equal(notInstalled.run.note, `Not run. ${SIMLOCK_NOT_INSTALLED}`);

      const full = (yield* withSimlock(
        setup,
        fakeSimlock(
          'process.stderr.write(JSON.stringify({ error: { code: "NO_CAPACITY", message: "No device fits." } }) + "\\n"); process.exit(11);',
        ),
      )).service;
      const noCapacity = yield* completed(
        full,
        (yield* full.start({ projectId, suiteId: flows.id })).id,
      );
      assert.equal(noCapacity.run.status, "incomplete");
      assert.equal(
        noCapacity.run.note,
        "Not run. Simlock did not lease a device (exit 11). No device fits.",
      );

      // Simlock leases by model and size, so a lane for one OS version checks what it got.
      const versions = yield* fixture(
        ran,
        [
          {
            ...flows,
            runPer: "device",
            devices: [{ id: "tablet", platform: "android", os: ["13"] }],
          },
        ],
        {},
        {},
        { qaDeviceSource: "simlock" },
      );
      const leasing = (yield* withSimlock(
        versions,
        fakeSimlock(`process.stdout.write(JSON.stringify({
  device: { driverDeviceId: "x", address: "emulator-5556", physical: false, spec: { platform: "android", model: "Pixel Tablet", osVersion: "15" } },
  lease: { id: "lse_2" },
}) + "\\n");
setInterval(() => {}, 1000);`),
      )).service;
      const wrongOs = yield* completed(
        leasing,
        (yield* leasing.start({ projectId, suiteId: flows.id, lanes: ["tablet@13"] })).id,
      );
      assert.equal(wrongOs.run.status, "incomplete");
      assert.match(
        wrongOs.run.note ?? "",
        /^Not run\. Simlock leased Pixel Tablet \(Simlock lse_2\) on 15, but this lane needs Android 13\./,
      );
      assert.isFalse(yield* versions.fs.exists(versions.path.join(versions.root, "ran.txt")));
      assert.isFalse(yield* setup.fs.exists(setup.path.join(setup.root, "ran.txt")));
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
});
