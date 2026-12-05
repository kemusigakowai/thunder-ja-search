export const readingsChannelName = 'thunder-ja-search.header-readings';
/** Legacy indexes are upgraded by the background writer, which owns the indexing worker. */
export function waitForHeaderReadings(): Promise<void> {
  return new Promise((resolve, reject) => {
    const channel = new BroadcastChannel(readingsChannelName);
    const id = crypto.randomUUID();
    const timer = setTimeout(() => {
      channel.close();
      reject(new Error('reading_index_unavailable'));
    }, 180000);
    channel.onmessage = ({ data }) => {
      if (data?.reply !== id) return;
      clearTimeout(timer);
      channel.close();
      if (data.ok) resolve();
      else reject(new Error('reading_index_unavailable'));
    };
    channel.postMessage({ request: id });
  });
}
