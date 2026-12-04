#!/usr/bin/env python3
"""CLI para gerenciar notas Markdown de um Vault do Obsidian no Google Drive.

Usa a CLI oficial `gdrive` já autenticada no ambiente (sem credenciais extras).
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

FOLDER_MIME = "application/vnd.google-apps.folder"
CONFIG_PATH = Path(__file__).resolve().parent / "vault_config.json"


def load_config() -> dict[str, Any]:
    if not CONFIG_PATH.exists():
        raise SystemExit(f"Arquivo de configuração não encontrado: {CONFIG_PATH}")
    return json.loads(CONFIG_PATH.read_text(encoding="utf-8"))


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


def normalize_note_path(note_path: str) -> list[str]:
    parts = [p for p in note_path.strip().strip("/").split("/") if p]
    if not parts:
        raise ValueError("Caminho da nota vazio.")
    if not parts[-1].endswith(".md"):
        parts[-1] = f"{parts[-1]}.md"
    return parts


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
    """Retorna (parent_folder_id, file_item_or_None) para o caminho informado."""
    current_id = vault_id
    for folder_name in parts[:-1]:
        found = find_child(current_id, folder_name, mime_type=FOLDER_MIME)
        if found:
            current_id = found["id"]
        elif create_folders:
            out = run_gdrive(["mutate", "mkdir", folder_name, "--parent", current_id])
            # Re-lista para obter o ID de forma segura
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


def cmd_list(args: argparse.Namespace, vault_id: str) -> None:
    entries = walk_vault(vault_id, include_hidden=args.all)
    if not entries:
        print("(Vault vazio)")
        return
    for item in sorted(entries, key=lambda x: x["path"].lower()):
        kind = "DIR " if item.get("mimeType") == FOLDER_MIME else "NOTE"
        print(f"[{kind}] {item['path']}  (id: {item['id']})")


def cmd_read(args: argparse.Namespace, vault_id: str) -> None:
    parts = normalize_note_path(args.path)
    _, target = resolve_path(vault_id, parts, create_folders=False)
    if not target:
        raise SystemExit(f"Nota não encontrada: {'/'.join(parts)}")
    print(download_text(target["id"]))


def cmd_create(args: argparse.Namespace, vault_id: str) -> None:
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
    if args.frontmatter or tags:
        if not body.startswith("---\n"):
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


def cmd_update(args: argparse.Namespace, vault_id: str) -> None:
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


def cmd_append(args: argparse.Namespace, vault_id: str) -> None:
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


def cmd_search(args: argparse.Namespace, vault_id: str) -> None:
    query = args.query.lower()
    entries = walk_vault(vault_id, include_hidden=False)
    matches = []
    for item in entries:
        if item.get("mimeType") == FOLDER_MIME:
            continue
        if not item["name"].endswith(".md"):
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


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Gerenciador de Vault Obsidian via Google Drive")
    parser.add_argument("--vault-id", help="Sobrescreve o vault_folder_id do vault_config.json")
    sub = parser.add_subparsers(dest="command", required=True)

    p_list = sub.add_parser("list", help="Lista pastas e notas do Vault")
    p_list.add_argument("--all", action="store_true", help="Inclui pastas/arquivos ocultos (ex: .obsidian)")

    p_read = sub.add_parser("read", help="Lê o conteúdo de uma nota")
    p_read.add_argument("path", help="Caminho relativo da nota (ex: Diario/2026-12-04.md)")

    p_create = sub.add_parser("create", help="Cria uma nova nota (cria subpastas automaticamente)")
    p_create.add_argument("path", help="Caminho relativo da nota")
    p_create.add_argument("--content", help="Texto Markdown da nota")
    p_create.add_argument("--file", help="Arquivo local com o conteúdo da nota")
    p_create.add_argument("--tags", help="Tags separadas por vírgula (adiciona frontmatter YAML)")
    p_create.add_argument("--frontmatter", action="store_true", help="Adiciona frontmatter YAML com datas")
    p_create.add_argument("--overwrite", action="store_true", help="Sobrescreve se a nota já existir")

    p_update = sub.add_parser("update", help="Substitui o conteúdo de uma nota existente mantendo o ID")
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
    cfg = load_config()
    vault_id = args.vault_id or cfg["vault_folder_id"]

    dispatch = {
        "list": cmd_list,
        "read": cmd_read,
        "create": cmd_create,
        "update": cmd_update,
        "append": cmd_append,
        "search": cmd_search,
    }
    dispatch[args.command](args, vault_id)


if __name__ == "__main__":
    main()
