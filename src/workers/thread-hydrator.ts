import type { DocumentRecord, SearchHit, StoredDocument } from '../domain/models.js';
import { orderThreadMembers, planThreadContext, threadRefFields } from '../search/threads';
import type { ResultRef, SearchContext, SearchWorkerReader } from './search-request-decoder';

export interface HydrateHelpers {
  readonly reader: SearchWorkerReader;
  readonly groupedMatchIds: WeakMap<readonly ResultRef[], ReadonlySet<string>>;
  readonly makeHit: (
    stored: StoredDocument,
    folderNames: ReadonlyMap<string, string>,
    context: SearchContext,
    includeSnippets?: boolean,
  ) => SearchHit;
  readonly headerSummary: (
    document: DocumentRecord,
    folderNames: ReadonlyMap<string, string>,
  ) => SearchHit;
}

export async function hydrateResultRefs(
  helpers: HydrateHelpers,
  refs: readonly ResultRef[],
  folderNames: ReadonlyMap<string, string>,
  context: SearchContext,
  threadFolders?: ReadonlySet<string>,
  cancelled: () => boolean = () => false,
  allGroups: readonly ResultRef[] = refs,
): Promise<readonly SearchHit[]> {
  const { reader, groupedMatchIds, makeHit, headerSummary } = helpers;
  const groups = refs.map((ref) => [ref, ...(ref.members ?? [])]);
  let additions: readonly (readonly DocumentRecord[])[] = [];
  if (threadFolders?.size && reader.getThreadContext && !cancelled()) {
    const plan = planThreadContext(groups);
    if (plan.requests.length) {
      const headers = await reader.getThreadContext(
        plan.requests,
        [...threadFolders],
        context.snapshot,
      );
      if (cancelled()) return [];
      if (headers.length) {
        // A legacy subject shared with another page must not relabel a known match as context.
        let ids = groupedMatchIds.get(allGroups);
        if (!ids) {
          const members = new Set<string>();
          for (const lead of allGroups) {
            members.add(lead.docId);
            for (const ref of lead.members ?? []) members.add(ref.docId);
          }
          ids = members;
          groupedMatchIds.set(allGroups, ids);
        }
        additions = plan.select(
          headers.filter((doc) => threadFolders.has(doc.folderKey)),
          ids,
        );
      }
    }
  }
  const matches = new Map<string, SearchHit>();
  const pending: { ref: ResultRef; includeSnippets: boolean }[] = [];
  for (const [i, group] of groups.entries()) {
    const includeSnippets =
      context.payload.includeSnippets !== false || group.length > 1 || !!additions[i]?.length;
    for (const ref of group) {
      if (ref.hit)
        matches.set(
          ref.docId,
          includeSnippets ? ref.hit : { ...ref.hit, snippet: '', snippetHighlights: [] },
        );
      else pending.push({ ref, includeSnippets });
    }
  }
  for (let start = 0; start < pending.length;) {
    if (cancelled()) return [];
    const batch = pending.slice(start, start + 100);
    const docs = await reader.getDocuments?.(
      batch.map(({ ref }) => ref.docId),
      true,
    );
    const byId = new Map(docs?.map((stored) => [stored.document.docId, stored]));
    if (cancelled()) return [];
    const count = Math.min(batch.length, docs?.length ?? 0);
    if (!count) throw new Error('stale_snapshot');
    for (const { ref, includeSnippets } of batch.slice(0, count)) {
      const stored = byId.get(ref.docId);
      if (!stored || stored.document.docNo !== ref.docNo || stored.document.version !== ref.version)
        throw new Error('stale_snapshot');
      matches.set(ref.docId, makeHit(stored, folderNames, context, includeSnippets));
    }
    start += count;
  }
  function hitFor(docId: string): SearchHit {
    const hit = matches.get(docId);
    if (!hit) throw new Error('stale_snapshot');
    return hit;
  }
  return refs.map((lead, i) => {
    const main = hitFor(lead.docId);
    if (!lead.members) return main;
    const thread = (groups[i] ?? []).map((ref) => ({
      docId: ref.docId,
      docNo: ref.docNo,
      sentAtMs: ref.sentAtMs,
      headerId: ref.headerId ?? '',
      inReplyTo: ref.inReplyTo ?? null,
      references: ref.references ?? [],
      rendered: hitFor(ref.docId),
    }));
    for (const doc of additions[i] ?? []) {
      thread.push({
        ...threadRefFields(doc),
        docId: doc.docId,
        docNo: doc.docNo,
        sentAtMs: doc.sentAtMs,
        rendered: { ...headerSummary(doc, folderNames), threadMatchKind: 'context' },
      });
    }
    if (thread.length === 1) return main;
    const ordered = orderThreadMembers(thread);
    const threadLeadIndex = ordered.findIndex(({ ref }) => ref.docId === lead.docId);
    return {
      ...main,
      threadDepth: ordered[threadLeadIndex]?.depth ?? 0,
      threadLeadIndex,
      threadMatchCount: lead.members.length + 1,
      threadMembers: ordered.flatMap(({ ref, depth }) =>
        ref.docId === lead.docId ? [] : [{ ...ref.rendered, threadDepth: depth }],
      ),
    };
  });
}
