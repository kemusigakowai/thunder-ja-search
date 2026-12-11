/** Own the OPFS volume in one live worker. A replacement always reopens the
 * committed database; in-flight write requests are never replayed. */
export type StorageFailure =
  'index_update_failed' | 'quota_exceeded' | 'unknown_schema' | 'unsupported_sqlite_version';

export class StorageSupervisor {
  private active: Worker | undefined;
  private attempts: number[] = [];
  private opening: Promise<boolean> | undefined;
  initialFailure: StorageFailure | undefined;
  constructor(
    private readonly hooks: {
      create: () => Worker;
      ready: (worker: Worker) => void;
      lost: () => void;
      stopped: (code: StorageFailure) => Promise<void>;
      checkpoint: () => void;
    },
  ) {}

  start(): Promise<boolean> {
    return (this.opening = this.launch(false));
  }

  resumeReadingMaintenance() {
    this.active?.postMessage({ type: 'sqlite.readingMaintenance' });
  }

  async connect(port: MessagePort) {
    if (this.opening) await this.opening;
    if (this.active) this.active.postMessage({ type: 'sqlite.connect' }, [port]);
    else {
      port.onmessage = ({ data }) => {
        if (data?.id) port.postMessage({ reply: data.id, value: null });
      };
      port.start();
    }
  }

  private async launch(recovering: boolean): Promise<boolean> {
    let code: StorageFailure | undefined;
    const available = await new Promise<boolean>((resolve) => {
      let worker: Worker;
      try {
        worker = this.hooks.create();
      } catch {
        resolve(false);
        return;
      }
      let ready = false,
        ended = false;
      const failure = () => {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        worker.terminate();
        if (this.active === worker) this.active = undefined;
        if (ready) {
          this.hooks.lost();
          this.opening = this.restart(code);
        } else resolve(false);
      };
      const timer = setTimeout(failure, 3000);
      worker.addEventListener('error', failure);
      worker.addEventListener('message', ({ data }) => {
        if (ended) return;
        if (data?.type === 'sqlite.opened') {
          clearTimeout(timer);
          worker.postMessage({ type: 'sqlite.activate' });
        } else if (data?.type === 'sqlite.available' && !ready) {
          clearTimeout(timer);
          ready = true;
          this.active = worker;
          this.hooks.ready(worker);
          resolve(true);
        } else if (data?.type === 'sqlite.unavailable') {
          if (
            data.code === 'quota_exceeded' ||
            data.code === 'unknown_schema' ||
            data.code === 'unsupported_sqlite_version'
          )
            code = data.code;
          failure();
        } else if (data?.type === 'sqlite.checkpoint') this.hooks.checkpoint();
      });
    });
    if (available) return true;
    if (recovering) return this.restart(code);
    this.initialFailure = code;
    return false;
  }

  private async restart(code?: StorageFailure): Promise<boolean> {
    const now = Date.now();
    this.attempts = this.attempts.filter((at) => now - at < 300_000);
    if (!code && this.attempts.length < 2) {
      this.attempts.push(now);
      return this.launch(true);
    }
    await this.hooks.stopped(code ?? 'index_update_failed');
    return false;
  }
}
