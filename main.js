'use strict';
/*
 * Google Drive Sync (pessoal) — plugin do Obsidian
 * Sincronização bidirecional do cofre com uma pasta do Google Drive.
 * Funciona no computador, Android e iOS (usa requestUrl do Obsidian, sem CORS).
 * JavaScript puro: não precisa de build. Basta main.js + manifest.json + styles.css.
 */

const {
  Plugin, PluginSettingTab, Setting, Notice, Modal, requestUrl, TFile, Platform,
} = require('obsidian');

// ---------------------------------------------------------------------------
// Constantes
// ---------------------------------------------------------------------------
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DEVICE_URL = 'https://oauth2.googleapis.com/device/code';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const SCOPE_APP = 'https://www.googleapis.com/auth/drive.file';
const SCOPE_FULL = 'https://www.googleapis.com/auth/drive';
const SIMPLE_UPLOAD_LIMIT = 5 * 1024 * 1024; // acima disso usa upload resumível
const DIAG_FILE = '_gdrive-diagnostico.md';
const FILE_FIELDS = 'id,name,mimeType,md5Checksum,modifiedTime,size,parents';

const DEFAULT_SETTINGS = {
  clientId: '',
  clientSecret: '',
  authMode: 'device', // 'device' (só arquivos do plugin) | 'web' (acesso total, pasta existente)
  redirectUri: 'https://casojcode.github.io/Obsidian-gdrive-sync/oauth.html',
  pendingAuth: null, // { verifier, state } — sobrevive se o app for fechado durante a autorização
  refreshToken: '',
  accessToken: '',
  tokenExpiry: 0,
  remoteFolderName: 'Obsidian',
  remoteFolderId: '',
  autoSyncMinutes: 5,
  syncOnStartup: true,
  syncOnResume: true, // sincroniza quando o Obsidian volta para a tela
  syncAfterEditSeconds: 20, // envia alterações X segundos depois de parar de editar (0 desativa)
  excludes: '.trash/\n',
  syncState: {}, // caminho -> { id, md5, mtime, size }
  lastSync: 0,
};

const MIME_BY_EXT = {
  md: 'text/markdown', txt: 'text/plain', canvas: 'application/json', json: 'application/json',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  svg: 'image/svg+xml', pdf: 'application/pdf', mp3: 'audio/mpeg', m4a: 'audio/mp4',
  mp4: 'video/mp4', webm: 'video/webm', csv: 'text/csv', html: 'text/html',
};

// ---------------------------------------------------------------------------
// Utilitários
// ---------------------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const form = (obj) => Object.entries(obj)
  .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
const dirname = (p) => { const i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); };
const basename = (p) => { const i = p.lastIndexOf('/'); return i < 0 ? p : p.slice(i + 1); };
const joinPath = (a, b) => (a ? `${a}/${b}` : b);
const qEscape = (s) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
const mimeFor = (p) => MIME_BY_EXT[(p.split('.').pop() || '').toLowerCase()] || 'application/octet-stream';

function safeJson(resp) {
  try { return resp.json; } catch (e) { return null; }
}

function headerValue(headers, name) {
  if (!headers) return undefined;
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? headers[key] : undefined;
}

