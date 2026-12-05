import type { DocumentRecord, MimePart, SortOrder } from '../domain/models';
import { compareSearchHits } from './result-order';
import { normalizeForIndex } from './text-normalizer';

export function messageId(value: string | null): string {
  return (value ?? '').trim().replace(/^<|>$/gu, '');
}

export function subjectThreadKey(subject: string, docId: string): string {
  const core = normalizeForIndex(subject)
    .replace(/^(?:\s*(?:(?:re|fw|fwd)(?:\[\d+\])?\s*:|【[^】]*】))+/iu, '')
    .trim()
    .replace(/\s+/gu, ' ');
  return core ? 'subj:' + core : 'doc:' + docId;
}

export function readThreadHeaders(mime: MimePart, document: DocumentRecord) {
  const ids = (name: string) =>
    Object.entries(mime.headers ?? {})
      .filter(([key]) => key.toLowerCase() === name)
      .flatMap(([, values]) =>
        values.flatMap((value) => {
          const bracketed = Array.from(value.matchAll(/<([^<>\s]+)>/gu), (match) =>
            match[0].slice(1, -1),
          );
          return bracketed.length
            ? bracketed
            : value
                .trim()
                .split(/\s+/u)
                .filter((id) => /^[^<>\s]+@[^<>\s]+$/u.test(id));
        }),
      );
  const references = ids('references');
  const inReplyTo = ids('in-reply-to')[0] ?? null;
  const root = references[0] ?? inReplyTo;
  return {
    references,
    inReplyTo,
    threadKey: root ? 'ref:' + root : subjectThreadKey(document.subject, document.docId),
  };
}

export interface ThreadContextSeed {
  readonly threadKey: string;
  readonly ancestorIds: readonly string[];
  readonly relatedKeys?: readonly string[];
  readonly fromMs?: number;
  readonly toMs?: number;
  readonly anchorMs?: number;
}

const SUBJECT_GAP_MS = 30 * 86_400_000;
const THREAD_DISPLAY_LIMIT = 100;
interface ThreadRef {
  docId: string;
  docNo: number;
  sentAtMs: number | null;
  score?: number;
  threadKey?: string;
  headerId?: string;
  inReplyTo?: string | null;
  references?: readonly string[];
}

/** RFC references take precedence. Legacy subjects are clustered on gaps in chronological order. */
export function groupMatches<T extends ThreadRef>(
  refs: readonly T[],
  order: SortOrder,
): [T, ...T[]][] {
  const parents = new Map<string, string>();
  for (const ref of refs) {
    if (ref.threadKey?.startsWith('ref:')) {
      const id = ref.threadKey.slice(4);
      if (!parents.has(id)) parents.set(id, id);
      if (ref.headerId && ref.headerId !== id) parents.set(ref.headerId, id);
    }
  }
  const rootOf = (id: string) => {
    const path = new Set<string>();
    let root = id;
    let parent = parents.get(root);
    while (parent !== undefined && parent !== root) {
      if (path.has(root)) {
        root = [...path].sort()[0] ?? root;
        break;
      }
      path.add(root);
      root = parent;
      parent = parents.get(root);
    }
    for (const child of path) parents.set(child, root);
    return root;
  };
  const exact = new Map<string, [T, ...T[]]>();
  const subjects = new Map<string, [T, ...T[]]>();
  for (const ref of refs) {
    let key = ref.threadKey ?? 'doc:' + ref.docId;
    if (key.startsWith('ref:')) key = 'ref:' + rootOf(key.slice(4));
    else if (ref.headerId && parents.has(ref.headerId)) key = 'ref:' + rootOf(ref.headerId);
    const subject = key.startsWith('subj:') && ref.sentAtMs !== null;
    if (key.startsWith('subj:') && !subject) key = 'doc:' + ref.docId;
    const map = subject ? subjects : exact;
    const members = map.get(key);
    if (members) members.push(ref);
    else map.set(key, [ref]);
  }
  const groups = [...exact.values()];
  for (const members of subjects.values()) {
    members.sort((a, b) => compareSearchHits(a, b));
    let previous = Infinity;
    let group: [T, ...T[]] | undefined;
    for (const ref of members) {
      const date = ref.sentAtMs ?? 0;
      if (!group || previous - date > SUBJECT_GAP_MS) {
        group = [ref];
        groups.push(group);
      } else group.push(ref);
      previous = date;
    }
  }
  const representativeOrder = order === 'relevance' ? order : 'desc';
  for (const group of groups) group.sort((a, b) => compareSearchHits(a, b, representativeOrder));
  return groups.sort((a, b) => compareSearchHits(a[0], b[0], order));
}

