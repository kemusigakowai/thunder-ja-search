import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiContact, ThunderbirdApi } from '../../../src/thunderbird/api-types';
import { ContactIndexer } from '../../../src/services/contact-indexer';
import { IndexDatabase } from '../../../src/storage/index-database';
import { IndexMutationWriter } from '../../../src/storage/index-mutation-writer';
import { IndexedDbIndexReader } from '../../../src/storage/legacy-idb/indexed-db-index-reader';

let sequence = 0;

const validVCard = [
  'BEGIN:VCARD',
  'VERSION:4.0',
  'FN:Folded ',
  ' Name',
  'FN:Family\\, Given',
  'N:Family;Given;;;',
  'NICKNAME:short,alias',
  'EMAIL;TYPE=work:first@example.test',
  'EMAIL;TYPE=home:second@example.test',
  'END:VCARD',
].join('\r\n');

function api(contacts: readonly ApiContact[], contains: () => Promise<boolean> = async () => true) {
  const value = {
    permissions: { contains: vi.fn(contains) },
    addressBooks: {
      list: vi.fn(async () => [{ id: 'local' }, { id: 'remote-book', remote: true }]),
      contacts: {
        list: vi.fn(async (id: string) => (id === 'local' ? contacts : [])),
      },
    },
  } as unknown as ThunderbirdApi;
  vi.stubGlobal('messenger', value);
  return value;
}

async function openIndex() {
  sequence += 1;
  const name = `contact-indexer-test-${sequence}`;
  const db = await new IndexDatabase(name).open();
  return {
    writer: new IndexMutationWriter(db),
    reader: new IndexedDbIndexReader(db),
    async close() {
      db.close();
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase(name);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error ?? new Error('delete_failed'));
        request.onblocked = () => reject(new Error('delete_blocked'));
      });
    },
  };
}

describe('ContactIndexer', () => {
  it('parses folded and escaped names, structured names, nicknames, and multiple addresses', async () => {
    const index = await openIndex();
    api([
      { id: 'contact-1', vCard: validVCard },
      { id: 'remote-contact', vCard: validVCard, remote: true },
    ]);
    try {
      const result = await new ContactIndexer(index.writer).refresh();
      expect(result.contactCount).toBe(1);
      expect(await index.reader.readContacts()).toEqual([
        {
          contactId: 'contact-1',
          names: expect.arrayContaining([
            'Folded Name',
            'Family, Given',
            'Family',
            'Given',
            'short',
            'alias',
          ]),
          addresses: ['first@example.test', 'second@example.test'],
        },
      ]);
    } finally {
      await index.close();
    }
  });

  it.each(['"シケン,ハナコ"', '"シケン","ハナコ"', 'シケン,ハナコ'])(
    'uses registered name readings %s',
    async (sortAs) => {
      const index = await openIndex();
      const card = validVCard.replace(
        'N:Family;Given;;;',
        'N;SORT-AS=' + sortAs + ':Family;Given;;;\r\nX-PHONETIC-LAST-NAME:ケンショウ',
      );
      api([{ id: 'local-reading', vCard: card }]);
      try {
        await new ContactIndexer(index.writer).refresh();
        const contacts = await index.reader.readContacts();
        expect(contacts[0]?.names).toEqual(expect.arrayContaining(['シケンハナコ', 'ケンショウ']));
      } finally {
        await index.close();
      }
    },
  );

  it('does not list contacts if address-book permission is missing', async () => {
    const index = await openIndex();
    const messenger = api([{ id: 'contact-1', vCard: validVCard }], async () => false);
    try {
      await expect(new ContactIndexer(index.writer).refresh()).rejects.toThrow(
        'contact_permission_missing',
      );
      expect(messenger.addressBooks.list).not.toHaveBeenCalled();
      expect(await index.reader.readContacts()).toEqual([]);
    } finally {
      await index.close();
    }
  });

  it('clears results from an in-flight refresh before they can be committed', async () => {
    const index = await openIndex();
    let releaseContacts!: (contacts: readonly ApiContact[]) => void;
    let reportStarted!: () => void;
    const contactsReady = new Promise<readonly ApiContact[]>((resolve) => {
      releaseContacts = resolve;
    });
    const started = new Promise<void>((resolve) => {
      reportStarted = resolve;
    });
    const messenger = {
      permissions: { contains: vi.fn(async () => true) },
      addressBooks: {
        list: vi.fn(async () => [{ id: 'local' }]),
        contacts: {
          list: vi.fn(async () => {
            reportStarted();
            return contactsReady;
          }),
        },
      },
    } as unknown as ThunderbirdApi;
    vi.stubGlobal('messenger', messenger);
    try {
      const indexer = new ContactIndexer(index.writer);
      const refresh = indexer.refresh();
      await started;
      const clearing = indexer.clear();
      releaseContacts([{ id: 'old', vCard: validVCard }]);
      await expect(refresh).rejects.toThrow('contact_refresh_cancelled');
      await expect(clearing).resolves.toEqual({ contactCount: 0 });
      expect(await index.reader.readContacts()).toEqual([]);
    } finally {
      await index.close();
    }
  });

  it('removes contacts if permission disappears at the persistence boundary', async () => {
    const index = await openIndex();
    const permissionResults = [true, true, true, true, false];
    api([{ id: 'contact-1', vCard: validVCard }], async () => permissionResults.shift() ?? false);
    try {
      await expect(new ContactIndexer(index.writer).refresh()).rejects.toThrow(
        'contact_permission_missing',
      );
      expect(await index.reader.readContacts()).toEqual([]);
    } finally {
      await index.close();
    }
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});
