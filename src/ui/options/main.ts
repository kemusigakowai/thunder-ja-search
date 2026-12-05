import { mountAliasSettings } from '../shared/custom-alias-controls';
import { runUiOperation } from '../shared/dom';
import { PermissionsClient } from '../shared/permissions-client';
import { RuntimeClient } from '../shared/runtime-client';
import { OptionsPageController } from './options-page-controller';

const controller = new OptionsPageController(
  document,
  new RuntimeClient(),
  new PermissionsClient(),
);
window.addEventListener('pagehide', () => controller.dispose(), { once: true });
runUiOperation(controller.mount(), (error) => controller.showError(error));

void mountAliasSettings(document, (text, kind) => controller.showFeedback(text, kind));
