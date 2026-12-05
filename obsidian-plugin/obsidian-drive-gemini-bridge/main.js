/* Drive & Gemini Bridge - Obsidian Plugin (Desktop & Mobile) */
"use strict";

const { Plugin, PluginSettingTab, Setting, Notice, TFile, requestUrl } = require("obsidian");

const DEFAULT_SETTINGS = {
  webAppUrl: "",
  secretToken: "",
  autoPushOnChange: true,
  pullOnStartup: true,
  debounceSeconds: 3,
  ignoredFolders: ".obsidian, .trash",
  lastPullTime: 0,
};

class ObsidianDriveGeminiBridge extends Plugin {
  async onload() {
    await this.loadSettings();

    this.pendingTimers = new Map();
    this.suppressedPaths = new Set();
    this.isPulling = false;

    // Status bar (exibido apenas no Desktop)
    this.statusBarEl = this.addStatusBarItem();
    this.setStatus("Drive Bridge: pronto");

    // Botão na barra lateral esquerda (Desktop e Android)
    this.addRibbonIcon("refresh-cw", "Puxar alterações do Google Drive / Gemini", async () => {
      await this.pullChanges(true);
    });

    // Comandos na Command Palette (Ctrl+P / deslizar no mobile)
    this.addCommand({
      id: "pull-remote-changes",
      name: "Puxar alterações do Google Drive / Gemini",
      callback: async () => {
        await this.pullChanges(true);
      },
    });

    this.addCommand({
      id: "push-active-note",
      name: "Enviar nota atual para Google Drive / Gemini",
      callback: async () => {
        const active = this.app.workspace.getActiveFile();
        if (!active || !(active instanceof TFile) || active.extension !== "md") {
          new Notice("Abra uma nota Markdown (.md) para enviar.");
          return;
        }
        await this.pushFile(active, true);
      },
    });

    this.addCommand({
      id: "push-all-notes",
      name: "Enviar todas as notas do Vault (sincronização inicial)",
      callback: async () => {
        await this.pushAllNotes();
      },
    });

    // Aba de configurações dentro do Obsidian
    this.addSettingTab(new DriveGeminiSettingTab(this.app, this));

    // Aguarda o Vault terminar de indexar antes de escutar eventos de criação/alteração
    this.app.workspace.onLayoutReady(() => {
      this.registerEvent(
        this.app.vault.on("create", (file) => this.handleVaultChange(file, "create"))
      );
      this.registerEvent(
        this.app.vault.on("modify", (file) => this.handleVaultChange(file, "modify"))
      );
      this.registerEvent(
        this.app.vault.on("rename", (file) => this.handleVaultChange(file, "rename"))
      );

      if (this.settings.pullOnStartup && this.isConfigured()) {
        this.pullChanges(false);
      }
    });
  }

  onunload() {
    for (const timer of this.pendingTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingTimers.clear();
  }

  isConfigured() {
    return Boolean(this.settings.webAppUrl.trim() && this.settings.secretToken.trim());
  }

  setStatus(text) {
    if (this.statusBarEl) {
      this.statusBarEl.setText(text);
    }
  }

  shouldIgnorePath(filePath) {
    const ignored = this.settings.ignoredFolders
      .split(",")
      .map((s) => s.trim().replace(/^\/+|\/+$/g, ""))
      .filter(Boolean);

    const parts = filePath.split("/");
    if (parts.some((p) => p.startsWith("."))) return true;
    return ignored.some((folder) => filePath === folder || filePath.startsWith(folder + "/"));
  }

  handleVaultChange(file, eventType) {
    if (!this.settings.autoPushOnChange || !this.isConfigured()) return;
    if (!(file instanceof TFile) || file.extension !== "md") return;
    if (this.shouldIgnorePath(file.path)) return;
    if (this.suppressedPaths.has(file.path)) return;

    const existingTimer = this.pendingTimers.get(file.path);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }

    const delayMs = Math.max(1, Number(this.settings.debounceSeconds) || 3) * 1000;
    const timer = setTimeout(async () => {
      this.pendingTimers.delete(file.path);
      await this.pushFile(file, false);
    }, delayMs);

    this.pendingTimers.set(file.path, timer);
    this.setStatus(`Drive Bridge: aguardando (${eventType}) ${file.basename}`);
  }

