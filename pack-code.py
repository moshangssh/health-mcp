#!/usr/bin/env python3
"""把项目代码打包成一个 XML 文件。所有参数来自根目录的 pack-code.json。"""

import json
import xml.etree.ElementTree as ET
from pathlib import Path

CONFIG = Path(__file__).parent / "pack-code.json"


def collect_files(root, extensions, exclude_dirs, exclude_files):
    files = []
    for path in sorted(root.rglob("*")):
        if not path.is_file():
            continue
        if path.suffix not in extensions:
            continue
        if path.name in exclude_files:
            continue
        if any(part in exclude_dirs for part in path.parts):
            continue
        files.append(path)
    return files


def main():
    cfg = json.loads(CONFIG.read_text(encoding="utf-8"))
    root = Path(cfg["source_dir"])

    codebase = ET.Element("codebase", {"root": str(root.resolve())})
    for path in collect_files(root, cfg["extensions"], cfg["exclude_dirs"], cfg["exclude_files"]):
        node = ET.SubElement(codebase, "file", {"path": path.relative_to(root).as_posix()})
        node.text = path.read_text(encoding="utf-8")

    tree = ET.ElementTree(codebase)
    ET.indent(tree, space="  ")
    tree.write(cfg["output"], encoding="utf-8", xml_declaration=True)
    print(f"{len(codebase)} files -> {cfg['output']}")


main()
