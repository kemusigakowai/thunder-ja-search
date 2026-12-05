import type { ContentLevel, TargetField } from '../../domain/models';
import { isTargetField } from '../../domain/models';
import { message, requireElement } from '../shared/dom';

const places = [
  ['subject', 'searchFieldSubject'],
  ['body', 'searchFieldBody'],
  ['from', 'searchFieldFrom'],
  ['to', 'searchFieldTo'],
  ['attachment', 'searchFieldAttachment'],
  ['file', 'searchFieldFile'],
] as const;

/** 通常の語に適用する検索先。保存範囲を超える項目は選べない。 */
export class SearchPlaces {
  private readonly choices: readonly {
    field: TargetField;
    box: HTMLInputElement;
    label: HTMLLabelElement;
  }[];
  private readonly feedback;

  constructor(doc: Document, onChange: () => void, signal: AbortSignal) {
    const group = requireElement(doc, 'search-places', HTMLElement);
    this.feedback = requireElement(doc, 'places-feedback', HTMLElement);
    this.choices = places.map(([field, name]) => {
      const label = doc.createElement('label');
      const box = doc.createElement('input');
      box.type = 'checkbox';
      box.value = field;
      box.checked = true;
      label.append(box, message(name));
      group.append(label);
      box.addEventListener(
        'change',
        () => {
          if (!this.choices.some(({ box }) => box.checked && !box.disabled)) {
            box.checked = true;
            this.feedback.textContent = message('placeRequired');
            return;
          }
          this.feedback.textContent = '';
          onChange();
        },
        { signal },
      );
      return { field, box, label };
    });
  }

  get fields(): readonly TargetField[] | undefined {
    const active = this.choices.filter(({ box }) => !box.disabled);
    const selected = active.filter(({ box }) => box.checked);
    return selected.length === active.length ? undefined : selected.map(({ field }) => field);
  }

  get summary(): string {
    const fields = this.fields;
    return fields
      ? message(
          'placesSummary',
          places
            .filter(([field]) => fields.includes(field))
            .map(([, name]) => message(name))
            .join('・'),
        )
      : '';
  }

  restore(fields: unknown): void {
    const subset =
      Array.isArray(fields) &&
      fields.length > 0 &&
      fields.every(isTargetField) &&
      this.choices.some(({ field, box }) => !box.disabled && fields.includes(field));
    for (const { field, box } of this.choices) {
      box.checked = !box.disabled && (!subset || fields.includes(field));
    }
    this.feedback.textContent = '';
  }

  setContentLevel(level: ContentLevel | undefined): void {
    const selected = this.fields;
    for (const { field, box, label } of this.choices) {
      box.disabled =
        (level === 'headers' && (field === 'body' || field === 'attachment')) ||
        (level !== 'files' && field === 'file');
      if (box.disabled) label.title = message('placeDisabled');
      else label.removeAttribute('title');
    }
    this.restore(selected);
  }
}
