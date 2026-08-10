// ==UserScript==
// @name         mcjs 共享世界監控 HUD
// @namespace    mcjs-monitor
// @version      2.0
// @description  顯示共享世界是否開啟、目前有幾個人連進來,並把加入/離開事件送到 monitor.py 發 Discord / 桌面通知
// @author       you
// @match        https://play.mcjs.cc/*
// @match        https://*.mcjs.cc/*
// @connect      127.0.0.1
// @grant        GM_xmlhttpRequest
// @grant        GM_addStyle
// @grant        unsafeWindow
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';

  // 要跟 config.json 的 local_api_port 一致
  const API_BASE  = 'http://127.0.0.1:8765';
  const RELAY_HINT = 'relay';   // ws 網址含這個字串就視為共享世界的 relay
  const REFRESH_MS = 5000;

  // 遊戲跑在頁面主環境,必須拿到真正的 window 才攔得到
  const W = (typeof unsafeWindow !== 'undefined') ? unsafeWindow : window;

  const state = {
    sharing:  false,   // relay 的 WebSocket 是否連著 = 世界有沒有在分享
    relayUrl: null,
    players:  0,       // 目前 connected 的 peer 數 = 進來的人數
    peersSeen: 0,      // 累計建立過幾個 peer
    events:   [],      // 最近事件
    monitorOk: false,
    relayStatus: null, // monitor.py 回報的 relay 探測結果
  };

  // ================================================================
  // 1. 攔截 RTCPeerConnection —— 這是「有人進來」的唯一可靠訊號
  // ================================================================
  function normalizeState(pc) {
    // connectionState 是新 API;舊的只有 iceConnectionState
    const s = pc.connectionState || pc.iceConnectionState || '';
    if (s === 'connected' || s === 'completed') return 'up';
    if (s === 'disconnected' || s === 'failed' || s === 'closed') return 'down';
    return 'pending';
  }

  function watchPeer(pc) {
    state.peersSeen++;
    let counted = false;

    const onChange = () => {
      const s = normalizeState(pc);
      if (s === 'up' && !counted) {
        counted = true;
        state.players++;
        pushEvent('join', `玩家加入(目前 ${state.players} 人)`);
      } else if (s === 'down' && counted) {
        counted = false;
        state.players = Math.max(0, state.players - 1);
        pushEvent('leave', `玩家離開(目前 ${state.players} 人)`);
      }
      render();
    };

    pc.addEventListener('connectionstatechange', onChange);
    pc.addEventListener('iceconnectionstatechange', onChange);

    // Chrome 在自己呼叫 close() 時「不會」發 connectionstatechange,
    // 不補這段的話,主動關閉的連線會漏算,人數就會少不回來。
    try {
      const origClose = pc.close.bind(pc);
      pc.close = function () {
        try { return origClose(); } finally { setTimeout(onChange, 0); }
      };
    } catch (e) {}

    render();
  }

  function hookPeerConnection(name) {
    const Orig = W[name];
    if (typeof Orig !== 'function' || Orig.__mcjsHooked) return;

    function Hooked() {
      // 建構子回傳物件會蓋掉 this,所以 new Hooked() 拿到的就是真的 pc
      const pc = new Orig(...arguments);
      try { watchPeer(pc); } catch (e) { /* 絕不能因為監控而弄壞遊戲 */ }
      return pc;
    }
    Hooked.prototype = Orig.prototype;
    Hooked.__mcjsHooked = true;
    // 保留 generateCertificate 之類的靜態成員
    for (const k of Object.getOwnPropertyNames(Orig)) {
      if (['length', 'name', 'prototype', 'caller', 'arguments'].includes(k)) continue;
      try { Hooked[k] = Orig[k]; } catch (e) {}
    }
    try { W[name] = Hooked; } catch (e) {}
  }

  // ================================================================
  // 2. 攔截 WebSocket —— 用來判斷「世界正在分享中」
  // ================================================================
  function watchWs(ws, url) {
    if (!url.toLowerCase().includes(RELAY_HINT)) return;
    state.relayUrl = url;
    ws.addEventListener('open', () => {
      state.sharing = true;
      pushEvent('share', '共享世界已開啟');
    });
    ws.addEventListener('close', () => {
      state.sharing = false;
      pushEvent('unshare', '共享世界已關閉 / 與 relay 斷線');
    });
  }

  function hookWebSocket() {
    const Orig = W.WebSocket;
    if (typeof Orig !== 'function' || Orig.__mcjsHooked) return;

    function Hooked() {
      const ws = new Orig(...arguments);
      try { watchWs(ws, String(arguments[0])); } catch (e) {}
      return ws;
    }
    Hooked.prototype = Orig.prototype;
    Hooked.__mcjsHooked = true;
    for (const k of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) {
      try { Hooked[k] = Orig[k]; } catch (e) {}
    }
    try { W.WebSocket = Hooked; } catch (e) {}
  }

  // document-start 就掛,趕在遊戲 classes.js 之前
  ['RTCPeerConnection', 'webkitRTCPeerConnection', 'mozRTCPeerConnection'].forEach(hookPeerConnection);
  hookWebSocket();

  // ================================================================
  // 3. 事件回報給 monitor.py(它負責 Discord / 桌面通知)
  // ================================================================
  function stamp() {
    const d = new Date();
    return [d.getHours(), d.getMinutes(), d.getSeconds()]
      .map(n => String(n).padStart(2, '0')).join(':');
  }

  function pushEvent(kind, text) {
    state.events.unshift({ kind, text, at: stamp() });
    if (state.events.length > 6) state.events.pop();
    render();
    GM_xmlhttpRequest({
      method: 'POST',
      url: API_BASE + '/event',
      headers: { 'Content-Type': 'application/json' },
      data: JSON.stringify({ kind, text, players: state.players, sharing: state.sharing }),
      timeout: 4000,
      onerror: () => {},
      ontimeout: () => {},
    });
  }

  // ================================================================
  // 4. HUD
  // ================================================================
  let box = null;

  function buildUI() {
    if (box || !document.body) return;

    GM_addStyle(`
      #mcjs-hud{position:fixed;top:12px;right:12px;z-index:2147483647;
        font-family:Consolas,Menlo,monospace;font-size:12px;color:#eaeaea;
        background:rgba(20,20,24,.86);border:1px solid #3a3a44;border-radius:8px;
        padding:8px 10px;min-width:210px;box-shadow:0 4px 14px rgba(0,0,0,.4);
        user-select:none;backdrop-filter:blur(2px);}
      #mcjs-hud .hud-title{font-weight:bold;margin-bottom:6px;display:flex;
        justify-content:space-between;align-items:center;cursor:move;color:#fff;gap:10px;}
      #mcjs-hud .row{display:flex;justify-content:space-between;gap:12px;
        padding:3px 0;border-top:1px solid #2a2a30;}
      #mcjs-hud .name{color:#cfcfd6;}
      #mcjs-hud .up{color:#2ecc71;} #mcjs-hud .down{color:#e74c3c;}
      #mcjs-hud .idle{color:#888;} #mcjs-hud .ping{color:#9ad;}
      #mcjs-hud .big{font-size:15px;font-weight:bold;color:#ffd479;}
      #mcjs-hud .ev{border-top:1px solid #2a2a30;margin-top:6px;padding-top:4px;}
      #mcjs-hud .ev div{color:#9a9aa4;font-size:10px;padding:1px 0;}
      #mcjs-hud .ev .join{color:#2ecc71;} #mcjs-hud .ev .leave{color:#e0a030;}
      #mcjs-hud .foot{margin-top:5px;color:#666;font-size:10px;text-align:right;}
      #mcjs-hud .err{color:#c66;font-size:10px;}
      #mcjs-hud .toggle{cursor:pointer;color:#888;}
    `);

    box = document.createElement('div');
    box.id = 'mcjs-hud';
    box.innerHTML = `
      <div class="hud-title">
        <span>🛰️ 共享世界監控</span>
        <span class="toggle" title="收合/展開">▾</span>
      </div>
      <div class="hud-body"><div class="foot">啟動中…</div></div>
    `;
    document.body.appendChild(box);

    let collapsed = false;
    box.querySelector('.toggle').addEventListener('click', () => {
      collapsed = !collapsed;
      box.querySelector('.hud-body').style.display = collapsed ? 'none' : 'block';
      box.querySelector('.toggle').textContent = collapsed ? '▸' : '▾';
    });

    (function makeDraggable(el, handle) {
      let sx, sy, ox, oy, drag = false;
      handle.addEventListener('mousedown', (e) => {
        drag = true; sx = e.clientX; sy = e.clientY;
        const r = el.getBoundingClientRect(); ox = r.left; oy = r.top;
        e.preventDefault(); e.stopPropagation();
      });
      window.addEventListener('mousemove', (e) => {
        if (!drag) return;
        el.style.left = (ox + e.clientX - sx) + 'px';
        el.style.top  = (oy + e.clientY - sy) + 'px';
        el.style.right = 'auto';
      });
      window.addEventListener('mouseup', () => { drag = false; });
    })(box, box.querySelector('.hud-title'));

    render();
  }

  function escapeHtml(t) {
    return String(t).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function render() {
    if (!box) return;
    const body = box.querySelector('.hud-body');

    const share = state.sharing
      ? '<span class="up">● 分享中</span>'
      : '<span class="idle">○ 未分享</span>';

    let html = '';
    html += `<div class="row"><span class="name">共享世界</span><span>${share}</span></div>`;
    html += `<div class="row"><span class="name">目前人數</span><span class="big">${state.players}</span></div>`;

    if (state.relayStatus) {
      const s = state.relayStatus;
      const st = s.up
        ? `<span class="up">● 上線</span> <span class="ping">${s.latency_ms}ms</span>`
        : `<span class="down">● 下線</span>`;
      html += `<div class="row"><span class="name">relay</span><span>${st}</span></div>`;
    } else if (!state.monitorOk) {
      html += `<div class="row"><span class="err">連不到 monitor.py</span></div>`;
      html += `<div class="foot">通知功能需要 start.bat</div>`;
    }

    if (state.events.length) {
      html += '<div class="ev">';
      for (const e of state.events) {
        html += `<div class="${escapeHtml(e.kind)}">${e.at} ${escapeHtml(e.text)}</div>`;
      }
      html += '</div>';
    }

    html += `<div class="foot">peer 累計 ${state.peersSeen}</div>`;
    body.innerHTML = html;
  }

  // ================================================================
  // 5. 每 5 秒拉一次 monitor.py 的 relay 狀態
  // ================================================================
  function poll() {
    GM_xmlhttpRequest({
      method: 'GET',
      url: API_BASE + '/status',
      timeout: 4000,
      onload: (res) => {
        try {
          const data = JSON.parse(res.responseText);
          state.monitorOk = true;
          state.relayStatus = (data.servers && data.servers[0]) || null;
        } catch (e) {
          state.monitorOk = false; state.relayStatus = null;
        }
        render();
      },
      onerror:   () => { state.monitorOk = false; state.relayStatus = null; render(); },
      ontimeout: () => { state.monitorOk = false; state.relayStatus = null; render(); },
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', buildUI);
  } else {
    buildUI();
  }
  poll();
  setInterval(poll, REFRESH_MS);
})();
