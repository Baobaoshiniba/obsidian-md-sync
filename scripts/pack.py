#!/usr/bin/env python3
"""打包 md-sync 插件。

用法：
    python3 scripts/pack.py

产物：~/Desktop/md-sync-<版本号>.zip

★ 为什么不用命令行的 zip：
  macOS 自带的 Info-ZIP 3.0 不给文件名写 UTF-8 标志位（general purpose
  bit 11），中文名「安装说明.md」到 Windows 解压出来是一串乱码。
  Python 的 zipfile 会正确设置这一位，跨平台都对。
  实测过：zip -v 确认该版本没有 -UN=UTF8 选项。

★ 为什么白名单而不是黑名单：
  data.json 里有访问令牌、本地目录映射、etag 记账 —— 给不得别人。
  用黑名单的话，以后目录里多一个 .env 或 backup/ 就会被顺手打进去。
  白名单只认下面这几样，多出来的东西进不来。
"""
import json
import os
import sys
import zipfile

# 仓库根目录 = 本脚本的上级目录
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.expanduser("~/Desktop")

# 白名单：只有这几样进包
FILES = ["manifest.json", "main.js", "styles.css", "安装说明.md"]

# 社区目录要求 Release 上必须挂这三个文件（独立附件，不是 zip）
RELEASE_ASSETS = ["main.js", "manifest.json", "styles.css"]

# 兜底：任何情况下都不许进包
FORBIDDEN = {"data.json", ".DS_Store", ".gitignore", "README.md"}


def main():
    with open(os.path.join(ROOT, "manifest.json"), encoding="utf-8") as f:
        manifest = json.load(f)
    version = manifest["version"]

    out_path = os.path.join(OUT_DIR, f"md-sync-{version}.zip")
    if os.path.exists(out_path):
        os.remove(out_path)

    # ── 打包前检查
    missing = [n for n in FILES if not os.path.exists(os.path.join(ROOT, n))]
    if missing:
        print("缺少文件，中止:", ", ".join(missing))
        return 1

    with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as z:
        # 目录条目，解压后直接得到 md-sync/ 文件夹
        zi = zipfile.ZipInfo("md-sync/")
        zi.external_attr = 0o40755 << 16
        z.writestr(zi, "")

        for name in FILES:
            assert os.path.basename(name) not in FORBIDDEN, "禁止打包: " + name
            z.write(os.path.join(ROOT, name), f"md-sync/{name}")

    # ── 校验
    with zipfile.ZipFile(out_path) as z:
        names = z.namelist()
        bad = z.testzip()

        print(f"版本     : {version}")
        print(f"压缩包   : {out_path}")
        print(f"大小     : {os.path.getsize(out_path) / 1024:.1f} KB")
        print(f"完整性   : {'OK' if bad is None else '损坏于 ' + bad}")
        print("\n内容:")
        for info in z.infolist():
            utf8 = "UTF-8" if info.flag_bits & 0x800 else "-"
            print(f"  {info.filename:<28} {info.file_size:>8} B  {utf8}")

        leaked = [n for n in names if os.path.basename(n) in FORBIDDEN]
        if leaked:
            print("\n!! 有不该打包的文件:", leaked)
            return 1

        cn = [n for n in names if any("\u4e00" <= c <= "\u9fff" for c in n)]
        print("\n没有 data.json / README.md    OK")
        print("中文文件名:", ", ".join(cn) if cn else "（无）")

    # ── 社区目录还要求把这三个文件单独挂到 Release 上
    print(f"\nRelease 需要单独上传的附件（tag 必须是 v{version}）：")
    for n in RELEASE_ASSETS:
        print(f"  {n}  {os.path.getsize(os.path.join(ROOT, n))} B")
    print(f"\n  gh release create v{version} \\")
    print(f"    {out_path} {' '.join(RELEASE_ASSETS)} \\")
    print(f'    --title "v{version}" --notes "..."')

    return 0


if __name__ == "__main__":
    sys.exit(main())
