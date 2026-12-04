/**
 * Ponte Event-Driven: Obsidian Plugin <-> Google Drive (.md) <-> Google Docs (Gemini)
 *
 * Sincroniza APENAS quando um arquivo é criado ou alterado:
 * - Quando você cria/edita uma nota no Obsidian (PC ou Android), o plugin chama `doPost`
 *   com `action: "push_note"`, atualizando imediatamente o `.md` em `ObsidianVault` e
 *   o Google Doc correspondente em `Obsidian-Gemini-Docs`.
 * - Quando o Gemini ou o Antigravity cria/edita uma nota, o plugin chama `action: "pull_changes"`
 *   com `since` (timestamp) e recebe apenas os arquivos efetivamente criados ou modificados.
 *
 * Não requer gatilho de 5 minutos (zero polling desnecessário).
 */

const CONFIG = {
  OBSIDIAN_VAULT_FOLDER_ID: '1QgtbnwK09D9YDpNI7azXfQ22FQ4BJImK',
  GEMINI_DOCS_FOLDER_ID: '1emcGAvppRyX09q0qQYEMZgDIyQaxNPV2',
  STATE_PROPERTY_KEY: 'OBSIDIAN_GEMINI_SYNC_STATE_V2',
  TOKEN_PROPERTY_KEY: 'OBSIDIAN_BRIDGE_SECRET_TOKEN',
  TIMESTAMP_TOLERANCE_MS: 3000,
  IGNORED_PREFIXES: ['.'],
};

const DOC_MIME = 'application/vnd.google-apps.document';
const MD_MIME = 'text/markdown';

// ==================== Setup de Segurança ====================

/**
 * Execute esta função UMA VEZ no editor do Apps Script para gerar o Token de segurança.
 * Copie o token exibido no Registro de execução e cole nas configurações do plugin no Obsidian.
 */
function configurarTokenSeguranca() {
  const props = PropertiesService.getScriptProperties();
  let token = props.getProperty(CONFIG.TOKEN_PROPERTY_KEY);
  if (!token) {
    token = 'obs_' + Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '').slice(0, 12);
    props.setProperty(CONFIG.TOKEN_PROPERTY_KEY, token);
  }
  Logger.log('=== TOKEN DE SEGURANÇA DO PLUGIN OBSIDIAN ===');
  Logger.log(token);
  Logger.log('=============================================');
  return token;
}

/**
 * Gera um novo token (revoga o anterior).
 */
function regenerarTokenSeguranca() {
  PropertiesService.getScriptProperties().deleteProperty(CONFIG.TOKEN_PROPERTY_KEY);
  return configurarTokenSeguranca();
}

// ==================== Web App Endpoints ====================

function doGet() {
  return jsonResponse_({
    ok: true,
    service: 'Obsidian Drive & Gemini Bridge',
    mode: 'event-driven',
    serverTime: Date.now(),
  });
}

function doPost(e) {
  try {
    const rawBody = e && e.postData && e.postData.contents ? e.postData.contents : '{}';
    const payload = JSON.parse(rawBody);

    const expectedToken = PropertiesService.getScriptProperties().getProperty(CONFIG.TOKEN_PROPERTY_KEY);
    if (!expectedToken) {
      return jsonResponse_({
        ok: false,
        error: 'Token não configurado no Apps Script. Execute configurarTokenSeguranca() primeiro.',
      });
    }
    if (!payload.token || payload.token !== expectedToken) {
      return jsonResponse_({ ok: false, error: 'Token inválido ou ausente.' });
    }

    const action = payload.action;
    if (action === 'ping') {
      const vault = DriveApp.getFolderById(CONFIG.OBSIDIAN_VAULT_FOLDER_ID);
      const docs = DriveApp.getFolderById(CONFIG.GEMINI_DOCS_FOLDER_ID);
      return jsonResponse_({
        ok: true,
        vaultName: vault.getName(),
        docsFolderName: docs.getName(),
        serverTime: Date.now(),
      });
    }

    if (action === 'push_note') {
      const result = handlePushNote_(payload.path, payload.content);
      return jsonResponse_(result);
    }

    if (action === 'pull_changes') {
      const since = Number(payload.since || 0);
      const result = handlePullChanges_(since);
      return jsonResponse_(result);
    }

    return jsonResponse_({ ok: false, error: 'Ação desconhecida: ' + action });
  } catch (err) {
    return jsonResponse_({ ok: false, error: err.message || String(err) });
  }
}

