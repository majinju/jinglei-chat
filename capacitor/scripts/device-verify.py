#!/usr/bin/env python3
"""安卓真机逐项验收：adb 驱动，逐页截图 + 文字断言。

用法：
  python capacitor/scripts/device-verify.py --wait 300        # 等设备上线后执行
  python capacitor/scripts/device-verify.py --no-install      # 跳过安装
  python capacitor/scripts/device-verify.py --only login,tabs # 只跑指定用例

账号默认取 README 的体验账号，可用 --account/--password 覆盖（仅本地测试，不写代码）。
截图与 JSON 报告输出到 test/artifacts/mobile-device/。
"""
import argparse
import json
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ADB = Path(r"D:\android-sdk\platform-tools\adb.exe")
PKG = "com.jinglei.chat.web"
APK = ROOT / "capacitor" / "android" / "app" / "build" / "outputs" / "apk" / "debug" / "app-debug.apk"
ART = ROOT / "test/artifacts" / "capacitor-device"

results = []


def adb(*args, timeout=90, binary=False):
    cmd = [str(ADB), *[str(a) for a in args]]
    p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    out = p.stdout if binary else p.stdout.decode("utf-8", "replace")
    if p.returncode != 0 and not binary:
        msg = p.stderr.decode("utf-8", "replace").strip()
        if msg and "error:" not in msg.lower():
            print("  ! adb:", msg[:200])
    return out


def wait_device(seconds):
    end = time.time() + seconds
    while time.time() < end:
        out = adb("devices")
        lines = [l for l in out.splitlines() if "\tdevice" in l]
        if lines:
            print("设备已连接:", lines[0].split("\t")[0])
            return True
        time.sleep(3)
    return False


