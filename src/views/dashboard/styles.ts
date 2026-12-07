/**
 * The dashboard's stylesheet, light and dark.
 *
 * One template literal: dashboard-page.ts says which three characters are live inside it.
 */
export const DASHBOARD_STYLES = `  :root { color-scheme: light dark; --fg: #1a1a1a; --muted: #6b6b6b; --bg: #fbfbfb;
          --panel: #fff; --line: #e2e2e2; --accent: #4f46e5; --danger: #b42318; --ok: #067647; }
  @media (prefers-color-scheme: dark) {
    :root { --fg: #e8e8e8; --muted: #9a9a9a; --bg: #161618; --panel: #1e1e21;
            --line: #313136; --accent: #8b85f0; --danger: #f97066; --ok: #47cd89; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 2rem 1rem; background: var(--bg); color: var(--fg);
         font: 15px/1.5 ui-sans-serif, system-ui, -apple-system, sans-serif; }
  main { max-width: 46rem; margin: 0 auto; display: grid; gap: 1.25rem; }
  h1 { font-size: 1.35rem; margin: 0; }
  h2 { font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.06em;
       color: var(--muted); margin: 0 0 0.75rem; }
  header p { margin: 0.25rem 0 0; color: var(--muted); font-size: 0.9rem; }
  section { background: var(--panel); border: 1px solid var(--line);
            border-radius: 10px; padding: 1.1rem; }
  label { display: block; font-size: 0.82rem; color: var(--muted); margin-bottom: 0.3rem; }
  select, input[type=text], textarea { width: 100%; padding: 0.5rem; border-radius: 6px;
    border: 1px solid var(--line); background: var(--bg); color: var(--fg); font: inherit; }
  textarea { min-height: 4.5rem; resize: vertical; }
  .hint { color: var(--muted); font-size: 0.78rem; margin-top: 0.25rem; }
  .row { display: grid; gap: 0.75rem; grid-template-columns: 1fr 1fr; }
  @media (max-width: 34rem) { .row { grid-template-columns: 1fr; } }
  .field { margin-bottom: 0.75rem; }
  button { font: inherit; padding: 0.45rem 0.9rem; border-radius: 6px; cursor: pointer;
           border: 1px solid var(--line); background: var(--bg); color: var(--fg); }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.danger { color: var(--danger); }
  button:disabled { opacity: 0.5; cursor: not-allowed; }
  .checkbox { display: flex; align-items: center; gap: 0.5rem; margin: 0.75rem 0; }
  .checkbox label { margin: 0; color: var(--fg); font-size: 0.9rem; }
  .rec { border: 1px solid var(--line); border-radius: 8px; padding: 0.8rem;
         margin-bottom: 0.6rem; display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
  .rec .meta { flex: 1 1 14rem; min-width: 0; }
  .rec code { font-size: 0.85rem; word-break: break-all; }
  .rec .sub { color: var(--muted); font-size: 0.82rem; }
  .pill { font-size: 0.75rem; padding: 0.1rem 0.5rem; border-radius: 99px;
          border: 1px solid var(--line); color: var(--muted); }
  .pill.live { color: var(--ok); border-color: var(--ok); }
  .empty { color: var(--muted); font-size: 0.9rem; }
  .status { display: flex; flex-wrap: wrap; gap: 0.4rem 1rem; font-size: 0.88rem; }
  .status b { font-weight: 600; }
  .banner { flex: 1 1 100%; border: 1px solid var(--danger); color: var(--danger);
            border-radius: 8px; padding: 0.6rem 0.8rem; font-size: 0.86rem; line-height: 1.45; }
  #toast { position: fixed; left: 50%; bottom: 1.25rem; transform: translateX(-50%);
    background: var(--panel); border: 1px solid var(--line); border-radius: 8px;
    padding: 0.6rem 1rem; font-size: 0.88rem; max-width: 90vw; display: none; }
  #toast.err { border-color: var(--danger); color: var(--danger); }
  footer { color: var(--muted); font-size: 0.8rem; text-align: center; }
  footer code { font-size: 0.78rem; }`
