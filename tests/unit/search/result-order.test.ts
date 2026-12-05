import { describe, expect, it } from 'vitest';
import type { DocumentRecord } from '../../../src/domain/models';
import { compareSearchHits } from '../../../src/search/result-order';

function record(docNo: number, sentAtMs: number | null): DocumentRecord {
  return {
    docId: `doc-${docNo}`,
    docNo,
    folderKey: 'folder',
    version: 1,
    headerMessageId: null,
    sentAtMs,
    subject: '',
    fromValues: [],
    toValues: [],
    sizeBytes: null,
    isRead: false,
    isFlagged: false,
    hasAttachments: false,
    headerFingerprint: `fp-${docNo}`,
  };
}

describe('compareSearchHits', () => {
  it('sorts newest first, null dates last, and ties by docNo ascending', () => {
    const newest = record(3, 20);
    const tiedLaterDoc = record(9, 10);
    const tiedEarlierDoc = record(4, 10);
    const noDate = record(1, null);
    expect([noDate, tiedLaterDoc, newest, tiedEarlierDoc].sort(compareSearchHits)).toEqual([
      newest,
      tiedEarlierDoc,
      tiedLaterDoc,
      noDate,
    ]);
  });
});
