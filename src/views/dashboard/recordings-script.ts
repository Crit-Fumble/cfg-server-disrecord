/**
 * The dashboard's first script: the helpers both scripts use ($, token, toast, api, el, option), the status, server
 * and recording panes, the start form, consent, and the poll's refresh().
 *
 * One template literal: dashboard-page.ts says which three characters are live inside it.
 */
export const RECORDINGS_SCRIPT = `const $ = (id) => document.getElementById(id);
let guilds = [];
let recordings = [];
/**
 * recordingId -> the action currently in flight for it.
 *
 * Lives OUTSIDE the row elements on purpose. Stopping blocks until the mix,
 * upload and Discord post are all done — often minutes — and the 4s poll
 * rebuilds every row in that window. State held on the button itself is
 * destroyed by that re-render, which puts a live "Stop" back under the
 * cursor mid-stop; the second click then 404s because the registry slot is
 * already released.
 */
const pending = new Map();

function token() { return sessionStorage.getItem('disrecord-token') || ''; }
$('token').value = token();
$('token').addEventListener('change', (e) => {
  sessionStorage.setItem('disrecord-token', e.target.value.trim());
  refresh();
});

function toast(message, isError) {
  const el = $('toast');
  el.textContent = message;
  el.className = isError ? 'err' : '';
  el.style.display = 'block';
  clearTimeout(el._timer);
  el._timer = setTimeout(() => { el.style.display = 'none'; }, 4000);
}

async function api(path, options) {
  const opts = options || {};
  const headers = {};
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (token()) headers['authorization'] = 'Bearer ' + token();
  const res = await fetch(path, Object.assign({}, opts, { headers }));
  // A world with no settings 404s, which for the settings pane is the ordinary
  // blank-slate state, not an error. Opt in per call so nothing else silently
  // swallows a genuine 404.
  if (opts.absentIsNull && res.status === 404) return null;
  if (res.status === 401) {
    $('tokenField').style.display = 'block';
    throw new Error('Unauthorized — set the CONTROL_TOKEN above.');
  }
  if (!res.ok) {
    let detail = res.statusText;
    try { const body = await res.json(); if (body && body.error) detail = body.error; } catch (_) {}
    throw new Error(detail);
  }
  return res.status === 204 ? null : res.json();
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  // textContent, never innerHTML — guild and channel names come from Discord.
  if (text !== undefined) node.textContent = text;
  return node;
}

function option(value, label) {
  const node = document.createElement('option');
  node.value = value;
  node.textContent = label;
  return node;
}

function renderStatus(d) {
  const box = $('status');
  box.replaceChildren();
  const add = (label, value) => {
    const span = el('span');
    span.appendChild(el('b', null, label + ': '));
    span.appendChild(document.createTextNode(value));
    box.appendChild(span);
  };
  add('Bot', d.botReady ? (d.botTag || 'ready') : 'not ready');
  add('Servers', String(d.guildCount));
  add('Recording', String(d.activeRecordings));
  // ⚠️ The single most confusing failure this container has: consent buttons
  // that silently do nothing because Discord routes interactions to an HTTP
  // endpoint instead of the gateway. Say it where a human is looking, not only
  // in the boot log they will never scroll back to.
  if (d.interactionRoute === 'http') {
    const warn = el('div', 'banner');
    warn.appendChild(el('b', null, 'Consent buttons cannot fire. '));
    warn.appendChild(document.createTextNode(
      'This Discord application sends interactions to ' + (d.interactionsEndpointUrl || 'an HTTP endpoint') +
      ', not over the gateway, so clicks never reach this container and recordings capture silence. ' +
      'Use an application with no Interactions Endpoint URL, or grant consent below.'
    ));
    box.appendChild(warn);
  }
  const intents = el('span', 'empty', 'Intents: ' + d.intents.join(', '));
  intents.title =
    'Privileged intents (GuildMembers, MessageContent) must be enabled in the Discord Developer Portal. ' +
    'Discord refuses the gateway connection when they are not, so a bot that reached "ready" has them.';
  box.appendChild(intents);
}

function renderGuilds() {
  const guildSelect = $('guild');
  const previous = guildSelect.value;
  guildSelect.replaceChildren();
  for (const g of guilds) guildSelect.appendChild(option(g.id, g.name));
  if (previous) guildSelect.value = previous;
  renderChannels();
  renderSettingsScope();
}

function renderChannels() {
  const guild = guilds.find((g) => g.id === $('guild').value);
  const voice = $('voice');
  const text = $('text');
  const prevVoice = voice.value;
  const prevText = text.value;
  voice.replaceChildren();
  text.replaceChildren();
  // NOT "same as voice channel" — a recording is posted to a PRIVATE THREAD,
  // and a thread's parent must be a standard text channel. Defaulting to the
  // voice channel produced a session that recorded fine and posted nothing.
  text.appendChild(option('', 'Choose a text channel…'));
  if (guild) {
    for (const c of guild.voiceChannels) voice.appendChild(option(c.id, c.name));
    for (const c of guild.textChannels) text.appendChild(option(c.id, '#' + c.name));
  }
  if (prevVoice) voice.value = prevVoice;
  if (prevText) text.value = prevText;
}

function renderRecordings() {
  const box = $('recordings');
  box.replaceChildren();
  const picker = $('consentRec');
  const prevPick = picker.value;
  picker.replaceChildren();

  if (recordings.length === 0) {
    box.appendChild(el('span', 'empty', 'None.'));
    $('allow').disabled = true;
    $('deny').disabled = true;
    return;
  }
  $('allow').disabled = false;
  $('deny').disabled = false;

  for (const r of recordings) {
    picker.appendChild(option(r.recordingId, r.recordingId));

    const row = el('div', 'rec');
    const meta = el('div', 'meta');
    meta.appendChild(el('code', null, r.recordingId));
    const mins = Math.max(0, Math.round((Date.now() - r.startedAt) / 60000));
    meta.appendChild(
      el('div', 'sub', mins + 'm · ' + r.speakerCount + ' speaker' + (r.speakerCount === 1 ? '' : 's')),
    );
    row.appendChild(meta);
    row.appendChild(el('span', r.paused ? 'pill' : 'pill live', r.status));

    // An in-flight action disables BOTH buttons for that recording and shows
    // progress on the one that is running — and it survives this re-render
    // because "pending" is keyed on the recording, not held on the element.
    const busy = pending.get(r.recordingId);
    const toggleAction = r.paused ? 'resume' : 'pause';

    const toggle = el('button', null, busy === toggleAction ? PROGRESS[busy] : (r.paused ? 'Resume' : 'Pause'));
    toggle.disabled = !!busy;
    toggle.onclick = () => act(r.recordingId, toggleAction);
    row.appendChild(toggle);

    const stop = el('button', 'danger', busy === 'stop' ? PROGRESS.stop : 'Stop');
    stop.disabled = !!busy;
    stop.onclick = () => act(r.recordingId, 'stop');
    row.appendChild(stop);
    box.appendChild(row);

    // One row per speaker the session has seen, so an operator acts on an id
    // that is IN FRONT OF THEM. The form below still takes a hand-typed
    // snowflake for anyone not yet seen; this is for everyone who is.
    const c = r.consent || { consented: [], pending: [], declined: [] };
    const seen = [
      ...c.pending.map((id) => [id, 'pending']),
      ...c.consented.map((id) => [id, 'consented']),
      ...c.declined.map((id) => [id, 'declined']),
    ];
    for (const [uid, state] of seen) {
      const sub = el('div', 'rec');
      const who = el('div', 'meta');
      who.appendChild(el('code', null, uid));
      who.appendChild(el('div', 'sub', state === 'pending'
        ? 'undecided — audio is being DROPPED until someone allows it'
        : state === 'consented' ? 'audio is captured' : 'audio is dropped'));
      sub.appendChild(who);
      sub.appendChild(el('span', state === 'consented' ? 'pill live' : 'pill', state));

      const allow = el('button', null, 'Allow');
      allow.disabled = state === 'consented';
      allow.onclick = () => consentFor(r.recordingId, uid, true);
      sub.appendChild(allow);

      const skip = el('button', 'danger', 'Skip');
      skip.disabled = state === 'declined';
      skip.onclick = () => consentFor(r.recordingId, uid, false);
      sub.appendChild(skip);
      box.appendChild(sub);
    }
  }
  if (prevPick) picker.value = prevPick;
}

const PROGRESS = { pause: 'Pausing…', resume: 'Resuming…', stop: 'Stopping…' };
const DONE = { pause: 'Recording paused.', resume: 'Recording resumed.', stop: 'Recording stopped.' };

async function act(id, action) {
  if (pending.has(id)) return;
  pending.set(id, action);
  renderRecordings();
  try {
    await api('/v1/recordings/' + encodeURIComponent(id) + '/' + action, { method: 'POST' });
    toast(DONE[action]);
  } catch (err) {
    toast(err.message, true);
  } finally {
    pending.delete(id);
    refresh();
  }
}

$('guild').addEventListener('change', () => {
  renderChannels();
  renderSettingsScope();
  loadSettings();
});

$('start').addEventListener('click', async () => {
  const button = $('start');
  const guildId = $('guild').value;
  const voiceChannelId = $('voice').value;
  const textChannelId = $('text').value;
  if (!guildId || !voiceChannelId) { toast('Pick a server and a voice channel.', true); return; }
  // Required: the recording thread needs a real text channel for a parent.
  // Starting without one records a full session and posts nothing.
  if (!textChannelId) { toast('Pick a text channel — the recording thread is created there.', true); return; }
  const body = { guildId: guildId, voiceChannelId: voiceChannelId, transcription: $('transcription').checked };
  body.textChannelId = textChannelId;
  button.disabled = true;
  button.textContent = 'Starting…';
  try {
    const result = await api('/v1/recordings', { method: 'POST', body: JSON.stringify(body) });
    toast('Started ' + result.recordingId + '.');
  } catch (err) {
    toast(err.message, true);
  } finally {
    button.disabled = false;
    button.textContent = 'Start recording';
    refresh();
  }
});

/**
 * Grant or revoke for ONE user on ONE recording, from the per-speaker rows.
 *
 * remember is deliberately false: these buttons mirror "Yes, this time only".
 * A DECLINE still persists regardless — that rule lives in the container, not
 * here, so the two consent surfaces cannot drift.
 */
async function consentFor(recordingId, discordUserId, consented) {
  try {
    await api('/v1/recordings/' + encodeURIComponent(recordingId) + '/consent', {
      method: 'POST',
      body: JSON.stringify({ discordUserId: discordUserId, consented: consented }),
    });
    toast(consented ? 'Consent granted.' : 'Consent revoked.');
    refresh();
  } catch (err) {
    toast(err.message, true);
  }
}

async function consent(consented) {
  const id = $('consentRec').value;
  const discordUserId = $('consentUser').value.trim();
  if (!id || !discordUserId) { toast('Pick a recording and enter a Discord user ID.', true); return; }
  try {
    await api('/v1/recordings/' + encodeURIComponent(id) + '/consent', {
      method: 'POST',
      body: JSON.stringify({ discordUserId: discordUserId, consented: consented }),
    });
    toast(consented ? 'Consent granted.' : 'Consent revoked.');
  } catch (err) {
    toast(err.message, true);
  }
}
$('allow').addEventListener('click', () => consent(true));
$('deny').addEventListener('click', () => consent(false));

async function refresh() {
  try {
    const [diagnostics, guildList, recordingList] = await Promise.all([
      api('/v1/diagnostics'),
      api('/v1/guilds'),
      api('/v1/recordings'),
    ]);
    $('tokenField').style.display = 'none';
    renderStatus(diagnostics);
    guilds = guildList.guilds;
    recordings = recordingList;
    renderGuilds();
    renderRecordings();
  } catch (err) {
    $('status').replaceChildren(el('span', 'empty', err.message));
  }
}`
