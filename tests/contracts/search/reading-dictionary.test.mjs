import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import businessSpellings from '../../../src/search/business-spellings.json' with { type: 'json' };
import { buildReadingDictionary } from '../../../tools/build-reading-dictionary.mjs';
import { reading, setReadingDictionary } from '../../../src/search/readings';

it('reads eras, company names and abbreviated business terms using the packaged dictionary generator', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'thunder-ja-readings-'));
  try {
    const path = join(directory, 'readings.tsv');
    await buildReadingDictionary(path);
    setReadingDictionary(await readFile(path, 'utf8'));
    expect(reading('令和・平成・昭和・見積・締切・支払')).toBe(
      'れいわ・へいせい・しょうわ・みつもり・しめきり・しはらい',
    );
    expect(reading('合同会社・有限会社・繰上')).toBe(
      'ごうどうがいしゃ・ゆうげんがいしゃ・くりあげ',
    );
    expect(reading('申込み・取扱い・引渡し・読込み')).toBe(
      'もうしこみ・とりあつかい・ひきわたし・よみこみ',
    );
    for (const [kana, spellings] of Object.entries(businessSpellings)) {
      const expected = reading(kana);
      for (const spelling of spellings) expect(reading(spelling), spelling).toBe(expected);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
