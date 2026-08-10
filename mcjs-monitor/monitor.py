# -*- coding: utf-8 -*-
"""
mcjs / Eaglercraft 伺服器監控後端
--------------------------------
功能:
  1. 定時用 WebSocket 連線測試判斷伺服器「上線 / 下線」與延遲(ms)。
  2. 狀態改變時,自動通知:Discord Webhook + Windows 桌面通知 + 提示音。
  3. 開一個本機小 API(127.0.0.1:port),讓瀏覽器裡的 userscript HUD 讀取即時狀態。

只依賴:websocket-client、requests(見 requirements.txt)。
Windows 桌面通知(winotify)與提示音(winsound)是選用,沒有也能正常跑。
"""

import json
import os
import ssl
import sys
import time
import threading
import traceback
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# ---- 第三方套件(核心)----
try:
    import websocket  # websocket-client
    import requests
except ImportError:
    print("缺少必要套件,請先執行:  pip install -r requirements.txt")
    print("(或直接雙擊 start.bat 會自動安裝)")
    sys.exit(1)

# ---- Windows 選用功能(沒有就自動略過)----
try:
    from winotify import Notification, audio  # 桌面通知
    _HAS_WINOTIFY = True
except Exception:
    _HAS_WINOTIFY = False

try:
    import winsound  # 提示音(Windows 內建)
    _HAS_WINSOUND = True
except Exception:
    _HAS_WINSOUND = False


HERE = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(HERE, "config.json")

# 全域即時狀態,給本機 API 讀取
STATUS_LOCK = threading.Lock()
STATUS = {"servers": [], "updated_at": None, "players": 0, "events": []}

# 給 HTTP handler 讀設定用(main() 載入後填入)
CFG = {}


# 主控台若是 cp950 等舊編碼,印 emoji 會丟 UnicodeEncodeError。先試著轉成 UTF-8。
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass


def log(msg):
    line = f"[{datetime.now().strftime('%H:%M:%S')}] {msg}"
    try:
        print(line, flush=True)
    except UnicodeEncodeError:
        # 還是印不出來就把印不出的字元換掉,絕不讓 log 弄掛主流程
        enc = getattr(sys.stdout, "encoding", None) or "utf-8"
        print(line.encode(enc, "replace").decode(enc, "replace"), flush=True)


def load_config():
    with open(CONFIG_PATH, "r", encoding="utf-8") as f:
        return json.load(f)


# ------------------------------------------------------------------
# 伺服器連線測試
# ------------------------------------------------------------------
def check_server(url, timeout):
    """回傳 (是否上線, 延遲ms 或 None, 錯誤字串 或 None)。"""
    start = time.time()
    try:
        ws = websocket.create_connection(
            url,
            timeout=timeout,
            sslopt={"cert_reqs": ssl.CERT_NONE},  # 容忍自簽憑證,監控上/下線用
            origin="https://play.mcjs.cc",         # 有些伺服器會檢查 Origin
            header=["User-Agent: Mozilla/5.0 mcjs-monitor"],
        )
        latency = int((time.time() - start) * 1000)
        try:
            ws.close()
        except Exception:
            pass
        return True, latency, None
    except Exception as e:
        return False, None, f"{type(e).__name__}: {e}"


# ------------------------------------------------------------------
# 通知
# ------------------------------------------------------------------
def send_discord(webhook, name, is_up, latency, error):
    if not webhook:
        return
    if is_up:
        title = f"🟢 {name} 上線了"
        desc = f"延遲約 {latency} ms"
        color = 0x2ECC71
    else:
        title = f"🔴 {name} 下線 / 連不上"
        desc = f"原因:{error or '無回應'}"
        color = 0xE74C3C
    payload = {
        "embeds": [{
            "title": title,
            "description": desc,
            "color": color,
            "footer": {"text": "mcjs monitor"},
            "timestamp": datetime.utcnow().isoformat(),
        }]
    }
    try:
        requests.post(webhook, json=payload, timeout=10)
    except Exception as e:
        log(f"Discord 通知失敗:{e}")