  async callBridge(payload) {
    if (!this.isConfigured()) {
      throw new Error("Configure a URL do Web App e o Token nas configurações do plugin.");
    }

    const response = await requestUrl({
      url: this.settings.webAppUrl.trim(),
      method: "POST",
      contentType: "text/plain;charset=utf-8",
      body: JSON.stringify({
        token: this.settings.secretToken.trim(),
        ...payload,
      }),
    });

    if (response.status < 200 || response.status >= 300) {
      throw new Error(`HTTP ${response.status} ao comunicar com o Apps Script.`);
    }

    let data;
    try {
      data = response.json;
    } catch {
      data = JSON.parse(response.text);
    }

    if (!data || !data.ok) {
      throw new Error((data && data.error) || "Resposta inválida do Apps Script.");
    }
    return data;
  }

  async pushFile(file, showNotice) {
    try {
      this.setStatus(`Drive Bridge: enviando ${file.basename}...`);
      const content = await this.app.vault.read(file);
      const res = await this.callBridge({
        action: "push_note",
        path: file.path,
        content: content,
        modifiedTime: file.stat ? file.stat.mtime : Date.now(),
      });

      this.settings.lastPullTime = Math.max(this.settings.lastPullTime, res.serverTime || Date.now());
      await this.saveSettings();
      this.setStatus(`Drive Bridge: sincronizado (${file.basename})`);
      if (showNotice) {
        new Notice(`Nota sincronizada no Drive e Google Docs: ${file.path}`);
      }
      return { ok: true };
    } catch (err) {
      console.error("[Drive & Gemini Bridge] Erro ao enviar nota:", err);
      this.setStatus("Drive Bridge: erro no envio");
      if (showNotice) {
        new Notice(`Erro ao sincronizar ${file.basename}: ${err.message}`);
      }
      return { ok: false, error: err.message || String(err) };
    }
  }

  async pushAllNotes() {
    if (!this.isConfigured()) {
      new Notice("Configure a URL do Web App e o Token primeiro.");
      return;
    }
    const files = this.app.vault
      .getMarkdownFiles()
      .filter((f) => !this.shouldIgnorePath(f.path));

    if (files.length === 0) {
      new Notice("Nenhuma nota Markdown encontrada no Vault.");
      return;
    }

    new Notice(`Enviando ${files.length} nota(s) para o Google Drive e Google Docs...`);
    let okCount = 0;
    let firstError = "";
    for (const file of files) {
      const result = await this.pushFile(file, false);
      if (result.ok) {
        okCount++;
      } else if (!firstError) {
        firstError = `${file.basename}: ${result.error}`;
      }
    }
    if (okCount === files.length) {
      new Notice(`Sincronização inicial concluída: ${okCount}/${files.length} notas enviadas.`);
    } else {
      new Notice(
        `Sincronização terminou com erros: ${okCount}/${files.length} enviadas. Primeiro erro: ${firstError}`,
        10000
      );
    }
  }

  async pullChanges(showNotice) {
    if (this.isPulling) return;
    if (!this.isConfigured()) {
      if (showNotice) new Notice("Configure a URL do Web App e o Token nas configurações do plugin.");
      return;
    }

    this.isPulling = true;
    this.setStatus("Drive Bridge: buscando alterações...");
    try {
      const res = await this.callBridge({
        action: "pull_changes",
        since: this.settings.lastPullTime || 0,
      });

      const changes = Array.isArray(res.changes) ? res.changes : [];
      let applied = 0;

      for (const item of changes) {
        if (!item.path || this.shouldIgnorePath(item.path)) continue;
        await this.applyRemoteFile(item.path, item.content);
        applied++;
      }

      if (res.serverTime) {
        this.settings.lastPullTime = res.serverTime;
        await this.saveSettings();
      }

      this.setStatus(`Drive Bridge: ${applied} alteração(ões) recebida(s)`);
      if (showNotice) {
        if (applied === 0) {
          new Notice("Nenhuma alteração nova no Google Drive / Gemini.");
        } else {
          new Notice(`${applied} nota(s) atualizada(s) a partir do Google Drive / Gemini.`);
        }
      }
    } catch (err) {
      console.error("[Drive & Gemini Bridge] Erro ao buscar alterações:", err);
      this.setStatus("Drive Bridge: erro ao buscar");
      if (showNotice) {
        new Notice(`Erro ao buscar alterações: ${err.message}`);
      }
    } finally {
      this.isPulling = false;
    }
  }