export function threadRefFields(document: DocumentRecord) {
  return {
    threadKey: document.threadKey ?? subjectThreadKey(document.subject, document.docId),
    headerId: messageId(document.headerMessageId),
    inReplyTo: document.inReplyTo ?? null,
    references: document.references ?? [],
  };
}

/** Find neighbors only for visible groups with room left after all matches. */
export function planThreadContext(groups: readonly (readonly ThreadRef[])[]) {
  const requests: ThreadContextSeed[] = [];
  const byKey = new Map<string, { group: number; seed: ThreadContextSeed }[]>();
  const byAncestor = new Map<string, number>();
  const dates = groups.map((members) =>
    members.length >= THREAD_DISPLAY_LIMIT
      ? []
      : members
          .flatMap((ref) => (ref.sentAtMs === null ? [] : [ref.sentAtMs]))
          .sort((a, b) => a - b),
  );
  for (const [group, members] of groups.entries()) {
    if (members.length >= THREAD_DISPLAY_LIMIT) continue;
    const keys = new Set<string>();
    const ancestors = new Set<string>();
    const hasReference = members.some((ref) => ref.threadKey?.startsWith('ref:'));
    for (const ref of members) {
      if (ref.threadKey?.startsWith('ref:')) {
        keys.add(ref.threadKey);
        ancestors.add(ref.threadKey.slice(4));
      } else if (!hasReference && ref.sentAtMs !== null && ref.threadKey?.startsWith('subj:')) {
        keys.add(ref.threadKey);
      }
      if (ref.headerId) keys.add('ref:' + ref.headerId);
      for (const id of [ref.inReplyTo, ...(ref.references ?? []).slice().reverse()])
        if (id) ancestors.add(messageId(id));
    }
    for (const id of ancestors) byAncestor.set(id, group);
    const first = dates[group]?.[0],
      last = dates[group]?.at(-1);
    const anchor = members[0]?.sentAtMs;
    const validKeys = [...keys].filter((key) => key.length <= 8192);
    const [threadKey, ...relatedKeys] = validKeys;
    if (!threadKey) continue;
    const seed: ThreadContextSeed = {
      threadKey,
      ...(relatedKeys.length ? { relatedKeys } : {}),
      ancestorIds: [...ancestors]
        .filter((id) => id.length > 0 && id.length <= 8192)
        .slice(0, THREAD_DISPLAY_LIMIT),
      ...(anchor == null ? {} : { anchorMs: anchor }),
      ...(validKeys.some((key) => key.startsWith('subj:')) &&
      first !== undefined &&
      last !== undefined
        ? {
            fromMs: Math.max(Number.MIN_SAFE_INTEGER, first - SUBJECT_GAP_MS),
            toMs: Math.min(Number.MAX_SAFE_INTEGER, last + SUBJECT_GAP_MS),
          }
        : {}),
    };
    requests.push(seed);
    for (const key of validKeys) {
      const entries = byKey.get(key);
      if (entries) entries.push({ group, seed });
      else byKey.set(key, [{ group, seed }]);
    }
  }
  function distance(sentAtMs: number | null, group: number) {
    if (sentAtMs === null) return Infinity;
    const values = dates[group] ?? [];
    let best = Infinity;
    for (const value of values) best = Math.min(best, Math.abs(sentAtMs - value));
    return best;
  }
  function select(headers: readonly DocumentRecord[], matched: ReadonlySet<string>) {
    const seen = new Set<string>();
    const candidates = groups.map(
      () => [] as { doc: DocumentRecord; ancestor: boolean; gap: number }[],
    );
    for (const doc of headers) {
      if (matched.has(doc.docId) || seen.has(doc.docId)) continue;
      seen.add(doc.docId);
      const { headerId, threadKey } = threadRefFields(doc);
      const ancestor = byAncestor.get(headerId);
      let owner = ancestor;
      let gap = Infinity;
      if (owner === undefined) {
        for (const { group, seed } of byKey.get(threadKey) ?? []) {
          if (
            threadKey.startsWith('subj:') &&
            seed.fromMs !== undefined &&
            (doc.sentAtMs === null ||
              doc.sentAtMs < seed.fromMs ||
              doc.sentAtMs > (seed.toMs ?? Infinity))
          )
            continue;
          const next = distance(doc.sentAtMs, group);
          if (owner === undefined || next < gap) {
            owner = group;
            gap = next;
          }
        }
      } else gap = distance(doc.sentAtMs, owner);
      if (owner !== undefined)
        candidates[owner]?.push({ doc, ancestor: ancestor !== undefined, gap });
    }
    return candidates.map((entries, i) =>
      entries
        .sort(
          (a, b) =>
            Number(b.ancestor) - Number(a.ancestor) ||
            a.gap - b.gap ||
            compareSearchHits(a.doc, b.doc),
        )
        .slice(0, Math.max(0, THREAD_DISPLAY_LIMIT - (groups[i]?.length ?? 0)))
        .map((entry) => entry.doc),
    );
  }
  return { requests, select };
}

