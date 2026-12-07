/**
 * The dashboard's settings pane: load, save, clear, export and import, for a server or one of its channels. It runs
 * after the recordings script and uses its helpers.
 *
 * One template literal: dashboard-page.ts says which three characters are live inside it.
 */
export const SETTINGS_SCRIPT = `// ── Settings ────────────────────────────────────────────────────────────────
// Every field the store knows is rendered here, deliberately. PUT is a
// WHOLE-OBJECT REPLACE, so a field this form does not show is a field this form
// would silently delete on save — an operator who set deepgramModel over the API
// would lose it the first time someone pressed Save in the browser.
//
// Empty means INHERIT, never "set to empty". That is why text inputs send
// nothing when blank and transcription is a three-way select rather than a
// checkbox: a checkbox has no "unset" state, so it would freeze inheritance the
// moment the pane loaded.
// Guards against an in-flight load overwriting what the operator is typing.
// Picking a scope starts an async fetch; without this the fetch lands a moment
// later and applySettings() wipes every keystroke made in the meantime. The
// counter additionally makes two fast scope changes resolve in the right order —
// only the newest request is allowed to paint.
let settingsRequest = 0;
const SETTING_INPUTS = ['setScope', 'setThreadName', 'setKeywords', 'setKeyterms',
  'setTranscription', 'setModel', 'setLanguage', 'setOutputChannel', 'setOutputThread',
  'setSave', 'setClear'];

function setSettingsBusy(busy) {
  for (const id of SETTING_INPUTS) $(id).disabled = busy;
}

function splitList(value) {
  // Backslashes are doubled here on purpose — see this file's header.
  return value.split(/[\\n,]/).map((s) => s.trim()).filter((s) => s.length > 0);
}

function renderSettingsScope() {
  const guild = guilds.find((g) => g.id === $('guild').value);
  const scope = $('setScope');
  const previous = scope.value;
  scope.replaceChildren();
  scope.appendChild(option('', 'This whole server (defaults)'));
  const out = $('setOutputChannel');
  const prevOut = out.value;
  out.replaceChildren();
  out.appendChild(option('', 'Inherit / same as the recording'));
  if (guild) {
    for (const c of guild.voiceChannels) scope.appendChild(option(c.id, 'Voice: ' + c.name));
    for (const c of guild.textChannels) out.appendChild(option(c.id, '#' + c.name));
  }
  if (previous) scope.value = previous;
  if (prevOut) out.value = prevOut;
}

function applySettings(override, effective) {
  // The box shows what THIS scope sets; the placeholder shows what it would
  // inherit if left blank. Putting the resolved value in the box instead would
  // make every inherited field look explicitly set, and saving would freeze it.
  const put = (id, ownValue, inheritedValue) => {
    $(id).value = ownValue === undefined || ownValue === null ? '' : String(ownValue);
    $(id).placeholder = inheritedValue === undefined || inheritedValue === null
      ? ''
      : 'Inherited: ' + String(inheritedValue);
  };
  put('setThreadName', override.threadNameTemplate, effective.threadNameTemplate);
  put('setModel', override.deepgramModel, effective.deepgramModel);
  put('setLanguage', override.deepgramLanguage, effective.deepgramLanguage);
  put('setOutputThread', override.outputThreadId, effective.outputThreadId);
  $('setKeywords').value = (override.keywords || []).join('\\n');
  $('setKeywords').placeholder = (effective.keywords || []).join(', ');
  $('setKeyterms').value = (override.keyterms || []).join('\\n');
  $('setKeyterms').placeholder = (effective.keyterms || []).join(', ');
  $('setTranscription').value = override.transcriptionEnabled === undefined
    ? ''
    : (override.transcriptionEnabled ? 'on' : 'off');
  $('setOutputChannel').value = override.outputChannelId || '';
}

function collectSettings() {
  const body = {};
  const text = (id, key) => { const v = $(id).value.trim(); if (v) body[key] = v; };
  text('setThreadName', 'threadNameTemplate');
  text('setModel', 'deepgramModel');
  text('setLanguage', 'deepgramLanguage');
  text('setOutputThread', 'outputThreadId');
  const keywords = splitList($('setKeywords').value);
  if (keywords.length) body.keywords = keywords;
  const keyterms = splitList($('setKeyterms').value);
  if (keyterms.length) body.keyterms = keyterms;
  if ($('setTranscription').value) body.transcriptionEnabled = $('setTranscription').value === 'on';
  if ($('setOutputChannel').value) body.outputChannelId = $('setOutputChannel').value;
  return body;
}

function settingsPath() {
  const guildId = $('guild').value;
  const scope = $('setScope').value;
  return scope
    ? '/v1/worlds/' + encodeURIComponent(guildId) + '/scenes/' + encodeURIComponent(scope)
    : '/v1/worlds/' + encodeURIComponent(guildId) + '/defaults';
}

async function loadSettings() {
  const guildId = $('guild').value;
  if (!guildId) return;
  const mine = ++settingsRequest;
  setSettingsBusy(true);
  try {
    let override, effective;
    if ($('setScope').value) {
      const data = await api(settingsPath());
      override = data.override || {};
      effective = data.effective || {};
    } else {
      // World scope has nothing above it, so its overrides ARE its effective
      // values. 404 is the blank-slate case: a server nobody has configured.
      const world = await api('/v1/worlds/' + encodeURIComponent(guildId), { absentIsNull: true });
      override = (world && world.defaults) || {};
      effective = {};
    }
    // A newer load started while this one was in flight — that one owns the
    // form now, and painting stale values over it would be worse than nothing.
    if (mine !== settingsRequest) return;
    applySettings(override, effective);
  } catch (err) {
    toast(err.message, true);
  } finally {
    if (mine === settingsRequest) setSettingsBusy(false);
  }
}

$('setScope').addEventListener('change', loadSettings);

$('setSave').addEventListener('click', async () => {
  if (!$('guild').value) { toast('Pick a server first.', true); return; }
  const button = $('setSave');
  button.disabled = true;
  try {
    await api(settingsPath(), { method: 'PUT', body: JSON.stringify(collectSettings()) });
    toast('Settings saved.');
    await loadSettings();
  } catch (err) {
    toast(err.message, true);
  } finally {
    button.disabled = false;
  }
});

$('setClear').addEventListener('click', async () => {
  const guildId = $('guild').value;
  if (!guildId) { toast('Pick a server first.', true); return; }
  const scope = $('setScope').value;
  try {
    if (scope) {
      await api(settingsPath(), { method: 'DELETE' });
    } else {
      // No DELETE for world defaults — an empty object IS cleared, and it
      // leaves scenes and grants untouched.
      await api(settingsPath(), { method: 'PUT', body: JSON.stringify({}) });
    }
    toast(scope ? 'Channel now inherits the server defaults.' : 'Server defaults cleared.');
    await loadSettings();
  } catch (err) {
    toast(err.message, true);
  }
});

$('setExport').addEventListener('click', async () => {
  try {
    // Fetched, not a plain link: the download needs the bearer token, and an
    // <a href> cannot carry one. The anchor is created and clicked in the same
    // task so nothing treats it as a popup.
    const file = await api('/v1/settings/export');
    const url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'disrecord-settings.json';
    a.click();
    URL.revokeObjectURL(url);
    toast('Downloaded.');
  } catch (err) {
    toast(err.message, true);
  }
});

$('setImport').addEventListener('click', () => $('setFile').click());

$('setFile').addEventListener('change', async () => {
  const file = $('setFile').files && $('setFile').files[0];
  if (!file) return;
  try {
    const parsed = JSON.parse(await file.text());
    // Import REPLACES the whole document, so say so before doing it — this is
    // the one control on the page that can discard settings for servers the
    // operator is not currently looking at.
    if (!confirm('Replace ALL settings for every server with the contents of ' + file.name + '?')) return;
    const result = await api('/v1/settings/import', { method: 'PUT', body: JSON.stringify(parsed) });
    toast('Imported ' + (result && result.worlds !== undefined ? result.worlds : '?') + ' server(s).');
    await loadSettings();
  } catch (err) {
    toast(err.message === undefined ? 'That file is not valid JSON.' : err.message, true);
  } finally {
    // Same file twice in a row must still fire a change event.
    $('setFile').value = '';
  }
});`
