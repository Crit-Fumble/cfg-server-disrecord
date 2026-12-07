/**
 * The dashboard's body: the status, server, recording and settings panes, and every element the scripts find by
 * id.
 *
 * One template literal: dashboard-page.ts says which three characters are live inside it.
 */
export const DASHBOARD_MARKUP = `<main>
  <header>
    <h1>DisRecord</h1>
    <p>Self-host control panel. Everything here drives the same HTTP control API a custom frontend would.</p>
  </header>

  <section>
    <h2>Status</h2>
    <div id="status" class="status"><span class="empty">Loading…</span></div>
    <div id="tokenField" class="field" style="display:none; margin-top:0.9rem">
      <label for="token">CONTROL_TOKEN</label>
      <input id="token" type="text" autocomplete="off" placeholder="Required — this container has a control token set">
    </div>
  </section>

  <section>
    <h2>Start a recording</h2>
    <div class="field">
      <label for="guild">Server</label>
      <select id="guild"></select>
    </div>
    <div class="row">
      <div class="field">
        <label for="voice">Voice channel</label>
        <select id="voice"></select>
      </div>
      <div class="field">
        <label for="text">Transcript channel</label>
        <select id="text"></select>
        <div class="hint">The recording thread is created here. Must be a text channel.</div>
      </div>
    </div>
    <div class="checkbox">
      <input id="transcription" type="checkbox" checked>
      <label for="transcription">Live transcription</label>
    </div>
    <button id="start" class="primary">Start recording</button>
  </section>

  <section>
    <h2>Active recordings</h2>
    <div id="recordings"><span class="empty">None.</span></div>
  </section>

  <section>
    <h2>Consent</h2>
    <p class="empty" style="margin-top:0">
      Grant or revoke consent for one Discord user on an active recording.
      Non-consenting speakers are never written to disk and appear as
      <code>[redacted]</code> in the transcript.
    </p>
    <div class="row">
      <div class="field">
        <label for="consentRec">Recording</label>
        <select id="consentRec"></select>
      </div>
      <div class="field">
        <label for="consentUser">Discord user ID</label>
        <input id="consentUser" type="text" autocomplete="off" placeholder="e.g. 123456789012345678">
      </div>
    </div>
    <button id="allow">Grant consent</button>
    <button id="deny" class="danger">Revoke consent</button>
  </section>

  <section>
    <h2>Settings</h2>
    <p class="empty" style="margin-top:0">
      Options for the server selected above, and per voice channel. Leave a field
      EMPTY to inherit — that is not the same as clearing it. Inherited values are
      shown greyed inside the box.
    </p>
    <div class="field">
      <label for="setScope">Applies to</label>
      <select id="setScope"></select>
    </div>
    <div class="field">
      <label for="setThreadName">Thread name template</label>
      <input id="setThreadName" type="text" autocomplete="off">
      <div class="hint">Tokens: {{voiceChannel}}, {{date}}, {{kind}}. Unknown tokens are left as written.</div>
    </div>
    <div class="row">
      <div class="field">
        <label for="setKeywords">Keywords (one per line)</label>
        <textarea id="setKeywords" autocomplete="off"></textarea>
      </div>
      <div class="field">
        <label for="setKeyterms">Key terms (one per line)</label>
        <textarea id="setKeyterms" autocomplete="off"></textarea>
      </div>
    </div>
    <div class="row">
      <div class="field">
        <label for="setTranscription">Transcription</label>
        <select id="setTranscription">
          <option value="">Inherit</option>
          <option value="on">On</option>
          <option value="off">Off</option>
        </select>
      </div>
      <div class="field">
        <label for="setModel">Deepgram model</label>
        <input id="setModel" type="text" autocomplete="off">
      </div>
    </div>
    <div class="row">
      <div class="field">
        <label for="setLanguage">Deepgram language</label>
        <input id="setLanguage" type="text" autocomplete="off">
      </div>
      <div class="field">
        <label for="setOutputChannel">Post recordings to</label>
        <select id="setOutputChannel"></select>
      </div>
    </div>
    <div class="field">
      <label for="setOutputThread">Existing thread ID (optional)</label>
      <input id="setOutputThread" type="text" autocomplete="off">
    </div>
    <button id="setSave" class="primary">Save</button>
    <button id="setClear" class="danger">Clear these overrides</button>
  </section>

  <section>
    <h2>Backup</h2>
    <p class="empty" style="margin-top:0">
      Every server and channel setting, as one file. It carries no bot token, no
      Deepgram key and no platform identifiers, so it is safe to keep a copy of or
      hand to someone else. Consent decisions are NOT in here — they are a record
      about other people and never leave the container.
    </p>
    <button id="setExport">Download settings</button>
    <button id="setImport">Upload settings…</button>
    <input id="setFile" type="file" accept="application/json,.json" style="display:none">
  </section>

  <footer>
    Slash commands are not part of this container — it has no command surface by
    design. A consuming bot drives it over this same API; see <code>README.md</code>.
  </footer>
</main>
<div id="toast"></div>`
