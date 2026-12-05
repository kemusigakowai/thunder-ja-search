import { readFileSync } from 'node:fs';
import { isObject } from '../../../src/ui/shared/view-models';

const localeValue: unknown = JSON.parse(readFileSync('public/_locales/ja/messages.json', 'utf8'));

export function localized(key: string, substitutions?: string | string[]): string {
  const value = isObject(localeValue) ? localeValue[key] : undefined;
  if (!isObject(value) || typeof value.message !== 'string')
    throw Error('Missing locale entry: ' + key);
  const values = typeof substitutions === 'string' ? [substitutions] : (substitutions ?? []);
  return value.message.replace(/\$(\d+)/gu, (_match: string, position: string) => {
    return values[Number(position) - 1] ?? '';
  });
}
