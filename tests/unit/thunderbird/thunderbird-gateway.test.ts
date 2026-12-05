import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ThunderbirdApi } from '../../../src/thunderbird/api-types';
import { ThunderbirdGateway } from '../../../src/thunderbird/thunderbird-gateway';

describe('ThunderbirdGateway folders', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('uses decoded API names for hierarchy while preserving literal names and raw paths', async () => {
    const account = {
      id: 'account-1',
      name: 'アカウント',
      type: 'imap',
      rootFolder: {
        id: 'root',
        accountId: 'account-1',
        path: '/',
        name: 'アカウント',
        subFolders: [
          {
            id: 'japanese-parent',
            accountId: 'account-1',
            path: '/&ZeVnLIqe-',
            name: '受信箱',
            subFolders: [
              {
                id: 'japanese-child',
                accountId: 'account-1',
                path: '/&ZeVnLIqe-/&U8',
                name: '子フォルダー',
              },
            ],
          },
          {
            id: 'literal-name',
            accountId: 'account-1',
            path: '/&ZeVnLIqe-',
            name: '&ZeVnLIqe-',
          },
          {
            id: 'virtual-parent',
            accountId: 'account-1',
            path: '/virtual',
            name: '検索フォルダー',
            isVirtual: true,
            subFolders: [
              {
                id: 'virtual-child',
                accountId: 'account-1',
                path: '/virtual/child',
                name: '仮想の子',
              },
            ],
          },
          {
            id: 'same-name-parent-a',
            accountId: 'account-1',
            path: '/A',
            name: '同じ親A',
            subFolders: [
              {
                id: 'same-name-a',
                accountId: 'account-1',
                path: '/A/Same',
                name: '同名',
              },
            ],
          },
          {
            id: 'same-name-parent-b',
            accountId: 'account-1',
            path: '/B',
            name: '同じ親B',
            subFolders: [
              {
                id: 'same-name-b',
                accountId: 'account-1',
                path: '/B/Same',
                name: '同名',
              },
            ],
          },
        ],
      },
    };
    const messenger = {
      accounts: { list: vi.fn(async () => [account]) },
    } as unknown as ThunderbirdApi;
    vi.stubGlobal('messenger', messenger);

    await expect(new ThunderbirdGateway().folders(new Set(['japanese-child']))).resolves.toEqual([
      expect.objectContaining({
        folderKey: 'japanese-parent',
        name: '受信箱',
        path: '/&ZeVnLIqe-',
      }),
      expect.objectContaining({
        folderKey: 'japanese-child',
        name: '受信箱 / 子フォルダー',
        path: '/&ZeVnLIqe-/&U8',
        isSelected: true,
      }),
      expect.objectContaining({
        folderKey: 'literal-name',
        name: '&ZeVnLIqe-',
        path: '/&ZeVnLIqe-',
      }),
      expect.objectContaining({ folderKey: 'virtual-child', name: '仮想の子' }),
      expect.objectContaining({ folderKey: 'same-name-parent-a', name: '同じ親A' }),
      expect.objectContaining({ folderKey: 'same-name-a', name: '同じ親A / 同名' }),
      expect.objectContaining({ folderKey: 'same-name-parent-b', name: '同じ親B' }),
      expect.objectContaining({ folderKey: 'same-name-b', name: '同じ親B / 同名' }),
    ]);
  });
});
