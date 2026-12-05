/** Prefer the display hierarchy supplied by Thunderbird over its internal path. */
export function formatFolderDisplayName(folder: { name: string; path?: string }): string {
  if (folder.name.trim()) return folder.name;
  const path = (folder.path ?? '').replace(/^\/+/, '');
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}