function bytesEqual(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  const x = new Uint8Array(a); const y = new Uint8Array(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

function concatBytes(parts) {
  const total = parts.reduce((n, p) => n + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(new Uint8Array(p), off); off += p.byteLength; }
  return out.buffer;
}

function b64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function makePkce() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return { verifier, challenge: b64url(new Uint8Array(digest)) };
}

function stamp() {
  const d = new Date();
  const z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}${z(d.getMinutes())}`;
}

// ---------------------------------------------------------------------------
// Cliente da API do Google Drive
// ---------------------------------------------------------------------------
class DriveClient {
  constructor(plugin) { this.plugin = plugin; }
  get s() { return this.plugin.settings; }

  async getToken(force = false) {
    if (!force && this.s.accessToken && Date.now() < this.s.tokenExpiry - 60000) return this.s.accessToken;
    if (!this.s.refreshToken) throw new Error('Não conectado ao Google Drive. Abra as configurações do plugin e clique em "Conectar".');
    const resp = await requestUrl({
      url: TOKEN_URL, method: 'POST', throw: false,
      contentType: 'application/x-www-form-urlencoded',
      body: form({
        client_id: this.s.clientId, client_secret: this.s.clientSecret,
        refresh_token: this.s.refreshToken, grant_type: 'refresh_token',
      }),
    });
    const j = safeJson(resp) || {};
    if (resp.status !== 200) {
      if (j.error === 'invalid_grant') {
        this.s.refreshToken = ''; this.s.accessToken = '';
        await this.plugin.saveSettings();
        throw new Error('A autorização do Google expirou ou foi revogada. Conecte novamente nas configurações.');
      }
      throw new Error(`Falha ao renovar token: ${j.error_description || j.error || resp.status}`);
    }
    this.s.accessToken = j.access_token;
    this.s.tokenExpiry = Date.now() + (j.expires_in || 3600) * 1000;
    if (j.refresh_token) this.s.refreshToken = j.refresh_token;
    await this.plugin.saveSettings();
    return this.s.accessToken;
  }

  /** Requisição autenticada com renovação de token e novas tentativas. */
  async req(opts, attempt = 0) {
    const token = await this.getToken(attempt > 0 && opts._authRetry);
    const resp = await requestUrl({
      url: opts.url, method: opts.method || 'GET', body: opts.body,
      contentType: opts.contentType, throw: false,
      headers: Object.assign({ Authorization: `Bearer ${token}` }, opts.headers || {}),
    });
    if (resp.status === 401 && !opts._authRetry) {
      return this.req(Object.assign({}, opts, { _authRetry: true }), attempt + 1);
    }
    if ((resp.status === 429 || resp.status >= 500 || (resp.status === 403 && /rate/i.test(resp.text || ''))) && attempt < 4) {
      await sleep(1000 * Math.pow(2, attempt) + Math.random() * 500);
      return this.req(opts, attempt + 1);
    }
    if (resp.status >= 400) {
      const j = safeJson(resp);
      const msg = (j && j.error && (j.error.message || j.error)) || resp.text || resp.status;
      const err = new Error(`Google Drive (${resp.status}): ${msg}`);
      err.status = resp.status;
      throw err;
    }
    return resp;
  }

  async getMeta(id) {
    const r = await this.req({ url: `${API}/files/${id}?fields=id,name,mimeType,trashed&supportsAllDrives=true` });
    return r.json;
  }

  async findFolder(name, parentId) {
    const q = `name='${qEscape(name)}' and mimeType='${FOLDER_MIME}' and '${parentId}' in parents and trashed=false`;
    const r = await this.req({ url: `${API}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=10` });
    const f = r.json.files || [];
    return f.length ? f[0].id : null;
  }

  async createFolder(name, parentId) {
    const r = await this.req({
      url: `${API}/files?fields=id&supportsAllDrives=true`, method: 'POST',
      contentType: 'application/json',
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId] }),
    });
    return r.json.id;
  }

  /** Lista recursivamente a árvore sob rootId.
   *  Retorna { files: Map(path->meta), folders: Map(path->id), skipped: [{path, reason}], requests } */
  async listTree(rootId) {
    const files = new Map();
    const folders = new Map([['', rootId]]);
    const pathOf = new Map([[rootId, '']]);
    const skipped = [];
    let queue = [rootId];
    let requests = 0;
    const fields = `nextPageToken,files(${FILE_FIELDS},shortcutDetails)`;
    const addFolder = (p, id) => {
      if (folders.has(p) || pathOf.has(id)) return false; // duplicada ou ciclo de atalhos
      folders.set(p, id); pathOf.set(id, p); return true;
    };
    while (queue.length) {
      const batch = queue.splice(0, 30);
      const next = [];
      const q = `(${batch.map((id) => `'${id}' in parents`).join(' or ')}) and trashed=false`;
      let pageToken = '';
      do {
        const url = `${API}/files?q=${encodeURIComponent(q)}&pageSize=1000&fields=${encodeURIComponent(fields)}`
          + `&supportsAllDrives=true&includeItemsFromAllDrives=true${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
        const r = await this.req({ url });
        requests++;
        for (const f of r.json.files || []) {
          const parent = (f.parents || []).find((id) => pathOf.has(id));
          if (parent === undefined) continue;
          const p = joinPath(pathOf.get(parent), f.name);
          if (f.name.includes('/')) { skipped.push({ path: p, reason: 'nome com "/"' }); continue; }
          if (f.mimeType === FOLDER_MIME) {
            if (addFolder(p, f.id)) next.push(f.id);
            else skipped.push({ path: p + '/', reason: 'pasta duplicada' });
          } else if (f.mimeType === 'application/vnd.google-apps.shortcut') {
            const sd = f.shortcutDetails || {};
            if (sd.targetMimeType === FOLDER_MIME && sd.targetId) {
              if (addFolder(p, sd.targetId)) next.push(sd.targetId);
              else skipped.push({ path: p + '/', reason: 'atalho de pasta duplicado' });
            } else {
              skipped.push({ path: p, reason: `atalho de arquivo (${sd.targetMimeType || '?'})` });
            }
          } else if (f.mimeType.startsWith('application/vnd.google-apps.')) {
            skipped.push({ path: p, reason: `arquivo nativo do Google (${f.mimeType.split('.').pop()})` });
          } else {
            const prev = files.get(p);
            if (!prev || (f.modifiedTime > prev.modifiedTime)) files.set(p, f);
            if (prev) skipped.push({ path: p, reason: 'nome duplicado na mesma pasta' });
          }
        }
        pageToken = r.json.nextPageToken || '';
      } while (pageToken);
      queue = queue.concat(next);
    }
    return { files, folders, skipped, requests };
  }

  async download(id) {
    const r = await this.req({ url: `${API}/files/${id}?alt=media&supportsAllDrives=true` });
    return r.arrayBuffer;
  }

  async create(name, parentId, data, mime) {
    const meta = { name, parents: [parentId], mimeType: mime };
    if (data.byteLength > SIMPLE_UPLOAD_LIMIT) {
      return this.resumable('POST', `${UPLOAD}/files?uploadType=resumable&fields=${FILE_FIELDS}&supportsAllDrives=true`, meta, data, mime);
    }
    const boundary = `obsidian${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
    const enc = new TextEncoder();
    const head = enc.encode(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`
      + `--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`,
    );
    const tail = enc.encode(`\r\n--${boundary}--`);
    const r = await this.req({
      url: `${UPLOAD}/files?uploadType=multipart&fields=${FILE_FIELDS}&supportsAllDrives=true`, method: 'POST',
      contentType: `multipart/related; boundary=${boundary}`,
      body: concatBytes([head.buffer, data, tail.buffer]),
    });
    return r.json;
  }

  async update(id, data, mime) {
    if (data.byteLength > SIMPLE_UPLOAD_LIMIT) {
      return this.resumable('PATCH', `${UPLOAD}/files/${id}?uploadType=resumable&fields=${FILE_FIELDS}&supportsAllDrives=true`, {}, data, mime);
    }
    const r = await this.req({
      url: `${UPLOAD}/files/${id}?uploadType=media&fields=${FILE_FIELDS}&supportsAllDrives=true`,
      method: 'PATCH', contentType: mime, body: data,
    });
    return r.json;
  }

  async resumable(method, url, meta, data, mime) {
    const init = await this.req({
      url, method, contentType: 'application/json; charset=UTF-8', body: JSON.stringify(meta),
      headers: { 'X-Upload-Content-Type': mime, 'X-Upload-Content-Length': String(data.byteLength) },
    });
    const location = headerValue(init.headers, 'location');
    if (!location) throw new Error('Upload resumível: o Google não retornou o endereço da sessão.');
    const r = await this.req({ url: location, method: 'PUT', contentType: mime, body: data });
    return r.json;
  }

  async trash(id) {
    await this.req({
      url: `${API}/files/${id}?supportsAllDrives=true`, method: 'PATCH',
      contentType: 'application/json', body: JSON.stringify({ trashed: true }),
    });
  }
}

