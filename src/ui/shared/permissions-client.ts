/** 任意権限の要求は、controllerのクリックイベントから直接開始する。 */
export class PermissionsClient {
  requestContacts(): Promise<boolean> {
    return messenger.permissions.request({ permissions: ['addressBooks'] });
  }

  removeContacts(): Promise<boolean> {
    return messenger.permissions.remove({ permissions: ['addressBooks'] });
  }

  hasContacts(): Promise<boolean> {
    return messenger.permissions.contains({ permissions: ['addressBooks'] });
  }
}