// ==================== Handlers Event-Driven ====================

/**
 * Chamado pelo plugin do Obsidian somente quando uma nota é criada ou modificada.
 * Atualiza/cria o `.md` no ObsidianVault E o Google Doc em Obsidian-Gemini-Docs.
 */
function handlePushNote_(rawPath, content) {
  if (!rawPath || typeof rawPath !== 'string') {
    throw new Error('Campo "path" obrigatório.');
  }
  const relKey = normalizeRelKey_(rawPath);
  const mdContent = typeof content === 'string' ? content : '';

  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const vaultRoot = DriveApp.getFolderById(CONFIG.OBSIDIAN_VAULT_FOLDER_ID);
    const docsRoot = DriveApp.getFolderById(CONFIG.GEMINI_DOCS_FOLDER_ID);
    const state = loadState_();

    // 1. Cria ou atualiza o arquivo .md em ObsidianVault
    const { parentFolder: mdParent, baseName } = ensureParentAndName_(vaultRoot, relKey);
    const mdFilename = baseName + '.md';
    let mdFile = findFileInFolder_(mdParent, mdFilename);
    if (mdFile) {
      mdFile.setContent(mdContent);
      mdFile = DriveApp.getFileById(mdFile.getId());
    } else {
      mdFile = mdParent.createFile(mdFilename, mdContent, MD_MIME);
    }

    // 2. Cria ou atualiza o Google Doc espelhado em Obsidian-Gemini-Docs
    const { frontmatter, body } = splitFrontmatter_(mdContent);
    const { parentFolder: docParent } = ensureParentAndName_(docsRoot, relKey);
    let docFile = findGoogleDocInFolder_(docParent, baseName);
    let docId;
    if (docFile) {
      docId = docFile.getId();
      updateGoogleDocFromMarkdown_(docId, body);
      docFile = DriveApp.getFileById(docId);
    } else {
      docId = createGoogleDocFromMarkdown_(docParent.getId(), baseName, body);
      docFile = DriveApp.getFileById(docId);
    }

    const now = Date.now();
    state[relKey] = {
      mdId: mdFile.getId(),
      docId: docId,
      lastMdModified: mdFile.getLastUpdated().getTime(),
      lastDocModified: docFile.getLastUpdated().getTime(),
      frontmatter: frontmatter,
      lastSyncAt: now,
    };
    saveState_(state);

    return {
      ok: true,
      path: relKey + '.md',
      mdId: mdFile.getId(),
      docId: docId,
      serverTime: now,
    };
  } finally {
    lock.releaseLock();
  }
}

/**
 * Retorna APENAS arquivos criados ou modificados após `since` (pelo Gemini/Google Docs ou Antigravity).
 */