// ---------------------------------------------------------------------------
// Janela de autorização por código (funciona em qualquer dispositivo)
// ---------------------------------------------------------------------------
class DeviceCodeModal extends Modal {
  constructor(app, info, onCancel) {
    super(app); this.info = info; this.onCancel = onCancel; this.done = false;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.addClass('gds-modal');
    contentEl.createEl('h2', { text: 'Conectar ao Google Drive' });
    contentEl.createEl('p', { text: '1. Abra esta página em qualquer navegador (celular ou computador):' });
    contentEl.createEl('p', { cls: 'gds-url', text: this.info.url });
    contentEl.createEl('p', { text: '2. Digite este código:' });
    contentEl.createEl('div', { cls: 'gds-code', text: this.info.code });
    contentEl.createEl('p', { cls: 'gds-hint', text: 'Esta janela fecha sozinha quando a autorização for concluída.' });
    const row = contentEl.createDiv({ cls: 'gds-buttons' });
    const copy = row.createEl('button', { text: 'Copiar código' });
    copy.onclick = async () => { await navigator.clipboard.writeText(this.info.code); new Notice('Código copiado'); };
    const open = row.createEl('button', { text: 'Abrir página', cls: 'mod-cta' });
    open.onclick = () => window.open(this.info.url);
  }

  onClose() {
    this.contentEl.empty();
    if (!this.done && this.onCancel) this.onCancel();
  }
}

class WebCodeModal extends Modal {
  constructor(app, url, onSubmit) { super(app); this.url = url; this.onSubmit = onSubmit; }

  onOpen() {
    const { contentEl } = this;
    contentEl.addClass('gds-modal');
    contentEl.createEl('h2', { text: 'Conectar ao Google Drive (acesso total)' });
    contentEl.createEl('p', { text: '1. Toque em "Abrir Google", entre na sua conta e autorize. '
      + 'Se aparecer "O Google não verificou este app", toque em Avançado → Acessar.' });
    contentEl.createEl('p', { text: '2. Na página final, toque em "Voltar ao Obsidian". Se não funcionar, '
      + 'copie o código mostrado (ou o endereço inteiro da página) e cole abaixo.' });
    const input = contentEl.createEl('input', { type: 'text', cls: 'gds-input', attr: { placeholder: 'Cole o código aqui' } });
    const row = contentEl.createDiv({ cls: 'gds-buttons' });
    row.createEl('button', { text: 'Abrir Google' }).onclick = () => window.open(this.url);
    const ok = row.createEl('button', { text: 'Concluir', cls: 'mod-cta' });
    ok.onclick = async () => { ok.disabled = true; const done = await this.onSubmit(input.value); if (!done) ok.disabled = false; };
    window.open(this.url);
  }

  onClose() { this.contentEl.empty(); }
}

class ConfirmModal extends Modal {
  constructor(app, title, message, onYes) { super(app); this.t = title; this.m = message; this.onYes = onYes; }
  onOpen() {
    const { contentEl } = this;
    contentEl.createEl('h2', { text: this.t });
    contentEl.createEl('p', { text: this.m });
    const row = contentEl.createDiv({ cls: 'gds-buttons' });
    row.createEl('button', { text: 'Cancelar' }).onclick = () => this.close();
    const ok = row.createEl('button', { text: 'Continuar', cls: 'mod-warning' });
    ok.onclick = () => { this.close(); this.onYes(); };
  }
  onClose() { this.contentEl.empty(); }
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------
module.exports = class GDriveSyncPlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    this.drive = new DriveClient(this);
    this.syncing = false;
    this.autoTimer = null;

    this.statusEl = this.addStatusBarItem();
    this.setStatus();

    this.addRibbonIcon('refresh-cw', 'Sincronizar com Google Drive', () => this.sync({ manual: true }));
    this.addCommand({ id: 'sync-now', name: 'Sincronizar agora', callback: () => this.sync({ manual: true }) });
    this.addCommand({
      id: 'sync-force', name: 'Sincronizar ignorando a trava de segurança contra exclusão em massa',
      callback: () => new ConfirmModal(this.app, 'Sincronização forçada',
        'Isso aplica todas as exclusões detectadas, mesmo que sejam muitas. Continue só se tiver certeza de que as exclusões são intencionais.',
        () => this.sync({ manual: true, force: true })).open(),
    });

    this.addCommand({ id: 'diagnostics', name: 'Gerar relatório de diagnóstico', callback: () => this.diagnose() });
    this.lastErrors = [];

    this.addSettingTab(new GDriveSettingTab(this.app, this));
    this.setupAutoSync();

    // Retorno da página de autorização: obsidian://gdrive-sync-auth?code=...&state=...
    this.registerObsidianProtocolHandler('gdrive-sync-auth', (params) => {
      if (params.error) { new Notice(`Autorização negada: ${params.error}`); return; }
      this.finishWebAuth(params.code || '', params.state);
    });

