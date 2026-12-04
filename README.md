# Obsidian + Google Drive + Gemini + Antigravity

Sistema completo **event-driven** (sincroniza apenas quando um arquivo é criado ou alterado) integrado diretamente **dentro do aplicativo Obsidian** (Computador e Android).

## Arquitetura

- **Plugin nativo do Obsidian** (`obsidian-plugin/obsidian-drive-gemini-bridge/`):
  - Compatível com **Computador e Android** (`isDesktopOnly: false`).
  - Escuta eventos `create`, `modify` e `rename` do Vault com *debounce* configurável (padrão: 3s) e envia **somente o arquivo alterado**.
  - Puxa alterações feitas pelo **Gemini** ou **Antigravity** ao abrir o Obsidian ou sob demanda (ícone 🔄 na barra lateral / `Ctrl+P`).
- **Ponte Google Apps Script Web App** (`apps-script/Code.gs`):
  - Recebe a nota do Obsidian via `doPost` protegido por Token, grava o `.md` em `Atigravity/ObsidianVault` e espelha automaticamente como Google Doc em `Atigravity/Obsidian-Gemini-Docs` (preservando *frontmatter YAML*).
  - Sem polling periódico de 5 minutos.
- **CLI local para Antigravity** (`obsidian_drive.py`):
  - Permite listar, ler, criar, editar e buscar notas `.md` diretamente em `Atigravity/ObsidianVault`.

## Pastas no Google Drive

- **Obsidian (Markdown):** `Atigravity/ObsidianVault` (`1QgtbnwK09D9YDpNI7azXfQ22FQ4BJImK`)
- **Gemini (Google Docs):** `Atigravity/Obsidian-Gemini-Docs` (`1emcGAvppRyX09q0qQYEMZgDIyQaxNPV2`)

## Instalação

Siga o passo a passo completo em [`apps-script/SETUP.md`](apps-script/SETUP.md).

## Uso pelo Antigravity (`obsidian_drive.py`)

```bash
python3 obsidian_drive.py list
python3 obsidian_drive.py create "Inbox/Ideia.md" --content "# Minha Ideia" --tags "ideia"
python3 obsidian_drive.py read "Inbox/Ideia.md"
python3 obsidian_drive.py append "Inbox/Ideia.md" --content "## Atualização"
python3 obsidian_drive.py update "Inbox/Ideia.md" --content "# Texto revisado"
python3 obsidian_drive.py search "Ideia" --content
```