def send_windows_toast(name, is_up, latency, error):
    if not _HAS_WINOTIFY:
        return
    try:
        if is_up:
            msg = f"{name} 上線(延遲 {latency} ms)"
        else:
            msg = f"{name} 下線:{error or '無回應'}"
        toast = Notification(
            app_id="mcjs monitor",
            title="伺服器狀態變更",
            msg=msg,
            duration="short",
        )
        try:
            toast.set_audio(audio.Default, loop=False)
        except Exception:
            pass
        toast.show()
    except Exception as e:
        log(f"Windows 通知失敗:{e}")


def play_down_sound():
    if _HAS_WINSOUND:
        try:
            winsound.MessageBeep(winsound.MB_ICONHAND)
        except Exception:
            pass


def notify(cfg, name, is_up, latency, error):
    if is_up:
        log(f"✅ {name} 上線,延遲 {latency} ms")
        if cfg.get("notify_on_up", True):
            send_discord(cfg.get("discord_webhook_url", ""), name, True, latency, error)
            if cfg.get("windows_toast", True):
                send_windows_toast(name, True, latency, error)
    else:
        log(f"❌ {name} 下線:{error}")
        if cfg.get("notify_on_down", True):
            send_discord(cfg.get("discord_webhook_url", ""), name, False, latency, error)
            if cfg.get("windows_toast", True):
                send_windows_toast(name, False, latency, error)
            if cfg.get("play_sound_on_down", True):
                play_down_sound()


# ------------------------------------------------------------------
# 本機狀態 API(給 userscript HUD 讀取)
# ------------------------------------------------------------------
class StatusHandler(BaseHTTPRequestHandler):
    def _send(self, code, body):
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Access-Control-Allow-Origin", "*")  # 允許 userscript 跨網域讀取
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()
        self.wfile.write(body.encode("utf-8"))

    def do_GET(self):
        if self.path.startswith("/status"):
            with STATUS_LOCK:
                body = json.dumps(STATUS, ensure_ascii=False)
            self._send(200, body)
        else:
            self._send(404, '{"error":"not found"}')

    def do_POST(self):
        """接收 userscript 回報的遊戲事件(玩家加入 / 離開 / 開關共享世界)。"""
        if not self.path.startswith("/event"):
            self._send(404, '{"error":"not found"}')
            return
        try:
            n = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(n) if n else b"{}"
            data = json.loads(raw.decode("utf-8"))
        except Exception as e:
            self._send(400, json.dumps({"error": f"bad json: {e}"}))
            return
        try:
            handle_game_event(data)
        except Exception:
            traceback.print_exc()
        self._send(200, '{"ok":true}')

    def do_OPTIONS(self):
        self._send(200, "{}")

    def log_message(self, *args):
        pass  # 不要洗版


# ------------------------------------------------------------------
# 遊戲事件(由瀏覽器裡的 userscript 送過來)
# ------------------------------------------------------------------
EVENT_STYLE = {
    "join":    ("🟢", "有人加入你的世界"),
    "leave":   ("🟡", "有人離開你的世界"),
    "share":   ("🛰️", "共享世界已開啟"),
    "unshare": ("⚫", "共享世界已關閉"),
}


