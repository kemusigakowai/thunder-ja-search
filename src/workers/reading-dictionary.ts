import { setReadingDictionary } from '../search/readings';

let loading: Promise<void> | undefined;

async function readDictionary(path: string): Promise<string> {
  // Thunderbird can reject fetch() for its own moz-extension URL in a worker
  // while offline. XHR can still read the same file inside the installed XPI.
  const response = await fetch(path).catch((error: unknown) => {
    if (typeof XMLHttpRequest === 'undefined') throw error;
    return null;
  });
  if (response) {
    if (!response.ok) throw new Error('reading_dictionary_unavailable');
    return response.text();
  }
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    const fail = () => reject(new Error('reading_dictionary_unavailable'));
    request.open('GET', path);
    request.overrideMimeType('text/plain; charset=utf-8');
    request.onload = () => {
      if (request.status === 200) resolve(request.responseText);
      else fail();
    };
    request.onerror = request.onabort = fail;
    request.send();
  });
}

export function loadReadings(path = 'reading-dictionary.tsv'): Promise<void> {
  loading ??= readDictionary(path)
    .then(setReadingDictionary)
    .catch((error: unknown) => {
      loading = undefined;
      throw error;
    });
  return loading;
}
