import ICAL from 'ical.js';
import type { ContactRecord } from '../domain/models';
import type { IndexMutationWriter } from '../storage/index-mutation-writer';
import type { ApiContact } from '../thunderbird/api-types';

// ical.js に RFC 6350 の複数値パラメーターを登録し、個別の引用符も復号する。
const vcardParameters = ICAL.design.vcard.param as Record<string, unknown>;
vcardParameters['sort-as'] ??= {
  valueType: 'text',
  multiValue: ',',
  multiValueSeparateDQuote: true,
};

/** parserの復号済み値だけを採用し、折返しやエスケープを独自に分割しない。 */
function textValues(value: unknown): readonly string[] {
  if (typeof value === 'string') {
    const text = value.trim();
    return text.length > 0 ? [text] : [];
  }
  if (Array.isArray(value)) return value.flatMap((entry: unknown) => textValues(entry));
  return [];
}

function parseContact(contact: ApiContact): ContactRecord {
  try {
    const component = ICAL.Component.fromString(contact.vCard);
    if (component.name !== 'vcard') throw new Error('invalid_vcard');
    const names = ['fn', 'n', 'nickname'].flatMap((propertyName) =>
      component.getAllProperties(propertyName).flatMap((property) => {
        const values: unknown = property.getValues();
        return textValues(values);
      }),
    );
    for (const property of component.getAllProperties('n')) {
      const sortKeys = textValues(property.getParameter('sort-as'));
      names.push(...sortKeys);
      // カナの姓と名がコンマで並ぶ表現も、続けて入力した読みで検索できる。
      const kanaParts = sortKeys.flatMap((key) => key.split(',').map((part) => part.trim()));
      if (
        kanaParts.length > 1 &&
        kanaParts.every((part) =>
          /^[\p{Script=Hiragana}\p{Script=Katakana}ー\p{Mark}]+$/u.test(part.normalize('NFKC')),
        )
      ) {
        names.push(kanaParts.join(''));
      }
    }
    for (const key of ['x-phonetic-last-name', 'x-phonetic-first-name']) {
      for (const property of component.getAllProperties(key))
        names.push(...textValues(property.getValues()));
    }
    const addresses = component.getAllProperties('email').flatMap((property) => {
      const values: unknown = property.getValues();
      return textValues(values);
    });
    return {
      contactId: contact.id,
      names: Array.from(new Set(names)),
      addresses: Array.from(new Set(addresses)),
    };
  } catch {
    // parserの例外にはvCardの原文が含まれることがあるためコードだけに変換する。
    throw new Error('contact_parse_failed');
  }
}

/** ローカルアドレス帳の連絡先を更新する。消去が進行中の取得を失効させる。 */
export class ContactIndexer {
  private epoch = 0;
  private mutationTail: Promise<void> = Promise.resolve();

  constructor(private readonly writer: IndexMutationWriter) {}

  private assertActive(epoch: number): void {
    if (this.epoch !== epoch) throw new Error('contact_refresh_cancelled');
  }

  private async checkPermission(epoch: number): Promise<void> {
    const granted = await messenger.permissions.contains({ permissions: ['addressBooks'] });
    this.assertActive(epoch);
    if (!granted) throw new Error('contact_permission_missing');
  }

  private serialize<T>(mutation: () => Promise<T>): Promise<T> {
    const result = this.mutationTail.then(mutation);
    // 失敗した更新も後続の消去を止めない。呼出し元には元の失敗を返す。
    this.mutationTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** 権限を取得前後に確認し、途中で取り消された取得結果をDBへ戻さない。 */
  async refresh(): Promise<{ contactCount: number }> {
    const epoch = ++this.epoch;
    await this.checkPermission(epoch);
    let records: ContactRecord[];
    try {
      const books = await messenger.addressBooks.list();
      this.assertActive(epoch);
      records = [];
      for (const book of books) {
        if (book.remote) continue;
        await this.checkPermission(epoch);
        const contacts = await messenger.addressBooks.contacts.list(book.id);
        this.assertActive(epoch);
        for (const contact of contacts) {
          if (!contact.remote) records.push(parseContact(contact));
        }
      }
    } catch (error: unknown) {
      this.assertActive(epoch);
      await this.checkPermission(epoch);
      if (error instanceof Error && error.message === 'contact_parse_failed') throw error;
      throw new Error('contact_read_failed');
    }
    await this.checkPermission(epoch);
    return this.serialize(async () => {
      await this.checkPermission(epoch);
      await this.writer.replaceContacts(records);
      // 権限確認とcommitの間に解除された場合も、保存済みデータを残さない。
      const granted = await messenger.permissions.contains({ permissions: ['addressBooks'] });
      if (!granted || this.epoch !== epoch) {
        await this.writer.replaceContacts([]);
        throw new Error(granted ? 'contact_refresh_cancelled' : 'contact_permission_missing');
      }
      return { contactCount: records.length };
    });
  }

  /** awaitより先に旧取得を失効させ、旧commitのあとで消去を確定する。 */
  clear(): Promise<{ contactCount: 0 }> {
    ++this.epoch;
    return this.serialize(async () => {
      await this.writer.replaceContacts([]);
      return { contactCount: 0 };
    });
  }
}
