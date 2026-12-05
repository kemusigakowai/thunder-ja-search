import { message } from './dom';
import { RuntimeClient } from './runtime-client';
import { cleanAlias, type CustomAlias } from '../../search/custom-alias';

const client = new RuntimeClient();
function decodeAliases(value: unknown): CustomAlias[] {
  if (!Array.isArray(value)) throw new Error('invalid_response');
  return value.map((row) => cleanAlias(row.kind, row.target, row.reading));
}
async function save(alias: CustomAlias, remove: boolean) {
  return client.request('aliases.change', { ...alias, remove }, decodeAliases);
}
function button(doc: Document, text: string) {
  const el = doc.createElement('button');
  el.type = 'button';
  el.textContent = text;
  return el;
}

export function relatedAliasControl(doc: Document, addresses: readonly string[]): HTMLElement {
  const box = doc.createElement('div');
  const open = button(doc, message('relatedRegisterAlias'));
  box.append(open);
  open.addEventListener('click', () => {
    const form = doc.createElement('form');
    const target = doc.createElement('select');
    target.setAttribute('aria-label', message('aliasTargetAddressLabel'));
    for (const address of addresses) {
      const option = doc.createElement('option');
      option.value = option.textContent = address;
      target.append(option);
    }
    const input = doc.createElement('input');
    input.setAttribute('aria-label', message('aliasReadingLabel'));
    input.placeholder = message('aliasReadingPopoverPlaceholder');
    input.required = true;
    input.maxLength = 128;
    const submit = button(doc, message('aliasRegister'));
    submit.type = 'submit';
    const status = doc.createElement('span');
    status.setAttribute('role', 'status');
    form.className = 'alias-popover-form';
    form.append(target, input, submit, status);
    box.replaceChildren(form);
    const register = async (e: Event) => {
      e.preventDefault();
      submit.disabled = true;
      try {
        await save(cleanAlias('address', target.value, input.value), false);
        status.textContent = message('aliasSaved');
      } catch {
        status.textContent = message('aliasSaveFailed');
      } finally {
        submit.disabled = false;
      }
    };
    form.addEventListener('submit', (e) => void register(e));
    input.focus();
  });
  return box;
}

export async function mountAliasSettings(
  doc: Document,
  notify?: (text: string, kind: 'success' | 'error') => void,
) {
  const form = doc.querySelector<HTMLFormElement>('#alias-form');
  if (!form) return;
  const list = doc.getElementById('alias-list');
  const status = doc.getElementById('alias-status');
  if (!list || !status) return;
  const feedback = (key: string, kind: 'success' | 'error') => {
    const text = message(key);
    status.textContent = text;
    notify?.(text, kind);
  };
  const draw = (rows: CustomAlias[]) => {
    const empty = doc.getElementById('alias-empty');
    if (empty) empty.hidden = rows.length > 0;
    list.replaceChildren();
    for (const alias of rows) {
      const item = doc.createElement('li');
      const remove = button(doc, message('aliasDelete'));
      remove.setAttribute('aria-label', message('aliasDeleteLabel', [alias.target, alias.reading]));
      const removeAlias = async () => {
        try {
          draw(await save(alias, true));
          feedback('aliasDeleted', 'success');
        } catch {
          feedback('aliasDeleteFailed', 'error');
        }
      };
      remove.addEventListener('click', () => void removeAlias());
      item.append(alias.target + '　' + alias.reading + '　', remove);
      list.append(item);
    }
  };
  const refresh = () =>
    client
      .request('aliases.list', {}, decodeAliases)
      .then(draw)
      .catch(() => {
        feedback('aliasLoadFailed', 'error');
      });
  const channel = new BroadcastChannel('thunder-ja-search.custom-aliases');
  channel.onmessage = refresh;
  doc.defaultView?.addEventListener('pagehide', () => channel.close(), { once: true });
  const register = async (event: Event) => {
    event.preventDefault();
    const data = new FormData(form);
    try {
      const rows = await save(
        cleanAlias(
          String(data.get('kind')),
          String(data.get('target')),
          String(data.get('reading')),
        ),
        false,
      );
      draw(rows);
      form.reset();
      feedback('aliasSaved', 'success');
    } catch {
      feedback('aliasInvalidInput', 'error');
    }
  };
  form.addEventListener('submit', (event) => void register(event));
  await refresh();
}
