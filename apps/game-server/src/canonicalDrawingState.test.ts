import * as Y from "yjs";
import {
  applyCanonicalDrawingUpdate,
  applyCanonicalDrawingSocketUpdate,
  canApplyCanonicalDrawingSocketUpdate,
  canvasFromDoc,
  clearCanonicalDrawingState,
  createCanonicalDrawingState,
  destroyCanonicalDrawingState,
  encodeFullCanonicalDrawingState,
  isCanonicalDrawingDirty,
  markCanonicalDrawingPersisted,
  markDrawingSyncDelayed,
  matchesPendingDrawingSync,
  snapshotCanonicalDrawingState
} from "./canonicalDrawingState";

function decode(update: string) {
  return new Uint8Array(Buffer.from(update, "base64"));
}

describe("canonical drawing live state", () => {
  it("hydrates from a checkpoint and serves the canonical document to a late joiner", () => {
    const server = createCanonicalDrawingState({
      status: "playing",
      seats: { host: "p1" },
      canvas: {
        engine: "excalidraw",
        version: 4,
        clearVersion: 0,
        updatedAt: 1,
        elements: [{ id: "persisted", type: "rectangle" }],
        files: {}
      }
    });
    const lateJoiner = new Y.Doc();

    Y.applyUpdate(lateJoiner, decode(encodeFullCanonicalDrawingState(server)));

    expect(canvasFromDoc(lateJoiner).elements).toEqual([
      { id: "persisted", type: "rectangle" }
    ]);
  });

  it("accepts a client delta into the server document and rejects over-limit state", () => {
    const server = createCanonicalDrawingState(undefined);
    const client = new Y.Doc();
    Y.applyUpdate(client, decode(encodeFullCanonicalDrawingState(server)));
    const elements = client.getArray<Y.Map<unknown>>("elements");
    const element = new Y.Map<unknown>();
    element.set("el", { id: "live", type: "ellipse" });
    element.set("pos", "a0");
    elements.push([element]);

    const update = Y.encodeStateAsUpdate(client, Y.encodeStateVector(server.doc));
    expect(applyCanonicalDrawingUpdate(server, Buffer.from(update).toString("base64"))).toEqual({ ok: true });
    expect(canvasFromDoc(server.doc).elements).toEqual([{ id: "live", type: "ellipse" }]);
  });

  it("rejects an oversized image asset without changing the canonical board", () => {
    const server = createCanonicalDrawingState(undefined);
    const client = new Y.Doc();
    Y.applyUpdate(client, decode(encodeFullCanonicalDrawingState(server)));
    client.getMap("assets").set("large-image", {
      id: "large-image",
      mimeType: "image/png",
      dataURL: `data:image/png;base64,${"a".repeat(1024 * 1024)}`
    });

    const update = Y.encodeStateAsUpdate(client, Y.encodeStateVector(server.doc));
    expect(applyCanonicalDrawingUpdate(server, Buffer.from(update).toString("base64"))).toEqual({
      ok: false,
      code: "BOARD_LIMIT_EXCEEDED"
    });
    expect(canvasFromDoc(server.doc)).toEqual({ elements: [], files: {} });
    expect(canvasFromDoc(server.validationDoc)).toEqual({ elements: [], files: {} });

    const recoveryClient = new Y.Doc();
    Y.applyUpdate(recoveryClient, decode(encodeFullCanonicalDrawingState(server)));
    const recoveryElement = new Y.Map<unknown>();
    recoveryElement.set("el", { id: "after-rejection", type: "rectangle" });
    recoveryElement.set("pos", "a0");
    recoveryClient.getArray<Y.Map<unknown>>("elements").push([recoveryElement]);
    const recoveryUpdate = Y.encodeStateAsUpdate(recoveryClient, Y.encodeStateVector(server.doc));

    expect(applyCanonicalDrawingUpdate(server, Buffer.from(recoveryUpdate).toString("base64"))).toEqual({ ok: true });
    expect(canvasFromDoc(server.validationDoc)).toEqual(canvasFromDoc(server.doc));
  });

  it("clears the canonical document and advances its durable revision", () => {
    const state = createCanonicalDrawingState({
      status: "playing",
      seats: { host: "p1" },
      canvas: {
        engine: "excalidraw",
        version: 2,
        clearVersion: 1,
        updatedAt: 1,
        elements: [{ id: "old", type: "line" }],
        files: {}
      }
    });

    clearCanonicalDrawingState(state);

    expect(snapshotCanonicalDrawingState(state, { host: "p1" }).canvas).toMatchObject({
      version: 3,
      clearVersion: 2,
      elements: []
    });
    expect(canvasFromDoc(state.validationDoc)).toEqual({ elements: [], files: {} });
  });

  it("keeps the validation mirror synchronized across repeated accepted updates", () => {
    const server = createCanonicalDrawingState(undefined);

    for (let index = 0; index < 3; index += 1) {
      const client = new Y.Doc();
      Y.applyUpdate(client, decode(encodeFullCanonicalDrawingState(server)));
      const element = new Y.Map<unknown>();
      element.set("el", { id: `element-${index}`, type: "line" });
      element.set("pos", `a${index}`);
      client.getArray<Y.Map<unknown>>("elements").push([element]);
      const update = Y.encodeStateAsUpdate(client, Y.encodeStateVector(server.doc));

      expect(applyCanonicalDrawingUpdate(server, Buffer.from(update).toString("base64"))).toEqual({ ok: true });
      expect(canvasFromDoc(server.validationDoc)).toEqual(canvasFromDoc(server.doc));
    }

    destroyCanonicalDrawingState(server);
  });

  it("hydrates checkpoint elements with valid appendable ordering keys", () => {
    const state = createCanonicalDrawingState({
      status: "playing",
      seats: { host: "p1" },
      canvas: {
        engine: "excalidraw",
        version: 1,
        clearVersion: 0,
        updatedAt: 1,
        elements: Array.from({ length: 63 }, (_, index) => ({ id: `el-${index}`, type: "line" })),
        files: {}
      }
    });
    const elements = state.doc.getArray<Y.Map<unknown>>("elements");

    expect(elements.get(0).get("pos")).toBe("a0");
    expect(elements.get(61).get("pos")).toBe("az");
    expect(elements.get(62).get("pos")).toBe("b00");
  });

  it("does not consider a socket writable until it acknowledges its canonical sync", () => {
    const server = createCanonicalDrawingState({
      status: "playing",
      seats: { host: "p1" },
      canvas: {
        engine: "excalidraw",
        version: 1,
        clearVersion: 0,
        updatedAt: 1,
        elements: [{ id: "canonical", type: "rectangle" }],
        files: {}
      }
    });
    const joiningClient = new Y.Doc();
    Y.applyUpdate(joiningClient, decode(encodeFullCanonicalDrawingState(server)));
    joiningClient.getArray<Y.Map<unknown>>("elements").delete(0, 1);
    const destructiveUpdate = Buffer.from(
      Y.encodeStateAsUpdate(joiningClient, Y.encodeStateVector(server.doc))
    ).toString("base64");
    const sync = {
      sessionId: "classroom-session",
      token: "sync-token",
      acknowledged: false
    };

    expect(canApplyCanonicalDrawingSocketUpdate(sync, "classroom-session")).toBe(false);
    expect(
      applyCanonicalDrawingSocketUpdate(server, sync, "classroom-session", destructiveUpdate)
    ).toEqual({ ok: false, code: "SYNC_NOT_ACKNOWLEDGED" });
    expect(canvasFromDoc(server.doc).elements).toEqual([{ id: "canonical", type: "rectangle" }]);

    sync.acknowledged = true;
    expect(canApplyCanonicalDrawingSocketUpdate(sync, "classroom-session")).toBe(true);
    expect(canApplyCanonicalDrawingSocketUpdate(sync, "another-session")).toBe(false);
    expect(
      applyCanonicalDrawingSocketUpdate(server, sync, "classroom-session", destructiveUpdate)
    ).toEqual({ ok: true });
    expect(canvasFromDoc(server.doc).elements).toEqual([]);
  });

  it("keeps a newer revision dirty when an older persistence write completes", () => {
    const state = createCanonicalDrawingState(undefined);
    clearCanonicalDrawingState(state);
    const firstRevision = state.revision;
    clearCanonicalDrawingState(state);

    markCanonicalDrawingPersisted(state, firstRevision);

    expect(state.persistedRevision).toBe(firstRevision);
    expect(state.revision).toBe(firstRevision + 1);
    expect(isCanonicalDrawingDirty(state)).toBe(true);
    markCanonicalDrawingPersisted(state, state.revision);
    expect(isCanonicalDrawingDirty(state)).toBe(false);
  });
});

it("accepts a late acknowledgment once without opening the board to a stale socket", () => {
  const sync = { sessionId: "class", token: "new", operationId: "current", acknowledged: false };
  expect(markDrawingSyncDelayed(sync, "previous")).toBe(false);
  expect(markDrawingSyncDelayed(sync, "current")).toBe(true);
  expect(markDrawingSyncDelayed(sync, "current")).toBe(false);
  expect(canApplyCanonicalDrawingSocketUpdate(sync, "class")).toBe(false);
  expect(matchesPendingDrawingSync(sync, "class", "old")).toBe(false);
  expect(matchesPendingDrawingSync(sync, "other", "new")).toBe(false);
  expect(matchesPendingDrawingSync(sync, "class", "new")).toBe(true);
  sync.acknowledged = true;
  expect(matchesPendingDrawingSync(sync, "class", "new")).toBe(false);
  expect(markDrawingSyncDelayed(sync, "current")).toBe(false);
  expect(canApplyCanonicalDrawingSocketUpdate(sync, "class")).toBe(true);
});