    this.app.workspace.onLayoutReady(() => {
      this.registerSyncTriggers();
      if (this.settings.syncOnStartup && this.settings.refreshToken) {
        setTimeout(() => this.sync({ manual: false }), 3000);
      }
    });
  }

  onunload() {
    if (this.autoTimer) window.clearInterval(this.autoTimer);
    if (this.editTimer) window.clearTimeout(this.editTimer);
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    if (!this.settings.syncState) this.settings.syncState = {};
    if (this.settings.authMode === 'full') this.settings.authMode = 'web';
  }

  /** Sincroniza ao voltar para o app e alguns segundos depois de cada edição. */
  registerSyncTriggers() {
    this.touched = new Set(); // caminhos alterados pela própria sincronização
    this.lastSyncAttempt = this.lastSyncAttempt || 0;
    const onChange = (file, oldPath) => {
      if (!this.settings.refreshToken || !file) return;
      const paths = [file.path, oldPath].filter(Boolean);
      if (paths.every((p) => this.isExcluded(p))) return;
      if (this.syncing) {
        if (paths.some((p) => !this.touched.has(p))) this.rerun = true; // edição do usuário durante a sincronização
        return;
      }
      this.scheduleEditSync();
    };
    this.registerEvent(this.app.vault.on('modify', (f) => onChange(f)));
    this.registerEvent(this.app.vault.on('create', (f) => onChange(f)));
    this.registerEvent(this.app.vault.on('delete', (f) => onChange(f)));
    this.registerEvent(this.app.vault.on('rename', (f, old) => onChange(f, old)));

    this.registerDomEvent(document, 'visibilitychange', () => {
      if (!this.settings.refreshToken) return;
      if (document.visibilityState === 'visible') {
        if (this.settings.syncOnResume && Date.now() - this.lastSyncAttempt > 30000) this.sync({ manual: false });
      } else if (this.editTimer) {
        // Saindo do app com edições pendentes: envia agora, antes de o sistema congelar o Obsidian.
        window.clearTimeout(this.editTimer); this.editTimer = null;
        this.sync({ manual: false });
      }
    });
  }

  scheduleEditSync() {
    const sec = Number(this.settings.syncAfterEditSeconds);
    if (!(sec > 0)) return;
    if (this.editTimer) window.clearTimeout(this.editTimer);
    this.editTimer = window.setTimeout(() => { this.editTimer = null; this.sync({ manual: false }); }, sec * 1000);
  }

  async saveSettings() { await this.saveData(this.settings); }

  setupAutoSync() {
    if (this.autoTimer) { window.clearInterval(this.autoTimer); this.autoTimer = null; }
    const m = Number(this.settings.autoSyncMinutes);
    if (m > 0) {
      this.autoTimer = window.setInterval(() => {
        if (this.settings.refreshToken) this.sync({ manual: false });
      }, m * 60000);
      this.registerInterval(this.autoTimer);
    }
  }

  setStatus(text) {
    if (!this.statusEl) return;
    if (text) { this.statusEl.setText(`GDrive: ${text}`); return; }
    if (!this.settings.refreshToken) { this.statusEl.setText('GDrive: desconectado'); return; }
    const t = this.settings.lastSync ? new Date(this.settings.lastSync).toLocaleTimeString().slice(0, 5) : '—';
    this.statusEl.setText(`GDrive: ${t}`);
  }

  // ------------------------- Autenticação -------------------------
  checkClient() {
    if (!this.settings.clientId || !this.settings.clientSecret) {
      new Notice('Preencha o Client ID e o Client Secret primeiro (veja o LEIAME).');
      return false;
    }
    return true;
  }

  async saveTokens(j) {
    this.settings.accessToken = j.access_token;
    this.settings.tokenExpiry = Date.now() + (j.expires_in || 3600) * 1000;
    if (j.refresh_token) this.settings.refreshToken = j.refresh_token;
    await this.saveSettings();
    this.setStatus();
  }

  /** Fluxo de dispositivo: mostra um código, o usuário autoriza em qualquer navegador. */
  async connectDevice() {
    if (!this.checkClient()) return;
    const s = this.settings;
    const r = await requestUrl({
      url: DEVICE_URL, method: 'POST', throw: false, contentType: 'application/x-www-form-urlencoded',
      body: form({ client_id: s.clientId, scope: SCOPE_APP }),
    });
    const d = safeJson(r) || {};
    if (r.status !== 200) {
      new Notice(`Erro ao iniciar autorização: ${d.error_description || d.error || r.status}. `
        + 'Confira se o cliente OAuth é do tipo "TVs e dispositivos de entrada limitada".', 10000);
      return;
    }
    let cancelled = false;
    const modal = new DeviceCodeModal(this.app, {
      url: d.verification_url || d.verification_uri, code: d.user_code,
    }, () => { cancelled = true; });
    modal.open();

    let interval = (d.interval || 5) * 1000;
    const deadline = Date.now() + (d.expires_in || 1800) * 1000;
    while (!cancelled && Date.now() < deadline) {
      await sleep(interval);
      if (cancelled) break;
      const t = await requestUrl({
        url: TOKEN_URL, method: 'POST', throw: false, contentType: 'application/x-www-form-urlencoded',
        body: form({
          client_id: s.clientId, client_secret: s.clientSecret, device_code: d.device_code,
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        }),
      });
      const j = safeJson(t) || {};
      if (t.status === 200 && j.access_token) {
        await this.saveTokens(j);
        modal.done = true; modal.close();
        new Notice('Conectado ao Google Drive ✔');
        this.refreshSettingTab();
        return;
      }
      if (j.error === 'authorization_pending') continue;
      if (j.error === 'slow_down') { interval += 5000; continue; }
      modal.done = true; modal.close();
      new Notice(`Autorização não concluída: ${j.error_description || j.error || t.status}`, 8000);
      return;
    }
    if (!cancelled) { modal.done = true; modal.close(); new Notice('O código expirou. Tente conectar de novo.'); }
  }

  /** Fluxo de app de computador (loopback): acesso total ao Drive, permite usar pasta existente. */
  /** Fluxo web (cliente "Aplicativo da Web"): acesso total ao Drive, funciona no computador, tablet e celular. */
  async connectWeb() {
    if (!this.checkClient()) return;
    const s = this.settings;
    if (!s.redirectUri) { new Notice('Preencha o "Endereço de retorno" nas configurações.'); return; }
    const { verifier, challenge } = await makePkce();
    const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
    s.pendingAuth = { verifier, state };
    await this.saveSettings();
    const url = `${AUTH_URL}?${form({
      client_id: s.clientId, redirect_uri: s.redirectUri, response_type: 'code', scope: SCOPE_FULL,
      access_type: 'offline', prompt: 'consent', state,
      code_challenge: challenge, code_challenge_method: 'S256',
    })}`;
    if (this.authModal) this.authModal.close();
    this.authModal = new WebCodeModal(this.app, url, (text) => this.finishWebAuth(text));
    this.authModal.open();
  }

  /** Recebe o código (ou o endereço inteiro da página de retorno) e troca por tokens. */
  async finishWebAuth(input, stateHint) {
    const pa = this.settings.pendingAuth;
    if (!pa) { new Notice('Nenhuma conexão em andamento. Toque em "Conectar" de novo.'); return false; }
    let code = (input || '').trim();
    let state = stateHint;
    const m = code.match(/[?&#]code=([^&#]+)/);
    if (m) {
      const sm = code.match(/[?&#]state=([^&#]+)/);
      state = sm ? decodeURIComponent(sm[1]) : state;
      code = decodeURIComponent(m[1]);
    }
    if (!code) { new Notice('Cole o código mostrado na página de retorno.'); return false; }
    if (state && state !== pa.state) {
      new Notice('Este código é de uma tentativa anterior. Toque em "Conectar" de novo.', 8000);
      return false;
    }
    const s = this.settings;
    const t = await requestUrl({
      url: TOKEN_URL, method: 'POST', throw: false, contentType: 'application/x-www-form-urlencoded',
      body: form({
        client_id: s.clientId, client_secret: s.clientSecret, code, code_verifier: pa.verifier,
        redirect_uri: s.redirectUri, grant_type: 'authorization_code',
      }),
    });
    const j = safeJson(t) || {};
    if (t.status !== 200 || !j.access_token) {
      new Notice(`Falha na conexão: ${j.error_description || j.error || t.status}`, 10000);
      return false;
    }
    s.pendingAuth = null;
    await this.saveTokens(j);
    if (this.authModal) { this.authModal.close(); this.authModal = null; }
    new Notice('Conectado ao Google Drive (acesso total) ✔');
    this.refreshSettingTab();
    return true;
  }

  async disconnect() {
    Object.assign(this.settings, { refreshToken: '', accessToken: '', tokenExpiry: 0 });
    await this.saveSettings();
    this.setStatus();
  }

  exportConfig() {
    const s = this.settings;
    const payload = {
      clientId: s.clientId, clientSecret: s.clientSecret, refreshToken: s.refreshToken,
      authMode: s.authMode, redirectUri: s.redirectUri, remoteFolderName: s.remoteFolderName, remoteFolderId: s.remoteFolderId,
    };
    return 'GDS1:' + btoa(unescape(encodeURIComponent(JSON.stringify(payload))));
  }

  async importConfig(text) {
    const t = (text || '').trim();
    if (!t.startsWith('GDS1:')) throw new Error('Texto de configuração inválido.');
    const p = JSON.parse(decodeURIComponent(escape(atob(t.slice(5)))));
    Object.assign(this.settings, p, { accessToken: '', tokenExpiry: 0, syncState: {} });
    await this.saveSettings();
    this.setStatus();
  }

  // ------------------------- Sincronização -------------------------
  excludePatterns() {
    return (this.settings.excludes || '').split('\n').map((l) => l.trim()).filter(Boolean);
  }

  isExcluded(p) {
    if (p.startsWith('.obsidian/') || p === '.obsidian' || p === DIAG_FILE) return true;
    for (const pat of this.excludePatterns()) {
      if (pat.startsWith('*.')) { if (p.toLowerCase().endsWith(pat.slice(1).toLowerCase())) return true; continue; }
      const clean = pat.replace(/\/+$/, '');
      if (p === clean || p.startsWith(clean + '/')) return true;
    }
    return false;
  }

  async ensureRoot() {
    const s = this.settings;
    if (s.remoteFolderId) {
      let meta;
      try { meta = await this.drive.getMeta(s.remoteFolderId); } catch (e) {
        if (e.status === 404) throw new Error('A pasta remota configurada não foi encontrada no Drive. Limpe o campo "ID da pasta" ou informe outro.');
        throw e;
      }
      if (meta.trashed) throw new Error('A pasta remota está na lixeira do Drive. Restaure-a ou limpe o campo "ID da pasta".');
      return s.remoteFolderId;
    }
    const name = (s.remoteFolderName || 'Obsidian').trim();
    let id = await this.drive.findFolder(name, 'root');
    if (!id) id = await this.drive.createFolder(name, 'root');
    s.remoteFolderId = id;
    await this.saveSettings();
    return id;
  }

  async ensureRemoteFolder(dir) {
    if (this.folderIds.has(dir)) return this.folderIds.get(dir);
    const parentId = await this.ensureRemoteFolder(dirname(dir));
    const id = await this.drive.createFolder(basename(dir), parentId);
    this.folderIds.set(dir, id);
    return id;
  }

  async ensureLocalFolder(dir) {
    if (!dir) return;
    const parts = dir.split('/');
    let cur = '';
    for (const part of parts) {
      cur = joinPath(cur, part);
      if (!this.app.vault.getAbstractFileByPath(cur)) {
        try { await this.app.vault.createFolder(cur); } catch (e) { /* já existe */ }
      }
    }
  }

  async writeLocal(p, data) {
    if (this.touched) this.touched.add(p);
    const f = this.app.vault.getAbstractFileByPath(p);
    if (f instanceof TFile) await this.app.vault.modifyBinary(f, data);
    else { await this.ensureLocalFolder(dirname(p)); await this.app.vault.createBinary(p, data); }
    return this.app.vault.adapter.stat(p);
  }

  record(p, meta, stat) {
    this.settings.syncState[p] = { id: meta.id, md5: meta.md5Checksum, mtime: stat.mtime, size: stat.size };
  }

  conflictPath(p) {
    const dir = dirname(p); const name = basename(p);
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    const who = Platform.isMobile ? 'celular' : 'computador';
    let candidate; let n = 0;
    do {
      candidate = joinPath(dir, `${stem} (conflito ${stamp()} ${who}${n ? ' ' + n : ''})${ext}`);
      n++;
    } while (this.app.vault.getAbstractFileByPath(candidate));
    return candidate;
  }

  decide(p, L, R, S) {
    const lChanged = L && S && (L.stat.mtime !== S.mtime || L.stat.size !== S.size);
    const rChanged = R && S && R.md5Checksum !== S.md5;
    if (L && R) {
      if (!S) return { type: 'compare' };
      if (lChanged && rChanged) return { type: 'conflict' };
      if (lChanged) return { type: 'upload' };
      if (rChanged) return { type: 'download' };
      if (S.id !== R.id) return { type: 'relink' };
      return null;
    }
    if (L && !R) return (!S || lChanged) ? { type: 'upload' } : { type: 'deleteLocal' };
    if (!L && R) return (!S || rChanged) ? { type: 'download' } : { type: 'deleteRemote' };
    return { type: 'forget' };
  }

  async execute(a, stats) {
    const { p, L, R } = a;
    const vault = this.app.vault;
    const state = this.settings.syncState;
    switch (a.type) {
      case 'upload': {
        const data = await vault.readBinary(L);
        const stat = await vault.adapter.stat(p);
        const meta = R
          ? await this.drive.update(R.id, data, mimeFor(p))
          : await this.drive.create(basename(p), await this.ensureRemoteFolder(dirname(p)), data, mimeFor(p));
        this.record(p, meta, stat); stats.up++;
        break;
      }
      case 'download': {
        const data = await this.drive.download(R.id);
        const stat = await this.writeLocal(p, data);
        this.record(p, R, stat); stats.down++;
        break;
      }
      case 'deleteLocal': {
        if (this.touched) this.touched.add(p);
        if (this.app.fileManager.trashFile) await this.app.fileManager.trashFile(L);
        else await vault.trash(L, true);
        delete state[p]; stats.delLocal++;
        break;
      }
      case 'deleteRemote': {
        await this.drive.trash(R.id);
        delete state[p]; stats.delRemote++;
        break;
      }
      case 'forget': delete state[p]; break;
      case 'relink': state[p].id = R.id; break;
      case 'compare':
      case 'conflict': {
        const remoteData = await this.drive.download(R.id);
        if (a.type === 'compare') {
          const localData = await vault.readBinary(L);
          if (bytesEqual(localData, remoteData)) { this.record(p, R, await vault.adapter.stat(p)); break; }
        }
        // Conflito: a versão remota fica no caminho original, a local vira uma cópia "(conflito …)".
        const copyPath = this.conflictPath(p);
        if (this.touched) { this.touched.add(p); this.touched.add(copyPath); }
        await vault.rename(L, copyPath);
        const stat = await this.writeLocal(p, remoteData);
        this.record(p, R, stat);
        const copyFile = vault.getAbstractFileByPath(copyPath);
        if (copyFile instanceof TFile) {
          const data = await vault.readBinary(copyFile);
          const cstat = await vault.adapter.stat(copyPath);
          const meta = await this.drive.create(basename(copyPath), await this.ensureRemoteFolder(dirname(copyPath)), data, mimeFor(copyPath));
          this.record(copyPath, meta, cstat);
        }
        stats.conflicts++; stats.conflictFiles.push(copyPath);
        break;
      }
      default: break;
    }
  }

  /** Gera uma nota com o que o plugin enxerga no Drive e no cofre, sem alterar nada. */
  async diagnose() {
    const n = new Notice('Gerando diagnóstico…', 0);
    const s = this.settings;
    const L = [`# Diagnóstico Google Drive Sync`, '', `- Data: ${new Date().toLocaleString()}`,
      `- Versão do plugin: ${this.manifest ? this.manifest.version : '?'}`,
      `- Plataforma: ${Platform.isMobile ? 'celular/tablet' : 'computador'}`,
      `- Modo: ${s.authMode}`, `- ID da pasta: ${s.remoteFolderId || '(vazio)'}`,
      `- Arquivos no histórico de sincronização: ${Object.keys(s.syncState).length}`];
    try {
      const token = await this.drive.getToken();
      const ti = await requestUrl({ url: `https://oauth2.googleapis.com/tokeninfo?access_token=${token}`, throw: false });
      L.push(`- Permissões concedidas: ${(safeJson(ti) || {}).scope || ti.status}`);
      const rootId = await this.ensureRoot();
      const meta = await this.drive.getMeta(rootId);
      L.push(`- Pasta remota: "${meta.name}"`);
      const { files, folders, skipped, requests } = await this.drive.listTree(rootId);
      L.push('', `## No Drive`, `- ${folders.size - 1} subpasta(s), ${files.size} arquivo(s), ${skipped.length} ignorado(s), ${requests} consulta(s)`, '');
      L.push('### Pastas');
      for (const p of [...folders.keys()].filter(Boolean).slice(0, 80)) L.push(`- ${p}/`);
      if (skipped.length) { L.push('', '### Ignorados'); for (const k of skipped.slice(0, 50)) L.push(`- ${k.path} — ${k.reason}`); }
      const local = this.app.vault.getFiles().filter((f) => !this.isExcluded(f.path));
      L.push('', `## No cofre`, `- ${local.length} arquivo(s)`);
      const notHere = [...files.keys()].filter((p) => !this.isExcluded(p) && !this.app.vault.getAbstractFileByPath(p));
      L.push(`- No Drive mas não no cofre: ${notHere.length}`);
      for (const p of notHere.slice(0, 20)) L.push(`  - ${p}`);
    } catch (e) {
      L.push('', `**Erro ao consultar o Drive:** ${e.message}`);
    }
    L.push('', '## Erros da última sincronização');
    if (this.lastErrors.length) for (const e of this.lastErrors.slice(0, 30)) L.push(`- ${e}`); else L.push('- nenhum');
    const text = L.join('\n');
    const f = this.app.vault.getAbstractFileByPath(DIAG_FILE);
    if (f instanceof TFile) await this.app.vault.modify(f, text); else await this.app.vault.create(DIAG_FILE, text);
    n.hide();
    const file = this.app.vault.getAbstractFileByPath(DIAG_FILE);
    if (file instanceof TFile) await this.app.workspace.getLeaf(true).openFile(file);
  }

  async sync({ manual = false, force = false } = {}) {
    if (this.syncing) {
      if (manual) new Notice('Uma sincronização já está em andamento.');
      this.rerun = true;
      return;
    }
    if (!this.settings.refreshToken) { if (manual) new Notice('Conecte ao Google Drive nas configurações do plugin.'); return; }
    this.syncing = true;
    this.rerun = false;
    this.lastErrors = [];
    this.lastSyncAttempt = Date.now();
    if (this.touched) this.touched.clear();
    if (this.editTimer) { window.clearTimeout(this.editTimer); this.editTimer = null; }
    this.setStatus('sincronizando…');
    const stats = { up: 0, down: 0, delLocal: 0, delRemote: 0, conflicts: 0, conflictFiles: [], errors: 0 };
    let progress = manual ? new Notice('Sincronizando com o Google Drive…', 0) : null;
    try {
      const rootId = await this.ensureRoot();
      const { files: remoteAll, folders } = await this.drive.listTree(rootId);
      this.folderIds = folders;

      const remote = new Map([...remoteAll].filter(([p]) => !this.isExcluded(p)));
      const local = new Map();
      for (const f of this.app.vault.getFiles()) if (!this.isExcluded(f.path)) local.set(f.path, f);
      const state = this.settings.syncState;
      const paths = new Set([...local.keys(), ...remote.keys(), ...Object.keys(state)]);

      const plan = [];
      for (const p of paths) {
        if (this.isExcluded(p)) { delete state[p]; continue; }
        const d = this.decide(p, local.get(p), remote.get(p), state[p]);
        if (d) plan.push(Object.assign(d, { p, L: local.get(p), R: remote.get(p) }));
      }

      // Trava de segurança contra exclusões em massa (ex.: pasta remota errada ou cofre ainda carregando)
      const dl = plan.filter((a) => a.type === 'deleteLocal').length;
      const dr = plan.filter((a) => a.type === 'deleteRemote').length;
      const tooMany = (n, total) => n > 5 && n > total * 0.5;
      if (!force && (tooMany(dl, local.size) || tooMany(dr, remote.size))) {
        new Notice(`Sincronização interrompida por segurança: ela apagaria ${dl} arquivo(s) local(is) e ${dr} no Drive. `
          + 'Se isso for intencional, use o comando "Sincronizar ignorando a trava de segurança".', 15000);
        return;
      }

      let done = 0;
      for (const a of plan) {
        try { await this.execute(a, stats); } catch (e) {
          stats.errors++; console.error(`[gdrive-sync] ${a.type} ${a.p}:`, e);
          this.lastErrors.push(`${a.type} ${a.p}: ${e.message}`);
        }
        done++;
        if (progress && plan.length > 5) progress.setMessage(`Sincronizando com o Google Drive… ${done}/${plan.length}`);
        if (done % 25 === 0) await this.saveSettings();
      }

      this.settings.lastSync = Date.now();
      await this.saveSettings();

      const changed = stats.up + stats.down + stats.delLocal + stats.delRemote + stats.conflicts;
      if (manual || changed || stats.errors) {
        const parts = [];
        if (stats.up) parts.push(`↑${stats.up} enviado(s)`);
        if (stats.down) parts.push(`↓${stats.down} baixado(s)`);
        if (stats.delLocal) parts.push(`${stats.delLocal} apagado(s) aqui`);
        if (stats.delRemote) parts.push(`${stats.delRemote} apagado(s) no Drive`);
        if (stats.conflicts) parts.push(`${stats.conflicts} conflito(s)`);
        if (stats.errors) parts.push(`${stats.errors} erro(s) — veja o console`);
        new Notice(`Google Drive: ${parts.length ? parts.join(', ') : 'tudo em dia ✔'}`, stats.conflicts || stats.errors ? 10000 : 4000);
        if (stats.conflicts) new Notice(`Cópias de conflito criadas:\n${stats.conflictFiles.join('\n')}`, 15000);
      }
    } catch (e) {
      console.error('[gdrive-sync]', e);
      this.lastErrors.push(`geral: ${e.message}`);
      new Notice(`Erro na sincronização: ${e.message}`, 10000);
    } finally {
      if (progress) progress.hide();
      this.syncing = false;
      this.setStatus();
      if (this.rerun) { this.rerun = false; window.setTimeout(() => this.sync({ manual: false }), 2000); }
    }
  }

  refreshSettingTab() { if (this.settingTab && this.settingTab.containerEl.isShown()) this.settingTab.display(); }
};

// ---------------------------------------------------------------------------
// Tela de configurações
// ---------------------------------------------------------------------------
class GDriveSettingTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; plugin.settingTab = this; }

  display() {
    const { containerEl } = this;
    const p = this.plugin; const s = p.settings;
    containerEl.empty();

    containerEl.createEl('h2', { text: 'Google Drive Sync' });
    const status = containerEl.createDiv({ cls: 'gds-status' });
    status.setText(s.refreshToken
      ? `✔ Conectado (${s.authMode === 'web' ? 'acesso total' : 'acesso só aos arquivos do plugin'})`
        + (s.lastSync ? ` — última sincronização: ${new Date(s.lastSync).toLocaleString()}` : '')
      : '✖ Não conectado');

    containerEl.createEl('h3', { text: '1. Credenciais do Google' });
    new Setting(containerEl).setName('Client ID').setDesc('Do Google Cloud Console (veja o LEIAME).')
      .addText((t) => t.setPlaceholder('xxxx.apps.googleusercontent.com').setValue(s.clientId)
        .onChange(async (v) => { s.clientId = v.trim(); await p.saveSettings(); }));
    new Setting(containerEl).setName('Client Secret')
      .addText((t) => { t.inputEl.type = 'password'; t.setValue(s.clientSecret)
        .onChange(async (v) => { s.clientSecret = v.trim(); await p.saveSettings(); }); });
    new Setting(containerEl).setName('Modo de acesso')
      .setDesc('Por código: o plugin só enxerga os arquivos que ele mesmo enviou (cliente "TVs e dispositivos de entrada limitada"). '
        + 'Acesso total: usa uma pasta que já existe no seu Drive (cliente "Aplicativo da Web"). Os dois funcionam no computador, tablet e celular.')
      .addDropdown((d) => d
        .addOption('device', 'Por código')
        .addOption('web', 'Acesso total (pasta existente)')
        .setValue(s.authMode)
        .onChange(async (v) => { s.authMode = v; await p.saveSettings(); this.display(); }));
    if (s.authMode === 'web') {
      new Setting(containerEl).setName('Endereço de retorno')
        .setDesc('Precisa ser idêntico ao "URI de redirecionamento autorizado" cadastrado no cliente do Google Cloud.')
        .addText((t) => t.setValue(s.redirectUri)
          .onChange(async (v) => { s.redirectUri = v.trim(); await p.saveSettings(); }));
    }

    new Setting(containerEl).setName(s.refreshToken ? 'Reconectar' : 'Conectar')
      .addButton((b) => b.setButtonText(s.refreshToken ? 'Reconectar' : 'Conectar').setCta()
        .onClick(() => (s.authMode === 'web' ? p.connectWeb() : p.connectDevice())))
      .addButton((b) => b.setButtonText('Desconectar').setDisabled(!s.refreshToken)
        .onClick(async () => { await p.disconnect(); this.display(); }));

    containerEl.createEl('h3', { text: '2. Pasta no Drive' });
    new Setting(containerEl).setName('Nome da pasta')
      .setDesc('Criada na raiz do seu Drive se não existir. Use o mesmo nome em todos os dispositivos.')
      .addText((t) => t.setValue(s.remoteFolderName)
        .onChange(async (v) => { s.remoteFolderName = v; s.remoteFolderId = ''; s.syncState = {}; await p.saveSettings(); }));
    new Setting(containerEl).setName('ID da pasta (opcional)')
      .setDesc('Para usar uma pasta existente (modo acesso total): cole o link da pasta do Drive (ou só o ID, a parte depois de /folders/).')
      .addText((t) => t.setValue(s.remoteFolderId)
        .onChange(async (v) => {
          const id = v.trim().replace(/^.*\/folders\//, '').replace(/[?#].*$/, '');
          if (id !== s.remoteFolderId) { s.remoteFolderId = id; s.syncState = {}; await p.saveSettings(); }
        }));

    containerEl.createEl('h3', { text: '3. Sincronização' });
    new Setting(containerEl).setName('Sincronizar automaticamente a cada (minutos)').setDesc('0 desativa.')
      .addText((t) => { t.inputEl.type = 'number'; t.setValue(String(s.autoSyncMinutes))
        .onChange(async (v) => { s.autoSyncMinutes = Math.max(0, Number(v) || 0); await p.saveSettings(); p.setupAutoSync(); }); });
    new Setting(containerEl).setName('Sincronizar ao abrir o Obsidian')
      .addToggle((t) => t.setValue(s.syncOnStartup).onChange(async (v) => { s.syncOnStartup = v; await p.saveSettings(); }));
    new Setting(containerEl).setName('Sincronizar ao voltar para o Obsidian')
      .setDesc('Baixa as novidades sempre que o app volta para a tela (ex.: depois de usar outro app no tablet).')
      .addToggle((t) => t.setValue(s.syncOnResume).onChange(async (v) => { s.syncOnResume = v; await p.saveSettings(); }));
    new Setting(containerEl).setName('Enviar alterações após editar (segundos)')
      .setDesc('Sincroniza esse tempo depois que você para de editar. Ao sair do app com edições pendentes, envia na hora. 0 desativa.')
      .addText((t) => { t.inputEl.type = 'number'; t.setValue(String(s.syncAfterEditSeconds))
        .onChange(async (v) => { s.syncAfterEditSeconds = Math.max(0, Number(v) || 0); await p.saveSettings(); }); });
    new Setting(containerEl).setName('Ignorar')
      .setDesc('Uma regra por linha: pasta/ , caminho/arquivo.md ou *.ext. A pasta .obsidian é sempre ignorada.')
      .addTextArea((t) => { t.inputEl.rows = 4; t.setValue(s.excludes)
        .onChange(async (v) => { s.excludes = v; await p.saveSettings(); }); });
    new Setting(containerEl).setName('Sincronizar agora')
      .addButton((b) => b.setButtonText('Sincronizar').setCta().onClick(() => p.sync({ manual: true })));

    containerEl.createEl('h3', { text: '4. Levar a configuração para outro dispositivo' });
    new Setting(containerEl).setName('Exportar')
      .setDesc('Copia credenciais + conexão como texto. Cole no outro dispositivo. Não compartilhe: dá acesso ao seu Drive.')
      .addButton((b) => b.setButtonText('Copiar configuração').setDisabled(!s.refreshToken).onClick(async () => {
        await navigator.clipboard.writeText(p.exportConfig()); new Notice('Configuração copiada');
      }));
    let importText = '';
    new Setting(containerEl).setName('Importar')
      .addText((t) => t.setPlaceholder('GDS1:…').onChange((v) => { importText = v; }))
      .addButton((b) => b.setButtonText('Importar').onClick(async () => {
        try { await p.importConfig(importText); new Notice('Configuração importada ✔'); this.display(); } catch (e) { new Notice(e.message); }
      }));

    containerEl.createEl('h3', { text: 'Avançado' });
    new Setting(containerEl).setName('Relatório de diagnóstico')
      .setDesc('Cria a nota _gdrive-diagnostico.md mostrando o que o plugin encontra no Drive. Não altera nada.')
      .addButton((b) => b.setButtonText('Gerar relatório').onClick(() => p.diagnose()));
    new Setting(containerEl).setName('Reiniciar estado de sincronização')
      .setDesc('Esquece o histórico. Na próxima sincronização os arquivos dos dois lados são comparados de novo; nada é apagado.')
      .addButton((b) => b.setButtonText('Reiniciar').setWarning().onClick(async () => {
        s.syncState = {}; await p.saveSettings(); new Notice('Estado reiniciado');
      }));
  }
}
