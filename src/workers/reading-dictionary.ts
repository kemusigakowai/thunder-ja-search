import { setReadingDictionary } from '../search/readings';
let loading: Promise<void> | undefined;
export function loadReadings(): Promise<void> {
  loading ??= fetch('reading-dictionary.tsv')
    .then(async (response) => {
      if (!response.ok) throw new Error('reading_dictionary_unavailable');
      setReadingDictionary(await response.text());
    })
    .catch((error: unknown) => {
      loading = undefined;
      throw error;
    });
  return loading;
}
