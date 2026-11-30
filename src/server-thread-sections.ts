import type { ServerContext, ServerHandlers } from "./server-context";
import { THREAD_SECTIONS_CHANNEL } from "./contract";
import { createSection, moveThreadToSection, normalizeSections, type ThreadSection } from "./thread-sections";

type SectionOp = Parameters<ServerHandlers["updateThreadSections"]>[0];

function applyOp(current: ThreadSection[], op: SectionOp): ThreadSection[] {
  switch (op.op) {
    case "move":
      // Another client may have emptied the target; failing lets the caller refetch instead of silently unsectioning.
      if (op.sectionId !== null && !current.some((section) => section.id === op.sectionId)) {
        throw new Error("That section no longer exists");
      }
      return moveThreadToSection(current, op.threadId, op.sectionId);
    case "create": {
      const name = op.name.trim();
      const joins = current.some((section) => section.name.toLowerCase() === name.toLowerCase());
      if (!joins && current.some((section) => section.id === op.id)) throw new Error("Section id already in use");
      return createSection(current, name, op.threadId, op.id);
    }
    case "toggle":
      return current.map((section) =>
        section.id === op.sectionId ? { ...section, expanded: !section.expanded } : section,
      );
    case "remove": {
      const gone = new Set(op.threadIds);
      return current.map((section) => ({ ...section, threadIds: section.threadIds.filter((id) => !gone.has(id)) }));
    }
  }
}

/** Sections live in one JSON row so every client of the host, including Connect remote, shares them. */
export function createServerThreadSections(ctx: ServerContext) {
  const read = () => {
    const row = ctx.db.prepare("SELECT sections_json FROM thread_sections WHERE id = 1").get() as
      | { sections_json: string }
      | undefined;
    return row
      ? { sections: normalizeSections(JSON.parse(row.sections_json) as ThreadSection[]), stored: true }
      : { sections: [] as ThreadSection[], stored: false };
  };
  const save = (next: readonly ThreadSection[]) => {
    const sections = normalizeSections(next);
    ctx.db
      .prepare(
        "INSERT INTO thread_sections (id, sections_json) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET sections_json = excluded.sections_json",
      )
      .run(JSON.stringify(sections));
    return sections;
  };
  // Ops apply to the current server state, so concurrent clients never overwrite each other's whole list.
  const update = ctx.db.transaction((op: SectionOp) => save(applyOp(read().sections, op)));
  const importLegacy = ctx.db.transaction((sections: ThreadSection[]) => {
    const current = read();
    return { sections: current.stored ? current.sections : save(sections), wrote: !current.stored };
  });

  const handlers = {
    async listThreadSections() {
      return read();
    },
    async updateThreadSections(op) {
      const sections = update(op);
      ctx.bb.realtime.publish(THREAD_SECTIONS_CHANNEL, {});
      return { sections };
    },
    async importThreadSections({ sections }) {
      const result = importLegacy(sections);
      if (result.wrote) ctx.bb.realtime.publish(THREAD_SECTIONS_CHANNEL, {});
      return { sections: result.sections };
    },
  } satisfies Pick<ServerHandlers, "listThreadSections" | "updateThreadSections" | "importThreadSections">;

  function removeThread(threadId: string) {
    const current = read();
    if (!current.sections.some((section) => section.threadIds.includes(threadId))) return;
    update({ op: "remove", threadIds: [threadId] });
    ctx.bb.realtime.publish(THREAD_SECTIONS_CHANNEL, {});
  }

  return { handlers, removeThread };
}
