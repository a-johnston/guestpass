import { normalizeBaseUrl, buildShareLink } from './config.js';
import { listModels } from './api.js';
import { createDom, flash } from './dom.js';

export function mountSetup({ window, error }) {
  const { $ } = createDom(window.document);
  const { location } = window;

  function readSetupForm() {
    return {
      baseUrl: normalizeBaseUrl($('cfg-baseurl').value),
      apiKey: $('cfg-apikey').value.trim(),
      system: $('cfg-system').value,
    };
  }

  function showSetupStatus(kind, text) {
    const status = $('cfg-status');
    status.dataset.kind = kind;
    status.textContent = text;
  }

  let modelsRequest = 0;
  async function refreshModels() {
    const cfg = readSetupForm();
    if (!cfg.baseUrl) return;
    const req = ++modelsRequest;
    showSetupStatus('', 'Connecting…');
    try {
      const models = await listModels(cfg);
      if (req !== modelsRequest) return;
      showSetupStatus('ok', `Connected — ${models.length} model${models.length === 1 ? '' : 's'} available.`);
    } catch (e) {
      if (req !== modelsRequest) return;
      showSetupStatus('error', e.message);
    }
    updateShareLink();
  }

  /** The link for the form as filled in, or '' while the URL is still incomplete (e.g. mid-typing). */
  function currentLink() {
    const cfg = readSetupForm();
    if (!cfg.baseUrl) return '';
    try {
      return buildShareLink(location.href, cfg);
    } catch {
      return '';
    }
  }

  function updateShareLink() {
    $('share-link').value = currentLink();
  }

  function wireSetup() {
    const form = $('setup-form');
    form.addEventListener('input', updateShareLink);
    // Checked automatically: `change` fires on blur/commit, so typing a URL doesn't spam requests.
    $('cfg-baseurl').addEventListener('change', refreshModels);
    $('cfg-apikey').addEventListener('change', refreshModels);

    $('copy-share').addEventListener('click', async () => {
      const input = $('share-link');
      if (!input.value) return;
      try {
        await window.navigator.clipboard.writeText(input.value);
        flash($('copy-share'), 'Copied');
      } catch {
        input.select();
        flash($('copy-share'), 'Press ⌘/Ctrl+C');
      }
    });

    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const link = currentLink();
      if (link) location.href = link; // the hashchange handler reloads into chat mode
    });
  }

  $('setup').hidden = false;
  wireSetup();
  if (error) showSetupStatus('error', error.message);
  $('cfg-baseurl').focus();
}
