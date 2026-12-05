import 'fake-indexeddb/auto';
import { expect, it } from 'vitest';
import { IndexDatabase, withWriteTransaction } from '../../../src/storage/index-database';
import {
  acknowledgeSqliteChanges,
  readSqliteChanges,
} from '../../../src/storage/sqlite/sqlite-source';

it('acknowledges contiguous deleted messages without losing an intervening update or a gap', async () => {
  const db = await new IndexDatabase(crypto.randomUUID()).open();
  try {
    const write = (ids: number[], seq: number) =>
      withWriteTransaction(db, 'sqliteDirty', (tx) => {
        for (const id of ids) tx.objectStore('sqliteDirty').put({ id, seq });
      });
    await write([1, 2, 3, 8], 1);
    const batch = await readSqliteChanges(db, 3);
    await write([2], 2);
    await acknowledgeSqliteChanges(db, batch);
    expect(await readSqliteChanges(db, 10)).toEqual([
      { id: 2, seq: 2 },
      { id: 8, seq: 1 },
    ]);
    await write([3, 4], 3);
    await acknowledgeSqliteChanges(db, await readSqliteChanges(db, 3));
    expect(await readSqliteChanges(db, 10)).toEqual([{ id: 8, seq: 1 }]);
  } finally {
    db.close();
  }
});
