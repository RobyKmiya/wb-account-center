"""生成桌面快捷方式（纯 Python 写 ShellLink 二进制，不用 COM）。

目标仍是原来的 WorkBuddy-Account-Center.cmd，只是换成自定义图标。
用法：python scripts/make-shortcut.py
"""
import struct
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DESKTOP = Path.home() / "Desktop"
TARGET = DESKTOP / "WorkBuddy-Account-Center.cmd"
ICON = ROOT / "assets" / "wb-account-center.ico"
LNK = DESKTOP / "WorkBuddy Account Center.lnk"

HAS_LINK_INFO = 0x00000002
HAS_NAME = 0x00000004
HAS_WORKING_DIR = 0x00000010
HAS_ICON = 0x00000040
IS_UNICODE = 0x00000080
FLAGS = HAS_LINK_INFO | HAS_NAME | HAS_WORKING_DIR | HAS_ICON | IS_UNICODE

CLSID = bytes.fromhex("0114020000000000c000000000000046")


def u16string(s: str) -> bytes:
    raw = s.encode("utf-16le")
    return struct.pack("<H", len(s)) + raw


def make_link() -> bytes:
    local_base = str(TARGET).encode("mbcs") + b"\0"
    suffix = b"\0"
    volume_label = b"\0"
    volume_id = struct.pack("<IIII", 16 + len(volume_label), 3, 0, 16) + volume_label

    header_size = 0x1C
    local_base_offset = header_size + len(volume_id)
    suffix_offset = local_base_offset + len(local_base)
    link_info_size = suffix_offset + len(suffix)
    link_info = struct.pack(
        "<IIIIIII",
        link_info_size,
        header_size,
        1,  # VolumeIDAndLocalBasePath
        header_size,  # VolumeIDOffset
        local_base_offset,
        0,  # CommonNetworkRelativeLinkOffset
        suffix_offset,
    ) + volume_id + local_base + suffix

    strings = (
        u16string("WorkBuddy Account Center")
        + u16string(str(DESKTOP))
        + u16string(f"{ICON},0")
    )
    header = struct.pack(
        "<I16sIIQQQIiIHHII",
        0x4C,
        CLSID,
        FLAGS,
        0,  # FileAttributes
        0, 0, 0,  # FILETIMEs
        0,  # FileSize
        0,  # IconIndex
        7,  # SW_SHOWMINNOACTIVE
        0,  # HotKey
        0,  # Reserved1
        0,  # Reserved2
        0,  # Reserved3
    )
    assert len(header) == 76, len(header)
    return header + link_info + strings + struct.pack("<I", 0)  # ExtraData terminal


def main():
    if not TARGET.exists():
        raise SystemExit(f"找不到启动脚本: {TARGET}")
    if not ICON.exists():
        raise SystemExit(f"找不到图标: {ICON}")
    LNK.write_bytes(make_link())
    print(f"wrote {LNK}")


if __name__ == "__main__":
    main()