  async applyRemoteFile(filePath, content) {
    this.suppressedPaths.add(filePath);
    try {
      await this.ensureParentFolders(filePath);
      const existing = this.app.vault.getAbstractFileByPath(filePath);
      if (existing instanceof TFile) {
        const current = await this.app.vault.read(existing);
        if (current !== content) {
          await this.app.vault.modify(existing, content);
        }
      } else {
        await this.app.vault.create(filePath, content);
      }
    } finally {
      // Mantém supressão por 1.5s para ignorar o evento local disparado pelo próprio pull
      setTimeout(() => this.suppressedPaths.delete(filePath), 1500);
    }
  }

  async ensureParentFolders(filePath) {
    const parts = filePath.split("/");
    parts.pop();
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      const existing = this.app.vault.getAbstractFileByPath(current);
      if (!existing) {
        await this.app.vault.createFolder(current);
      }
    }
  }

  async testConnection() {
    try {
      const res = await this.callBridge({ action: "ping" });
      new Notice(`Conectado! Vault: ${res.vaultName} | Docs: ${res.docsFolderName}`);
    } catch (err) {
      new Notice(`Falha na conexão: ${err.message}`);
    }
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }
}

class DriveGeminiSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "Drive & Gemini Bridge" });
    containerEl.createEl("p", {
      text: "Sincroniza notas apenas quando criadas ou modificadas com o Google Drive (.md) e Google Docs (Gemini).",
      cls: "drive-bridge-desc",
    });

    new Setting(containerEl)
      .setName("URL do Web App (Google Apps Script)")
      .setDesc("URL gerada ao implantar apps-script/Code.gs como Aplicativo da Web.")
      .addText((text) =>
        text
          .setPlaceholder("https://script.google.com/macros/s/.../exec")
          .setValue(this.plugin.settings.webAppUrl)
          .onChange(async (value) => {
            this.plugin.settings.webAppUrl = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Token de segurança")
      .setDesc("Token gerado pela função configurarTokenSeguranca() no Apps Script.")
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("obs_...")
          .setValue(this.plugin.settings.secretToken)
          .onChange(async (value) => {
            this.plugin.settings.secretToken = value.trim();
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("Enviar automaticamente ao criar ou editar")
      .setDesc("Envia apenas a nota criada/modificada para o Google Drive e Google Docs.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.autoPushOnChange).onChange(async (value) => {
          this.plugin.settings.autoPushOnChange = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Puxar alterações remotas ao abrir o Obsidian")
      .setDesc("Verifica uma vez ao abrir se o Gemini ou o Antigravity criou/editou alguma nota.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.pullOnStartup).onChange(async (value) => {
          this.plugin.settings.pullOnStartup = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Tempo de espera após digitar (segundos)")
      .setDesc("Aguarda você pausar a digitação antes de enviar a alteração (padrão: 3s).")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.debounceSeconds))
          .onChange(async (value) => {
            const parsed = Math.max(1, parseInt(value, 10) || 3);
            this.plugin.settings.debounceSeconds = parsed;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Pastas ignoradas")
      .setDesc("Separadas por vírgula (pastas iniciadas com ponto já são ignoradas automaticamente).")
      .addText((text) =>
        text
          .setPlaceholder(".obsidian, .trash")
          .setValue(this.plugin.settings.ignoredFolders)
          .onChange(async (value) => {
            this.plugin.settings.ignoredFolders = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Testar conexão")
      .setDesc("Valida a URL do Web App e o Token.")
      .addButton((btn) =>
        btn
          .setButtonText("Testar")
          .setCta()
          .onClick(async () => {
            await this.plugin.testConnection();
          })
      );

    new Setting(containerEl)
      .setName("Sincronização manual")
      .setDesc("Puxe alterações do Gemini/Antigravity ou faça o envio inicial de todas as notas.")
      .addButton((btn) =>
        btn.setButtonText("Puxar alterações").onClick(async () => {
          await this.plugin.pullChanges(true);
        })
      )
      .addButton((btn) =>
        btn.setButtonText("Enviar todo o Vault").onClick(async () => {
          await this.plugin.pushAllNotes();
        })
      );
  }
}

module.exports = ObsidianDriveGeminiBridge;