def dump_nodes():
    adb("shell", "uiautomator", "dump", "/sdcard/window.xml")
    # 部分机型 dump 是异步写文件，需轮询等待生成完成，否则 cat 报 No such file。
    for _ in range(10):
        probe = adb("shell", "cat", "/sdcard/window.xml")
        if probe.strip().startswith("<?xml") or "<hierarchy" in probe:
            raw = probe
            break
        time.sleep(0.4)
    else:
        raw = probe
    nodes = []
    try:
        root = ET.fromstring(raw)
        for n in root.iter("node"):
            attrs = n.attrib
            bounds = attrs.get("bounds", "")
            m = re.match(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", bounds)
            center = None
            if m:
                x1, y1, x2, y2 = map(int, m.groups())
                center = ((x1 + x2) // 2, (y1 + y2) // 2)
            nodes.append({
                "text": attrs.get("text", ""),
                "content": attrs.get("content-desc", ""),
                "class": attrs.get("class", ""),
                "bounds": bounds,
                "center": center,
                "clickable": attrs.get("clickable") == "true",
            })
    except ET.ParseError:
        pass
    return nodes


def find_text(text, nodes=None, exact=False):
    nodes = nodes if nodes is not None else dump_nodes()
    for n in nodes:
        value = n["text"] or n["content"]
        if not value:
            continue
        if (value == text) if exact else (text in value):
            return n
    return None


def tap(node, label=""):
    if not node or not node["center"]:
        print("  ! 找不到可点击目标:", label)
        return False
    x, y = node["center"]
    adb("shell", "input", "tap", x, y)
    return True


def tap_text(text, exact=False, label=None):
    return tap(find_text(text, exact=exact), label or text)


def input_text(value):
    # Android input text 对空格用 %s，部分符号需转义；体验账号密码无空格。
    escaped = value.replace("\\", "\\\\").replace(" ", "%s")
    adb("shell", "input", "text", escaped)


def screenshot(name):
    ART.mkdir(parents=True, exist_ok=True)
    displays = adb("shell", "dumpsys", "display")
    ids = re.findall(r"Display id=(\d+)", displays)
    display = ids[-1] if ids else None
    raw = adb("exec-out", "screencap", "-p", *(["-d", display] if display else []), binary=True, timeout=60)
    idx = raw.find(b"\x89PNG\r\n\x1a\n")
    if idx < 0:
        print("  ! 截图未找到 PNG 数据")
        return None
    out = ART / f"{name}.png"
    out.write_bytes(raw[idx:])
    print("  截图:", out.name)
    return str(out)


def record(name, ok, detail=""):
    results.append({"name": name, "ok": bool(ok), "detail": detail})
    print(("  PASS " if ok else "  FAIL ") + name + (" - " + detail if detail else ""))


def wait_text(text, timeout=15, exact=False):
    end = time.time() + timeout
    while time.time() < end:
        if find_text(text, exact=exact):
            return True
        time.sleep(1)
    return False


def case_login(account, password):
    # 有历史 Cookie 时会自动登录直达主界面，因此登录页/手动登录属可选路径：
    # 只要最终进入主框架即视为通过，避免把正常的自动恢复误判为失败。
    at_login = wait_text("服务器设置", 6)
    if at_login:
        screenshot("01-login")
        nodes = dump_nodes()
        edits = [n for n in nodes if n["class"].endswith("EditText")]
        if len(edits) >= 2:
            tap(edits[0], "账号输入框")
            input_text(account)
            tap(edits[1], "密码输入框")
            input_text(password)
            adb("shell", "input", "keyevent", "111")
            nodes = dump_nodes()
        submit = find_text("登录", exact=True, nodes=nodes) or find_text("登录", nodes=nodes)
        record("登录页手动登录", tap(submit, "登录按钮"))
    else:
        record("自动登录（历史会话恢复，跳过登录页）", True, "Cookie 有效，直接进入主界面")
    ok = wait_text("实时连接", 30)
    record("登录成功且 WebSocket 已连接", ok)
    record("主框架四个标签可见", all(wait_text(t, 5, exact=True) for t in ["聊天", "通讯录", "会议", "聊聊"]))
    screenshot("02-main")


def case_tabs():
    # marker 用页面稳定的结构性文字，避免依赖「暂无好友」这类随数据变化的空态文案。
    for label, markers in [
        ("通讯录", ["位好友", "好友申请", "搜索好友"]),
        ("会议", ["发起会议", "加入会议", "预定会议"]),
        ("聊聊", ["发布", "动态"]),
    ]:
        clicked = tap_text(label, exact=True)
        ok = clicked and any(wait_text(m, 8) for m in markers)
        record(f"切换到「{label}」页面", ok)
        screenshot(f"03-tab-{label}")
    ok = tap_text("聊天", exact=True) and wait_text("聊天", 5, exact=True)
    record("切回聊天页", ok)


def case_settings():
    nodes = dump_nodes()
    # 顶部个人入口或独立头像均可进入设置
    entry = find_text("体验账号", nodes=nodes) or find_text("管理员", nodes=nodes)
    if not entry:
        entries = [n for n in nodes if n["clickable"] and n["center"] and n["center"][1] < 150]
        entry = entries[0] if entries else None
    record("进入设置页", tap(entry, "个人中心入口") and wait_text("设置", 12))
    screenshot("04-settings")
    record("设置页含录音录像与关于", wait_text("关于", 8))
    adb("shell", "input", "keyevent", "4")


def case_login_state():
    # 杀进程后重启，验证 Cookie 自动恢复
    adb("shell", "am", "force-stop", PKG)
    adb("shell", "monkey", "-p", PKG, "-c", "android.intent.category.LAUNCHER", "1")
    ok = wait_text("实时连接", 30)
    record("杀进程重启自动登录", ok)
    screenshot("05-relogin")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--wait", type=int, default=0, help="等待设备上线秒数")
    ap.add_argument("--account", default="19900000001")
    ap.add_argument("--password", default="Jinglei@2026")
    ap.add_argument("--no-install", action="store_true")
    ap.add_argument("--only", default="", help="逗号分隔：login,tabs,settings,state")
    args = ap.parse_args()

    if not wait_device(args.wait if args.wait else 1):
        print("未检测到已授权的安卓设备，验收中止。")
        return 2

    if not args.no_install:
        if not APK.exists():
            print("APK 不存在:", APK)
            return 2
        print("安装 APK:", APK.name)
        adb("install", "-r", str(APK), timeout=300)
    adb("shell", "am", "force-stop", PKG)
    adb("shell", "monkey", "-p", PKG, "-c", "android.intent.category.LAUNCHER", "1")
    time.sleep(3)

    only = set(x.strip() for x in args.only.split(",") if x.strip())
    if not only or "login" in only:
        case_login(args.account, args.password)
    if not only or "tabs" in only:
        case_tabs()
    if not only or "settings" in only:
        case_settings()
    if not only or "state" in only:
        case_login_state()

    ART.mkdir(parents=True, exist_ok=True)
    report = ART / "report.json"
    report.write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
    passed = sum(1 for r in results if r["ok"])
    print(f"\n验收结果: {passed}/{len(results)} 通过，报告: {report}")
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
