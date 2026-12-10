import { randomBytes } from 'node:crypto'

/** Staging-only auth surface. Use the same spacing, code well and actions as Craft connection dialogs. */
export function renderNativeCodexPilotPage(): Response {
  const nonce = randomBytes(18).toString('base64')
  const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Craft Agents · AI Connections</title>
<style nonce="${nonce}">
:root{color-scheme:light;--nav:#f2f3f4;--paper:#fcfdfe;--well:#f4f5f6;--dialog:#fcfdfe;--text:#1a1c1e;--secondary:#424446;--muted:#5d5f60;--accent:#6f49ca;--accent-text:#6942c3;--line:#e1e2e4;--scrim:rgb(26 28 30/.24);--success:#006f30;--error:#a61f12}
@media(prefers-color-scheme:dark){:root{color-scheme:dark;--nav:#0d0e10;--paper:#151618;--well:#111214;--dialog:#1f2022;--text:#ecedef;--secondary:#c3c4c6;--muted:#9e9fa1;--accent:#7e66ca;--accent-text:#b29fff;--line:#393a3d;--scrim:rgb(0 0 0/.55);--success:#64d28e;--error:#ff877f}}
*{box-sizing:border-box}body{margin:0;color:var(--text);background:var(--nav);font:14px/1.5 system-ui,sans-serif}main{width:min(100% - 32px,640px);margin:56px auto 24px}h1,h2,p{margin:0}h1{margin:6px 0 18px;font-size:24px;line-height:1.25}h2{font-size:17px;line-height:1.35;letter-spacing:-.01em}p{color:var(--secondary)}small{color:var(--muted)}[hidden]{display:none!important}
.card{display:flex;align-items:flex-start;gap:12px;flex-wrap:wrap;background:var(--paper);border:1px solid var(--line);border-radius:12px;padding:16px}.card .description{flex:1 1 255px}.card h2{font-size:15px}.card .actions{margin-left:auto}.tag{letter-spacing:.07em;text-transform:uppercase;font-size:11px;font-weight:650;color:var(--muted)}
button,.button{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:34px;padding:6px 11px;text-align:center;font:inherit;font-weight:550;white-space:normal;color:var(--text);background:transparent;border:1px solid var(--line);border-radius:7px;text-decoration:none;cursor:pointer}button:hover,.button:hover{background:var(--well)}.primary{background:var(--accent);border-color:var(--accent);color:white}.primary:hover{background:color-mix(in srgb,var(--accent),black 12%)}button:focus-visible,.button:focus-visible,code:focus-visible{outline:2px solid var(--accent-text);outline-offset:2px}button:disabled{cursor:wait;opacity:.55}.actions{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap}
.pilot-note{margin-top:12px}#account-status{margin-top:6px;font-size:13px}#account-status[data-tone=success]{color:var(--success)}#account-status[data-tone=error],#dialog-status[data-tone=error]{color:var(--error)}
dialog{width:min(100% - 32px,480px);max-width:none;padding:20px;border:1px solid var(--line);border-radius:14px;background:var(--dialog);color:var(--text);box-shadow:0 24px 72px #0004}dialog::backdrop{background:var(--scrim)}.modal-title{margin-bottom:4px;padding-right:24px}.modal-description{font-size:13px}.close{position:absolute;right:12px;top:12px;min-height:30px;padding:2px 8px;border-color:transparent;font-size:20px;line-height:1;color:var(--muted)}.well{margin:16px 0 12px;padding:14px;background:var(--well);border-radius:9px}.well .code-label{display:block;font-size:12px;font-weight:650;margin-bottom:6px}.code-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.code-row code{padding:6px 8px;font:600 19px/1.2 ui-monospace,monospace;letter-spacing:.09em;background:var(--paper);border:1px solid var(--line);border-radius:6px;user-select:all}.modal-status{display:flex;align-items:center;gap:8px;min-height:24px;margin:12px 0 16px;color:var(--muted);font-size:13px}.spin{width:14px;height:14px;border:2px solid var(--line);border-top-color:var(--accent-text);border-radius:50%;animation:spin .85s linear infinite;flex:none}@keyframes spin{to{transform:rotate(360deg)}}
@media(prefers-reduced-motion:reduce){.spin{animation:none}}@media(max-width:430px){main{margin-top:26px}.card .actions{margin-left:0}.modal-footer{align-items:stretch}.modal-footer .primary{flex:1}}
</style></head>
<body><main aria-labelledby="page-title"><div class="tag">Craft Agents · Staging</div><h1 id="page-title">AI Connections</h1>
<section class="card" aria-labelledby="connection-name"><div class="description"><h2 id="connection-name">ChatGPT / Codex (native)</h2><p id="account-status" role="status" aria-live="polite">Checking connection…</p></div>
<div class="actions"><button id="start" class="primary" type="button" hidden>Sign in with ChatGPT</button><button id="preview" type="button" hidden>Preview sign-in</button><button id="disconnect" type="button" hidden>Disconnect</button><button id="retry" type="button" hidden>Retry connection</button></div></section>
<p class="pilot-note"><small>Native Codex staging is separate from your existing Pi connection.</small></p>
</main>
<dialog id="device-dialog" aria-labelledby="dialog-title" aria-describedby="dialog-description">
<button class="close" id="close-dialog" type="button" aria-label="Close sign-in dialog">×</button>
<h2 class="modal-title" id="dialog-title">Sign in to ChatGPT</h2>
<p class="modal-description" id="dialog-description">Enter the one-time code on OpenAI’s page. Craft will finish connecting automatically.</p>
<div id="code-well" class="well" hidden><span class="code-label" id="code-label">One-time device code</span><div class="code-row"><code id="device-code" aria-labelledby="code-label" tabindex="0"></code><button id="copy" type="button">Copy code</button></div></div>
<p class="modal-status" role="status" aria-live="polite"><span class="spin" id="spinner" aria-hidden="true"></span><span id="dialog-status"></span></p>
<div class="actions modal-footer"><button id="cancel" type="button">Cancel</button><button id="try-again" type="button" hidden>Try again</button><a id="verify" class="button primary" target="_blank" rel="noopener noreferrer" hidden>Continue to OpenAI ↗</a></div>
</dialog>
<script nonce="${nonce}">
const ui = Object.fromEntries(['account-status','start','preview','disconnect','retry','device-dialog','dialog-title','dialog-description','close-dialog','code-well','device-code','copy','spinner','dialog-status','cancel','try-again','verify'].map(id => [id, document.getElementById(id)]));
const dialog = ui['device-dialog'];
let flow = null, timer = null, busy = false, demo = false;
async function request(action, id) {
  const response = await fetch('/api/codex-pilot', { method:'POST', credentials:'same-origin', headers:{'Content-Type':'application/json'}, body:JSON.stringify({action,id}) });
  if (response.status === 401) { location.href='/login'; throw new Error('Craft sign-in required.'); }
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Request failed');
  return data;
}
function clearCode() {
  clearTimeout(timer); timer = null; flow = null;
  ui['device-code'].textContent = ''; ui['code-well'].hidden = true;
  ui.copy.textContent = 'Copy code'; ui.verify.removeAttribute('href'); ui.verify.hidden = true;
}
function accountMessage(message, tone = '') {
  ui['account-status'].textContent = message;
  ui['account-status'].dataset.tone = tone;
}
function dialogMessage(message, { loading = false, error = false, retry = false } = {}) {
  ui['dialog-status'].textContent = message;
  ui['dialog-status'].dataset.tone = error ? 'error' : '';
  ui.spinner.hidden = !loading; ui['try-again'].hidden = !retry;
}
function busyState(value) { busy = value; ui.cancel.disabled = value; ui['close-dialog'].disabled = value; }
function showAccount(account) {
  ui.start.hidden = Boolean(account); ui.disconnect.hidden = !account; ui.preview.hidden = !account;
  accountMessage(account ? 'Connected to ChatGPT' + (account.plan ? ' (' + account.plan + ')' : '') + (account.workspace ? ' · ' + account.workspace : '') + '.' : 'Not connected.', account ? 'success' : '');
}
async function poll(id) {
  try {
    const result = await request('status', id);
    if (flow !== id) return;
    if (result.status === 'waiting') { timer = setTimeout(() => poll(id), 1500); return; }
    clearCode();
    if (result.status === 'connected' && result.account) { showAccount(result.account); dialog.close(); return; }
    if (result.status === 'canceled') { dialog.close(); return; }
    dialogMessage(result.status === 'expired' ? 'This code expired. Request a new one.' : 'Sign-in did not complete. Check that device-code login is enabled in ChatGPT settings.', { error:true, retry:true });
  } catch (error) {
    if (id !== flow) return;
    dialogMessage(error.message, { error:true });
    timer = setTimeout(() => poll(id), 4000);
  }
}
async function startLogin() {
  if (busy || flow) return;
  demo = false; clearCode(); ui.copy.disabled = false; ui.cancel.textContent = 'Cancel';
  ui['dialog-title'].textContent = 'Sign in to ChatGPT';
  ui['dialog-description'].textContent = 'Enter the one-time code on OpenAI’s page. Craft will finish connecting automatically.';
  dialogMessage('Requesting a device code…', { loading:true });
  if (!dialog.open) dialog.showModal();
  busyState(true);
  try {
    const pending = await request('start');
    flow = pending.id; ui['device-code'].textContent = pending.userCode; ui['code-well'].hidden = false;
    ui.verify.href = pending.verificationUrl; ui.verify.hidden = false; ui.verify.focus();
    dialogMessage('Waiting for you to finish in your browser…', { loading:true });
    void poll(flow);
  } catch (error) { dialogMessage(error.message, { error:true, retry:true }); }
  finally { busyState(false); }
}
async function closeDialog() {
  if (busy) return;
  if (flow && !demo) {
    busyState(true);
    try {
      const result = await request('cancel', flow);
      if (result.status === 'connected') await loadAccount();
    } catch (error) { dialogMessage(error.message, { error:true }); return; }
    finally { busyState(false); }
  }
  clearCode(); dialog.close();
}
ui.start.addEventListener('click', startLogin);
ui['try-again'].addEventListener('click', startLogin);
ui.cancel.addEventListener('click', closeDialog);
ui['close-dialog'].addEventListener('click', closeDialog);
dialog.addEventListener('cancel', event => { event.preventDefault(); void closeDialog(); });
ui.copy.addEventListener('click', async () => {
  if (!flow || demo) return;
  try { await navigator.clipboard.writeText(ui['device-code'].textContent); ui.copy.textContent = 'Copied'; }
  catch { const range = document.createRange(); range.selectNodeContents(ui['device-code']); window.getSelection()?.removeAllRanges(); window.getSelection()?.addRange(range); ui.copy.textContent = 'Selected'; }
});
ui.preview.addEventListener('click', () => {
  demo = true; clearCode(); ui.copy.disabled = true; ui.cancel.textContent = 'Done';
  ui['dialog-title'].textContent = 'Sign in to ChatGPT';
  ui['dialog-description'].textContent = 'Preview only. Your connected ChatGPT account won’t be changed.';
  ui['device-code'].textContent = 'DEMO-CODE'; ui['code-well'].hidden = false;
  dialogMessage('In a real sign-in, Craft waits here for OpenAI.', { loading:true }); dialog.showModal();
});
ui.disconnect.addEventListener('click', async () => {
  if (!confirm('Disconnect the native Codex account in this staging pilot?')) return;
  try { showAccount((await request('disconnect')).account); } catch (error) { accountMessage(error.message, 'error'); }
});
async function loadAccount() {
  ui.retry.hidden = true; accountMessage('Checking connection…');
  try { showAccount((await request('account')).account); }
  catch (error) { accountMessage(error.message, 'error'); ui.retry.hidden = false; }
}
ui.retry.addEventListener('click', loadAccount);
void loadAccount();
</script></body></html>`
  return new Response(page, { headers: {
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
  } })
}
