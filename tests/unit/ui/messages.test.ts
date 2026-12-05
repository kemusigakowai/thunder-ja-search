// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"enableJavaScriptEvaluation":false,"disableJavaScriptFileLoading":true,"disableCSSFileLoading":true,"handleDisabledFileLoadingAsSuccess":true}}
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { localized } from './localized';

it.each(['search', 'options'])('resolves every localization attribute on %s.html', (page) => {
  const html = readFileSync('public/' + page + '.html', 'utf8');
  const doc = new DOMParser().parseFromString(html, 'text/html');
  for (const element of doc.querySelectorAll('*')) {
    for (const { name, value } of Array.from(element.attributes)) {
      if (name === 'data-i18n' || name.startsWith('data-i18n-'))
        expect(localized(value), value).not.toBe('');
    }
  }
});

it('uses consistent Japanese for related actions and alias or validation feedback', () => {
  expect(localized('relatedExcludeFrom', '差出人')).toBe('差出人を除外する');
  expect(localized('relatedRegisterAlias')).toBe('この相手の読み・別名を辞書登録する');
  for (const key of [
    'aliasSaved',
    'aliasSaveFailed',
    'aliasDeleted',
    'aliasDeleteFailed',
    'aliasInvalidInput',
    'aliasLoadFailed',
    'pillInvalidValue',
  ])
    expect(localized(key), key).toMatch(/。$/u);
});
