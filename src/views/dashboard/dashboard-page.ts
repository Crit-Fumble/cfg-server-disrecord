/**
 * The self-host dashboard's HTML — the whole page, as one string, joined here from the parts beside this file.
 *
 * ⛔ EACH PART IS ONE TEMPLATE LITERAL, so three characters are LIVE inside it
 * and none of them are type-checked:
 *
 *   `    closes the string early — even inside a comment. Use quotes instead.
 *   \\   is an ESCAPE. Writing \\n in the page's JS emits a real NEWLINE into
 *        the page, which broke `split(/[\\n,]/)` into two lines and killed the
 *        whole script. Double every backslash the page needs.
 *   ${   interpolates. It is the one of the three tsc catches.
 *
 * The page's JavaScript is a STRING: tsc never parses it, so a syntax error here
 * ships silently and takes the entire dashboard down at runtime. That is what
 * `dashboard-page.test.ts` exists to prevent — it parses the emitted script.
 *
 * Kept as a string rather than a served .html file on purpose: the container
 * ships a single bundled `dist/`, and a separate asset would need copying into
 * the image and resolving at runtime, which is more moving parts than a page
 * this size is worth.
 */
import { DASHBOARD_STYLES } from '@/views/dashboard/styles.js'
import { DASHBOARD_MARKUP } from '@/views/dashboard/markup.js'
import { RECORDINGS_SCRIPT } from '@/views/dashboard/recordings-script.js'
import { SETTINGS_SCRIPT } from '@/views/dashboard/settings-script.js'

/**
 * The page. Self-contained — no external stylesheet, script or font, so it
 * works on a container with no outbound internet access.
 *
 * Everything user-visible is written with `textContent`, never `innerHTML`:
 * guild and channel names come from Discord and are controlled by whoever
 * administers that server, so treating them as markup would be an injection
 * into the operator's own dashboard.
 */
export const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>DisRecord</title>
<style>
${DASHBOARD_STYLES}
</style>
</head>
<body>
${DASHBOARD_MARKUP}

<script>
${RECORDINGS_SCRIPT}


${SETTINGS_SCRIPT}

refresh();
setInterval(refresh, 4000);
</script>
</body>
</html>`
