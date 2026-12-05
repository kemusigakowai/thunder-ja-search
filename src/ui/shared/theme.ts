const themeKey = 'thunder-ja-search.theme';

/** Apply the saved preference before the document body is parsed. */
export function initializeTheme(win: Window): void {
  const root = win.document.documentElement;
  let picker: HTMLSelectElement | null = null;
  const apply = (value: string | null): void => {
    if (value === 'light' || value === 'dark') root.dataset.theme = value;
    else delete root.dataset.theme;
    if (picker) picker.value = root.dataset.theme ?? 'system';
  };
  try {
    apply(win.localStorage.getItem(themeKey));
  } catch {
    apply(null);
  }
  win.addEventListener('storage', (event) => {
    if (event.key === null || event.key === themeKey) apply(event.newValue);
  });
  win.document.addEventListener(
    'DOMContentLoaded',
    () => {
      picker = win.document.querySelector<HTMLSelectElement>('#theme');
      if (!picker) return;
      picker.value = root.dataset.theme ?? 'system';
      picker.addEventListener('change', () => {
        const value = picker?.value ?? 'system';
        apply(value);
        try {
          if (value === 'system') win.localStorage.removeItem(themeKey);
          else win.localStorage.setItem(themeKey, value);
        } catch {
          // The chosen theme still applies to this page when storage is unavailable.
        }
      });
    },
    { once: true },
  );
}
