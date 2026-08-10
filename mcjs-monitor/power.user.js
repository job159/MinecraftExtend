// ==UserScript==
// @name         mcjs 快捷指令
// @namespace    mcjs-monitor
// @version      2.0
// @description  Alt+數字直接送出遊戲指令(攻擊力、挖掘加速、無敵、裝備包…)。只在你自己主持、且已開啟作弊的世界有效。
// @author       you
// @match        https://play.mcjs.cc/*
// @match        https://*.mcjs.cc/*
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // ================================================================
  // 想改指令、想換按鍵,只動這一塊
  //   cmds   : 按一下就依序送出的指令(可以放很多條 = 組合技)
  //   toggle : 開關型。第一次按送 on,再按一次送 off
  // ================================================================
  const ACTIONS = {
    'Digit1': { name: '攻擊力', cmds: ['/effect @p 5 999999 255'] },      // 力量拉滿
    'Digit2': { name: '跳躍',   cmds: ['/effect @p 8 999999 5'] },        // 跳躍提升
    'Digit3': { name: '速度',   cmds: ['/effect @p 1 999999 5'] },        // 迅捷,想更快改 8~10

    'Digit4': { name: '挖掘加速', toggle: {   // 急迫,挖石頭土方快很多
      on:  ['/effect @p 3 999999 5'],
      off: ['/effect @p 3 0'],
    }},

    'Digit5': { name: '無敵', toggle: {   // 抗性+回復+抗火+水下呼吸,幾乎打不死
      on:  ['/effect @p 11 999999 255', '/effect @p 10 999999 255',
            '/effect @p 12 999999 0',   '/effect @p 13 999999 0'],
      off: ['/effect @p 11 0', '/effect @p 10 0', '/effect @p 12 0', '/effect @p 13 0'],
    }},

    'Digit6': { name: '夜視', toggle: {
      on:  ['/effect @p 16 999999 0'],
      off: ['/effect @p 16 0'],
    }},

    'Digit7': { name: '鑽石全套', cmds: [   // 一鍵拿整套裝備
      '/give @p diamond_sword',     '/give @p diamond_pickaxe',
      '/give @p diamond_axe',       '/give @p diamond_helmet',
      '/give @p diamond_chestplate','/give @p diamond_leggings',
      '/give @p diamond_boots',     '/give @p cooked_beef 64',
      '/give @p torch 64',
    ]},

    'Digit8': { name: '白天放晴', cmds: ['/time set day', '/weather clear'] },
    'Digit9': { name: '清怪',     cmds: ['/kill @e[type=!Player,r=40]'] },   // 清掉附近 40 格的怪與掉落物
    'Digit0': { name: '全部清除', cmds: ['/effect @p clear', '/gamemode 0'] },
  };

  // 上面是 Minecraft 1.8 的效果 ID 與指令格式。如果 mcjs 跑的是 1.5.2,
  // 有些 ID / 指令(尤其 /gamemode、物品名)可能不同 ——
  // 先自己在聊天欄手打一次確認有效,再填進來。

  const CHAT_KEY = 'KeyT';   // 開啟聊天的鍵,預設 T
  const MODIFIER = 'alt';    // 要按住哪個鍵才觸發:'alt' / 'ctrl' / 'shift'
                             // 不加修飾鍵的話,你在遊戲裡按 1~9 換物品欄就會誤觸

  // ================================================================
  // 以下不用改
  // ================================================================

  // 遊戲用 canvas 收鍵盤事件,找不到就退回 document
  function target() {
    return document.querySelector('canvas') || document;
  }

  function sendKey(code, key, ch) {
    const el = target();
    for (const type of ['keydown', 'keypress', 'keyup']) {
      if (type === 'keypress' && !ch) continue;
      el.dispatchEvent(new KeyboardEvent(type, {
        code, key, charCode: ch ? ch.charCodeAt(0) : 0,
        keyCode: key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0,
        bubbles: true, cancelable: true,
      }));
    }
  }

  function typeText(text) {
    for (const ch of text) sendKey('Key' + ch.toUpperCase(), ch, ch);
  }

  // ---- 指令佇列 ----------------------------------------------------
  // 一次送多條時,每條都要「開聊天→打字→送出」。若同時發會互相打斷,
  // 所以排成佇列,一條完全送完再送下一條。
  const queue = [];
  let running = false;

  function enqueue(cmds) { queue.push(...cmds); pump(); }

  function pump() {
    if (running) return;
    const cmd = queue.shift();
    if (cmd === undefined) return;
    running = true;
    sendKey(CHAT_KEY, 't');                       // 開聊天
    setTimeout(() => {
      typeText(cmd);
      setTimeout(() => {
        sendKey('Enter', 'Enter');                // 送出
        setTimeout(() => { running = false; pump(); }, 140);  // 留空檔再送下一條
      }, 60);
    }, 120);                                       // 等聊天欄真的開起來
  }

  // ---- 觸發 --------------------------------------------------------
  const toggleOn = {};   // 記住每個開關目前是開還關

  function trigger(code) {
    const a = ACTIONS[code];
    if (!a) return;
    if (a.toggle) {
      const on = !toggleOn[code];
      toggleOn[code] = on;
      enqueue(on ? a.toggle.on : a.toggle.off);
      toast((on ? '✔ 開 ' : '✘ 關 ') + a.name);
    } else {
      enqueue(a.cmds);
      toast(a.name + (a.cmds.length > 1 ? ` (${a.cmds.length} 條)` : ''));
    }
  }

  window.addEventListener('keydown', (e) => {
    if (MODIFIER === 'alt'   && !e.altKey)   return;
    if (MODIFIER === 'ctrl'  && !e.ctrlKey)  return;
    if (MODIFIER === 'shift' && !e.shiftKey) return;
    if (!ACTIONS[e.code]) return;
    e.preventDefault();
    e.stopPropagation();
    trigger(e.code);
  }, true);

  // ---- 左下角提示,才知道有沒有觸發到 -------------------------------
  let tip = null, tipTimer = null;
  function toast(text) {
    if (!tip) {
      tip = document.createElement('div');
      tip.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:2147483647;' +
        'font:12px Consolas,monospace;color:#ffd479;background:rgba(20,20,24,.86);' +
        'border:1px solid #3a3a44;border-radius:6px;padding:6px 10px;pointer-events:none;' +
        'transition:opacity .3s;';
      document.body.appendChild(tip);
    }
    tip.textContent = text;
    tip.style.opacity = '1';
    clearTimeout(tipTimer);
    tipTimer = setTimeout(() => { tip.style.opacity = '0'; }, 1400);
  }

  // 合成鍵盤事件有可能被遊戲擋掉。真的沒反應就在 console 手動測:
  //   mcPower('/effect @p 5 999999 255')
  window.mcPower = (cmd) => enqueue([cmd]);
})();
