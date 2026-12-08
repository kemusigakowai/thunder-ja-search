import type { RuntimeClient } from '../shared/runtime-client';
import { decodeOpenResult, type OpenResult } from '../shared/view-models';
import { message, requireElement, runUiOperation } from '../shared/dom';
import { markResultVisited } from './search-view';

export class MessageOpener {
  readonly visited = new Set<string>();
  private readonly openingDocIds = new Set<string>();
  private epoch = 0;
  private readonly candidateDialog: HTMLDialogElement;
  private readonly candidateList: HTMLElement;

  constructor(
    document: Document,
    private readonly runtime: RuntimeClient,
    private readonly notice: HTMLElement,
    private readonly results: HTMLElement,
    private readonly showError: (error: unknown) => void,
    private readonly signal: AbortSignal,
  ) {
    this.candidateDialog = requireElement(document, 'candidate-dialog', HTMLDialogElement);
    this.candidateList = requireElement(document, 'candidate-list', HTMLElement);
    requireElement(document, 'candidate-cancel', HTMLButtonElement).addEventListener(
      'click',
      () => {
        this.candidateDialog.close();
      },
      { signal },
    );
  }

  async open(docId: string, selectionToken?: string): Promise<void> {
    if (this.signal.aborted || this.openingDocIds.has(docId)) return;
    const openEpoch = this.epoch;
    this.openingDocIds.add(docId);
    this.notice.textContent = message('messageOpening');
    const payload = selectionToken === undefined ? { docId } : { docId, selectionToken };
    try {
      const result = await this.runtime.request('message.open', payload, decodeOpenResult);
      if (this.signal.aborted || openEpoch !== this.epoch) return;
      if (result.kind === 'opened') {
        this.visited.add(docId);
        for (const row of this.results.querySelectorAll<HTMLElement>('[data-doc-id]')) {
          if (row.dataset.docId === docId) markResultVisited(row);
        }
        if (this.notice.textContent === message('messageOpening')) this.notice.textContent = '';
      }
      if (result.kind === 'missing') this.notice.textContent = message('messageMissing');
      else if (result.kind === 'ambiguous') {
        this.notice.textContent = '';
        this.showCandidates(docId, result);
      }
    } finally {
      this.openingDocIds.delete(docId);
    }
  }

  private showCandidates(docId: string, result: OpenResult): void {
    this.candidateList.replaceChildren();
    for (const candidate of result.candidates) {
      const item = this.results.ownerDocument.createElement('li');
      const button = this.results.ownerDocument.createElement('button');
      button.type = 'button';
      button.textContent = candidate.label;
      button.addEventListener(
        'click',
        () => {
          this.candidateDialog.close();
          runUiOperation(this.open(docId, candidate.selectionToken), (error) =>
            this.showError(error),
          );
        },
        { signal: this.signal },
      );
      item.append(button);
      this.candidateList.append(item);
    }
    if (!this.candidateDialog.open) this.candidateDialog.showModal();
  }

  reset(): void {
    this.epoch++;
    if (this.candidateDialog.open) this.candidateDialog.close();
    this.candidateList.replaceChildren();
    this.openingDocIds.clear();
  }

  dispose(): void {
    this.reset();
    this.visited.clear();
  }
}
