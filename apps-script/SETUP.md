# Instalação: Plugin Obsidian + Ponte Google Drive & Gemini (Event-Driven)

Este sistema sincroniza **apenas quando uma nota é criada ou modificada** (sem gatilho periódico de 5 minutos) e funciona diretamente **dentro do Obsidian** no **Computador** e no **Android**.

---

## Parte 1 — Publicar a ponte no Google Apps Script (~2 min)

1. Acesse **https://script.google.com** na sua conta Google e clique em **Novo projeto** (ex.: `Ponte Obsidian Gemini`).
2. Apague o código padrão e cole todo o conteúdo de `apps-script/Code.gs`.
3. *(Opcional)* Em **Configurações do projeto (⚙️)** → marque **Mostrar "appsscript.json"** → cole o conteúdo de `apps-script/appsscript.json`.
4. Salve (`Ctrl+S`).
5. Selecione a função **`configurarTokenSeguranca`** no topo e clique em **Executar**:
   - Autorize as permissões do Drive (**Revisar permissões → sua conta → Avançado → Acessar Ponte Obsidian Gemini → Permitir**).
   - Copie o **Token** exibido no Registro de execução (começa com `obs_...`).
6. Clique em **Implantar** (canto superior direito) → **Nova implantação**:
   - **Tipo:** **Aplicativo da Web** (*Web app*)
   - **Executar como:** **Eu** (*Me*)
   - **Quem pode acessar:** **Qualquer pessoa** (*Anyone*) — *(o acesso é protegido pelo seu Token secreto; sem ele o script recusa qualquer requisição)*.
   - Clique em **Implantar** e copie a **URL do app da Web** (`https://script.google.com/macros/s/.../exec`).

> Se você já tinha instalado um gatilho de 5 minutos antes, execute `removerGatilhoAutomatico` uma vez para desativá-lo.

---

## Parte 2 — Instalar o Plugin dentro do Obsidian (PC e Android)

1. Copie a pasta completa `obsidian-plugin/obsidian-drive-gemini-bridge/` (contendo `manifest.json`, `main.js` e `styles.css`) para dentro do seu Vault:
   - **Caminho:** `<SeuVault>/.obsidian/plugins/obsidian-drive-gemini-bridge/`
   - *(No Android, basta copiar essa pasta para `<SeuVault>/.obsidian/plugins/` usando o gerenciador de arquivos.)*
2. Abra o **Obsidian** → **Configurações (⚙️)** → **Plugins da comunidade**:
   - Se for a primeira vez, ative **Plugins da comunidade**.
   - Ative **Drive & Gemini Bridge**.
3. Ainda nas Configurações, abra **Drive & Gemini Bridge**:
   - Cole a **URL do Web App**
   - Cole o **Token de segurança** (`obs_...`)
   - Clique em **Testar** — deve aparecer `Conectado! Vault: ObsidianVault | Docs: Obsidian-Gemini-Docs`.
4. *(Primeira vez)* Clique em **Enviar todo o Vault** para subir suas notas existentes para o Drive e gerar os Google Docs correspondentes.

---

## Como funciona no dia a dia

- **Criou ou editou no Obsidian (PC ou Android):** após 3 segundos sem digitar, o plugin envia **apenas aquela nota** para o Google Drive (`ObsidianVault`) e atualiza automaticamente o Google Doc espelhado (`Obsidian-Gemini-Docs`), preservando o *frontmatter YAML*.
- **Criou ou editou no Gemini / Google Docs ou aqui no Antigravity:** ao abrir o Obsidian (ou ao clicar no ícone 🔄 na barra lateral esquerda), o plugin busca **apenas os arquivos criados ou alterados** desde a última sincronização e atualiza seu Vault local.
- **Vantagem extra:** você **não precisa mais de DriveSync ou FolderSync no Android** (nem de Google Drive para Desktop), pois o próprio plugin dentro do Obsidian faz toda a ponte!