def handle_game_event(data):
    kind = str(data.get("kind", "?"))
    text = str(data.get("text", ""))
    players = data.get("players")
    icon, title = EVENT_STYLE.get(kind, ("🔔", "遊戲事件"))

    # 先存狀態再輸出,確保就算顯示層出問題,事件本身也不會遺失
    with STATUS_LOCK:
        STATUS["events"].insert(0, {
            "kind": kind, "text": text,
            "at": datetime.now().strftime("%H:%M:%S"),
        })
        del STATUS["events"][20:]
        if isinstance(players, int):
            STATUS["players"] = players

    log(f"{icon} {title}:{text}")

    if not CFG.get("notify_game_events", True):
        return

    webhook = CFG.get("discord_webhook_url", "")
    if webhook:
        color = {"join": 0x2ECC71, "leave": 0xE0A030,
                 "share": 0x3498DB, "unshare": 0x777777}.get(kind, 0x9B59B6)
        payload = {"embeds": [{
            "title": f"{icon} {title}",
            "description": text or "-",
            "color": color,
            "footer": {"text": "mcjs monitor"},
            "timestamp": datetime.utcnow().isoformat(),
        }]}
        try:
            requests.post(webhook, json=payload, timeout=10)
        except Exception as e:
            log(f"Discord 通知失敗:{e}")

    if CFG.get("windows_toast", True) and _HAS_WINOTIFY:
        try:
            toast = Notification(app_id="mcjs monitor", title=title,
                                 msg=text or "-", duration="short")
            try:
                toast.set_audio(audio.Default, loop=False)
            except Exception:
                pass
            toast.show()
        except Exception as e:
            log(f"Windows 通知失敗:{e}")


class StatusServer(ThreadingHTTPServer):
    # Windows 上 SO_REUSEADDR 會讓第二個程序「綁得起來但收不到請求」,
    # 導致舊視窗還開著時,新開的這個看起來正常卻完全沒作用。關掉它才會明確報錯。
    allow_reuse_address = False


def start_api_server(port):
    try:
        server = StatusServer(("127.0.0.1", port), StatusHandler)
    except OSError as e:
        log(f"無法啟動本機 API(埠 {port}):{e}")
        log("多半是你已經有另一個監控視窗開著,請先把舊的關掉再重開。")
        sys.exit(1)
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()
    log(f"本機狀態 API 已啟動:http://127.0.0.1:{port}/status")


# ------------------------------------------------------------------
# 主迴圈
# ------------------------------------------------------------------
def main():
    global CFG
    try:
        cfg = load_config()
    except Exception as e:
        log(f"讀取 config.json 失敗:{e}")
        sys.exit(1)
    CFG = cfg

    servers = cfg.get("servers", [])
    if not servers:
        log("config.json 裡沒有任何伺服器,請先設定 servers。")
        sys.exit(1)

    interval = int(cfg.get("poll_interval_seconds", 30))
    timeout = int(cfg.get("connect_timeout_seconds", 8))
    port = int(cfg.get("local_api_port", 8765))

    start_api_server(port)

    log(f"開始監控 {len(servers)} 台伺服器,每 {interval} 秒檢查一次。按 Ctrl+C 結束。")

    last_state = {}  # name -> bool(is_up),None 表示尚未有基準

    # 啟動時的 Discord 開機訊息
    webhook = cfg.get("discord_webhook_url", "")
    if webhook:
        try:
            names = ", ".join(s.get("name", "?") for s in servers)
            requests.post(webhook, json={"content": f"🛰️ mcjs 監控啟動,監控中:{names}"}, timeout=10)
        except Exception:
            pass

    while True:
        snapshot = []
        for s in servers:
            name = s.get("name", "server")
            url = s.get("url", "")
            is_up, latency, error = check_server(url, timeout)

            prev = last_state.get(name)
            if prev is None:
                # 第一次:建立基準,只在下線時通知(有問題馬上讓你知道)
                last_state[name] = is_up
                log(f"基準狀態 - {name}:{'上線' if is_up else '下線'}")
                if not is_up:
                    notify(cfg, name, is_up, latency, error)
            elif prev != is_up:
                last_state[name] = is_up
                notify(cfg, name, is_up, latency, error)

            snapshot.append({
                "name": name,
                "url": url,
                "up": is_up,
                "latency_ms": latency,
                "error": error,
                "checked_at": datetime.now().strftime("%H:%M:%S"),
            })

        with STATUS_LOCK:
            STATUS["servers"] = snapshot
            STATUS["updated_at"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")

        time.sleep(interval)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        log("已停止監控。")
    except Exception:
        traceback.print_exc()
        input("發生錯誤,按 Enter 關閉…")
