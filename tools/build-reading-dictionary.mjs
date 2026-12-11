import businessSpellings from '../src/search/business-spellings.json' with { type: 'json' };
import { readFile, writeFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';

// Eras and legal entities have domain readings independent of IPADIC cost.
const domainReadings = {
  令和: 'レイワ',
  平成: 'ヘイセイ',
  昭和: 'ショウワ',
  大正: 'タイショウ',
  株式会社: 'カブシキガイシャ',
  有限会社: 'ユウゲンガイシャ',
  合同会社: 'ゴウドウガイシャ',
  一般社団法人: 'イッパンシャダンホウジン',
  公益社団法人: 'コウエキシャダンホウジン',
  一般財団法人: 'イッパンザイダンホウジン',
  公益財団法人: 'コウエキザイダンホウジン',
};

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
            ? '名詞,' + fields[2]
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
    Object.entries({
      single: 4500,
      '名詞,一般': 7500,
      '名詞,サ変接続': 7500,
      人名: 4400,
      地域: 3700,
      組織: 950,
      一般: 450,
    }),
  );
  const selected = new Map();
  for (const [surface, entry] of [...words].sort(([, a], [, b]) => a.cost - b.cost)) {
    const available = quotas.get(entry.category) ?? 0;
    if (!available) continue;
    quotas.set(entry.category, available - 1);
    selected.set(surface, entry.reading);
  }
  for (const [surface, reading] of Object.entries(domainReadings)) selected.set(surface, reading);
  // Include each complete spelling so a shorter kanji entry cannot consume its own okurigana twice.
  for (const [reading, spellings] of Object.entries(businessSpellings))
    for (const surface of spellings) selected.set(surface, reading);
  const ordered = [...selected].sort(
    ([left], [right]) => left.codePointAt(0) - right.codePointAt(0),
  );
  for (const [surface, reading] of ordered) {
    if (/[\r\n\t]/u.test(surface) || /[\r\n\t]/u.test(reading))
      throw new Error('invalid_dictionary_field');
    lines.push(surface + '\t' + reading + '\n');
  }
  await writeFile(output, lines.join(''));
}
