import { readFile, writeFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';

// IPADIC token records contain two connection IDs, a signed word cost and a feature offset.
export async function buildReadingDictionary(output) {
  const load = async (name) =>
    gunzipSync(await readFile('node_modules/kuromoji/dict/' + name + '.dat.gz'));
  const records = await load('tid');
  const features = await load('tid_pos');
  const words = new Map();
  for (let i = 0; i + 10 <= records.length; i += 10) {
    const start = records.readUInt32LE(i + 6);
    if (i > 0 && start === 0) break; // padding in the distributed dictionary
    const fields = features.toString('utf8', start, features.indexOf(0, start)).split(',');
    const [surface] = fields;
    const reading = fields[8];
    if (!/\p{Script=Han}/u.test(surface) || !reading || reading === '*') continue;
    const noun = fields[1] === '名詞';
    const category =
      [...surface].length === 1
        ? 'single'
        : noun && fields[2] === '固有名詞'
          ? fields[3]
          : noun && ['一般', 'サ変接続'].includes(fields[2])
            ? 'common'
            : '';
    if (!category) continue;
    const cost = records.readInt16LE(i + 4);
    if (!words.has(surface) || cost < words.get(surface).cost)
      words.set(surface, { reading, cost, category });
  }
  const lines = [];
  // Keep entries with the same initial together so the Worker can reuse its current lookup table.
  // IPADIC costs are comparable within a part of speech. Keep separate quotas so that
  // inexpensive place names do not crowd out common words, family names or single kanji.
  const quotas = new Map(
    Object.entries({ single: 4500, common: 15000, 人名: 4400, 地域: 3700, 組織: 950, 一般: 450 }),
  );
  const preferred = new Set(
    '田中 山田 角田 見積 見積書 締め切り 締切 株式会社 平成 会議 資料 請求 請求書 研究 検索 東京 大阪 鈴木 佐藤'.split(
      ' ',
    ),
  );
  const selected = [...words].sort(
    ([a, x], [b, y]) => Number(preferred.has(b)) - Number(preferred.has(a)) || x.cost - y.cost,
  );
  const ordered = selected
    .filter(([, entry]) => {
      const available = quotas.get(entry.category) ?? 0;
      if (!available) return false;
      quotas.set(entry.category, available - 1);
      return true;
    })
    .sort(([left], [right]) => left.codePointAt(0) - right.codePointAt(0));
  for (const [surface, { reading }] of ordered) {
    if (/[\r\n\t]/u.test(surface) || /[\r\n\t]/u.test(reading))
      throw new Error('invalid_dictionary_field');
    lines.push(surface + '\t' + reading + '\n');
  }
  await writeFile(output, lines.join(''));
}
