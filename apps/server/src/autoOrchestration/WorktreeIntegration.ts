import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as VcsProcess from "../vcs/VcsProcess.ts";

class WorktreeIntegrationError extends Schema.TaggedError<WorktreeIntegrationError>()(
  "WorktreeIntegrationError",
  {
    reason: Schema.Literals([
      "invalid_revision",
      "dirty_checkout",
      "wrong_base",
      "out_of_scope",
      "conflict",
      "git_failed",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    switch (this.reason) {
      case "invalid_revision":
        return "The automated checkout is missing a valid commit.";
      case "dirty_checkout":
        return "The worker left uncommitted changes in its checkout.";
      case "wrong_base":
        return "The worker's commits do not descend from its assigned base.";
      case "out_of_scope":
        return "The worker changed files outside its assigned paths.";
      case "conflict":
        return "The worker's commits conflict with other completed work.";
      case "git_failed":
        return "Git could not integrate the worker's commits.";
    }
  }
}

const isOid = (value: string): boolean => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
const isIntegrationRef = (value: string): boolean =>
  /^refs\/t3\/auto-graph\/[a-f0-9]{20,64}\/integration$/.test(value);

export class WorktreeIntegration extends Context.Service<
  WorktreeIntegration,
  {
    readonly integrate: (input: {
      readonly worktree: string;
      readonly assignedBase: string;
      readonly target: string;
      readonly ownedPaths: ReadonlyArray<string>;
      readonly readOnly?: boolean;
    }) => Effect.Effect<string, WorktreeIntegrationError>;
    readonly pinIntegrationRef: (input: {
      readonly repository: string;
      readonly refName: string;
      readonly commit: string;
    }) => Effect.Effect<void, WorktreeIntegrationError>;
    readonly clearIntegrationRef: (input: {
      readonly repository: string;
      readonly refName: string;
    }) => Effect.Effect<void, WorktreeIntegrationError>;
    readonly publish: (input: {
      readonly repository: string;
      readonly branch: string;
      readonly commit: string;
    }) => Effect.Effect<void, WorktreeIntegrationError>;
  }
>()("t3/autoOrchestration/WorktreeIntegration") {}

const make = Effect.gen(function* () {
  const vcs = yield* VcsProcess.VcsProcess;
  const integrate: WorktreeIntegration["Service"]["integrate"] = Effect.fn(
    "WorktreeIntegration.integrate",
  )(function* (input) {
    if (!isOid(input.assignedBase) || !isOid(input.target)) {
      return yield* new WorktreeIntegrationError({ reason: "invalid_revision" });
    }
    const git = (args: ReadonlyArray<string>, allowNonZeroExit = false) =>
      vcs
        .run({
          operation: "WorktreeIntegration.integrate",
          command: "git",
          args,
          cwd: input.worktree,
          allowNonZeroExit,
          maxOutputBytes: 512_000,
        })
        .pipe(
          Effect.mapError((cause) => new WorktreeIntegrationError({ reason: "git_failed", cause })),
        );

    const status = yield* git(["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    if (status.stdout !== "" || status.stdoutTruncated) {
      return yield* new WorktreeIntegrationError({ reason: "dirty_checkout" });
    }
    const head = (yield* git(["rev-parse", "--verify", "HEAD^{commit}"])).stdout.trim();
    if (!isOid(head)) return yield* new WorktreeIntegrationError({ reason: "invalid_revision" });
    if (head === input.assignedBase) return input.target;
    if (input.readOnly === true)
      return yield* new WorktreeIntegrationError({ reason: "out_of_scope" });
    const ancestor = yield* git(["merge-base", "--is-ancestor", input.assignedBase, head], true);
    if (ancestor.exitCode !== 0) {
      return yield* new WorktreeIntegrationError({
        reason: ancestor.exitCode === 1 ? "wrong_base" : "git_failed",
      });
    }
    if (input.ownedPaths.length > 0) {
      const diff = yield* git([
        "diff",
        "--no-renames",
        "--name-only",
        "-z",
        input.assignedBase,
        head,
        "--",
      ]);
      const changed = diff.stdout.split("\0").filter(Boolean);
      if (
        diff.stdoutTruncated ||
        diff.stdoutInvalidUtf8 === true ||
        changed.some(
          (path) =>
            !input.ownedPaths.some((owner) => path === owner || path.startsWith(`${owner}/`)),
        )
      ) {
        return yield* new WorktreeIntegrationError({ reason: "out_of_scope" });
      }
    }
    if (input.assignedBase === input.target) return head;
    // Construct an integration commit without updating any checkout or branch.
    const merge = yield* git(["merge-tree", "--write-tree", input.target, head], true);
    if (merge.exitCode !== 0) {
      return yield* new WorktreeIntegrationError({
        reason: merge.exitCode === 1 ? "conflict" : "git_failed",
      });
    }
    const tree = merge.stdout.split("\n", 1)[0]?.trim() ?? "";
    if (!isOid(tree)) return yield* new WorktreeIntegrationError({ reason: "git_failed" });
    const commit = (yield* git([
      "-c",
      "user.name=T3 Code",
      "-c",
      "user.email=t3code@localhost",
      "-c",
      "commit.gpgSign=false",
      "commit-tree",
      tree,
      "-p",
      input.target,
      "-p",
      head,
      "-m",
      "Integrate an Auto Orchestration task",
    ])).stdout.trim();
    if (!isOid(commit)) return yield* new WorktreeIntegrationError({ reason: "git_failed" });
    return commit;
  });
  const pinIntegrationRef: WorktreeIntegration["Service"]["pinIntegrationRef"] = Effect.fn(
    "WorktreeIntegration.pinIntegrationRef",
  )(function* (input) {
    if (!isOid(input.commit) || !isIntegrationRef(input.refName)) {
      return yield* new WorktreeIntegrationError({ reason: "invalid_revision" });
    }
    yield* vcs
      .run({
        command: "git",
        operation: "WorktreeIntegration.pinIntegrationRef",
        cwd: input.repository,
        args: ["update-ref", input.refName, input.commit],
        maxOutputBytes: 2_000,
      })
      .pipe(
        Effect.mapError((cause) => new WorktreeIntegrationError({ reason: "git_failed", cause })),
      );
  });
  const clearIntegrationRef: WorktreeIntegration["Service"]["clearIntegrationRef"] = Effect.fn(
    "WorktreeIntegration.clearIntegrationRef",
  )(function* (input) {
    if (!isIntegrationRef(input.refName)) {
      return yield* new WorktreeIntegrationError({ reason: "invalid_revision" });
    }
    const result = yield* vcs
      .run({
        command: "git",
        operation: "WorktreeIntegration.clearIntegrationRef",
        cwd: input.repository,
        args: ["update-ref", "-d", input.refName],
        allowNonZeroExit: true,
        maxOutputBytes: 2_000,
      })
      .pipe(
        Effect.mapError((cause) => new WorktreeIntegrationError({ reason: "git_failed", cause })),
      );
    if (result.exitCode !== 0 && !/not found|cannot lock ref|no such ref/i.test(result.stderr)) {
      const stillExists = yield* vcs
        .run({
          command: "git",
          operation: "WorktreeIntegration.clearIntegrationRef.verify",
          cwd: input.repository,
          args: ["show-ref", "--verify", "--quiet", input.refName],
          allowNonZeroExit: true,
          maxOutputBytes: 2_000,
        })
        .pipe(
          Effect.map((check) => check.exitCode === 0),
          Effect.orElseSucceed(() => true),
        );
      if (stillExists) {
        return yield* new WorktreeIntegrationError({ reason: "git_failed" });
      }
    }
  });
  const publish: WorktreeIntegration["Service"]["publish"] = Effect.fn(
    "WorktreeIntegration.publish",
  )(function* (input) {
    if (!isOid(input.commit) || !/^t3-auto\/[a-f0-9]{20,64}$/.test(input.branch)) {
      return yield* new WorktreeIntegrationError({ reason: "invalid_revision" });
    }
    const ref = `refs/heads/${input.branch}`;
    const git = (args: ReadonlyArray<string>) =>
      vcs
        .run({
          command: "git",
          operation: "WorktreeIntegration.publish",
          cwd: input.repository,
          args,
          allowNonZeroExit: true,
          maxOutputBytes: 2_000,
        })
        .pipe(
          Effect.mapError((cause) => new WorktreeIntegrationError({ reason: "git_failed", cause })),
        );
    const updated = yield* git(["update-ref", ref, input.commit, "0".repeat(input.commit.length)]);
    if (updated.exitCode !== 0) {
      const existing = yield* git(["rev-parse", "--verify", ref]);
      if (existing.exitCode !== 0 || existing.stdout.trim() !== input.commit) {
        return yield* new WorktreeIntegrationError({ reason: "git_failed" });
      }
    }
  });
  return WorktreeIntegration.of({ integrate, pinIntegrationRef, clearIntegrationRef, publish });
});

export const layer = Layer.effect(WorktreeIntegration, make);
