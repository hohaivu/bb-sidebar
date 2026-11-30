import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { type PluginSidebarThread, useRealtime, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
import type { useSidebarThreads } from "./bb-sdk";
import type { bbSidebarRpcContract } from "./contract";
import type { z } from "zod";
import { threadSectionsCodec } from "./lib/inbox-preference-codecs";
import { readStoredValue, writeStoredValue } from "./lib/storage-codec";
import { STORAGE_KEYS } from "./lib/storage-keys";
import { toast } from "./lib/toast";
import { THREAD_SECTIONS_CHANNEL } from "./realtime-channels";
import { visibleShelfThreads, type ReorderScope } from "./inbox-layout";
import type { InboxDragOrder } from "./drag-reorder-geometry";
import { orderPinnedThreads, orderSubsetInPlace } from "./pinned-order";
import { createSection, moveThreadToSection, normalizeSections, type ThreadSection } from "./thread-sections";

type SectionsRpc = ReturnType<typeof useRpc<typeof bbSidebarRpcContract>>;
type SectionOp = z.input<(typeof bbSidebarRpcContract)["updateThreadSections"]["input"]>;

// One in-memory store shared by every caller, so sections work even when browser storage throws.
let current: ThreadSection[] | null = null;
let requestSeq = 0;
// Until the first successful list/import, the browser copy is the only source; ops wait in `queued`.
let bootstrapped = false;
let bootstrapping: Promise<void> | null = null;
let queued: SectionOp[] = [];
let legacy: ThreadSection[] | null = null;
const listeners = new Set<() => void>();

function getSections(): ThreadSection[] {
  if (current === null) {
    legacy = readStoredValue(STORAGE_KEYS.threadSections.key, threadSectionsCodec) ?? [];
    current = legacy;
  }
  return current;
}

function setStore(next: ThreadSection[]) {
  if (JSON.stringify(next) === JSON.stringify(getSections())) return;
  current = next;
  writeStoredValue(STORAGE_KEYS.threadSections.key, threadSectionsCodec, next);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function resetThreadSectionsForTests() {
  current = null;
  requestSeq = 0;
  bootstrapped = false;
  bootstrapping = null;
  queued = [];
  legacy = null;
  listeners.clear();
}

function bootstrap(rpc: SectionsRpc) {
  bootstrapping ??= (async () => {
    try {
      getSections();
      const result = await rpc.call("listThreadSections", {});
      // The server keeps the first import, so a row another client already saved wins.
      const server =
        !result.stored && legacy && legacy.length > 0
          ? (await rpc.call("importThreadSections", { sections: legacy })).sections
          : result.sections;
      bootstrapped = true;
      setStore(server);
      const pending = queued;
      queued = [];
      for (const op of pending) void update(rpc, op);
    } catch {
      // Keep the browser copy and queued ops; the next mount, realtime event or reconnect retries.
    } finally {
      bootstrapping = null;
    }
  })();
  return bootstrapping;
}

async function refresh(rpc: SectionsRpc) {
  if (!bootstrapped) return bootstrap(rpc);
  const seq = ++requestSeq;
  try {
    const result = await rpc.call("listThreadSections", {});
    if (seq === requestSeq) setStore(result.sections);
  } catch {
    // Keep the cached sections while the backend is reloading.
  }
}

function localOp(sections: readonly ThreadSection[], op: SectionOp): ThreadSection[] {
  if (op.op === "move") return moveThreadToSection(sections, op.threadId, op.sectionId);
  if (op.op === "create") return createSection(sections, op.name.trim(), op.threadId, op.id);
  if (op.op === "toggle") {
    return sections.map((section) =>
      section.id === op.sectionId ? { ...section, expanded: !section.expanded } : section,
    );
  }
  const gone = new Set(op.threadIds);
  return sections.map((section) => ({ ...section, threadIds: section.threadIds.filter((id) => !gone.has(id)) }));
}

async function update(rpc: SectionsRpc, op: SectionOp) {
  setStore(normalizeSections(localOp(getSections(), op)));
  if (!bootstrapped) {
    queued.push(op);
    return;
  }
  // Any list read that started before this write is stale.
  requestSeq += 1;
  try {
    const result = await rpc.call("updateThreadSections", op);
    requestSeq += 1;
    setStore(result.sections);
  } catch (error) {
    void refresh(rpc);
    toast.error("Could not update section", { description: error instanceof Error ? error.message : undefined });
  }
}

/** Only the inbox passes `snapshot`, so only it loads, imports and prunes ids the host no longer lists. */
export function useThreadSections(snapshot?: Pick<ReturnType<typeof useSidebarThreads>, "threads" | "status">) {
  const rpc = useRpc<typeof bbSidebarRpcContract>();
  const sections = useSyncExternalStore(subscribe, getSections);
  const owner = snapshot !== undefined;
  const connection = useRealtimeConnectionState();
  const previousConnection = useRef(connection);
  useEffect(() => {
    if (owner) void refresh(rpc);
  }, [owner, rpc]);
  useRealtime(THREAD_SECTIONS_CHANNEL, () => {
    if (owner) void refresh(rpc);
  });
  useEffect(() => {
    if (owner && connection === "connected" && previousConnection.current !== "connected") void refresh(rpc);
    previousConnection.current = connection;
  }, [connection, owner, rpc]);
  const threads = snapshot?.threads;
  const ready = snapshot?.status === "ready";
  const listed = useRef<ReadonlySet<string> | null>(null);
  useEffect(() => {
    if (!ready || !threads) return;
    const known = new Set(threads.map((thread) => thread.id));
    // Another window can add a member before this window's list shows it, so only an id that was
    // listed (or stored before the first list) and now is not counts as archived or deleted.
    const before = listed.current ?? new Set(sections.flatMap((section) => section.threadIds));
    listed.current = known;
    const goneIds = sections.flatMap((section) => section.threadIds.filter((id) => before.has(id) && !known.has(id)));
    // Send only the gone ids, so this cannot drop a member another client just added.
    if (goneIds.length > 0) void update(rpc, { op: "remove", threadIds: goneIds });
  }, [ready, threads, sections, rpc]);
  const sectionThreadIds = useMemo(
    () => new Map(sections.flatMap((section) => section.threadIds.map((id) => [id, section.id] as const))),
    [sections],
  );
  return {
    sections,
    sectionThreadIds,
    moveThread: useCallback(
      (threadId: string, sectionId: string | null) => void update(rpc, { op: "move", threadId, sectionId }),
      [rpc],
    ),
    createSection: useCallback(
      (name: string, threadId: string) =>
        void update(rpc, { op: "create", id: crypto.randomUUID(), name: name.trim(), threadId }),
      [rpc],
    ),
    toggleSection: useCallback((sectionId: string) => void update(rpc, { op: "toggle", sectionId }), [rpc]),
  };
}

/** One shelf per section that still has a visible member, in creation order. */
export function useSectionShelves({
  sections,
  sectionBase,
  order,
  dragOrder,
  activeThreadId,
  attentionIds,
}: {
  sections: readonly ThreadSection[];
  sectionBase: readonly PluginSidebarThread[];
  order: readonly string[] | null;
  dragOrder: InboxDragOrder | null;
  activeThreadId: string | null;
  attentionIds: ReadonlySet<string>;
}) {
  // A section drag previews only its own rows; other shelves ignore the ids they do not hold.
  const dragIds = dragOrder?.shelf === "inbox" && dragOrder.mode === "thread" ? dragOrder.ids : null;
  return useMemo(
    () =>
      sections.flatMap((section) => {
        const ordered = orderPinnedThreads(
          sectionBase.filter((thread) => section.threadIds.includes(thread.id)),
          order,
        );
        const threads = dragIds ? orderSubsetInPlace(ordered, dragIds) : ordered;
        const visibleThreads = visibleShelfThreads(threads, section.expanded, activeThreadId, undefined, attentionIds);
        return threads.length > 0 ? [{ section, threads, visibleThreads }] : [];
      }),
    [activeThreadId, attentionIds, dragIds, order, sectionBase, sections],
  );
}

/** The reorder scope of the section shelf that holds `key`, or undefined when `key` is in no section shelf. */
export function sectionReorderScope(
  shelves: ReturnType<typeof useSectionShelves>,
  key: string,
): ReorderScope | undefined {
  const shelf = shelves.find(({ threads }) => threads.some((thread) => thread.id === key));
  return shelf && { mode: "thread", ids: shelf.visibleThreads.map((thread) => thread.id), section: shelf.section.name };
}
