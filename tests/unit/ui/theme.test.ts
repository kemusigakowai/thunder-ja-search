// @vitest-environment happy-dom
import { expect, it } from 'vitest';
import { initializeTheme } from '../../../src/ui/shared/theme';

it('restores the theme before rendering, persists a choice and follows other tabs', () => {
  const key = 'thunder-ja-search.theme';
  localStorage.setItem(key, 'dark');
  initializeTheme(window);
  expect(document.documentElement.dataset.theme).toBe('dark');
  document.body.innerHTML =
    '<select id="theme"><option>system</option><option>dark</option><option>light</option></select>';
  document.dispatchEvent(new Event('DOMContentLoaded'));
  const picker = document.querySelector('select');
  expect(picker?.value).toBe('dark');
  if (!picker) throw new Error('missing theme picker');
  picker.value = 'light';
  picker.dispatchEvent(new Event('change'));
  expect(localStorage.getItem(key)).toBe('light');
  expect(document.documentElement.dataset.theme).toBe('light');
  window.dispatchEvent(new StorageEvent('storage', { key, newValue: 'dark' }));
  expect(picker.value).toBe('dark');
  expect(document.documentElement.dataset.theme).toBe('dark');
  picker.value = 'system';
  picker.dispatchEvent(new Event('change'));
  expect(document.documentElement.dataset.theme).toBeUndefined();
  expect(localStorage.getItem(key)).toBeNull();
});
