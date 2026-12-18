// Выгрузка переписки. Работает на странице чата, в сеть ничего не отправляет.
// Файл запускается в контексте самой страницы: только так видны данные Telegram
// и можно перехватить скачивание файла в WhatsApp, чтобы он лёг в архив.
(() => {
  'use strict';

  const IS_WA = location.hostname === 'web.whatsapp.com';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const pad = (n) => String(n).padStart(2, '0');
  const fmtDate = (d) => `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}`;
  const fmtTime = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const safeName = (s) => (s || '').replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'чат';
  // Секунды, от минуты - "1 мин 12 с". Меньше секунды округляется вверх: "0 с" в шапке читается как ошибка.
  const fmtDuration = (ms) => {
    const s = Math.max(1, Math.round(ms / 1000));
    if (s < 60) return `${s} с`;
    return s % 60 ? `${Math.floor(s / 60)} мин ${s % 60} с` : `${Math.floor(s / 60)} мин`;
  };

  // Что считается эмодзи в реакции, и что приходит с выгрузки для шапки и карточки.
  const EMOJI_ANY = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;
  const EMOJI_ONLY = /^[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}‍️⃣\s]+$/u;
  let startedAt = 0; // момент нажатия кнопки "Скачать отсюда вниз"
  const runStats = { noNames: 0, stuck: false, gaps: 0 }; // реакции WhatsApp, у которых не вышло узнать, кто поставил

  // ---------- Перехват скачивания в WhatsApp ----------

  // Пока идёт выгрузка, файл из меню "Скачать" не уходит в Загрузки, а отдаётся сюда.
  let catchDownload = null;
  if (IS_WA) {
    const origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (catchDownload && this.hasAttribute('download')) return catchDownload(this.href, this.download);
      return origClick.call(this);
    };
    const origDispatch = EventTarget.prototype.dispatchEvent;
    EventTarget.prototype.dispatchEvent = function (e) {
      if (catchDownload && e.type === 'click' && this instanceof HTMLAnchorElement && this.hasAttribute('download')) {
        catchDownload(this.href, this.download);
        return true;
      }
      return origDispatch.call(this, e);
    };
  }

  // ---------- Интерфейс ----------

  let running = false;
  let stopAsked = false;

  const plural = (n, one, few, many) => {
    const a = n % 100;
    const b = n % 10;
    return `${n} ${a > 10 && a < 20 ? many : b === 1 ? one : b >= 2 && b <= 4 ? few : many}`;
  };
  const statsText = (messages, files) => `${plural(messages, 'сообщение', 'сообщения', 'сообщений')} · ${plural(files, 'файл', 'файла', 'файлов')}`;

  const ICONS = {
    download: 'M12 3v11m0 0 4.5-4.5M12 14 7.5 9.5M4.5 15.5V18A2.5 2.5 0 0 0 7 20.5h10a2.5 2.5 0 0 0 2.5-2.5v-2.5',
    check: 'm5 12.5 4.5 4.5L19 7.5',
    warn: 'M12 8v5m0 3.5v.01M10.3 3.9 2.6 17.5A2 2 0 0 0 4.3 20.5h15.4a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z',
    close: 'M6 6l12 12M18 6 6 18',
  };

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .root {
      --bg: #ffffff; --text: #111b21; --muted: #667781; --line: rgba(17, 27, 33, .1); --track: rgba(17, 27, 33, .08);
      --hover: rgba(17, 27, 33, .05); --shadow: 0 2px 6px rgba(11, 20, 26, .1), 0 12px 32px rgba(11, 20, 26, .16);
      --ok: #16a34a; --bad: #dc2626; --warn: #b45309;
      font: 14px/1.4 "Segoe UI", system-ui, -apple-system, sans-serif; color: var(--text);
    }
    .root.dark {
      --bg: #233138; --text: #e9edef; --muted: #9fb0b9; --line: rgba(233, 237, 239, .12); --track: rgba(233, 237, 239, .12);
      --hover: rgba(233, 237, 239, .08); --shadow: 0 2px 6px rgba(0, 0, 0, .3), 0 12px 32px rgba(0, 0, 0, .45);
      --ok: #4ade80; --bad: #f87171; --warn: #fbbf24;
    }
    svg { display: block; width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; flex: none; }

    .pick {
      position: fixed; z-index: 2147483647; display: flex; align-items: center; gap: 8px; height: 38px; padding: 0 14px 0 11px;
      background: var(--bg); color: var(--text); border: 1px solid var(--line); border-radius: 19px; box-shadow: var(--shadow);
      font: inherit; font-weight: 600; font-size: 13.5px; white-space: nowrap; cursor: pointer; user-select: none;
      animation: pop .14s cubic-bezier(.2, .9, .3, 1.2);
    }
    .pick svg { color: var(--accent); }
    .pick:hover { background: var(--accent); border-color: var(--accent); color: #fff; }
    .pick:hover svg { color: #fff; }

    .card {
      position: fixed; z-index: 2147483647; right: 20px; bottom: 20px; width: 332px; padding: 14px 16px; background: var(--bg);
      border: 1px solid var(--line); border-radius: 14px; box-shadow: var(--shadow); animation: rise .2s ease-out;
    }
    .head { display: flex; align-items: center; gap: 11px; }
    .badge {
      display: grid; place-items: center; width: 34px; height: 34px; border-radius: 50%; flex: none; color: var(--tone);
      background: color-mix(in srgb, var(--tone) 15%, transparent);
    }
    .names { min-width: 0; flex: 1; }
    .title { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .status { color: var(--muted); font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .x { display: grid; place-items: center; width: 26px; height: 26px; border: 0; border-radius: 50%; background: none; color: var(--muted); cursor: pointer; flex: none; }
    .x:hover { background: var(--hover); color: var(--text); }
    .x svg { width: 14px; height: 14px; }

    .bar { height: 4px; margin: 12px 0 10px; border-radius: 2px; background: var(--track); overflow: hidden; }
    .fill { height: 100%; width: 0; border-radius: 2px; background: var(--accent); transition: width .25s ease; }
    .bar.flow .fill { width: 34%; animation: flow 1.25s ease-in-out infinite; }

    .foot { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
    .stats { color: var(--muted); font-size: 12.5px; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .stop { padding: 5px 10px; margin: -5px -10px -5px 0; border: 0; border-radius: 8px; background: none; color: var(--accent); font: inherit; font-size: 12.5px; font-weight: 600; cursor: pointer; white-space: nowrap; }
    .stop:hover { background: var(--hover); }
    .stop:disabled { color: var(--muted); background: none; cursor: default; }

    .took { margin-top: 10px; color: var(--muted); font-size: 12.5px; }
    .file { margin-top: 10px; padding: 8px 10px; border-radius: 8px; background: var(--hover); font-size: 12.5px; word-break: break-word; }
    .note { margin-top: 8px; color: var(--warn); font-size: 12.5px; }

    @keyframes pop { from { opacity: 0; transform: translateY(5px) scale(.96); } }
    @keyframes rise { from { opacity: 0; transform: translateY(10px); } }
    @keyframes flow { from { transform: translateX(-100%); } to { transform: translateX(300%); } }
    @media (prefers-reduced-motion: reduce) { .pick, .card { animation: none; } .bar.flow .fill { animation: none; width: 100%; opacity: .5; } }
  `;

  let host = null;
  let root = null;
  let pick = null;
  let card = null;
  let hideTimer = null;

  function isDarkPage() {
    if (document.body && document.body.classList.contains('dark')) return true;
    if (document.documentElement.classList.contains('night')) return true;
    const rgb = document.body ? getComputedStyle(document.body).backgroundColor.match(/[\d.]+/g) : null;
    if (!rgb || rgb.length < 3 || rgb[3] === '0') return false;
    return 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2] < 110;
  }

  function ensureUi() {
    if (!host || !host.isConnected) {
      host = document.createElement('div');
      const shadow = host.attachShadow({ mode: 'open' });
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(CSS);
      shadow.adoptedStyleSheets = [sheet];
      root = document.createElement('div');
      shadow.appendChild(root);
      document.documentElement.appendChild(host);
    }
    root.className = isDarkPage() ? 'root dark' : 'root';
    root.style.setProperty('--accent', IS_WA ? '#00a884' : '#3390ec');
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', ICONS[name]);
    svg.appendChild(path);
    return svg;
  }

  // Нажатие обрабатывается сразу: меню самих сайтов закрываются раньше, чем дойдёт click.
  function onPress(node, fn) {
    node.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      fn();
    });
  }

  function hideMenuBtn() {
    if (pick) pick.remove();
    pick = null;
  }

  // Прямоугольник открытого меню мессенджера: пункты WhatsApp (role=menuitem) или меню Telegram.
  function nativeMenuRect() {
    const items = [...document.querySelectorAll('[role="menuitem"], .btn-menu.contextmenu .btn-menu-item, #bubble-contextmenu .btn-menu-item')]
      .filter((n) => !(root && root.contains(n)))
      .map((n) => n.getBoundingClientRect())
      .filter((r) => r.width > 0 && r.height > 0);
    if (!items.length) return null;
    return {
      left: Math.min(...items.map((r) => r.left)),
      right: Math.max(...items.map((r) => r.right)),
      top: Math.min(...items.map((r) => r.top)),
    };
  }

  const PICK_W = 220;

  function placePick(x, y) {
    if (!pick) return;
    const m = nativeMenuRect();
    let left;
    let top;
    if (m) {
      // Сбоку от меню, чтобы не закрывать его пункты ("Удалить" и др.).
      left = m.left - PICK_W - 8 >= 8 ? m.left - PICK_W - 8 : Math.min(m.right + 8, innerWidth - PICK_W - 8);
      top = Math.max(8, m.top);
    } else {
      // Меню ещё нет: левее курсора, меню открывается вправо от него.
      left = x - PICK_W - 12 >= 8 ? x - PICK_W - 12 : Math.min(x + 12, innerWidth - PICK_W - 8);
      top = Math.max(8, Math.min(y - 19, innerHeight - 50));
    }
    pick.style.left = `${left}px`;
    pick.style.top = `${top}px`;
  }

  function showMenuBtn(x, y, onPick) {
    hideMenuBtn();
    ensureUi();
    pick = el('button', 'pick');
    pick.append(icon('download'), el('span', '', 'Скачать отсюда вниз'));
    placePick(x, y);
    onPress(pick, () => {
      hideMenuBtn();
      onPick();
    });
    root.appendChild(pick);
    // Меню мессенджера появляется чуть позже - переставить кнопку, когда оно отрисуется.
    for (const ms of [60, 180, 400]) setTimeout(() => placePick(x, y), ms);
  }

  const view = {};

  function showCard() {
    ensureUi();
    clearTimeout(hideTimer);
    if (card) card.remove();
    card = el('div', 'card');
    return card;
  }

  function showProgress() {
    const c = showCard();
    const head = el('div', 'head');
    const badge = el('div', 'badge');
    badge.style.setProperty('--tone', 'var(--accent)');
    badge.appendChild(icon('download'));
    const names = el('div', 'names');
    view.title = el('div', 'title', 'Выгрузка переписки');
    view.status = el('div', 'status', 'Начинаю...');
    names.append(view.title, view.status);
    head.append(badge, names);
    view.bar = el('div', 'bar flow');
    view.fill = el('div', 'fill');
    view.bar.appendChild(view.fill);
    const foot = el('div', 'foot');
    view.stats = el('div', 'stats', statsText(0, 0));
    view.stop = el('button', 'stop', 'Остановить и сохранить');
    onPress(view.stop, () => {
      stopAsked = true;
      view.stop.disabled = true;
      view.stop.textContent = 'Останавливаю...';
    });
    foot.append(view.stats, view.stop);
    c.append(head, view.bar, foot);
    root.appendChild(c);
  }

  // part: { title, status, messages, files, frac }. frac не задан: полоса бежит, общий объём не известен.
  function report(part) {
    if (part.title) view.title.textContent = part.title;
    if (part.status) view.status.textContent = part.status;
    if (part.messages !== undefined) view.stats.textContent = statsText(part.messages, part.files);
    if (part.frac === undefined) {
      view.bar.classList.add('flow');
      view.fill.style.width = '';
    } else {
      view.bar.classList.remove('flow');
      view.fill.style.width = `${Math.round(part.frac * 100)}%`;
    }
  }

  function showResult(kind, title, status, fileName, note, took) {
    const c = showCard();
    const head = el('div', 'head');
    const badge = el('div', 'badge');
    badge.style.setProperty('--tone', kind === 'ok' ? 'var(--ok)' : 'var(--bad)');
    badge.appendChild(icon(kind === 'ok' ? 'check' : 'warn'));
    const names = el('div', 'names');
    names.append(el('div', 'title', title), el('div', 'status', status));
    const x = el('button', 'x');
    x.setAttribute('aria-label', 'Закрыть');
    x.appendChild(icon('close'));
    const close = () => {
      c.remove();
      if (card === c) card = null;
    };
    onPress(x, close);
    head.append(badge, names, x);
    c.appendChild(head);
    if (took) c.appendChild(el('div', 'took', `Выгружено за ${took}`));
    if (fileName) c.appendChild(el('div', 'file', fileName));
    if (note) c.appendChild(el('div', 'note', note));
    root.appendChild(c);
    hideTimer = setTimeout(close, kind === 'ok' && !note ? 12000 : 30000);
  }

  // ---------- Архив: ZIP без сжатия, медиа и так сжаты ----------

  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();

  async function crc32(blob) {
    let c = 0xffffffff;
    const STEP = 8 * 1024 * 1024;
    for (let pos = 0; pos < blob.size; pos += STEP) {
      const buf = new Uint8Array(await blob.slice(pos, pos + STEP).arrayBuffer());
      for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  async function makeZip(files) {
    const enc = new TextEncoder();
    const now = new Date();
    const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
    const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    const parts = [];
    const central = [];
    let offset = 0;
    for (let i = 0; i < files.length; i++) {
      const { name, blob } = files[i];
      const nameBytes = enc.encode(name);
      const crc = files[i].crc !== undefined ? files[i].crc : await crc32(blob);
      const head = new DataView(new ArrayBuffer(30));
      head.setUint32(0, 0x04034b50, true);
      head.setUint16(4, 20, true);
      head.setUint16(6, 0x0800, true); // имена файлов в UTF-8
      head.setUint16(8, 0, true);
      head.setUint16(10, dosTime, true);
      head.setUint16(12, dosDate, true);
      head.setUint32(14, crc, true);
      head.setUint32(18, blob.size, true);
      head.setUint32(22, blob.size, true);
      head.setUint16(26, nameBytes.length, true);
      head.setUint16(28, 0, true);
      parts.push(head.buffer, nameBytes, blob);

      const cd = new DataView(new ArrayBuffer(46));
      cd.setUint32(0, 0x02014b50, true);
      cd.setUint16(4, 20, true);
      cd.setUint16(6, 20, true);
      cd.setUint16(8, 0x0800, true);
      cd.setUint16(10, 0, true);
      cd.setUint16(12, dosTime, true);
      cd.setUint16(14, dosDate, true);
      cd.setUint32(16, crc, true);
      cd.setUint32(20, blob.size, true);
      cd.setUint32(24, blob.size, true);
      cd.setUint16(28, nameBytes.length, true);
      cd.setUint32(42, offset, true);
      central.push(cd.buffer, nameBytes);
      offset += 30 + nameBytes.length + blob.size;
    }
    const cdSize = central.reduce((s, p) => s + p.byteLength, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, files.length, true);
    end.setUint16(10, files.length, true);
    end.setUint32(12, cdSize, true);
    end.setUint32(16, offset, true);
    return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
  }

  // ---------- Сборка результата ----------

  // Сообщение: { date: '05.11.2026', time: '17:11', author, reply, forwarded, text, files: [{ path, name }], failed: [{ name, why }] }
  // Сообщение может нести reactions: { groups: [{ emoji, people: [{ name, time }], count }], total }.
  // count: сколько всего поставили эту реакцию; null - по отдельной реакции число не известно, есть только общее.
  function reactionsLine(rx) {
    if (!rx || !rx.groups.length) return '';
    if (rx.groups.some((g) => g.count === null)) {
      return `Реакции: ${rx.groups.map((g) => g.emoji).join(', ')} (всего ${rx.total})`;
    }
    const parts = rx.groups.map((g) => {
      const names = g.people.map((p) => (p.time ? `${p.name} (${p.time})` : p.name));
      const rest = g.count - g.people.length;
      if (!names.length) return `${g.emoji} ${g.count}`;
      if (rest > 0) names.push(`ещё ${rest}`);
      return `${g.emoji} ${names.join(', ')}`;
    });
    return `Реакции: ${parts.join('; ')}`;
  }

  function buildMarkdown(title, source, messages, fileCount, stopped, took) {
    const failed = messages.reduce((s, m) => s + m.failed.length, 0);
    const now = new Date();
    const lines = [`# ${title}`, '',
      `Источник: ${source}. Выгружено ${fmtDate(now)} ${fmtTime(now)}.`,
      `Сообщений: ${messages.length}, файлов: ${fileCount}, не скачалось: ${failed}. Выгружено за ${took}.`];
    if (runStats.gaps) lines.push(`ВНИМАНИЕ: в переписке ${plural(runStats.gaps, 'пропуск', 'пропуска', 'пропусков')}, помечены строкой "ПРОПУСК". Эти участки выгрузи ещё раз.`);
    if (runStats.noNames) lines.push(`Реакции без имён: ${plural(runStats.noNames, 'сообщение', 'сообщения', 'сообщений')} (WhatsApp не показал, кто поставил), у них только значки и числа.`);
    lines.push(stopped ? 'Выгрузка остановлена вручную: это не вся переписка до конца чата.' : 'От выбранного сообщения до конца чата.', '');
    let day = null;
    for (const m of messages) {
      if (m.date && m.date !== day) {
        day = m.date;
        lines.push(`## ${day}`, '');
      }
      lines.push(`**${m.time || '--:--'}, ${m.author || 'неизвестно'}**`);
      if (m.forwarded) lines.push(`Переслано${m.forwarded === true ? '' : ' от ' + m.forwarded}`);
      if (m.reply) lines.push(`> Ответ на: ${m.reply.replace(/\n+/g, ' ')}`);
      if (m.text) lines.push(m.text);
      for (const f of m.files) lines.push(`Файл: ${f.path}`);
      for (const f of m.failed) lines.push(`Файл не скачался: ${f.name}, ${f.why}`);
      const rx = reactionsLine(m.reactions);
      if (rx) lines.push(rx);
      lines.push('');
    }
    return lines.join('\n');
  }

  async function saveArchive(title, source, sourceTag, messages, mediaFiles, stopped) {
    const total = mediaFiles.reduce((s, f) => s + f.blob.size, 0);
    if (total >= 4e9) throw new Error('больше 4 ГБ не помещается в один архив, выбери сообщение пониже');
    // Контрольные суммы файлов - самая долгая часть сборки. Считаем их до шапки,
    // чтобы время в шапке и на карточке было до самого конца, а не до начала сборки.
    for (let i = 0; i < mediaFiles.length; i++) {
      report({ status: `Собираю архив: ${i + 1} из ${mediaFiles.length}`, frac: (i + 1) / mediaFiles.length });
      mediaFiles[i].crc = await crc32(mediaFiles[i].blob);
    }
    const took = fmtDuration(performance.now() - startedAt);
    const md = buildMarkdown(title, source, messages, mediaFiles.length, stopped, took);
    const mdFile = { name: 'переписка.md', blob: new Blob([md], { type: 'text/markdown' }) };
    mdFile.crc = await crc32(mdFile.blob);
    const files = [mdFile, ...mediaFiles];
    const zip = await makeZip(files);
    const now = new Date();
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}-${pad(now.getMinutes())}`;
    const fname = `${safeName(title)} ${stamp} ${sourceTag}.zip`;
    const a = document.createElement('a');
    const url = URL.createObjectURL(zip);
    a.href = url;
    a.download = fname;
    a.style.display = 'none';
    document.documentElement.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 120000);
    return { fname, messages: messages.length, files: mediaFiles.length, failed: messages.reduce((n, m) => n + m.failed.length, 0), stopped, took };
  }

  function mediaPath(n, name) {
    return `media/${String(n).padStart(4, '0')} ${safeName(name)}`;
  }

  // ---------- WhatsApp ----------

  const WA_DOWNLOAD = /^(Download|Скачать|Жүктеу|Жүктеп алу)/i;
  const WA_MEDIA = [
    '[data-testid="image-thumb"]', '[data-testid="media-url-provider"]', '[data-testid*="video"]', '[data-testid*="audio"]',
    '[data-testid*="ptt"]', '[data-testid*="document"]', 'audio', 'video', '[data-icon^="document"]', '[data-icon*="audio"]',
    '[data-icon*="ptt"]', '[data-icon*="video"]', '[data-icon*="media-play"]', 'img[src^="blob:"]',
  ].join(',');

  function fire(el, type, x, y) {
    const Ctor = type.startsWith('pointer') ? PointerEvent : MouseEvent;
    el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, button: 0 }));
  }

  function press(el) {
    const r = el.getBoundingClientRect();
    const x = r.x + r.width / 2;
    const y = r.y + r.height / 2;
    for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) fire(el, t, x, y);
  }

  async function waitFor(fn, ms) {
    const t0 = Date.now();
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() - t0 > ms) return null;
      await sleep(60);
    }
  }

  // Текст с эмодзи: в WhatsApp они лежат картинками с alt.
  function textOf(node) {
    let out = '';
    for (const n of node.childNodes) {
      if (n.nodeType === 3) out += n.nodeValue;
      else if (n.nodeType === 1) {
        const tag = n.tagName.toUpperCase();
        if (tag === 'SVG' || tag === 'TITLE' || tag === 'STYLE' || tag === 'SCRIPT') continue;
        if (tag === 'IMG') out += n.alt || '';
        else if (n.tagName === 'BR') out += '\n';
        else out += textOf(n);
      }
    }
    return out;
  }

  // Звонок в WhatsApp: строки карточки звонка, английские - по-русски, прочие как есть.
  const WA_CALL_WORDS = [
    [/^Missed voice call$/i, 'Пропущенный голосовой звонок'],
    [/^Missed video call$/i, 'Пропущенный видеозвонок'],
    [/^Voice call$/i, 'Голосовой звонок'],
    [/^Video call$/i, 'Видеозвонок'],
    [/^Answered on another device$/i, 'принят на другом устройстве'],
    [/^No answer$/i, 'без ответа'],
    [/^Tap to call back$/i, ''],
    [/^Click to call back$/i, ''],
  ];
  function waCallText(el) {
    const card = el.querySelector('[data-testid="call-log-system-message"]');
    if (!card) return null;
    const lines = (card.innerText || textOf(card)).split('\n').map((x) => x.trim()).filter(Boolean)
      .filter((x) => !/^\d{1,2}:\d{2}(\s*[AP]M)?$/i.test(x))
      .map((x) => { for (const [re, ru] of WA_CALL_WORDS) if (re.test(x)) return ru; return x; })
      .filter(Boolean);
    return '[' + (lines.length ? lines.join(', ') : 'Звонок') + ']';
  }

  // "5:11 PM, 11/5/2026" или "17:11, 05.11.2026"
  function waParseStamp(s) {
    const m = /^(\d{1,2}):(\d{2})(?:\s*([AP])\.?M\.?)?,\s*(\d{1,4})[./-](\d{1,2})[./-](\d{1,4})$/i.exec(s.trim());
    if (!m) return { date: null, time: null };
    let h = +m[1];
    if (m[3]) {
      const pm = m[3].toUpperCase() === 'P';
      h = (h % 12) + (pm ? 12 : 0);
    }
    let [a, b, c] = [m[4], m[5], m[6]];
    let day, mon, year;
    if (a.length === 4) { year = a; mon = b; day = c; }
    else if (m[3] && s.includes('/')) { mon = a; day = b; year = c; } // 12-часовой формат идёт с датой месяц/день
    else { day = a; mon = b; year = c; }
    return { date: `${pad(+day)}.${pad(+mon)}.${year}`, time: `${pad(h)}:${m[2]}` };
  }

  function waFindScroller(el) {
    for (let p = el.parentElement; p; p = p.parentElement) {
      if (/auto|scroll/.test(getComputedStyle(p).overflowY) && p.scrollHeight > p.clientHeight) return p;
    }
    return null;
  }

  function waReadMessage(el, chatTitle) {
    const box = el.querySelector('[data-testid="msg-container"]') || el;
    const msg = { date: null, time: null, author: null, reply: null, forwarded: false, text: '', files: [], failed: [] };

    const quote = box.querySelector('.quoted-mention');
    let quoteBlock = box.querySelector('[aria-label="Quoted message" i], [data-testid*="quoted"]');
    if (quote) {
      // Подпись "кто написал" лежит рядом с текстом цитаты: поднимаемся до родителя, где текста стало больше.
      const body = textOf(quote).trim();
      let p = quote;
      while (p.parentElement && p.parentElement !== box && textOf(p.parentElement).trim() === body) p = p.parentElement;
      const whole = p.parentElement && p.parentElement !== box ? textOf(p.parentElement).trim() : body;
      const who = whole.endsWith(body) ? whole.slice(0, -body.length).trim() : '';
      if (who && who.length <= 80) {
        quoteBlock = p.parentElement;
        msg.reply = `${/^(You|Вы|Сіз)$/i.test(who) ? 'Я' : who}: ${body}`.slice(0, 300);
      } else {
        msg.reply = body.slice(0, 300);
      }
    } else if (quoteBlock) {
      msg.reply = textOf(quoteBlock).trim().slice(0, 300);
    }

    if (box.querySelector('[data-testid="forwarded-header"], [data-icon*="forward"], [aria-label="Forwarded" i], [aria-label="Переслано" i]')) msg.forwarded = true;

    const pre = box.querySelector('[data-pre-plain-text]');
    if (pre) {
      const m = /^\[(.+?)\]\s*(.*?):\s*$/.exec(pre.getAttribute('data-pre-plain-text'));
      if (m) {
        Object.assign(msg, waParseStamp(m[1]));
        msg.author = m[2];
      }
    }
    const textEl = [...box.querySelectorAll('.selectable-text.copyable-text, [data-testid="selectable-text"]')]
      .find((x) => !x.closest('.quoted-mention') && !(quoteBlock && quoteBlock.contains(x)));
    if (textEl) msg.text = textOf(textEl).trim();

    const meta = box.querySelector('[data-testid="msg-meta"] span[dir="auto"]');
    if (!msg.time && meta) {
      const t = /(\d{1,2}):(\d{2})(?:\s*([AP])M)?/i.exec(meta.textContent);
      if (t) {
        let h = +t[1];
        if (t[3]) h = (h % 12) + (t[3].toUpperCase() === 'P' ? 12 : 0);
        msg.time = `${pad(h)}:${t[2]}`;
      }
    }
    // Свои сообщения стоят справа: так не зависит от языка и от подписи в разметке.
    const mainBox = document.querySelector('#main').getBoundingClientRect();
    const own = box.getBoundingClientRect();
    if (own.x + own.width / 2 > mainBox.x + mainBox.width / 2) {
      msg.author = 'Я';
    } else if (!msg.author) {
      const who = [...box.querySelectorAll('span[aria-label]')].map((s) => s.getAttribute('aria-label')).find((a) => /:$/.test(a));
      msg.author = who ? who.slice(0, -1) : chatTitle;
    }
    return msg;
  }

  function waAuthorByPosition(el, chatTitle) {
    const mainBox = document.querySelector('#main').getBoundingClientRect();
    const r = el.getBoundingClientRect();
    return r.x + r.width / 2 > mainBox.x + mainBox.width / 2 ? 'Я' : chatTitle;
  }

  // Клик мимо закрывает меню. Клавиша Esc, отправленная скриптом, его не закрывает.
  // Длинное сообщение свёрнуто под "Читать далее": раскрыть, иначе текст обрезан.
  async function waExpandReadMore(el) {
    const more = [...el.querySelectorAll('[role="button"], span, div')].find(
      (n) => n.children.length === 0 && /^(read more|читать далее|толығырақ оқу|толығырақ)$/i.test((n.textContent || '').trim()),
    );
    if (!more) return;
    press(more);
    await sleep(150);
  }

  // Альбом: несколько фото или видео в одном сообщении. Каждый открывается в просмотре,
  // файл берётся кнопкой "Скачать" просмотрщика тем же перехватом, что и из меню.
  function waAlbumTiles(el) {
    const tiles = [...el.querySelectorAll('[role="button"]')].filter((b) => b.querySelector('img[src^="blob:"], img[src^="data:"], [data-icon*="video"], [data-icon*="play"]'));
    return tiles.length >= 2 ? tiles : [];
  }

  async function waFetchAlbum(tiles) {
    const files = [];
    let failed = 0;
    for (const tile of tiles) {
      tile.scrollIntoView({ block: 'center' });
      await sleep(120);
      press(tile);
      const dl = await waitFor(() => document.querySelector('[data-icon="download"], [aria-label="Download" i], [aria-label="Скачать" i], [title="Download" i], [title="Скачать" i]'), 4000);
      if (!dl) {
        failed++;
        await waCloseViewer();
        continue;
      }
      const got = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          catchDownload = null;
          resolve(null);
        }, 180000);
        catchDownload = (href, name) => {
          catchDownload = null;
          clearTimeout(timer);
          fetch(href).then((res) => res.blob()).then((blob) => resolve({ blob, name })).catch(() => resolve(null));
        };
        press(dl.closest('[role="button"], button') || dl);
      });
      if (got) files.push(got);
      else failed++;
      await waCloseViewer();
    }
    return { files, failed };
  }

  async function waCloseViewer() {
    const close = document.querySelector('[data-icon="x-viewer"], [data-icon="x"], [aria-label="Close" i], [aria-label="Закрыть" i]');
    if (close) press(close.closest('[role="button"], button') || close);
    await sleep(250);
  }

  async function waCloseMenu() {
    const r = document.querySelector('#main header').getBoundingClientRect();
    const x = r.x + r.width - 260;
    const y = r.y + r.height / 2;
    const target = document.elementFromPoint(x, y);
    if (target) for (const t of ['pointerdown', 'mousedown']) fire(target, t, x, y);
    await waitFor(() => !document.querySelector('[role="menuitem"]'), 800);
  }

  const MIME_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };

  // Файл берётся через пункт "Скачать": так не включается воспроизведение
  // голосового и приходит полный файл, а не превью. Меню открывается правым кликом:
  // кнопка меню при наведении подписана по-разному у своих и чужих сообщений.
  async function waFetchMedia(el, hasText) {
    const box = el.querySelector('[data-testid="msg-container"]') || el;
    el.scrollIntoView({ block: 'center' });
    await sleep(120);
    await waitFor(() => !document.querySelector('[role="menuitem"]'), 800);
    const r = box.getBoundingClientRect();
    box.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, view: window, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2, button: 2 }));
    const items = await waitFor(() => {
      const list = [...document.querySelectorAll('[role="menuitem"]')];
      return list.length ? list : null;
    }, 1500);
    if (!items) return { why: 'меню сообщения не открылось' };
    const dl = items.find((x) => WA_DOWNLOAD.test((x.getAttribute('aria-label') || x.textContent || '').trim()));
    if (!dl) {
      await waCloseMenu();
      const img = hasText ? null : el.querySelector('img[src^="blob:"]'); // стикер: пункта "Скачать" у него нет
      if (img) {
        try {
          const blob = await fetch(img.src).then((res) => res.blob());
          return { blob, name: `стикер.${MIME_EXT[blob.type] || 'webp'}` };
        } catch (e) { /* ниже общий ответ */ }
      }
      return { none: true };
    }
    return await new Promise((resolve) => {
      const timer = setTimeout(() => {
        catchDownload = null;
        resolve({ why: 'не дождался файла за 3 минуты' });
      }, 180000);
      catchDownload = (href, name) => {
        catchDownload = null;
        clearTimeout(timer);
        fetch(href).then((res) => res.blob())
          .then((blob) => resolve({ blob, name }))
          .catch((e) => resolve({ why: e.message }));
      };
      press(dl);
    });
  }

  // ---------- Реакции WhatsApp ----------
  // Под сообщением у реакции есть значок (одна или несколько эмодзи и общее число). Кто поставил,
  // видно только в окне, которое открывает нажатие на значок. Окно читаем как текст по порядку:
  // вкладки ("Все 3", "👍 2"), потом строки "имя, [подсказка], эмодзи". Разметка WhatsApp часто
  // меняется, поэтому ничего не берём по названиям классов, а результат сверяем со значком:
  // число строк должно совпасть с числом на значке, эмодзи - с эмодзи значка. Не сошлось - в архив
  // идут только значки и число, а в шапке отмечено, у скольких сообщений так вышло.

  const WA_PILL_SKIP = '.selectable-text, .quoted-mention, [data-testid="msg-meta"], [data-pre-plain-text], [data-testid="forwarded-header"]';
  const WA_PILL_CANDIDATES = '[role="button"], button, [data-testid*="reaction" i], [aria-label*="eaction" i], [aria-label*="еакци" i]';
  const WA_PILL_TEXT = /^[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}‍️⃣\s\d]+$/u;
  const WA_TAB = /^(?:(?:All|Все|Барлығы)\s*\d*|[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}‍️⃣\s]+\s*\d+)$/iu;
  const WA_NOISE = /^(?:Reactions|Реакции|Реакциялар|Click to remove|Tap to remove|Нажмите, чтобы удалить|Өшіру үшін басыңыз)/i;
  const WA_SELF = /^(?:You|Вы|Сіз)$/i;

  let waReactionsOff = false; // окно реакций не открывается или не закрывается: дальше только значки
  let waReactionsBad = 0; // подряд неудачных разборов

  const graphemes = (s) => (typeof Intl !== 'undefined' && Intl.Segmenter
    ? [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(s)].map((x) => x.segment)
    : [...s]);
  // Сравнение эмодзи: без варианта начертания и без оттенка кожи (в значке 🙏, в строке окна 🙏🏼).
  const noVs = (s) => s.replace(/[\ufe0f\u{1F3FB}-\u{1F3FF}]/gu, '');

  // Значок реакции: кнопка под сообщением, в которой только эмодзи и, возможно, число.
  function waFindReactionPill(el) {
    const cands = [...el.querySelectorAll(WA_PILL_CANDIDATES)].filter((n) => {
      if (n.closest(WA_PILL_SKIP) || n.querySelector('img[src^="blob:"], video, audio')) return false; // стикеры и превью - не реакции
      const t = textOf(n).trim();
      return t && WA_PILL_TEXT.test(t) && EMOJI_ANY.test(t);
    });
    const inner = cands.filter((a) => !cands.some((b) => b !== a && a.contains(b)));
    return inner.length ? inner[inner.length - 1] : null;
  }

  // "👍" -> одна реакция; "👍❤️ 3" -> две разных, всего три.
  function waParsePill(text) {
    const t = text.replace(/\s+/g, ' ').trim();
    const num = /(\d+)\s*$/.exec(t);
    const emojis = [];
    for (const g of graphemes(num ? t.slice(0, num.index) : t)) {
      const e = g.trim();
      if (e && EMOJI_ANY.test(e) && !emojis.some((x) => noVs(x) === noVs(e))) emojis.push(e);
    }
    if (!emojis.length) return null;
    return { emojis, total: num ? +num[1] : emojis.length, counted: !!num };
  }

  // Видимый текст окна по порядку: текстовые узлы и alt у картинок-эмодзи.
  function waTokens(roots) {
    const out = [];
    const walk = (n) => {
      if (n.nodeType === 3) {
        const t = n.nodeValue.replace(/\s+/g, ' ').trim();
        if (t) out.push(t);
      } else if (n.nodeType === 1) {
        const tag = n.tagName.toUpperCase();
        if (tag === 'SVG' || tag === 'STYLE' || tag === 'SCRIPT' || tag === 'TITLE') return;
        if (tag === 'IMG') {
          if (n.alt && n.alt.trim()) out.push(n.alt.trim());
          return;
        }
        for (const c of n.childNodes) walk(c);
      }
    };
    roots.forEach(walk);
    return out;
  }

  // Строки окна: имя, потом (подсказка), потом эмодзи. Имя - первый текст после прошлой строки.
  function waParseRows(tokens) {
    const rows = [];
    let pending = null;
    for (const tok of tokens) {
      if (WA_TAB.test(tok)) {
        pending = null; // вкладки идут до строк; всё, что набралось выше них, - заголовок окна
        rows.length = 0;
      } else if (WA_NOISE.test(tok) || /^\d+$/.test(tok)) {
        continue; // подсказки, заголовок окна и числа рядом со вкладками ("Все" и "3" лежат отдельными текстами)
      } else if (EMOJI_ONLY.test(tok) && EMOJI_ANY.test(tok)) {
        if (pending !== null) {
          rows.push({ name: WA_SELF.test(pending) ? 'Я' : pending, emoji: tok.replace(/\s+/g, '') });
          pending = null;
        }
      } else if (pending === null) {
        pending = tok;
      }
    }
    return rows;
  }

  // Строки окна лучше всего читаются по подписи (aria-label), она не зависит от вёрстки:
  //   "Анна reacted with 👍"                            - обычный контакт
  //   "You reacted with 🙏🏼 Click to remove"            - своя реакция
  //   "Maybe Имя, +7 700 000 00 00 reacted with 🙏"      - человек не из контактов
  // Подписи на других языках в окне пока не найдены; когда найдутся, их добавить в WA_REACT_LABELS.
  const WA_REACT_LABELS = [/^(.+?)\s+reacted with\s+(.+?)(?:\s+(?:Click|Tap)\s+to\s+remove)?\s*$/i];
  const WA_YOU = /^(?:You|Вы|Сіз)$/i;

  function waParseReactLabel(label) {
    let m = null;
    for (const re of WA_REACT_LABELS) {
      m = re.exec((label || '').trim());
      if (m) break;
    }
    if (!m) return null;
    const emoji = m[2].replace(/\s+/g, '');
    if (!EMOJI_ANY.test(emoji)) return null;
    const who = m[1].trim();
    if (WA_YOU.test(who)) return { name: 'Я', emoji };
    const maybe = /^Maybe\s+(.+)$/i.exec(who);
    if (!maybe) return { name: who, emoji };
    // "Maybe Имя, +7 700 000 00 00": WhatsApp не уверен, кто это; имя из подписи в архиве подставляется потом.
    const pn = /^(.*?),\s*(\+?\d[\d\s()\-]{4,})$/.exec(maybe[1].trim());
    const info = pn ? { name: pn[1].trim(), number: pn[2].trim() } : { name: maybe[1].trim(), number: null };
    return { name: info.number ? `${info.name} (${info.number})` : info.name, emoji, maybe: info };
  }

  // Строки окна по подписям; вложенные друг в друга (подпись и у строки, и у её части) считаются одной.
  function waLabelRows() {
    const found = [];
    for (const n of document.body.querySelectorAll('[aria-label]')) {
      if (n.closest('#main [data-id]')) continue;
      const r = waParseReactLabel(n.getAttribute('aria-label'));
      if (r) found.push({ n, ...r });
    }
    return found.filter((a) => !found.some((b) => b !== a && b.n.contains(a.n)));
  }

  // Подписи "Maybe ...": человек, который не вписан в контакты. В архиве он подписан как автор своих
  // сообщений (номером или именем); находим его там по номеру или по имени. Не нашли - имя и номер.
  function waResolveMaybe(messages) {
    const authors = [...new Set(messages.map((m) => m.author).filter((a) => a && a !== 'Я' && a !== 'служебное' && a !== 'выгрузка'))];
    const digits = (x) => String(x || '').replace(/\D/g, '');
    const plain = (x) => String(x || '').replace(/^[~\s]+/, '').trim().toLowerCase();
    for (const m of messages) {
      if (!m.reactions) continue;
      for (const g of m.reactions.groups) {
        for (const p of g.people) {
          if (!p.maybe) continue;
          const d = digits(p.maybe.number);
          const hit = authors.find((a) => (d.length >= 6 && digits(a) === d) || (plain(a) && plain(a) === plain(p.maybe.name)));
          if (hit) p.name = hit;
          delete p.maybe;
        }
      }
    }
  }

  // Сверка со значком: набор эмодзи должен совпасть, а если на значке есть число - то и число строк.
  function waRowsToReactions(rows, info) {
    if (!rows.length || (info.counted && rows.length !== info.total)) return null;
    const groups = info.emojis.map((e) => ({ emoji: e, people: [], count: 0 }));
    for (const r of rows) {
      const g = groups.find((x) => noVs(x.emoji) === noVs(r.emoji));
      if (!g) return null;
      const person = { name: r.name };
      if (r.maybe) person.maybe = r.maybe;
      g.people.push(person);
      g.count++;
    }
    const used = groups.filter((g) => g.count);
    return used.length ? { groups: used, total: rows.length } : null;
  }

  // Только значки: одна эмодзи - число рядом, несколько - общее число.
  function waPillOnly(info) {
    if (info.emojis.length === 1) return { groups: [{ emoji: info.emojis[0], people: [], count: info.total }], total: info.total };
    return { groups: info.emojis.map((e) => ({ emoji: e, people: [], count: null })), total: info.total };
  }

  // Новые элементы страницы (окно реакций) - верхние в своём дереве. Список сообщений не считается:
  // при прокрутке он сам дорисовывает строки. С info берутся те, где есть эмодзи значка:
  // так не попадают чужие обновления страницы (список чатов, статус в шапке).
  function waNewRoots(before, scroller, info) {
    const fresh = new Set();
    for (const n of document.body.querySelectorAll('*')) {
      if (!before.has(n) && !(scroller && scroller.contains(n))) fresh.add(n);
    }
    const tops = [...fresh].filter((n) => !fresh.has(n.parentElement));
    if (!info) return tops;
    return tops.filter((n) => waTokens([n]).some((t) => info.emojis.some((e) => noVs(e) === noVs(t))));
  }

  // Строки окна НЕ нажимаем: нажатие на свою строку удаляет реакцию.
  async function waCloseReactions(roots, byLabels) {
    const gone = () => roots.every((r) => !r.isConnected) && (!byLabels || !waLabelRows().length);
    const attempts = [
      () => {
        for (const r of roots) {
          const x = r.querySelector('[data-icon="x"], [data-icon="x-viewer"], [aria-label="Close" i], [aria-label="Закрыть" i]');
          if (x) return press(x.closest('[role="button"], button') || x);
        }
      },
      () => {
        const t = document.activeElement || document.body;
        for (const type of ['keydown', 'keyup']) t.dispatchEvent(new KeyboardEvent(type, { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true }));
      },
      () => {
        // Клик мимо окна. Если над шапкой лежит подложка окна - полный клик по ней,
        // иначе только нажатие, как в waCloseMenu: сама шапка по клику открывает профиль.
        const r = document.querySelector('#main header').getBoundingClientRect();
        const x = r.x + r.width - 260;
        const y = r.y + r.height / 2;
        const target = document.elementFromPoint(x, y);
        if (!target) return;
        if (roots.some((root) => root.contains(target))) press(target);
        else for (const t of ['pointerdown', 'mousedown']) fire(target, t, x, y);
      },
    ];
    for (const attempt of attempts) {
      if (gone()) break;
      attempt();
      if (await waitFor(gone, 900)) break;
    }
    return gone();
  }

  async function waReadReactionsOnce(el) {
    const pill = waFindReactionPill(el);
    if (!pill) return null;
    const info = waParsePill(textOf(pill));
    if (!info) return null;
    if (waReactionsOff) {
      runStats.noNames++;
      return waPillOnly(info);
    }

    report({ status: 'Читаю реакции...' });
    el.scrollIntoView({ block: 'center' });
    await sleep(100);
    const scroller = waFindScroller(el);
    const before = new Set(document.body.querySelectorAll('*'));
    press(pill);
    // Окно нашлось, когда появились строки с подписью "reacted with" или новые элементы с эмодзи значка.
    const look = () => {
      const rows = waLabelRows();
      const roots = rows.length
        ? waNewRoots(before, scroller, null).filter((r) => rows.some((x) => r.contains(x.n)))
        : waNewRoots(before, scroller, info);
      return rows.length || roots.length ? { rows, roots } : null;
    };
    let found = await waitFor(look, 1500);
    if (!found) {
      // Окно могло открыться, но без наших эмодзи (долго грузится, другая разметка): окно с role="dialog"
      // закрываем, чтобы оно не осталось поверх чата и не мешало следующим сообщениям.
      const stray = waNewRoots(before, scroller, null).filter((n) => n.matches('[role="dialog"]') || n.querySelector('[role="dialog"]'));
      if (stray.length && !(await waCloseReactions(stray, false))) {
        waReactionsOff = true;
        runStats.stuck = true;
      }
      waReactionsBad++;
      if (waReactionsBad >= 3) waReactionsOff = true;
      runStats.noNames++;
      return waPillOnly(info);
    }
    await sleep(350); // список людей подгружается чуть позже самого окна
    const again = look();
    if (again) found = { rows: again.rows, roots: [...new Set([...again.roots, ...found.roots])] };
    const byLabels = found.rows.length > 0;
    const roots = found.roots.length ? found.roots : waNewRoots(before, scroller, null);
    let rx = byLabels ? waRowsToReactions(found.rows, info) : null;
    let tokens = null;
    if (!rx) {
      tokens = waTokens(roots);
      rx = waRowsToReactions(waParseRows(tokens), info);
    }

    const closed = await waCloseReactions(roots, byLabels);
    if (!closed) {
      waReactionsOff = true;
      runStats.stuck = true;
    }
    if (rx) {
      waReactionsBad = 0;
      return rx;
    }
    console.warn('[Выгрузка переписки] окно реакций не разобрано: строки или эмодзи не сошлись со значком', info, found.rows.map((x) => x.n.getAttribute('aria-label')), tokens);
    waReactionsBad++;
    if (waReactionsBad >= 3) waReactionsOff = true;
    runStats.noNames++;
    return waPillOnly(info);
  }

  // После окна WhatsApp может сдвинуть список (прыжок вниз): ставим сообщение обратно на место.
  async function waReadReactions(el) {
    const rx = await waReadReactionsOnce(el);
    if (rx && el.isConnected) {
      el.scrollIntoView({ block: 'center' });
      await sleep(80);
    }
    return rx;
  }

  // Найти в странице одно из последних прочитанных сообщений (ids - от самого свежего). После нажатий
  // список может уехать (прыжок вниз, WhatsApp выгружает дальние строки), а выгрузка идёт по порядку:
  // потеряв своё место, она молча пропустила бы всё между старым местом и новым. Поэтому место
  // ищем: сначала вверх, потом вниз. Возвращает найденный id или null.
  async function waRelocate(main, scroller, ids) {
    const find = () => {
      const present = new Set([...main.querySelectorAll('[data-id]')].map((x) => x.getAttribute('data-id')));
      return ids.find((id) => present.has(id)) || null;
    };
    let hit = find();
    if (hit || !scroller) return hit;
    for (const dir of [-1, 1]) {
      let stuckAt = 0;
      for (let i = 0; i < 60 && !stopAsked; i++) {
        const pos = scroller.scrollTop;
        scroller.scrollTop = pos + dir * scroller.clientHeight * 0.8;
        await sleep(450);
        if ((hit = find())) return hit;
        if (Math.abs(scroller.scrollTop - pos) < 2) {
          await sleep(700); // у края WhatsApp подгружает ещё сообщения
          if ((hit = find())) return hit;
          if (++stuckAt >= 3) break;
        } else stuckAt = 0;
      }
    }
    return null;
  }

  async function runWhatsApp(startEl) {
    const main = document.querySelector('#main');
    const titleEl = main.querySelector('header span[dir="auto"]');
    const title = titleEl ? titleEl.textContent.trim() : 'чат';
    const scroller = waFindScroller(startEl);
    const startId = startEl.getAttribute('data-id');
    report({ title });
    if (document.querySelector('[role="menuitem"]')) await waCloseMenu();
    const seen = new Set();
    const messages = [];
    const mediaFiles = [];
    let idle = 0;
    let last = null;
    let lastId = null;
    const trail = []; // id прочитанных сообщений по порядку
    const list = () => [...main.querySelectorAll('[data-id]')].filter((x) => !x.parentElement.closest('[data-id]'));

    while (!stopAsked) {
      let els = list();
      let fresh;
      if (lastId === null) {
        const startIdx = els.findIndex((x) => x.getAttribute('data-id') === startId);
        fresh = (startIdx >= 0 ? els.slice(startIdx) : els).filter((x) => !seen.has(x.getAttribute('data-id')));
      } else {
        // Идём строго после последнего прочитанного сообщения. Его нет на странице - место потеряно: ищем.
        let idx = els.findIndex((x) => x.getAttribute('data-id') === lastId);
        if (idx < 0) {
          report({ status: 'Страница сдвинулась, ищу место...', messages: messages.length, files: mediaFiles.length });
          // Последнее сообщение могло исчезнуть (удалено): годится любое из последних прочитанных,
          // всё прочитанное при этом пропускается.
          const found = await waRelocate(main, scroller, trail.slice(-8).reverse());
          els = list();
          if (found) {
            lastId = found;
            idx = els.findIndex((x) => x.getAttribute('data-id') === lastId);
          }
        }
        if (idx >= 0) {
          fresh = els.slice(idx + 1).filter((x) => !seen.has(x.getAttribute('data-id')));
        } else {
          // Не нашли: берём то, что на странице, но пропуск записываем, чтобы он был виден в архиве.
          runStats.gaps++;
          messages.push({ date: null, time: null, author: 'выгрузка', reply: null, forwarded: false, files: [], failed: [],
            text: '[ПРОПУСК: после этого места часть сообщений не прочиталась, страница сместилась и вернуться не удалось. Выгрузи этот участок ещё раз]' });
          fresh = els.filter((x) => !seen.has(x.getAttribute('data-id')));
          lastId = null; // старое место потеряно, дальше ориентируемся по тому, что прочитано
        }
      }
      for (const el of fresh) {
        if (stopAsked) break;
        if (!el.isConnected) break; // страница сдвинулась: список строим заново, ничего не пропуская
        // WhatsApp рисует только видимые сообщения, остальные - пустые заготовки той же высоты.
        // Пустую сначала показать и дождаться, пока дорисуется, иначе она уйдёт как пустая и пропадёт.
        if (!el.querySelector('[data-testid="msg-container"]') && !textOf(el).trim()) {
          el.scrollIntoView({ block: 'center' });
          for (let k = 0; k < 14 && el.isConnected && !el.querySelector('[data-testid="msg-container"]') && !textOf(el).trim(); k++) await sleep(150);
          if (!el.isConnected) break;
        }
        seen.add(el.getAttribute('data-id'));
        lastId = el.getAttribute('data-id');
        trail.push(lastId);
        await waExpandReadMore(el);
        const msg = waReadMessage(el, title);
        const box = el.querySelector('[data-testid="msg-container"]');
        const album = waAlbumTiles(el);
        if (album.length) {
          report({ status: `Скачиваю альбом: ${album.length}...`, messages: messages.length, files: mediaFiles.length });
          const res = await waFetchAlbum(album);
          for (const f of res.files) {
            const path = mediaPath(mediaFiles.length + 1, f.name);
            mediaFiles.push({ name: path, blob: f.blob });
            msg.files.push({ path });
          }
          if (res.failed) msg.failed.push({ name: `альбом: ${res.failed} из ${album.length}`, why: 'не открылся просмотр или нет кнопки "Скачать"' });
          if (box) msg.text = msg.text || '';
          else {
            msg.text = msg.text && !/^ic-/.test(msg.text) ? msg.text : '';
            if (!msg.author || msg.author === 'служебное') msg.author = waAuthorByPosition(el, title);
          }
          if (!msg.text && msg.files.length === 0 && !msg.failed.length) msg.text = '[альбом]';
        } else if (!box) {
          const sys = textOf(el).trim();
          if (!sys) continue;
          msg.author = 'служебное';
          msg.text = sys;
        } else if (el.querySelector('[data-testid="call-log-system-message"]')) {
          msg.text = waCallText(el);
        } else if (el.querySelector(WA_MEDIA) || !msg.text) {
          report({ status: 'Скачиваю файл...', messages: messages.length, files: mediaFiles.length });
          const r = await waFetchMedia(el, !!msg.text);
          if (r.blob) {
            const path = mediaPath(mediaFiles.length + 1, r.name);
            mediaFiles.push({ name: path, blob: r.blob });
            msg.files.push({ path });
            const d = /(\d{4})-(\d{2})-(\d{2}) at (\d{2})\.(\d{2})/.exec(r.name || '');
            if (d && !msg.date) {
              msg.date = `${d[3]}.${d[2]}.${d[1]}`;
              if (!msg.time) msg.time = `${d[4]}:${d[5]}`;
            }
          } else if (r.none) {
            if (!msg.text) msg.text = '[без текста и файла: удалённое или служебное]';
          } else {
            msg.failed.push({ name: 'вложение', why: r.why });
          }
        }
        const rx = await waReadReactions(el);
        if (rx) msg.reactions = rx;
        messages.push(msg);
        last = el;
        report({ status: 'Читаю сообщения...', messages: messages.length, files: mediaFiles.length });
      }
      const atEnd = !scroller || scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4;
      idle = !fresh.length && atEnd ? idle + 1 : 0;
      if (atEnd && scroller) {
        // Последние сообщения подгружаются с задержкой: прижаться к низу и подождать.
        scroller.scrollTop = scroller.scrollHeight;
        await sleep(500);
      }
      if (idle >= 6) break;
      if (scroller) {
        if (fresh.length && last && last.isConnected) last.scrollIntoView({ block: 'start' });
        else scroller.scrollTop += scroller.clientHeight * 0.8;
      }
      await sleep(350);
    }

    // В тексте сообщения с вложением даты нет, берём её у соседей.
    let prev = null;
    for (const m of messages) { if (m.date) prev = m.date; else m.date = prev; }
    let next = null;
    for (let i = messages.length - 1; i >= 0; i--) { if (messages[i].date) next = messages[i].date; else messages[i].date = next; }

    waResolveMaybe(messages);
    return saveArchive(title, 'WhatsApp', 'whatsapp', messages, mediaFiles, stopAsked);
  }

  // ---------- Telegram (web.telegram.org/k) ----------

  const TG_EXT = {
    'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm',
    'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'application/pdf': 'pdf',
  };

  async function tgName(R, id, cache) {
    if (!id) return null;
    if (cache.has(id)) return cache.get(id);
    let name = String(id);
    try {
      if (id === window.rootScope.myId) name = 'Я';
      else if (id > 0) {
        const u = await R.appUsersManager.getUser(id);
        name = [u.first_name, u.last_name].filter(Boolean).join(' ') || u.username || name;
      } else {
        const c = await R.appChatsManager.getChat(-id);
        name = c.title || name;
      }
    } catch (e) { /* остаётся номер */ }
    cache.set(id, name);
    return name;
  }

  // Скрытые за словом ссылки в тексте иначе потеряются.
  function tgText(m) {
    let text = m.message || '';
    const links = (m.totalEntities || m.entities || []).filter((e) => e._ === 'messageEntityTextUrl' && e.url).sort((a, b) => b.offset - a.offset);
    for (const e of links) {
      const at = e.offset + e.length;
      text = `${text.slice(0, at)} (${e.url})${text.slice(at)}`;
    }
    return text;
  }

  function tgDocName(doc, id) {
    if (doc.file_name) return doc.file_name;
    const ext = TG_EXT[doc.mime_type] || 'bin';
    const kind = { voice: 'голосовое', round: 'кружок', video: 'видео', audio: 'аудио', gif: 'анимация' }[doc.type] || 'файл';
    return `${kind} ${id}.${ext}`;
  }

  async function tgFetchMedia(m, msg, mediaFiles) {
    const media = m.media;
    if (!media) return;
    let target = null;
    let thumb = null;
    let name = null;
    if (media.photo) {
      target = media.photo;
      const sizes = (target.sizes || []).filter((s) => s.w);
      thumb = sizes.sort((a, b) => b.w * b.h - a.w * a.h)[0];
      name = `фото ${m.mid}.jpg`;
    } else if (media.document) {
      target = media.document;
      if (target.type === 'sticker' || target.sticker) {
        const alt = (target.attributes || []).find((a) => a._ === 'documentAttributeSticker');
        msg.text = [msg.text, `[стикер ${alt && alt.alt ? alt.alt : ''}]`.replace(' ]', ']')].filter(Boolean).join('\n');
        return;
      }
      name = tgDocName(target, m.mid);
    } else {
      if (media.poll) {
        const p = media.poll;
        const q = p.question && p.question.text !== undefined ? p.question.text : p.question;
        const opts = (p.answers || []).map((a) => `- ${a.text && a.text.text !== undefined ? a.text.text : a.text}`);
        msg.text = [msg.text, `[опрос] ${q}`, ...opts].filter(Boolean).join('\n');
      } else if (media.geo && media.geo.lat !== undefined) {
        msg.text = [msg.text, `[геопозиция] ${media.geo.lat}, ${media.geo.long}`].filter(Boolean).join('\n');
      } else if (media.phone_number) {
        msg.text = [msg.text, `[контакт] ${media.first_name || ''} ${media.last_name || ''} ${media.phone_number}`].filter(Boolean).join('\n');
      }
      return;
    }
    try {
      const blob = await window.appDownloadManager.downloadMedia(thumb ? { media: target, thumb } : { media: target });
      const path = mediaPath(mediaFiles.length + 1, name);
      mediaFiles.push({ name: path, blob });
      msg.files.push({ path });
    } catch (e) {
      msg.failed.push({ name, why: e && (e.message || e.type) ? e.message || e.type : 'ошибка загрузки' });
    }
  }

  // ---------- Реакции Telegram ----------
  // Всё берётся из самого сообщения, без нажатий: m.reactions.results - какие реакции и сколько,
  // m.reactions.recent_reactions - кто и когда поставил (Telegram отдаёт её не везде: в больших
  // группах и каналах списка нет, остаются числа).

  function tgPeerId(p) {
    if (typeof p === 'number') return p;
    if (!p) return null;
    if (p._ === 'peerUser' || (!p._ && p.user_id)) return +p.user_id;
    if (p._ === 'peerChat' || (!p._ && p.chat_id)) return -p.chat_id;
    if (p._ === 'peerChannel' || (!p._ && p.channel_id)) return -p.channel_id;
    return null;
  }

  function tgSameReaction(a, b) {
    if (!a || !b || a._ !== b._) return false;
    if (a._ === 'reactionEmoji') return a.emoticon === b.emoticon;
    if (a._ === 'reactionCustomEmoji') return String(a.document_id) === String(b.document_id);
    return true;
  }

  // Своя (платная) эмодзи Telegram хранится документом; значок берём из его атрибута. Не вышло - метка.
  async function tgReactionEmoji(R, reaction, cache) {
    if (!reaction) return null;
    if (reaction._ === 'reactionEmoji') return reaction.emoticon;
    if (reaction._ === 'reactionPaid') return '⭐';
    if (reaction._ !== 'reactionCustomEmoji') return null;
    const key = String(reaction.document_id);
    if (cache.has(key)) return cache.get(key);
    let out = '[своя эмодзи]';
    for (const manager of ['appEmojiManager', 'appCustomEmojiManager']) {
      try {
        const docs = await R[manager].getCustomEmojiDocuments([reaction.document_id]);
        const doc = Array.isArray(docs) ? docs[0] : docs;
        const attr = doc && (doc.attributes || []).find((a) => a._ === 'documentAttributeCustomEmoji');
        if (attr && attr.alt) {
          out = attr.alt;
          break;
        }
      } catch (e) { /* пробуем следующий менеджер */ }
    }
    cache.set(key, out);
    return out;
  }

  // Время реакции: только часы и минуты; если реакция поставлена не в день сообщения - с датой, иначе не понять, когда.
  function tgReactionTime(date, messageDay) {
    const d = new Date(date * 1000);
    return fmtDate(d) === messageDay ? fmtTime(d) : `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${fmtTime(d)}`;
  }

  async function tgReadReactions(R, m, peerId, names, emojiCache, messageDay) {
    const rs = m.reactions;
    if (!rs || !Array.isArray(rs.results) || !rs.results.length) return null;
    try {
      const recent = Array.isArray(rs.recent_reactions) ? rs.recent_reactions : [];
      const myId = window.rootScope.myId;
      const groups = [];
      for (const r of rs.results) {
        const emoji = await tgReactionEmoji(R, r.reaction, emojiCache);
        if (!emoji) continue;
        const people = [];
        const seen = new Set();
        const add = async (id, date) => {
          if (id === null || id === undefined || seen.has(id)) return;
          seen.add(id);
          const p = { name: await tgName(R, id, names) };
          if (date) p.time = tgReactionTime(date, messageDay);
          people.push(p);
        };
        for (const x of recent) {
          if (tgSameReaction(x.reaction, r.reaction)) await add(tgPeerId(x.peer_id), x.date);
        }
        // Своя реакция отмечена в самом счётчике, даже когда списка "кто" нет.
        if ((r.pFlags && r.pFlags.chosen) || r.chosen_order !== undefined) await add(myId, null);
        // Личный чат: участников двое, значит остаток - собеседник.
        if (r.count - people.length === 1 && peerId > 0 && peerId !== myId) await add(peerId, null);
        groups.push({ emoji, people, count: r.count });
      }
      return groups.length ? { groups, total: groups.reduce((s, g) => s + g.count, 0) } : null;
    } catch (e) {
      console.warn('[Выгрузка переписки] реакции сообщения не прочитались', e);
      return null;
    }
  }

  async function runTelegram(startEl) {
    const R = window.rootScope.managers;
    const M = R.appMessagesManager;
    const chat = window.appImManager.chat;
    const { peerId, threadId } = chat;
    const titleEl = document.querySelector('.chat-info .peer-title');
    const title = titleEl ? titleEl.textContent.trim() : 'чат';
    // У альбома в одном пузыре несколько сообщений: начинаем с самого раннего.
    const startMid = Math.min(...[startEl, ...startEl.querySelectorAll('[data-mid]')].map((x) => +x.dataset.mid).filter(Boolean));

    report({ title, status: 'Ищу сообщения...' });
    const mids = [];
    let offsetId = 0;
    for (let reached = false; !reached && !stopAsked;) {
      const h = await M.getHistory({ peerId, threadId, limit: 100, offsetId, addOffset: 0 });
      const batch = h.history || [];
      if (!batch.length) break;
      for (const mid of batch) {
        if (mid < startMid) { reached = true; break; }
        mids.push(mid);
      }
      const oldest = batch[batch.length - 1];
      if (h.isEnd && h.isEnd.top) break;
      if (offsetId && oldest >= offsetId) break;
      offsetId = oldest;
      report({ status: `Нашёл: ${plural(mids.length, 'сообщение', 'сообщения', 'сообщений')}` });
    }
    mids.reverse();

    const names = new Map();
    const emojiCache = new Map();
    const messages = [];
    const mediaFiles = [];
    for (const mid of mids) {
      if (stopAsked) break;
      const m = await M.getMessageByPeer(peerId, mid);
      if (!m) continue;
      const when = new Date(m.date * 1000);
      const msg = { date: fmtDate(when), time: fmtTime(when), author: await tgName(R, m.fromId, names), reply: null, forwarded: false, text: tgText(m), files: [], failed: [] };
      if (m._ === 'messageService') {
        msg.text = `[служебное: ${m.action ? m.action._.replace(/^messageAction/, '') : ''}]`;
      }
      if (m.fwd_from) {
        msg.forwarded = m.fwd_from.from_name || (m.fwd_from.fromId ? await tgName(R, m.fwd_from.fromId, names) : true);
      }
      const replyId = m.reply_to && (m.reply_to.reply_to_msg_id || m.reply_to_mid);
      if (replyId) {
        msg.reply = 'сообщение вне выгрузки';
        try {
          const mid2 = m.reply_to_mid || replyId;
          const r = await M.getMessageByPeer(peerId, mid2);
          if (r) msg.reply = `${await tgName(R, r.fromId, names)}: ${(r.message || '[вложение]').slice(0, 300)}`;
        } catch (e) { /* остаётся заглушка */ }
      }
      report({ status: `Сообщение ${messages.length + 1} из ${mids.length}`, messages: messages.length, files: mediaFiles.length, frac: (messages.length + 1) / mids.length });
      await tgFetchMedia(m, msg, mediaFiles);
      const rx = await tgReadReactions(R, m, peerId, names, emojiCache, msg.date);
      if (rx) msg.reactions = rx;
      messages.push(msg);
    }
    return saveArchive(title, 'Telegram', 'telegram', messages, mediaFiles, stopAsked);
  }

  // ---------- Запуск ----------

  async function start(run, el) {
    if (running) return;
    running = true;
    stopAsked = false;
    startedAt = performance.now();
    runStats.noNames = 0;
    runStats.stuck = false;
    runStats.gaps = 0;
    waReactionsOff = false;
    waReactionsBad = 0;
    showProgress();
    try {
      const r = await run(el);
      const failed = r.failed ? `Не скачалось: ${plural(r.failed, 'файл', 'файла', 'файлов')}, отмечено в переписке` : '';
      const stopped = r.stopped ? 'Остановлено вручную: сохранено не до конца чата' : '';
      const reactions = runStats.noNames ? `Реакции без имён: ${plural(runStats.noNames, 'сообщение', 'сообщения', 'сообщений')}, отмечено в переписке` : '';
      const stuck = runStats.stuck ? 'Окно реакций WhatsApp не закрылось, закрой его вручную' : '';
      const gaps = runStats.gaps ? `ВНИМАНИЕ: ${plural(runStats.gaps, 'пропуск', 'пропуска', 'пропусков')} в переписке (строка "ПРОПУСК"), выгрузи этот участок ещё раз` : '';
      showResult('ok', 'Готово, архив в Загрузках', statsText(r.messages, r.files), r.fname, [gaps, stopped, failed, reactions, stuck].filter(Boolean).join('. '), r.took);
    } catch (e) {
      console.error('[Выгрузка переписки]', e);
      showResult('bad', 'Не получилось', e.message || String(e));
    } finally {
      running = false;
      catchDownload = null;
    }
  }

  document.addEventListener('contextmenu', (e) => {
    if (running || !(e.target instanceof Element)) return;
    let el = null;
    let run = null;
    if (IS_WA) {
      el = e.target.closest('#main [data-id]');
      while (el && el.parentElement.closest('[data-id]')) el = el.parentElement.closest('[data-id]');
      run = runWhatsApp;
    } else {
      el = e.target.closest('.bubble[data-mid]');
      run = runTelegram;
      if (!el && location.pathname.startsWith('/a') && e.target.closest('.Message')) {
        showResult('bad', 'Нужна другая версия Telegram', 'Выгрузка работает на web.telegram.org/k');
      }
    }
    if (!el) return hideMenuBtn();
    const { clientX: x, clientY: y } = e;
    setTimeout(() => showMenuBtn(x, y, () => start(run, el)), 0);
  }, true);

  document.addEventListener('pointerdown', (e) => {
    if (pick && e.button === 0 && !e.composedPath().includes(pick)) hideMenuBtn();
  }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideMenuBtn(); }, true);
})();