function handlePullChanges_(since) {
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const vaultRoot = DriveApp.getFolderById(CONFIG.OBSIDIAN_VAULT_FOLDER_ID);
    const docsRoot = DriveApp.getFolderById(CONFIG.GEMINI_DOCS_FOLDER_ID);
    const state = loadState_();
    let stateDirty = false;

    // 1. Verifica se algum Google Doc foi criado ou alterado no Obsidian-Gemini-Docs
    const docMap = collectGoogleDocs_(docsRoot, '');
    const mdMap = collectMarkdownFiles_(vaultRoot, '');

    Object.keys(docMap).forEach((relKey) => {
      const docFile = docMap[relKey];
      const docTime = docFile.getLastUpdated().getTime();
      const prev = state[relKey] || null;
      const docChanged = !prev || docTime > (prev.lastDocModified || 0) + CONFIG.TIMESTAMP_TOLERANCE_MS;

      if (!docChanged) return;

      // Converte somente o Google Doc que realmente mudou para .md no ObsidianVault
      let exportedMd = exportGoogleDocToMarkdown_(docFile.getId());
      let mdFile = mdMap[relKey] || null;
      const preservedFrontmatter =
        (prev && prev.frontmatter) ||
        (mdFile ? splitFrontmatter_(mdFile.getBlob().getDataAsString('UTF-8')).frontmatter : '');

      if (preservedFrontmatter && !exportedMd.trimStart().startsWith('---\n')) {
        exportedMd = preservedFrontmatter + '\n' + exportedMd.replace(/^\n+/, '');
      }

      if (mdFile) {
        mdFile.setContent(exportedMd);
        mdFile = DriveApp.getFileById(mdFile.getId());
      } else {
        const { parentFolder, baseName } = ensureParentAndName_(vaultRoot, relKey);
        mdFile = parentFolder.createFile(baseName + '.md', exportedMd, MD_MIME);
        mdMap[relKey] = mdFile;
      }

      state[relKey] = {
        mdId: mdFile.getId(),
        docId: docFile.getId(),
        lastMdModified: mdFile.getLastUpdated().getTime(),
        lastDocModified: docTime,
        frontmatter: preservedFrontmatter,
        lastSyncAt: Date.now(),
      };
      stateDirty = true;
    });

    // 2. Coleta apenas os .md criados ou alterados após `since` (vindos do Antigravity ou do Gemini)
    const changes = [];
    Object.keys(mdMap).forEach((relKey) => {
      const mdFile = mdMap[relKey];
      const mdTime = mdFile.getLastUpdated().getTime();
      const prev = state[relKey] || null;

      // Se o .md foi editado externamente (ex: Antigravity) e o Google Doc ainda não foi atualizado, espelha também
      const mdChangedSinceState = !prev || mdTime > (prev.lastMdModified || 0) + CONFIG.TIMESTAMP_TOLERANCE_MS;
      if (mdChangedSinceState) {
        const rawMd = mdFile.getBlob().getDataAsString('UTF-8');
        const { frontmatter, body } = splitFrontmatter_(rawMd);
        const { parentFolder: docParent, baseName } = ensureParentAndName_(docsRoot, relKey);
        let docFile = docMap[relKey] || findGoogleDocInFolder_(docParent, baseName);
        let docId;
        if (docFile) {
          docId = docFile.getId();
          updateGoogleDocFromMarkdown_(docId, body);
          docFile = DriveApp.getFileById(docId);
        } else {
          docId = createGoogleDocFromMarkdown_(docParent.getId(), baseName, body);
          docFile = DriveApp.getFileById(docId);
        }
        state[relKey] = {
          mdId: mdFile.getId(),
          docId: docId,
          lastMdModified: mdTime,
          lastDocModified: docFile.getLastUpdated().getTime(),
          frontmatter: frontmatter,
          lastSyncAt: Date.now(),
        };
        stateDirty = true;
      }

      if (since === 0 || mdTime > since) {
        changes.push({
          path: relKey + '.md',
          content: mdFile.getBlob().getDataAsString('UTF-8'),
          modifiedTime: mdTime,
        });
      }
    });

    if (stateDirty) {
      saveState_(state);
    }

    return {
      ok: true,
      serverTime: Date.now(),
      changes: changes,
    };
  } finally {
    lock.releaseLock();
  }
}

/**
 * Remove gatilhos periódicos antigos (caso tenha instalado anteriormente).
 */
function removerGatilhoAutomatico() {
  ScriptApp.getProjectTriggers().forEach((trigger) => {
    ScriptApp.deleteTrigger(trigger);
  });
  Logger.log('Todos os gatilhos periódicos foram removidos.');
}

// ==================== Helpers Internos ====================

function jsonResponse_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function normalizeRelKey_(rawPath) {
  const cleaned = rawPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleaned) throw new Error('Caminho inválido.');
  return cleaned.toLowerCase().endsWith('.md') ? cleaned.slice(0, -3) : cleaned;
}

function findFileInFolder_(folder, exactName) {
  const iter = folder.getFilesByName(exactName);
  return iter.hasNext() ? iter.next() : null;
}

function findGoogleDocInFolder_(folder, baseName) {
  const iter = folder.getFilesByName(baseName);
  while (iter.hasNext()) {
    const file = iter.next();
    if (file.getMimeType() === DOC_MIME) return file;
  }
  return null;
}

function collectMarkdownFiles_(folder, prefix) {
  const result = {};
  const files = folder.getFiles();
  while (files.hasNext()) {
    const file = files.next();
    const name = file.getName();
    if (shouldIgnore_(name) || !name.toLowerCase().endsWith('.md')) continue;
    const baseName = name.slice(0, -3);
    const key = prefix ? prefix + '/' + baseName : baseName;
    result[key] = file;
  }

  const subfolders = folder.getFolders();
  while (subfolders.hasNext()) {
    const sub = subfolders.next();
    const subName = sub.getName();
    if (shouldIgnore_(subName)) continue;
    const subPrefix = prefix ? prefix + '/' + subName : subName;
    Object.assign(result, collectMarkdownFiles_(sub, subPrefix));
  }
  return result;
}

