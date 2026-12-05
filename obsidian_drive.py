#!/usr/bin/env python3
"""CLI para gerenciar notas Markdown de um Vault do Obsidian no Google Drive.

Suporta dois modos:
1. Modo Ponte Web App (recomendado): quando OBSIDIAN_BRIDGE_URL e OBSIDIAN_BRIDGE_TOKEN
   estão definidos, comunica-se diretamente com o Google Apps Script Web App — enxergando
   todas as notas criadas pelo Obsidian, Gemini e Antigravity e mantendo .md e Google Docs
   espelhados automaticamente.
2. Modo gdrive CLI (fallback): usa a CLI `gdrive` local.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import subprocess
import tempfile
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

FOLDER_MIME = "application/vnd.google-apps.folder"
CONFIG_PATH = Path(__file__).resolve().parent / "vault_config.json"


def load_config() -> dict[str, Any]:
    if not CONFIG_PATH.exists():
        raise SystemExit(f"Arquivo de configuração não encontrado: {CONFIG_PATH}")
    return json.loads(CONFIG_PATH.read_text(encoding="utf-8"))


def normalize_note_path(note_path: str) -> list[str]:
    parts = [p for p in note_path.strip().strip("/").split("/") if p]
    if not parts:
        raise ValueError("Caminho da nota vazio.")
    if not parts[-1].endswith(".md"):
        parts[-1] = f"{parts[-1]}.md"
    return parts


def build_frontmatter(tags: list[str]) -> str:
    now = dt.datetime.now(dt.timezone.utc).astimezone().strftime("%Y-%m-%d %H:%M")
    lines = ["---", f"created: {now}", f"updated: {now}"]
    if tags:
        lines.append("tags:")
        for tag in tags:
            clean = tag.strip().lstrip("#")
            if clean:
                lines.append(f"  - {clean}")
    lines.append("---")
    lines.append("")
    return "\n".join(lines)


# ==================== Modo 1: Ponte Apps Script Web App ====================


def get_bridge_credentials() -> tuple[str, str] | None:
    url = os.environ.get("OBSIDIAN_BRIDGE_URL", "").strip()
    token = os.environ.get("OBSIDIAN_BRIDGE_TOKEN", "").strip()
    if url and token:
        return url, token
    return None


def call_bridge(payload: dict[str, Any]) -> dict[str, Any]:
    creds = get_bridge_credentials()
    if not creds:
        raise RuntimeError("OBSIDIAN_BRIDGE_URL e OBSIDIAN_BRIDGE_TOKEN não configurados.")
    url, token = creds
    body = json.dumps({"token": token, **payload}).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        headers={"Content-Type": "text/plain;charset=utf-8"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            raw = resp.read().decode("utf-8")
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"HTTP {exc.code} ao chamar ponte Apps Script: {detail}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"Falha de rede ao chamar ponte Apps Script: {exc.reason}") from exc

    data = json.loads(raw)
    if not data.get("ok"):
        raise RuntimeError(data.get("error") or f"Erro retornado pela ponte: {raw}")
    return data


def bridge_get_all_notes() -> list[dict[str, Any]]:
    res = call_bridge({"action": "pull_changes", "since": 0})
    return res.get("changes", [])


def bridge_cmd_ping() -> None:
    res = call_bridge({"action": "ping"})
    print(f"Conectado! Vault: {res.get('vaultName')} | Docs: {res.get('docsFolderName')}")


def bridge_cmd_list(args: argparse.Namespace) -> None:
    notes = bridge_get_all_notes()
    if not notes:
        print("(Vault vazio)")
        return
    if args.json:
        summary = [
            {
                "path": n["path"],
                "modifiedTime": n.get("modifiedTime"),
                "length": len(n.get("content", "")),
            }
            for n in sorted(notes, key=lambda x: x["path"].lower())
        ]
        print(json.dumps(summary, ensure_ascii=False, indent=2))
        return
    for n in sorted(notes, key=lambda x: x["path"].lower()):
        print(f"[NOTE] {n['path']}")


def bridge_cmd_read(args: argparse.Namespace) -> None:
    rel = "/".join(normalize_note_path(args.path))
    for n in bridge_get_all_notes():
        if n["path"].lower() == rel.lower():
            print(n.get("content", ""))
            return
    raise SystemExit(f"Nota não encontrada: {rel}")


def bridge_cmd_create(args: argparse.Namespace) -> None:
    rel = "/".join(normalize_note_path(args.path))
    if not args.overwrite:
        for n in bridge_get_all_notes():
            if n["path"].lower() == rel.lower():
                raise SystemExit(
                    f"A nota '{rel}' já existe. Use 'update', 'append' ou passe --overwrite."
                )

    body = args.content
    if args.file:
        body = Path(args.file).read_text(encoding="utf-8")
    if body is None:
        body = ""

    tags = [t for t in (args.tags or "").split(",") if t.strip()]
    if (args.frontmatter or tags) and not body.startswith("---\n"):
        body = build_frontmatter(tags) + body

    res = call_bridge({"action": "push_note", "path": rel, "content": body})
    print(f"Nota sincronizada (MD + Google Doc): {res.get('path')} (mdId: {res.get('mdId')}, docId: {res.get('docId')})")


def bridge_cmd_update(args: argparse.Namespace) -> None:
    rel = "/".join(normalize_note_path(args.path))
    body = args.content
    if args.file:
        body = Path(args.file).read_text(encoding="utf-8")
    if body is None:
        raise SystemExit("Informe --content ou --file.")

    res = call_bridge({"action": "push_note", "path": rel, "content": body})
    print(f"Nota atualizada (MD + Google Doc): {res.get('path')} (mdId: {res.get('mdId')}, docId: {res.get('docId')})")


def bridge_cmd_append(args: argparse.Namespace) -> None:
    rel = "/".join(normalize_note_path(args.path))
    addition = args.content
    if args.file:
        addition = Path(args.file).read_text(encoding="utf-8")
    if addition is None:
        raise SystemExit("Informe --content ou --file.")

    current = None
    for n in bridge_get_all_notes():
        if n["path"].lower() == rel.lower():
            current = n.get("content", "")
            break
    if current is None:
        raise SystemExit(f"Nota não encontrada: {rel}")

    sep = "\n\n" if current and not current.endswith("\n\n") else ""
    updated = f"{current}{sep}{addition}"
    res = call_bridge({"action": "push_note", "path": rel, "content": updated})
    print(f"Conteúdo adicionado (MD + Google Doc): {res.get('path')} (mdId: {res.get('mdId')}, docId: {res.get('docId')})")


def bridge_cmd_search(args: argparse.Namespace) -> None:
    query = args.query.lower()
    matches = []
    for n in bridge_get_all_notes():
        name_hit = query in n["path"].lower()
        content_hit = not name_hit and args.content and query in n.get("content", "").lower()
        if name_hit or content_hit:
            matches.append((n["path"], "nome" if name_hit else "conteúdo"))
    if not matches:
        print(f"Nenhuma nota encontrada para '{args.query}'.")
        return
    for path, where in sorted(matches):
        print(f"[{where}] {path}")


# ==================== Modo 2: Fallback gdrive CLI ====================


def run_gdrive(args: list[str], expect_json: bool = False) -> Any:
    cmd = ["gdrive", *args]
    if expect_json and "--json" not in cmd:
        cmd.append("--json")
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        err = proc.stderr.strip() or proc.stdout.strip()
        raise RuntimeError(f"Erro ao executar {' '.join(cmd)}: {err}")
    out = proc.stdout.strip()
    if expect_json:
        return json.loads(out) if out else []
    return out


def list_folder(folder_id: str) -> list[dict[str, Any]]:
    items = run_gdrive(["readonly", "ls", folder_id], expect_json=True)
    return items if isinstance(items, list) else []


def walk_vault(
    folder_id: str,
    prefix: str = "",
    include_hidden: bool = False,
) -> list[dict[str, Any]]:
    results: list[dict[str, Any]] = []
    for item in list_folder(folder_id):
        name = item["name"]
        if not include_hidden and name.startswith("."):
            continue
        rel_path = f"{prefix}/{name}" if prefix else name
        entry = {**item, "path": rel_path}
        results.append(entry)
        if item.get("mimeType") == FOLDER_MIME:
            results.extend(walk_vault(item["id"], rel_path, include_hidden=include_hidden))
    return results


def find_child(parent_id: str, name: str, mime_type: str | None = None) -> dict[str, Any] | None:
    for item in list_folder(parent_id):
        if item["name"] == name:
            if mime_type is None or item.get("mimeType") == mime_type:
                return item
    return None


def resolve_path(vault_id: str, parts: list[str], create_folders: bool = False) -> tuple[str, dict[str, Any] | None]:
    current_id = vault_id
    for folder_name in parts[:-1]:
        found = find_child(current_id, folder_name, mime_type=FOLDER_MIME)
        if found:
            current_id = found["id"]
        elif create_folders:
            out = run_gdrive(["mutate", "mkdir", folder_name, "--parent", current_id])
            created = find_child(current_id, folder_name, mime_type=FOLDER_MIME)
            if not created:
                raise RuntimeError(f"Não foi possível localizar a pasta criada '{folder_name}': {out}")
            current_id = created["id"]
        else:
            return current_id, None

    target = find_child(current_id, parts[-1])
    return current_id, target


def download_text(file_id: str) -> str:
    with tempfile.NamedTemporaryFile(suffix=".md", delete=False) as tmp:
        tmp_path = tmp.name
    try:
        run_gdrive(["readonly", "download", file_id, "--out", tmp_path])
        return Path(tmp_path).read_text(encoding="utf-8")
    finally:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)


def write_temp_file(filename: str, content: str) -> tuple[str, str]:
    tmp_dir = tempfile.mkdtemp(prefix="obsidian_drive_")
    file_path = os.path.join(tmp_dir, filename)
    Path(file_path).write_text(content, encoding="utf-8")
    return tmp_dir, file_path


def cleanup_temp(tmp_dir: str, file_path: str) -> None:
    if os.path.exists(file_path):
        os.remove(file_path)
    if os.path.exists(tmp_dir):
        os.rmdir(tmp_dir)


def gdrive_cmd_list(args: argparse.Namespace, vault_id: str) -> None:
    entries = walk_vault(vault_id, include_hidden=args.all)
    if not entries:
        print("(Vault vazio)")
        return
    for item in sorted(entries, key=lambda x: x["path"].lower()):
        kind = "DIR " if item.get("mimeType") == FOLDER_MIME else "NOTE"
        print(f"[{kind}] {item['path']}  (id: {item['id']})")


def gdrive_cmd_read(args: argparse.Namespace, vault_id: str) -> None:
    parts = normalize_note_path(args.path)
    _, target = resolve_path(vault_id, parts, create_folders=False)
    if not target:
        raise SystemExit(f"Nota não encontrada: {'/'.join(parts)}")
    print(download_text(target["id"]))


def gdrive_cmd_create(args: argparse.Namespace, vault_id: str) -> None:
    parts = normalize_note_path(args.path)
    parent_id, existing = resolve_path(vault_id, parts, create_folders=True)
    if existing and not args.overwrite:
        raise SystemExit(
            f"A nota '{'/'.join(parts)}' já existe (id: {existing['id']}). "
            "Use 'update', 'append' ou passe --overwrite."
        )

    body = args.content
    if args.file:
        body = Path(args.file).read_text(encoding="utf-8")
    if body is None:
        body = ""

    tags = [t for t in (args.tags or "").split(",") if t.strip()]
    if (args.frontmatter or tags) and not body.startswith("---\n"):
        body = build_frontmatter(tags) + body

    tmp_dir, file_path = write_temp_file(parts[-1], body)
    try:
        if existing:
            out = run_gdrive(["mutate", "update", existing["id"], file_path, "--mime-type", "text/markdown"])
            print(f"Nota atualizada: {'/'.join(parts)} (id: {existing['id']})\n{out}")
        else:
            out = run_gdrive(
                ["mutate", "upload", file_path, "--parent", parent_id, "--mime-type", "text/markdown"]
            )
            print(f"Nota criada: {'/'.join(parts)}\n{out}")
    finally:
        cleanup_temp(tmp_dir, file_path)


def gdrive_cmd_update(args: argparse.Namespace, vault_id: str) -> None:
    parts = normalize_note_path(args.path)
    _, existing = resolve_path(vault_id, parts, create_folders=False)
    if not existing:
        raise SystemExit(f"Nota não encontrada: {'/'.join(parts)}")

    body = args.content
    if args.file:
        body = Path(args.file).read_text(encoding="utf-8")
    if body is None:
        raise SystemExit("Informe --content ou --file.")

    tmp_dir, file_path = write_temp_file(parts[-1], body)
    try:
        out = run_gdrive(["mutate", "update", existing["id"], file_path, "--mime-type", "text/markdown"])
        print(f"Nota atualizada: {'/'.join(parts)} (id: {existing['id']})\n{out}")
    finally:
        cleanup_temp(tmp_dir, file_path)


def gdrive_cmd_append(args: argparse.Namespace, vault_id: str) -> None:
    parts = normalize_note_path(args.path)
    _, existing = resolve_path(vault_id, parts, create_folders=False)
    if not existing:
        raise SystemExit(f"Nota não encontrada: {'/'.join(parts)}")

    addition = args.content
    if args.file:
        addition = Path(args.file).read_text(encoding="utf-8")
    if addition is None:
        raise SystemExit("Informe --content ou --file.")

    current = download_text(existing["id"])
    sep = "\n\n" if current and not current.endswith("\n\n") else ""
    updated = f"{current}{sep}{addition}"

    tmp_dir, file_path = write_temp_file(parts[-1], updated)
    try:
        out = run_gdrive(["mutate", "update", existing["id"], file_path, "--mime-type", "text/markdown"])
        print(f"Conteúdo adicionado em: {'/'.join(parts)} (id: {existing['id']})\n{out}")
    finally:
        cleanup_temp(tmp_dir, file_path)


def gdrive_cmd_search(args: argparse.Namespace, vault_id: str) -> None:
    query = args.query.lower()
    entries = walk_vault(vault_id, include_hidden=False)
    matches = []
    for item in entries:
        if item.get("mimeType") == FOLDER_MIME or not item["name"].endswith(".md"):
            continue
        name_hit = query in item["path"].lower()
        content_hit = False
        if not name_hit and args.content:
            text = download_text(item["id"])
            content_hit = query in text.lower()
        if name_hit or content_hit:
            matches.append((item, "nome" if name_hit else "conteúdo"))

    if not matches:
        print(f"Nenhuma nota encontrada para '{args.query}'.")
        return
    for item, where in matches:
        print(f"[{where}] {item['path']}  (id: {item['id']})")


# ==================== CLI ====================


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Gerenciador de Vault Obsidian via Ponte Apps Script ou Google Drive")
    parser.add_argument("--vault-id", help="Sobrescreve o vault_folder_id do vault_config.json (modo gdrive)")
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("ping", help="Testa conexão com a ponte Apps Script Web App")

    p_list = sub.add_parser("list", help="Lista notas do Vault")
    p_list.add_argument("--all", action="store_true", help="Inclui ocultos (modo gdrive)")
    p_list.add_argument("--json", action="store_true", help="Saída em JSON (modo ponte)")

    p_read = sub.add_parser("read", help="Lê o conteúdo de uma nota")
    p_read.add_argument("path", help="Caminho relativo da nota (ex: Diario/2026-12-04.md)")

    p_create = sub.add_parser("create", help="Cria uma nova nota")
    p_create.add_argument("path", help="Caminho relativo da nota")
    p_create.add_argument("--content", help="Texto Markdown da nota")
    p_create.add_argument("--file", help="Arquivo local com o conteúdo da nota")
    p_create.add_argument("--tags", help="Tags separadas por vírgula (adiciona frontmatter YAML)")
    p_create.add_argument("--frontmatter", action="store_true", help="Adiciona frontmatter YAML com datas")
    p_create.add_argument("--overwrite", action="store_true", help="Sobrescreve se a nota já existir")

    p_update = sub.add_parser("update", help="Substitui o conteúdo de uma nota existente")
    p_update.add_argument("path", help="Caminho relativo da nota")
    p_update.add_argument("--content", help="Novo texto Markdown")
    p_update.add_argument("--file", help="Arquivo local com o novo conteúdo")

    p_append = sub.add_parser("append", help="Adiciona texto ao final de uma nota existente")
    p_append.add_argument("path", help="Caminho relativo da nota")
    p_append.add_argument("--content", help="Texto a adicionar")
    p_append.add_argument("--file", help="Arquivo local com o texto a adicionar")

    p_search = sub.add_parser("search", help="Busca notas no Vault")
    p_search.add_argument("query", help="Termo de busca")
    p_search.add_argument("--content", action="store_true", help="Busca também dentro do conteúdo das notas")

    return parser


def main() -> None:
    parser = build_parser()
    args = parser.parse_args()

    if get_bridge_credentials():
        if args.command == "ping":
            bridge_cmd_ping()
            return
        bridge_dispatch = {
            "list": bridge_cmd_list,
            "read": bridge_cmd_read,
            "create": bridge_cmd_create,
            "update": bridge_cmd_update,
            "append": bridge_cmd_append,
            "search": bridge_cmd_search,
        }
        bridge_dispatch[args.command](args)
        return

    if args.command == "ping":
        raise SystemExit("Defina OBSIDIAN_BRIDGE_URL e OBSIDIAN_BRIDGE_TOKEN para usar o modo ponte.")

    cfg = load_config()
    vault_id = args.vault_id or cfg["vault_folder_id"]
    gdrive_dispatch = {
        "list": gdrive_cmd_list,
        "read": gdrive_cmd_read,
        "create": gdrive_cmd_create,
        "update": gdrive_cmd_update,
        "append": gdrive_cmd_append,
        "search": gdrive_cmd_search,
    }
    gdrive_dispatch[args.command](args, vault_id)


if __name__ == "__main__":
    main()
