import { expect, it, vi } from 'vitest';
import { StorageSupervisor } from '../../../src/background/storage-supervisor';

class TestWorker extends EventTarget {
  terminate = vi.fn();
  postMessage = vi.fn<(message: unknown, transfer?: Transferable[]) => void>();
  ready() {
    this.dispatchEvent(new MessageEvent('message', { data: { type: 'sqlite.opened' } }));
    this.dispatchEvent(new MessageEvent('message', { data: { type: 'sqlite.available' } }));
  }
}

it('reattaches readers to the replacement and stops after two restart attempts', async () => {
  const workers: TestWorker[] = [];
  const ready = vi.fn(),
    lost = vi.fn(),
    stopped = vi.fn(async () => {});
  const supervisor = new StorageSupervisor({
    create: () => {
      const worker = new TestWorker();
      workers.push(worker);
      return worker as unknown as Worker;
    },
    ready,
    lost,
    stopped,
    checkpoint: vi.fn(),
  });
  const workerAt = (index: number) => {
    const worker = workers[index];
    if (!worker) throw new Error('missing_test_worker');
    return worker;
  };
  const start = supervisor.start();
  workerAt(0).ready();
  expect(await start).toBe(true);
  for (let i = 0; i < 2; i++) {
    workerAt(i).dispatchEvent(new Event('error'));
    const port = new MessageChannel();
    const waiting = supervisor.connect(port.port2);
    workerAt(i + 1).ready();
    await waiting;
    const sent = workerAt(i + 1).postMessage.mock.calls.at(-1);
    expect(sent?.[0]).toEqual({ type: 'sqlite.connect' });
    expect(sent?.[1]?.[0] === port.port2).toBe(true);
    port.port1.close();
    port.port2.close();
  }
  workerAt(2).dispatchEvent(new Event('error'));
  expect(ready).toHaveBeenCalledTimes(3);
  expect(lost).toHaveBeenCalledTimes(3);
  expect(stopped).toHaveBeenCalledWith('index_update_failed');
  expect(workers.every((worker) => worker.terminate.mock.calls.length === 1)).toBe(true);
});
