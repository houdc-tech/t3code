import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorktreeIntegration from "./WorktreeIntegration.ts";

it.effect(
  "integrates isolated worktrees without moving the user's checkout and refuses conflicts",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vcs = yield* VcsProcess.VcsProcess;
      const merger = yield* WorktreeIntegration.WorktreeIntegration;
      const root = yield* fs.makeTempDirectoryScoped();
      const project = path.join(root, "project");
      yield* fs.makeDirectory(project);
      const git = (cwd: string, ...args: ReadonlyArray<string>) =>
        vcs
          .run({
            operation: "WorktreeIntegration.test",
            command: "git",
            cwd,
            args: [
              "-c",
              "user.name=Test",
              "-c",
              "user.email=test@localhost",
              "-c",
              "commit.gpgSign=false",
              ...args,
            ],
          })
          .pipe(Effect.map((output) => output.stdout.trim()));
      yield* git(project, "init", "-b", "main");
      yield* fs.writeFileString(path.join(project, "a.txt"), "base\n");
      yield* git(project, "add", "a.txt");
      yield* git(project, "commit", "-m", "Base");
      const base = yield* git(project, "rev-parse", "HEAD");
      const worker = Effect.fnUntraced(function* (name: string, file: string) {
        const worktree = path.join(root, name);
        yield* git(project, "worktree", "add", "-b", name, worktree, base);
        yield* fs.writeFileString(path.join(worktree, file), `${name}\n`);
        yield* git(worktree, "add", file);
        yield* git(worktree, "commit", "-m", name);
        return worktree;
      });
      const one = yield* worker("one", "a.txt");
      const two = yield* worker("two", "b.txt");
      const other = yield* worker("other", "a.txt");
      yield* fs.writeFileString(path.join(project, "a.txt"), "user edit\n");
      const first = yield* merger.integrate({
        worktree: one,
        assignedBase: base,
        target: base,
        ownedPaths: ["a.txt"],
      });
      const integrated = yield* merger.integrate({
        worktree: two,
        assignedBase: base,
        target: first,
        ownedPaths: ["b.txt"],
      });
      assert.equal(yield* git(project, "show", `${integrated}:a.txt`), "one");
      assert.equal(yield* git(project, "show", `${integrated}:b.txt`), "two");
      assert.equal(yield* git(project, "rev-parse", "HEAD"), base);
      assert.equal(yield* fs.readFileString(path.join(project, "a.txt")), "user edit\n");
      const conflict = yield* merger
        .integrate({
          worktree: other,
          assignedBase: base,
          target: integrated,
          ownedPaths: ["a.txt"],
        })
        .pipe(Effect.flip);
      assert.equal(conflict.reason, "conflict");
      const scope = yield* merger
        .integrate({ worktree: two, assignedBase: base, target: first, ownedPaths: ["a.txt"] })
        .pipe(Effect.flip);
      assert.equal(scope.reason, "out_of_scope");
    }).pipe(
      Effect.provide(
        WorktreeIntegration.layer.pipe(
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);
