import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import type { QueuedThreadMessage } from "./thread-outbox-model";

const projectId = ProjectId.make("project-auto");
const makeAutoServerConfig = () => ({
  settings: {
    ...DEFAULT_SERVER_SETTINGS,
    autoOrchestration: {
      ...DEFAULT_SERVER_SETTINGS.autoOrchestration,
      enabled: true,
      defaultExecutionMode: "auto" as const,
    },
  },
});

const state = vi.hoisted(() => ({
  dispatching: {} as Record<string, true>,
  held: {} as Record<string, true>,
  shells: [] as Array<{ environmentId: EnvironmentId; id: ThreadId; projectId: ProjectId }>,
  serverConfig: null as ReturnType<typeof makeAutoServerConfig> | null,
  draft: {
    text: "Existing draft",
    attachments: [] as { id: string }[],
    freshContext: undefined as boolean | undefined,
  },
  confirm: vi.fn(async () => true),
  remove: vi.fn(async () => true),
  flush: vi.fn(async () => {}),
  updateSettings: vi.fn(),
}));
vi.mock("./atom-registry", () => ({
  appAtomRegistry: {
    get: (atom: string) => {
      if (atom === "dispatching") return state.dispatching;
      if (atom === "editing") return state.held;
      if (atom === "shells") return state.shells;
      if (typeof atom === "string" && atom.startsWith("config:")) return state.serverConfig;
      return undefined;
    },
  },
}));
vi.mock("./server", () => ({
  serverEnvironment: {
    configValueAtom: (environmentId: EnvironmentId) => `config:${environmentId}`,
  },
}));
vi.mock("./threads", () => ({
  environmentThreadShells: { threadShellsAtom: "shells" },
}));
vi.mock("./use-thread-outbox", () => ({
  dispatchingQueuedMessageIdsAtom: "dispatching",
  editingQueuedMessageIdsAtom: "editing",
  holdEditingQueuedMessage: (id: string) => {
    state.held[id] = true;
  },
  releaseEditingQueuedMessage: (id: string) => {
    delete state.held[id];
  },
}));
vi.mock("./thread-outbox", () => ({
  confirmThreadOutboxMessageQueued: state.confirm,
  threadOutboxRevision: () => 1,
}));
vi.mock("./thread-outbox-removal", () => ({ removeThreadOutboxMessage: state.remove }));
vi.mock("./use-composer-drafts", () => ({
  waitForComposerDraftsLoaded: async () => {},
  getComposerDraftSnapshot: () => state.draft,
  mergeComposerDraftContent: async (_key: string, message: QueuedThreadMessage) => {
    state.draft = {
      ...state.draft,
      text: `${state.draft.text}\n\n${message.text}`,
      attachments: [...state.draft.attachments, ...message.attachments],
    };
  },
  updateComposerDraftSettings: (
    key: string,
    patch: {
      readonly freshContext?: boolean;
      readonly executionMode?: "auto" | "multi-agent" | "manual";
      readonly executionModeDefault?: "auto" | "multi-agent";
    },
  ) => {
    state.updateSettings(key, patch);
    state.draft = { ...state.draft, ...patch };
  },
  flushComposerDrafts: state.flush,
  undoComposerDraftMerge: async (_key: string, snapshot: typeof state.draft) => {
    state.draft = snapshot;
  },
}));
import { editPendingThreadMessage } from "./edit-pending-thread-message";

const message: QueuedThreadMessage = {
  environmentId: EnvironmentId.make("env"),
  threadId: ThreadId.make("thread"),
  messageId: MessageId.make("message"),
  commandId: CommandId.make("command"),
  text: "Queued task",
  freshContext: true,
  createdAt: "2026-09-06T10:00:00.000Z",
  attachments: [
    {
      id: "file",
      type: "file",
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 10,
      fileUri: "file:///notes.txt",
    },
  ],
};
beforeEach(() => {
  vi.clearAllMocks();
  state.dispatching = {};
  state.held = {};
  state.shells = [{ environmentId: message.environmentId, id: message.threadId, projectId }];
  state.serverConfig = null;
  state.draft = { text: "Existing draft", attachments: [], freshContext: undefined };
  state.confirm.mockResolvedValue(true);
  state.remove.mockResolvedValue(true);
  state.flush.mockResolvedValue(undefined);
});
describe("editing a pending message", () => {
  it("locks delivery and persists text, attachments, and freshContext before removing the queued copy", async () => {
    state.confirm.mockImplementationOnce(async () => {
      expect(state.held[message.messageId]).toBe(true);
      return true;
    });
    state.remove.mockImplementationOnce(async () => {
      expect(state.flush).toHaveBeenCalled();
      expect(state.draft.text).toBe("Existing draft\n\nQueued task");
      expect(state.draft.attachments).toEqual(message.attachments);
      expect(state.draft.freshContext).toBe(true);
      return true;
    });
    expect(await editPendingThreadMessage(message)).toBe(true);
    expect(state.held).toEqual({});
  });
  it("does not reclaim a message already being dispatched", async () => {
    state.dispatching = { [message.messageId]: true };
    expect(await editPendingThreadMessage(message)).toBe(false);
    expect(state.confirm).not.toHaveBeenCalled();
    expect(state.draft.text).toBe("Existing draft");
  });
  it("rolls back the draft if removing the queued message fails", async () => {
    state.remove.mockRejectedValueOnce(new Error("disk error"));
    await expect(editPendingThreadMessage(message)).rejects.toThrow("disk error");
    expect(state.draft).toEqual({
      text: "Existing draft",
      attachments: [],
      freshContext: undefined,
    });
    expect(state.held).toEqual({});
  });
  it("rolls back when a newer queue revision wins", async () => {
    state.remove.mockResolvedValueOnce(false);
    expect(await editPendingThreadMessage(message)).toBe(false);
    expect(state.draft.text).toBe("Existing draft");
  });
  it("restores executionMode and resolves missing executionModeDefault from live project settings", async () => {
    state.serverConfig = makeAutoServerConfig();
    const legacyManual: QueuedThreadMessage = {
      ...message,
      executionMode: "manual",
    };
    expect(await editPendingThreadMessage(legacyManual)).toBe(true);
    expect(state.updateSettings).toHaveBeenCalledWith(
      `${message.environmentId}:${message.threadId}`,
      expect.objectContaining({
        executionMode: "manual",
        executionModeDefault: "auto",
      }),
    );

    state.updateSettings.mockClear();
    const explicitDefaultManual: QueuedThreadMessage = {
      ...message,
      executionMode: "manual",
      executionModeDefault: "multi-agent",
    };
    expect(await editPendingThreadMessage(explicitDefaultManual)).toBe(true);
    expect(state.updateSettings).toHaveBeenCalledWith(
      `${message.environmentId}:${message.threadId}`,
      expect.objectContaining({
        executionMode: "manual",
        executionModeDefault: "multi-agent",
      }),
    );
  });
});
