// ==UserScript==
// @name         mcjs 攻擊特效 (絢麗版)
// @namespace    mcjs-monitor
// @version      2.0
// @description  左鍵攻擊時爆出衝擊波、刀光、閃電、上百顆火花與連擊升階。純畫面疊加,不改遊戲。
// @author       you
// @match        https://play.mcjs.cc/*
// @match        https://*.mcjs.cc/*
// @grant        GM_addStyle
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // ================================================================
  // 設定 —— 想關掉哪個就改成 false
  // ================================================================
  const CONFIG = {
    intensity:   1.0,   // 總強度倍率。想更誇張改 1.5、2;想收斂改 0.6

    shockwave:   true,  // 衝擊波圓環
    slash:       true,  // 交叉刀光
    sparks:      true,  // 火花粒子(帶拖尾)
    bolts:       true,  // 放射閃電
    ring:        true,  // 準心收縮環
    flash:       true,  // 全螢幕色光
    shake:       true,  // 螢幕震動
    combo:       true,  // 連擊數字
    sound:       true,  // 打擊音效

    sparkCount:  46,    // 每次幾顆火花(會再乘上連擊加成)
    shakePx:     14,    // 震動最大幅度(像素)
    comboWindowMs: 1100,// 多久內再打算連擊
    critEvery:   10,    // 每幾連擊來一次爆擊
    cooldownMs:  55,    // 兩次特效最短間隔,防止狂點爆量
    maxParticles: 900,  // 粒子上限,保護效能

    requirePointerLock: true,  // 只有遊戲抓走滑鼠時才觸發
  };

  // 連擊階級 —— 打越多顏色越猛
  const TIERS = [
    { at: 0,  name: '',          hues: [45, 55, 38],   text: '#ffe9a0' },
    { at: 5,  name: 'NICE',      hues: [25, 12, 35],   text: '#ffb46b' },
    { at: 10, name: 'GREAT',     hues: [330, 300, 350],text: '#ff86d8' },
    { at: 20, name: 'INSANE',    hues: [190, 210, 170],text: '#7ce8ff' },
    { at: 35, name: 'GODLIKE',   hues: [270, 300, 180],text: '#c9a3ff' },
  ];
  function tierOf(c) {
    let t = TIERS[0];
    for (const x of TIERS) if (c >= x.at) t = x;
    return t;
  }

  // ================================================================
  // 疊加用的 canvas(不吃滑鼠事件,永遠蓋在最上層)
  // ================================================================
  GM_addStyle(`
    #mcfx-cv{position:fixed;inset:0;width:100vw;height:100vh;
      pointer-events:none;z-index:2147483646;}
  `);

  const cv = document.createElement('canvas');
  cv.id = 'mcfx-cv';
  document.body.appendChild(cv);
  const ctx = cv.getContext('2d');

  let W = 0, H = 0, DPR = 1;
  function resize() {
    DPR = Math.min(window.devicePixelRatio || 1, 2);   // 上限 2,4K 螢幕才不會太重
    W = window.innerWidth; H = window.innerHeight;
    cv.width = Math.floor(W * DPR);
    cv.height = Math.floor(H * DPR);
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  }
  resize();
  window.addEventListener('resize', resize);

  // ================================================================
  // 特效資料
  // ================================================================
  const sparks = [];   // 火花
  const waves  = [];   // 衝擊波 / 收縮環
  const slashes= [];   // 刀光
  const boltsA = [];   // 閃電
  const texts  = [];   // 文字
  let flashFx  = null; // 全螢幕色光
  let shakeAmp = 0;    // 震動剩餘幅度

  const rand = (a, b) => a + Math.random() * (b - a);

  function spawnSparks(n, tier, big) {
    if (!CONFIG.sparks) return;
    const room = CONFIG.maxParticles - sparks.length;
    n = Math.min(n, Math.max(0, room));
    for (let i = 0; i < n; i++) {
      const ang = rand(0, Math.PI * 2);
      const spd = rand(2.2, 12) * (big ? 1.7 : 1) * CONFIG.intensity;
      sparks.push({
        x: W / 2, y: H / 2, px: W / 2, py: H / 2,
        vx: Math.cos(ang) * spd, vy: Math.sin(ang) * spd,
        life: 0, max: rand(320, 760),
        size: rand(1.2, 3.4) * (big ? 1.5 : 1),
        hue: tier.hues[(Math.random() * tier.hues.length) | 0] + rand(-8, 8),
      });
    }
  }

  function spawnWave(opts) {
    waves.push(Object.assign({
      life: 0, max: 460, r0: 6, r1: Math.max(W, H) * 0.42,
      width: 9, hue: 45, shrink: false,
    }, opts));
  }

  function spawnSlash(tier) {
    if (!CONFIG.slash) return;
    const base = rand(0, Math.PI);
    for (let i = 0; i < 2; i++) {
      slashes.push({
        life: 0, max: 260,
        ang: base + i * (Math.PI / 2) + rand(-0.25, 0.25),
        len: rand(150, 300) * CONFIG.intensity,
        hue: tier.hues[i % tier.hues.length],
      });
    }
  }

  function spawnBolts(tier, big) {
    if (!CONFIG.bolts) return;
    const n = (big ? 7 : 4);
    for (let i = 0; i < n; i++) {
      const ang = rand(0, Math.PI * 2);
      const len = rand(110, 260) * CONFIG.intensity;
      // 先算好折線,之後每幀只是畫出來,不重算(才不會抖成雜訊)
      const pts = [];
      const seg = 6;
      for (let s = 0; s <= seg; s++) {
        const t = s / seg;
        const off = s === 0 || s === seg ? 0 : rand(-22, 22);
        const a = ang + off / 180;
        pts.push([Math.cos(a) * len * t, Math.sin(a) * len * t]);
      }
      boltsA.push({ life: 0, max: 200, pts, hue: tier.hues[i % tier.hues.length] });
    }
  }

  function spawnText(str, tier, big) {
    // 同類型的字同時只留一個。連擊 10 會同時觸發階級字和爆擊字,不清掉會疊在一起。
    for (let i = texts.length - 1; i >= 0; i--) {
      if (!!texts[i].big === !!big) texts.splice(i, 1);
    }
    texts.push({
      life: 0, max: big ? 900 : 620, str,
      color: tier.text, big: !!big,
      dy: big ? -6 : 0,
    });
  }

  // ================================================================
  // 繪製
  // ================================================================
  function drawSparks(dt) {
    for (let i = sparks.length - 1; i >= 0; i--) {
      const p = sparks[i];
      p.life += dt;
      if (p.life >= p.max) { sparks.splice(i, 1); continue; }
      const k = dt / 16.67;
      p.px = p.x; p.py = p.y;
      p.x += p.vx * k;
      p.y += p.vy * k;
      p.vy += 0.22 * k;          // 重力
      p.vx *= Math.pow(0.965, k); // 空氣阻力
      p.vy *= Math.pow(0.965, k);

      const a = 1 - p.life / p.max;
      ctx.strokeStyle = `hsla(${p.hue},100%,${58 + 30 * a}%,${a})`;
      ctx.lineWidth = p.size * a;
      ctx.beginPath();
      ctx.moveTo(p.px, p.py);
      ctx.lineTo(p.x, p.y);
      ctx.stroke();
    }
  }

  function drawWaves(dt) {
    for (let i = waves.length - 1; i >= 0; i--) {
      const w = waves[i];
      w.life += dt;
      if (w.life >= w.max) { waves.splice(i, 1); continue; }
      const t = w.life / w.max;
      const e = w.shrink ? 1 - t : 1 - Math.pow(1 - t, 3);  // 收縮環 vs 爆開環
      const r = w.r0 + (w.r1 - w.r0) * e;
      const a = (1 - t) * (w.shrink ? 1 : 0.85);
      ctx.strokeStyle = `hsla(${w.hue},100%,70%,${a})`;
      ctx.lineWidth = Math.max(0.5, w.width * (1 - t));
      ctx.beginPath();
      ctx.arc(W / 2, H / 2, Math.max(0.5, r), 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  function drawSlashes(dt) {
    for (let i = slashes.length - 1; i >= 0; i--) {
      const s = slashes[i];
      s.life += dt;
      if (s.life >= s.max) { slashes.splice(i, 1); continue; }
      const t = s.life / s.max;
      const a = 1 - t;
      const grow = 0.55 + 0.45 * Math.min(1, t * 3);
      const dx = Math.cos(s.ang) * s.len * grow;
      const dy = Math.sin(s.ang) * s.len * grow;
      const g = ctx.createLinearGradient(W/2 - dx, H/2 - dy, W/2 + dx, H/2 + dy);
      g.addColorStop(0,   `hsla(${s.hue},100%,70%,0)`);
      g.addColorStop(0.5, `hsla(${s.hue},100%,88%,${a})`);
      g.addColorStop(1,   `hsla(${s.hue},100%,70%,0)`);
      ctx.strokeStyle = g;
      ctx.lineWidth = 7 * a * CONFIG.intensity;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(W/2 - dx, H/2 - dy);
      ctx.lineTo(W/2 + dx, H/2 + dy);
      ctx.stroke();
    }
  }

  function drawBolts(dt) {
    for (let i = boltsA.length - 1; i >= 0; i--) {
      const b = boltsA[i];
      b.life += dt;
      if (b.life >= b.max) { boltsA.splice(i, 1); continue; }
      const a = 1 - b.life / b.max;
      ctx.strokeStyle = `hsla(${b.hue},100%,82%,${a})`;
      ctx.lineWidth = 2.4 * a;
      ctx.beginPath();
      ctx.moveTo(W / 2 + b.pts[0][0], H / 2 + b.pts[0][1]);
      for (let s = 1; s < b.pts.length; s++) {
        ctx.lineTo(W / 2 + b.pts[s][0], H / 2 + b.pts[s][1]);
      }
      ctx.stroke();
    }
  }

  function drawFlash(dt) {
    if (!flashFx) return;
    flashFx.life += dt;
    if (flashFx.life >= flashFx.max) { flashFx = null; return; }
    const a = (1 - flashFx.life / flashFx.max) * flashFx.strength;
    // 只染畫面邊緣。內圈要留得夠大,不然整個遊戲畫面會被洗成一片色。
    const g = ctx.createRadialGradient(W/2, H/2, Math.min(W,H) * 0.40, W/2, H/2, Math.max(W,H) * 0.78);
    g.addColorStop(0,    `hsla(${flashFx.hue},100%,60%,0)`);
    g.addColorStop(0.72, `hsla(${flashFx.hue},100%,58%,${(a * 0.35).toFixed(3)})`);
    g.addColorStop(1,    `hsla(${flashFx.hue},100%,55%,${a.toFixed(3)})`);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);
  }

  function drawTexts(dt) {
    for (let i = texts.length - 1; i >= 0; i--) {
      const x = texts[i];
      x.life += dt;
      if (x.life >= x.max) { texts.splice(i, 1); continue; }
      const t = x.life / x.max;
      const a = t < 0.12 ? t / 0.12 : Math.max(0, 1 - (t - 0.12) / 0.88);
      const pop = t < 0.16 ? 0.5 + (t / 0.16) * 0.75 : 1.25 - Math.min(0.25, (t - 0.16) * 1.1);
      const size = (x.big ? 62 : 44) * pop * CONFIG.intensity;
      // 連擊數字要離準心夠遠,不然會被中央的火花光團蓋住
      const y = H / 2 + (x.big ? -96 : 104) + x.dy * (t * 40);

      ctx.save();
      ctx.globalCompositeOperation = 'source-over';
      ctx.font = `900 ${size.toFixed(1)}px Impact, "Arial Black", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineWidth = size * 0.14;
      ctx.strokeStyle = `rgba(0,0,0,${a * 0.85})`;
      ctx.strokeText(x.str, W / 2, y);
      ctx.shadowColor = x.color;
      ctx.shadowBlur = 22 * a;
      ctx.fillStyle = x.color;
      ctx.globalAlpha = a;
      ctx.fillText(x.str, W / 2, y);
      ctx.restore();
    }
  }

  // 震動:只往左上位移。往右/下會撐大頁面可捲動範圍,每次攻擊閃一下捲軸。
  let gameCanvas = null;
  function applyShake(dt) {
    if (!CONFIG.shake) return;
    if (!gameCanvas || !gameCanvas.isConnected) {
      gameCanvas = document.querySelector('canvas:not(#mcfx-cv)');
    }
    if (!gameCanvas) return;
    if (shakeAmp <= 0.15) {
      if (gameCanvas.style.transform) gameCanvas.style.transform = '';
      shakeAmp = 0;
      return;
    }
    const x = -Math.random() * shakeAmp;
    const y = -Math.random() * shakeAmp;
    gameCanvas.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`;
    shakeAmp *= Math.pow(0.86, dt / 16.67);
  }

  // ================================================================
  // 主迴圈 —— 沒東西可畫時就完全停下來,不佔效能
  // ================================================================
  let running = false, lastT = 0, lastFrameAt = 0, token = 0;

  function alive() {
    return sparks.length || waves.length || slashes.length ||
           boltsA.length || texts.length || flashFx || shakeAmp > 0.15;
  }

  function frame(dt) {
    ctx.clearRect(0, 0, W, H);
    ctx.globalCompositeOperation = 'lighter';   // 加法混色 = 發光感
    ctx.lineCap = 'round';

    drawWaves(dt);
    drawSlashes(dt);
    drawBolts(dt);
    drawSparks(dt);
    drawFlash(dt);

    ctx.globalCompositeOperation = 'source-over';
    drawTexts(dt);

    applyShake(dt);
  }

  function cleanup() {
    running = false;
    ctx.clearRect(0, 0, W, H);
    shakeAmp = 0;
    // 一定要還原遊戲畫布,不然它會歪在那裡回不來
    if (gameCanvas && gameCanvas.style.transform) gameCanvas.style.transform = '';
  }

  function start() {
    // running 卡住的話特效會永遠不再出現(例如 loop 裡拋例外、rAF 鏈被打斷)。
    // 用「上一幀是多久以前」判斷鏈是否還活著,停超過 500ms 就強制重啟。
    if (running && Date.now() - lastFrameAt < 500) return;

    running = true;
    lastT = performance.now();
    lastFrameAt = Date.now();

    const mine = ++token;               // 世代權杖:舊的鏈會自己淘汰,不會變兩倍速
    const step = (now) => {
      if (mine !== token) return;
      lastFrameAt = Date.now();
      const dt = Math.min(48, now - lastT);
      lastT = now;
      try {
        frame(dt);
      } catch (e) {
        cleanup();                      // 出事就收乾淨,下次攻擊還能重啟
        return;
      }
      if (alive()) requestAnimationFrame(step);
      else cleanup();
    };
    requestAnimationFrame(step);
  }

  // 切到別的分頁時 rAF 會停,若剛好停在震動中,畫面會歪著不動。先還原。
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) cleanup();
  });

  // ================================================================
  // 音效 —— WebAudio 現場合成,不需要任何音檔
  // ================================================================
  let audioCtx = null, noiseBuf = null;

  function ensureAudio() {
    if (!audioCtx) {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      const len = Math.floor(audioCtx.sampleRate * 0.25);
      noiseBuf = audioCtx.createBuffer(1, len, audioCtx.sampleRate);
      const d = noiseBuf.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    }
    if (audioCtx.state === 'suspended') audioCtx.resume();
    return audioCtx;
  }

  function playHit(combo, crit) {
    if (!CONFIG.sound) return;
    try {
      const ac = ensureAudio();
      const t = ac.currentTime;

      // 1) 悶響:白噪音過低通
      const src = ac.createBufferSource();
      src.buffer = noiseBuf;
      const lp = ac.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(1400, t);
      lp.frequency.exponentialRampToValueAtTime(180, t + 0.16);
      const ng = ac.createGain();
      ng.gain.setValueAtTime(0.32, t);
      ng.gain.exponentialRampToValueAtTime(0.001, t + 0.19);
      src.connect(lp).connect(ng).connect(ac.destination);
      src.start(t); src.stop(t + 0.2);

      // 2) 金屬感:隨連擊升高的下滑音
      const osc = ac.createOscillator();
      const og = ac.createGain();
      const base = 720 * Math.pow(1.045, Math.min(combo, 24));
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(base, t);
      osc.frequency.exponentialRampToValueAtTime(base * 0.42, t + 0.11);
      og.gain.setValueAtTime(0.14, t);
      og.gain.exponentialRampToValueAtTime(0.0008, t + 0.15);
      osc.connect(og).connect(ac.destination);
      osc.start(t); osc.stop(t + 0.16);

      // 3) 爆擊:疊一組上揚和弦
      if (crit) {
        [0, 4, 7, 12].forEach((semi, i) => {
          const o = ac.createOscillator();
          const g = ac.createGain();
          const f = 440 * Math.pow(2, semi / 12);
          o.type = 'square';
          o.frequency.setValueAtTime(f, t + i * 0.03);
          o.frequency.exponentialRampToValueAtTime(f * 2, t + 0.3 + i * 0.03);
          g.gain.setValueAtTime(0.05, t + i * 0.03);
          g.gain.exponentialRampToValueAtTime(0.0006, t + 0.42 + i * 0.03);
          o.connect(g).connect(ac.destination);
          o.start(t + i * 0.03); o.stop(t + 0.45 + i * 0.03);
        });
      }
    } catch (e) { /* 沒聲音也不能影響遊戲 */ }
  }

  // ================================================================
  // 觸發
  // ================================================================
  let comboCount = 0, comboTimer = null, lastFx = 0;

  function fire() {
    const now = Date.now();
    if (now - lastFx < CONFIG.cooldownMs) return;
    lastFx = now;

    comboCount++;
    clearTimeout(comboTimer);
    comboTimer = setTimeout(() => { comboCount = 0; }, CONFIG.comboWindowMs);

    const tier = tierOf(comboCount);
    const crit = CONFIG.critEvery > 0 && comboCount % CONFIG.critEvery === 0;
    const boost = 1 + Math.min(comboCount, 30) * 0.03;   // 連擊加成

    if (CONFIG.shockwave) {
      spawnWave({ hue: tier.hues[0], r1: (crit ? 0.72 : 0.42) * Math.max(W, H),
                  width: (crit ? 18 : 10) * CONFIG.intensity, max: crit ? 640 : 440 });
      if (crit) spawnWave({ hue: tier.hues[1], r1: 0.55 * Math.max(W, H),
                            width: 8, max: 800 });
    }
    if (CONFIG.ring) {
      spawnWave({ hue: tier.hues[1], r0: 4, r1: 64 * CONFIG.intensity,
                  width: 4, max: 240, shrink: true });
    }
    spawnSlash(tier);
    spawnBolts(tier, crit);
    spawnSparks(Math.round(CONFIG.sparkCount * boost * CONFIG.intensity), tier, crit);

    if (CONFIG.flash) {
      flashFx = { life: 0, max: crit ? 340 : 240, hue: tier.hues[0],
                  strength: (crit ? 0.30 : 0.16) * CONFIG.intensity };
    }
    if (CONFIG.shake) {
      shakeAmp = Math.min(CONFIG.shakePx * (crit ? 1.8 : 1) * CONFIG.intensity, 40);
    }
    if (CONFIG.combo) {
      if (crit)                       spawnText('CRITICAL!', tier, true);
      else if (tier.name && comboCount === tier.at) spawnText(tier.name, tier, true);
      if (comboCount >= 2)            spawnText('×' + comboCount, tier, false);
    }

    playHit(comboCount, crit);
    start();
  }

  window.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;                                            // 只認左鍵
    if (CONFIG.requirePointerLock && !document.pointerLockElement) return; // 不在遊戲中就不放
    fire();
  }, true);

  // 給測試 / 給你自己在 console 玩
  window.mcfxTest = fire;
  window.mcfxConfig = CONFIG;
})();