function collectGoogleDocs_(folder, prefix) {
  const result = {};
  const files = folder.getFilesByType(DOC_MIME);
  while (files.hasNext()) {
    const file = files.next();
    const name = file.getName();
    if (shouldIgnore_(name)) continue;
    const cleanName = name.toLowerCase().endsWith('.md') ? name.slice(0, -3) : name;
    const key = prefix ? prefix + '/' + cleanName : cleanName;
    result[key] = file;
  }

  const subfolders = folder.getFolders();
  while (subfolders.hasNext()) {
    const sub = subfolders.next();
    const subName = sub.getName();
    if (shouldIgnore_(subName)) continue;
    const subPrefix = prefix ? prefix + '/' + subName : subName;
    Object.assign(result, collectGoogleDocs_(sub, subPrefix));
  }
  return result;
}

function ensureParentAndName_(rootFolder, relKey) {
  const parts = relKey.split('/');
  const baseName = parts.pop();
  let current = rootFolder;
  parts.forEach((folderName) => {
    const iter = current.getFoldersByName(folderName);
    current = iter.hasNext() ? iter.next() : current.createFolder(folderName);
  });
  return { parentFolder: current, baseName: baseName };
}

function splitFrontmatter_(markdown) {
  const normalized = markdown.replace(/\r\n/g, '\n');
  const match = normalized.match(/^---\n[\s\S]*?\n---(?:\n|$)/);
  if (!match) {
    return { frontmatter: '', body: normalized };
  }
  const frontmatter = match[0].trimEnd();
  const body = normalized.slice(match[0].length).replace(/^\n+/, '');
  return { frontmatter: frontmatter, body: body };
}

function shouldIgnore_(name) {
  return CONFIG.IGNORED_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function exportGoogleDocToMarkdown_(docId) {
  const url = 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(docId) + '/export?mimeType=text%2Fmarkdown';
  const resp = UrlFetchApp.fetch(url, {
    method: 'get',
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
    muteHttpExceptions: true,
  });
  if (resp.getResponseCode() !== 200) {
    throw new Error('Exportação Markdown falhou (HTTP ' + resp.getResponseCode() + '): ' + resp.getContentText());
  }
  return resp.getContentText('UTF-8');
}

function createGoogleDocFromMarkdown_(parentFolderId, title, markdownContent) {
  const metadata = {
    name: title,
    mimeType: DOC_MIME,
    parents: [parentFolderId],
  };
  const body = buildMultipartPayload_(metadata, markdownContent || ' ');
  const resp = UrlFetchApp.fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', {
    method: 'post',
    contentType: 'multipart/related; boundary=' + body.boundary,
    payload: body.payload,
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
    muteHttpExceptions: true,
  });
  if (resp.getResponseCode() !== 200) {
    throw new Error('Criação de Google Doc falhou (HTTP ' + resp.getResponseCode() + '): ' + resp.getContentText());
  }
  return JSON.parse(resp.getContentText()).id;
}

function updateGoogleDocFromMarkdown_(docId, markdownContent) {
  const metadata = { mimeType: DOC_MIME };
  const body = buildMultipartPayload_(metadata, markdownContent || ' ');
  const resp = UrlFetchApp.fetch(
    'https://www.googleapis.com/upload/drive/v3/files/' + encodeURIComponent(docId) + '?uploadType=multipart',
    {
      method: 'patch',
      contentType: 'multipart/related; boundary=' + body.boundary,
      payload: body.payload,
      headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
      muteHttpExceptions: true,
    }
  );
  if (resp.getResponseCode() !== 200) {
    throw new Error('Atualização de Google Doc falhou (HTTP ' + resp.getResponseCode() + '): ' + resp.getContentText());
  }
}

function buildMultipartPayload_(metadata, markdownContent) {
  const boundary = 'obsidian_bridge_' + Utilities.getUuid().replace(/-/g, '');
  const payload =
    '--' + boundary + '\r\n' +
    'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify(metadata) + '\r\n' +
    '--' + boundary + '\r\n' +
    'Content-Type: text/markdown; charset=UTF-8\r\n\r\n' +
    markdownContent + '\r\n' +
    '--' + boundary + '--';
  return { boundary: boundary, payload: payload };
}

function loadState_() {
  const raw = PropertiesService.getScriptProperties().getProperty(CONFIG.STATE_PROPERTY_KEY);
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (e) {
    return {};
  }
}

function saveState_(state) {
  PropertiesService.getScriptProperties().setProperty(CONFIG.STATE_PROPERTY_KEY, JSON.stringify(state));
}