/** Walk a matching conversation in reply order without recursive calls on long chains. */
export function orderThreadMembers<T extends ThreadRef>(group: readonly T[]) {
  const ordered = [...group].sort((a, b) => compareSearchHits(a, b, 'asc'));
  if (!ordered.some((ref) => ref.inReplyTo || ref.references?.length))
    return ordered.map((ref, index) => ({ ref, depth: index ? 1 : 0 }));
  const byId = new Map<string, T>();
  for (const ref of ordered)
    if (ref.headerId && !byId.has(ref.headerId)) byId.set(ref.headerId, ref);
  const parents = new Map<T, T>();
  for (const ref of ordered) {
    const lookup = (id: string) => {
      const match = byId.get(messageId(id));
      return match === ref ? undefined : match;
    };
    let parent = lookup(ref.inReplyTo ?? '');
    for (let i = (ref.references?.length ?? 0) - 1; !parent && i >= 0; i--)
      parent = lookup(ref.references?.[i] ?? '');
    if (parent) parents.set(ref, parent);
  }
  const checked = new Set<T>();
  for (const ref of ordered) {
    const path = new Set<T>();
    let node: T | undefined = ref;
    while (node && !checked.has(node)) {
      if (path.has(node)) {
        parents.delete(node);
        break;
      }
      path.add(node);
      node = parents.get(node);
    }
    for (const member of path) checked.add(member);
  }
  const children = new Map<T | undefined, T[]>();
  for (const ref of ordered) {
    const key = parents.get(ref);
    const siblings = children.get(key);
    if (siblings) siblings.push(ref);
    else children.set(key, [ref]);
  }
  const result: { ref: T; depth: number }[] = [];
  const stack = (children.get(undefined) ?? [])
    .slice()
    .reverse()
    .map((ref) => ({ ref, depth: 0 }));
  for (let entry = stack.pop(); entry; entry = stack.pop()) {
    result.push(entry);
    const replies = children.get(entry.ref);
    if (replies)
      for (let i = replies.length - 1; i >= 0; i--) {
        const ref = replies[i];
        if (ref) stack.push({ ref, depth: entry.depth + 1 });
      }
  }
  return result;
}
