/* app.js — интерфейс: табло (ноутбук), телефон ведущего, телефон игрока. */
(function () {
  'use strict';

  var Game = window.Game;
  var NS = window.SV;

  var qs = new URLSearchParams(location.search);

  var App = {
    mode: (function () {
      var r = qs.get('role');
      if (r === 'host') return 'host';
      if (r === 'player') return 'player';
      if (r === 'board') return 'board';
      if (qs.get('join') === '1') return 'join';
      if (!r) {
        // телефон открыл сайт без параметров → показываем экран «ввести код комнаты»
        var small = false;
        try { small = !!(window.matchMedia && window.matchMedia('(max-width: 900px)').matches); } catch (e) {}
        var touch = ('ontouchstart' in window) || (navigator.maxTouchPoints || 0) > 0;
        if (small && touch) return 'join';
      }
      return 'board';
    })(),
    debug: false,
    room: qs.get('room') || '',
    state: null,
    view: null,
    content: null,
    config: null,
    transport: null,
    clients: {},
    token: '',
    nick: '',
    myId: null,
    connected: false,
    joined: false,
    reject: '',
    ageOk: false,
    hostReady: false,
    spinShown: 0,
    slow: false,
    slowTimer: null,
    helloTimer: null,
    netError: ''
  };

  /* ---------------- утилиты ---------------- */

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }

  function makeCode() {
    var chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    var out = '';
    for (var i = 0; i < 6; i++) out += chars[Math.floor(Math.random() * chars.length)];
    return out;
  }

  function baseUrl() {
    if (location.protocol === 'file:') return location.href.split('?')[0].split('#')[0];
    return location.origin + location.pathname;
  }

  function joinUrl(role) {
    return baseUrl() + '?role=' + role + '&room=' + App.room;
  }

  function shortAddr() {
    return baseUrl().replace(/^[a-z]+:\/\//i, '').replace(/\/$/, '');
  }

  function playerById(v, id) {
    if (!v) return null;
    for (var i = 0; i < v.players.length; i++) if (v.players[i].id === id) return v.players[i];
    return null;
  }

  function isFinalist(v, id) {
    return !!(v.final && v.final.finalistIds.indexOf(id) >= 0);
  }

  function imgTag(src, crop) {
    var name = String(src).split('/').pop();
    var cls = crop === 'left' ? ' crop-left' : '';
    return '<img class="qimg' + cls + '" src="' + esc(src) + '" data-name="' + esc(name) + '" onerror="UI.imgFail(this)" alt="">';
  }

  function playersStrip(v, highlight) {
    return '<div class="players">' + v.players.map(function (p) {
      var cls = 'pcard';
      if (p.id === v.selectorId) cls += ' selector';
      if (p.id === v.buzzedId) cls += ' buzzed';
      if (p.score < 0) cls += ' neg';
      return '<div class="' + cls + '">' +
        '<div class="pnick">' + esc(p.nick) + (p.approx ? ' <span class="badge" title="Приблизительный ответ">≈</span>' : '') + '</div>' +
        '<div class="pscore">' + p.score + '</div>' +
        (p.id === v.selectorId ? '<div class="ptag">выбирает</div>' : '') +
        '</div>';
    }).join('') + '</div>';
  }

  /* Если табло не прислало состояние за 4 секунды — показываем подсказку. */
  function waitForBoard() {
    clearTimeout(App.slowTimer);
    App.slow = false;
    App.slowTimer = setTimeout(function () {
      if (!App.joined) { App.slow = true; render(); }
    }, 4000);
  }

  /* ---------------- загрузка контента ---------------- */

  function loadJSON(url, fallback) {
    function viaXHR() {
      return new Promise(function (resolve, reject) {
        try {
          var x = new XMLHttpRequest();
          x.open('GET', url, true);
          x.onload = function () {
            if (x.status >= 200 && x.status < 300) {
              try { resolve(JSON.parse(x.responseText)); } catch (e) { reject(e); }
            } else if (x.status === 0 && x.responseText) {
              try { resolve(JSON.parse(x.responseText)); } catch (e2) { reject(e2); }
            } else reject(new Error(url + ' ' + x.status));
          };
          x.onerror = function () { reject(new Error('network')); };
          x.send();
        } catch (e) { reject(e); }
      });
    }
    var p;
    try {
      if (typeof fetch === 'function') {
        p = fetch(url, { cache: 'no-store' }).then(function (r) {
          if (!r.ok) throw new Error(url + ' ' + r.status);
          return r.json();
        });
      } else {
        p = viaXHR();
      }
    } catch (e) { p = viaXHR(); }
    return p.catch(function () {
      if (fallback) return fallback;
      return viaXHR().catch(function () { throw new Error('Не удалось загрузить ' + url); });
    });
  }

  function boot() {
    Promise.all([
      loadJSON('content.json', window.__CONTENT_FALLBACK__),
      loadJSON('config.json', window.__CONFIG_FALLBACK__)
    ]).then(function (res) {
      App.content = res[0];
      App.config = res[1];
      if (App.mode === 'join') { showJoin(); return; }
      if (App.mode === 'board') boardInit();
      else clientInit();
    }).catch(function (e) {
      document.getElementById('app').innerHTML =
        '<div class="fatal">Не удалось загрузить content.json или config.json.<br>' +
        'Откройте сайт через сервер (хостинг или <code>python3 -m http.server</code>), а не двойным кликом по файлу.<br>' +
        '<span class="muted">' + esc(e.message) + '</span></div>';
    });
  }

  /* ================================================================
     ТАБЛО (ноутбук) — авторитетный узел
     ================================================================ */

  function boardInit() {
    var savedRoom = localStorage.getItem('svoyak_room');
    App.room = App.room || savedRoom || makeCode();
    localStorage.setItem('svoyak_room', App.room);

    var st = Game.createState({ room: App.room, config: App.config, content: App.content });
    var saved = null;
    try { saved = JSON.parse(localStorage.getItem('svoyak_state_' + App.room) || 'null'); } catch (e) {}
    if (saved && saved.room === App.room) {
      Object.keys(saved).forEach(function (k) { if (k !== 'content' && k !== 'config') st[k] = saved[k]; });
    }
    App.state = st;
    App.ageOk = localStorage.getItem('svoyak_age_ok') === '1';

    App.netError = '';
    App.transport = NS.createHostTransport(App.room, {
      onJoin: onJoin,
      onMessage: onMessage,
      onLeave: onLeave,
      onOpen: function () { App.hostReady = true; App.netError = ''; render(); },
      onError: function (msg) {
        console.warn('transport error', msg);
        App.netError = msg;
        render();
      }
    }, App.debug);

    render();
  }

  function persist() {
    if (!App.state) return;
    var s = JSON.parse(JSON.stringify(App.state));
    delete s.content;
    delete s.config;
    try { localStorage.setItem('svoyak_state_' + App.room, JSON.stringify(s)); } catch (e) {}
  }

  function onJoin(clientId, meta) {
    if (!meta) return;
    if (meta.role === 'host') {
      App.clients[clientId] = { role: 'host' };
      sendStateTo(clientId);
      return;
    }
    var st = App.state;
    var existing = null;
    st.players.forEach(function (p) { if (p.token === meta.token) existing = p; });
    if (existing) {
      existing.connected = true;
      App.clients[clientId] = { role: 'player', playerId: existing.id };
      sendStateTo(clientId);
      broadcast();
      return;
    }
    if (st.phase !== 'lobby') {
      App.transport.send(clientId, { type: 'reject', reason: 'Игра уже началась — новые игроки не добавляются' });
      return;
    }
    var err = Game.validateNick(st, meta.nick);
    if (err) {
      App.transport.send(clientId, { type: 'reject', reason: err });
      return;
    }
    var p = Game.addPlayer(st, meta.nick, meta.token);
    App.clients[clientId] = { role: 'player', playerId: p.id };
    broadcast();
  }

  function onLeave(clientId) {
    var meta = App.clients[clientId];
    delete App.clients[clientId];
    if (meta && meta.playerId) {
      var p = Game.getPlayer(App.state, meta.playerId);
      if (p) p.connected = false;
    }
    broadcast();
  }

  function onMessage(clientId, cmd) {
    var meta = App.clients[clientId];
    if (!meta || !cmd) return;
    if (meta.role === 'host') hostAction(cmd);
    else playerAction(meta.playerId, cmd);
  }

  function hostAction(cmd) {
    var st = App.state;
    var res = { ok: true };
    switch (cmd.action) {
      case 'start': res = Game.startGame(st); break;
      case 'pickCell': res = Game.pickCell(st, cmd.cellId); break;
      case 'openAnswers': res = Game.openAnswers(st); break;
      case 'correct': res = Game.judge(st, true); break;
      case 'wrong': res = Game.judge(st, false); break;
      case 'skip': res = Game.skipQuestion(st); break;
      case 'showAnswer': res = Game.showAnswer(st); break;
      case 'next': res = Game.nextCell(st); break;
      case 'undo': res = Game.undoLastScore(st); break;
      case 'setScore': res = Game.setScoreManual(st, cmd.playerId, cmd.value); break;
      case 'endGame': res = Game.endGame(st); break;
      case 'removeApprox': res = Game.removeApprox(st, cmd.playerId); break;
      case 'finalShowQuestion': res = Game.showFinalQuestion(st); break;
      case 'finalOpenAnswers': res = Game.openFinalAnswers(st); break;
      case 'finalJudge': res = Game.judgeFinal(st, cmd.playerId, cmd.correct); break;
      case 'setHostName':
        st.settings.hostName = String(cmd.value || 'Ведущий').slice(0, 20) || 'Ведущий';
        res = { ok: true };
        break;
      case 'restart':
        App.state = Game.createState({ room: App.room, config: App.config, content: App.content });
        App.clients = {};
        res = { ok: true };
        break;
    }
    broadcast();
    return res;
  }

  function playerAction(playerId, cmd) {
    var st = App.state;
    switch (cmd.action) {
      case 'buzz': Game.buzz(st, playerId); break;
      case 'modifierPayload': Game.applyModifier(st, playerId, cmd.payload); break;
      case 'casinoColor': Game.spinRoulette(st, playerId, cmd.color); break;
      case 'wager': Game.setWager(st, playerId, cmd.amount); break;
      case 'finalAnswer': Game.submitFinalAnswer(st, playerId, cmd.text); break;
    }
    broadcast();
  }

  function sendStateTo(clientId) {
    var meta = App.clients[clientId];
    if (!meta) return;
    var viewer = meta.role === 'host' ? { role: 'host' } : { role: 'player', playerId: meta.playerId };
    App.transport.send(clientId, { type: 'state', state: Game.viewState(App.state, viewer) });
  }

  function broadcast() {
    persist();
    render();
    Object.keys(App.clients).forEach(sendStateTo);
  }

  /* ================================================================
     ТЕЛЕФОНЫ (ведущий и игроки) — клиенты
     ================================================================ */

  function showJoin() {
    var saved = '';
    try { saved = localStorage.getItem('svoyak_last_room') || ''; } catch (e) {}
    document.getElementById('app').innerHTML =
      '<div class="joinwrap">' +
      '<h1 class="logo">СВОЯК</h1>' +
      '<div class="card join">' +
      '<h3>Вход в игру</h3>' +
      '<p class="muted">Введите код комнаты — он показан на табло.</p>' +
      '<input id="joinCode" maxlength="6" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="КОД КОМНАТЫ" value="' + esc(saved) + '" onkeydown="if(event.key===\'Enter\')UI.joinRoom()">' +
      '<div class="reject" id="joinErr" style="display:none"></div>' +
      '<button class="btn primary big" onclick="UI.joinRoom()">Войти</button>' +
      '</div>' +
      '<div class="muted center"><a class="linklike" href="?role=board">Я ведущий — открыть табло</a></div>' +
      '</div>';
    var el = document.getElementById('joinCode');
    if (el && saved) el.select();
  }

  function clientInit() {
    App.room = App.room || '';
    if (!App.room) {
      showJoin();
      return;
    }
    var key = 'svoyak_token_' + App.room + '_' + App.mode;
    App.token = localStorage.getItem(key);
    if (!App.token) {
      App.token = 't' + Math.random().toString(36).slice(2, 12);
      localStorage.setItem(key, App.token);
    }
    App.nick = localStorage.getItem('svoyak_nick_' + App.room) || '';
    App.transport = NS.createClientTransport(App.room, {
      onOpen: function () {
        App.connected = true;
        sendHello();
        waitForBoard();
        render();
      },
      onState: function (v) {
        App.view = v;
        App.joined = true;
        App.reject = '';
        App.slow = false;
        clearTimeout(App.slowTimer);
        App.myId = v.you || App.myId;
        render();
      },
      onReject: function (reason) { App.reject = reason; App.joined = false; render(); },
      onClose: function () { App.connected = false; render(); }
    });

    /* до подключения к серверу комнаты — на всякий случай таймер,
       после подключения waitForBoard() взведёт свой */
    App.slow = false;
    clearTimeout(App.slowTimer);
    App.slowTimer = setTimeout(function () { if (!App.connected) { App.slow = true; render(); } }, 8000);

    /* раз в 8 секунд повторяем hello: страховка от потери сообщений и переподключений */
    clearInterval(App.helloTimer);
    App.helloTimer = setInterval(function () { if (App.connected) sendHello(); }, 8000);

    render();
  }

  function sendHello() {
    if (!App.connected) return;
    if (App.mode === 'player' && !App.nick) return;
    App.transport.send({ type: 'hello', meta: { role: App.mode, token: App.token, nick: App.nick } });
  }

  function sendCmd(cmd) {
    if (App.mode === 'board') hostAction(cmd);
    else App.transport.send({ type: 'cmd', cmd: cmd });
  }

  /* ================================================================
     РЕНДЕР
     ================================================================ */

  function render() {
    var app = document.getElementById('app');
    if (App.mode === 'board') app.innerHTML = boardHTML();
    else if (App.mode === 'host') app.innerHTML = hostHTML();
    else app.innerHTML = playerHTML();
    afterRender();
  }

  function viewForBoard() {
    return Game.viewState(App.state, { role: 'board' });
  }

  /* ---------------- ТАБЛО ---------------- */

  function boardHTML() {
    var v = viewForBoard();

    if (!App.ageOk) {
      return '<div class="overlay">' +
        '<div class="agecard">' +
        '<div class="age18">18+</div>' +
        '<p>' + esc(App.content.ageText || 'В игре есть ненормативная лексика.') + '</p>' +
        '<button class="btn primary big" onclick="UI.ageOk()">Понятно</button>' +
        '</div></div>';
    }

    var html = '';
    if (v.phase === 'lobby') html += boardLobby(v);
    else if (v.phase === 'board') html += boardGrid(v);
    else if (v.phase === 'question') html += boardQuestion(v);
    else if (v.phase === 'modifier') html += boardModifier(v);
    else if (v.phase === 'casino') html += boardCasino(v);
    else if (v.phase === 'final') html += boardFinal(v);
    else if (v.phase === 'results') html += boardResults(v);

    if (v.phase !== 'lobby' && v.phase !== 'results') html += playersStrip(v);
    return html;
  }

  function boardLobby(v) {
    var hostUrl = joinUrl('host');
    var playerUrl = joinUrl('player');
    var fileWarn = location.protocol === 'file:'
      ? '<div class="warnbox">Сайт открыт как файл (file://) — по ссылке телефоны не подключатся. Залейте сайт на хостинг.</div>'
      : '';
    var netWarn = App.netError
      ? '<div class="warnbox">Сервер подключения недоступен: ' + esc(App.netError) + '. Проверьте интернет и обновите страницу.</div>'
      : '';
    var tgShare = 'https://t.me/share/url?url=' + encodeURIComponent(playerUrl) +
      '&text=' + encodeURIComponent('Играем в Свою игру! Открой ссылку и введи никнейм:');
    return '<div class="lobby">' +
      '<h1 class="logo">СВОЯК</h1>' +
      '<div class="roomcode">Комната: <b>' + esc(App.room) + '</b>' + (App.debug ? ' <span class="dbg">DEBUG</span>' : '') + ' <span class="buildtag">сборка 13</span></div>' +
      fileWarn + netWarn +
      '<div class="sharecard main">' +
        '<div class="sharetitle">Ссылка для игроков</div>' +
        '<div class="linktext" id="playerLink">' + esc(playerUrl) + '</div>' +
        '<button class="btn primary big" onclick="UI.copyLink(\'' + esc(playerUrl) + '\', this)">Скопировать ссылку</button>' +
        '<a class="btn" href="' + esc(tgShare) + '" target="_blank" rel="noopener">Отправить в Telegram</a>' +
        '<div class="muted">Скиньте эту ссылку в чат с игроками — они откроют её на телефоне, введут никнейм и окажутся в игре.</div>' +
      '</div>' +
      '<div class="sharecard">' +
        '<div class="sharetitle">Ссылка для ведущего</div>' +
        '<div class="linktext" id="hostLink">' + esc(hostUrl) + '</div>' +
        '<button class="btn" onclick="UI.copyLink(\'' + esc(hostUrl) + '\', this)">Скопировать ссылку ведущего</button>' +
        '<a class="btn" href="' + esc(hostUrl) + '" target="_blank" rel="noopener">Открыть на телефоне ведущего</a>' +
        '<div class="muted">Откройте её на своём телефоне — там кнопки «Начать игру», «Верно» / «Неверно» и всё управление игрой.</div>' +
      '</div>' +
      '<div class="howto">Если кто-то открыл сайт без ссылки: пусть откроет <b>' + esc(shortAddr()) + '</b> и введёт код комнаты <b class="codebig">' + esc(App.room) + '</b></div>' +
      '<div class="lobbyplayers"><h3>Подключились (' + v.players.length + ')</h3>' +
      '<div class="chips">' + (v.players.length ? v.players.map(function (p) {
        return '<span class="chip' + (p.connected ? '' : ' off') + '">' + esc(p.nick) + '</span>';
      }).join('') : '<span class="muted">Пока никого. Пусть игроки откроют ссылку из Telegram.</span>') + '</div></div>' +
      '<div class="muted">Когда все подключились — нажмите «Начать игру» на телефоне ведущего</div>' +
      '</div>';
  }

  function boardGrid(v) {
    var rd = App.content.rounds[v.round];
    var html = '<div class="boardwrap">' +
      '<div class="boardhead"><div class="roundname">' + esc(rd.name) + '</div>' +
      '<div class="muted">' + esc(App.content.title) + ' · комната ' + esc(App.room) + '</div></div>' +
      '<div class="grid">';
    rd.themes.forEach(function (th) {
      html += '<div class="theme">' + esc(th.name) + '</div>';
    });
    for (var qi = 0; qi < 5; qi++) {
      rd.themes.forEach(function (th, ti) {
        var q = th.questions[qi];
        var id = Game.cellId(v.round, ti, qi);
        var used = v.used.indexOf(id) >= 0;
        var cls = 'cell' + (used ? ' used' : '');
        if (q.type === 'casino' || q.type === 'vabank') cls += ' casino';
        var mark = q.type === 'vabank' ? ' 🎲' : (q.type === 'casino' ? ' 🎰' : '');
        html += '<div class="' + cls + '">' + q.value + mark + '</div>';
      });
    }
    html += '</div>';
    var sel = playerById(v, v.selectorId);
    if (sel) html += '<div class="selectorline">Клетку выбирает: <b>' + esc(sel.nick) + '</b></div>';
    html += '</div>';
    return html;
  }

  function boardQuestion(v) {
    var c = v.cell;
    var html = '<div class="qscreen">' +
      '<div class="qtop"><span class="qtheme">' + esc(c.themeName) + '</span><span class="qval">' + c.value + '</span></div>';

    if (c.type === 'emoji') {
      html += '<div class="qemoji">' + esc(c.emoji) + '</div>';
    } else if (c.type === 'image') {
      html += '<div class="qimgbox">' + imgTag(c.image, c.answerShown ? null : c.crop) + '</div>';
    } else {
      html += '<div class="qtext">' + esc(c.text) + '</div>';
    }
    if (c.rapLine) html += '<div class="qtext rap">' + esc(c.rapLine).replace(/\n/g, '<br>') + '</div>';
    if (c.options) {
      html += '<div class="qopts">' + c.options.map(function (o) { return '<div class="qopt">' + esc(o) + '</div>'; }).join('') + '</div>';
    }

    if (v.answerShown) {
      html += '<div class="qanswer"><div class="qanswerlabel">Ответ</div><div class="qanswertext">' + esc(c.answer) + '</div></div>';
    }

    if (v.buzzedId) {
      var b = playerById(v, v.buzzedId);
      html += '<div class="buzzedline">Отвечает: <b>' + esc(b ? b.nick : '') + '</b></div>';
    } else if (v.answerOpen && !v.answerShown) {
      html += '<div class="buzzedline waiting">Ждём нажатия кнопки «ЖМУ!»</div>';
    } else if (v.forcedPlayerId && !v.answerShown) {
      var fp = playerById(v, v.forcedPlayerId);
      html += '<div class="buzzedline">Отвечает только: <b>' + esc(fp ? fp.nick : '') + '</b></div>';
    }

    html += '</div>';
    return html;
  }

  function boardModifier(v) {
    var ms = v.modState;
    var html = '<div class="modscreen">';
    if (!ms.revealed) {
      html += '<div class="modbig">МОДИФИКАТОР</div>';
      if (v.answerOpen) html += '<div class="modhint">Ждём, кто первым нажмёт «ЖМУ!»</div>';
      else html += '<div class="modhint">Ведущий откроет кнопки для ответов</div>';
    } else {
      var p = playerById(v, ms.playerId);
      html += '<div class="modbig small">МОДИФИКАТОР</div>' +
        '<div class="modname">' + esc(ms.name) + '</div>' +
        '<div class="moddesc">' + esc(ms.desc) + '</div>' +
        '<div class="modowner">Достался: <b>' + esc(p ? p.nick : '') + '</b></div>';
      if (ms.stage === 'input') {
        html += '<div class="modhint">Ждём выбор игрока на телефоне…</div>';
      }
    }
    html += '</div>';
    return html;
  }

  function boardCasino(v) {
    var c = v.casino;
    var p = playerById(v, c.playerId);
    var html = '<div class="casinoscreen">' +
      '<div class="qtop"><span class="qtheme">Лёгкая рука</span><span class="qval">' + c.value + '</span></div>' +
      '<div class="casinotitle">' + (c.type === 'vabank' ? 'ВА-БАНК' : 'РУЛЕТКА') + '</div>' +
      '<div class="wheelwrap"><div class="wheel' + (c.stage === 'result' ? ' stopped' : '') + '"></div>' +
      '<div class="wheelnum' + (c.number === 0 ? ' zero' : (Game._RED.indexOf(c.number) >= 0 ? ' red' : ' black')) + '">' +
      (c.stage === 'result' ? (c.number === 0 ? '0' : c.number) : '?') + '</div></div>';

    if (c.stage === 'choose') {
      html += '<div class="casinohint">Играет <b>' + esc(p ? p.nick : '') + '</b> · выбирает «Красное» или «Чёрное» на телефоне</div>';
    } else {
      var resText = c.result === 'win' ? 'Победа! ' : (c.result === 'zero' ? 'Зеро! ' : 'Мимо. ');
      html += '<div class="casinores ' + c.result + '">' + resText +
        '<b>' + (c.delta > 0 ? '+' : '') + c.delta + '</b></div>' +
        '<div class="casinohint">Ставка: ' + c.stake + ' · ' + (c.color === 'red' ? 'красное' : 'чёрное') + '</div>';
    }
    html += '</div>';
    return html;
  }

  function boardFinal(v) {
    var f = v.final;
    var html = '<div class="finalscreen"><div class="finaltitle">ФИНАЛ</div>';

    if (f.stage === 'wagers') {
      html += '<div class="finalhint">Игроки делают ставки</div><div class="finalplayers">';
      f.finalistIds.forEach(function (id) {
        var p = playerById(v, id);
        html += '<div class="finalcard' + (f.wagers[id] ? ' made' : '') + '">' +
          '<div class="fn">' + esc(p ? p.nick : '') + '</div>' +
          '<div class="fw">' + (f.wagers[id] ? 'ставка сделана' : 'ждём ставку') + '</div></div>';
      });
      html += '</div>';
    } else if (f.stage === 'question') {
      html += '<div class="finalq">' + esc(f.question.text) + '</div><div class="finalhint">Все пишут ответы на телефонах</div>';
    } else {
      html += '<div class="finalq">' + esc(f.question.text) + '</div>';
      html += '<div class="finalanswers">';
      f.finalistIds.forEach(function (id) {
        var p = playerById(v, id);
        var ans = (f.answers && f.answers[id]) || '—';
        var j = f.judged ? f.judged[id] : undefined;
        var cls = j === true ? ' ok' : (j === false ? ' bad' : '');
        html += '<div class="finalans' + cls + '">' +
          '<div class="fan">' + esc(p ? p.nick : '') + ' <span class="fs">ставка ' + (f.wagers[id] || 0) + '</span></div>' +
          '<div class="fat">' + esc(ans) + '</div>' +
          (j === true ? '<div class="fj">✔ верно</div>' : (j === false ? '<div class="fj">✘ неверно</div>' : '')) +
          '</div>';
      });
      html += '</div>';
    }
    html += '</div>';
    return html;
  }

  function boardResults(v) {
    var sorted = v.players.slice().sort(function (a, b) { return b.score - a.score; });
    var medals = ['🥇', '🥈', '🥉', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'];
    var html = '<div class="resultscreen"><div class="finaltitle">ИТОГИ</div><div class="reslist">';
    sorted.forEach(function (p, i) {
      var win = v.winnerIds.indexOf(p.id) >= 0;
      html += '<div class="resrow' + (win ? ' win' : '') + '">' +
        '<span class="rm">' + (medals[i] || '') + ' ' + esc(p.nick) + '</span>' +
        '<span class="rs">' + p.score + '</span></div>';
    });
    html += '</div>';
    if (v.winnerIds.length) {
      var names = v.winnerIds.map(function (id) { var p = playerById(v, id); return p ? p.nick : ''; }).join(', ');
      html += '<div class="winnerline">Победитель: ' + esc(names) + '</div>';
    }
    html += '</div>';
    return html;
  }

  /* ---------------- ТЕЛЕФОН ВЕДУЩЕГО ---------------- */

  function hostHTML() {
    if (!App.connected) {
      return '<div class="phone"><div class="fatal">Подключение к табло…</div>' +
        (App.slow ? '<div class="slowhint">Табло не отвечает. Проверьте, что оно открыто, и что у обоих устройств есть интернет.</div>' +
          '<button class="btn primary" onclick="UI.reload()">Попробовать снова</button>' : '') +
        '</div>';
    }
    var v = App.view;
    if (!v) {
      return '<div class="phone"><div class="fatal">Ждём табло…</div>' +
        (App.slow ? '<div class="slowhint">Табло не отвечает. Откройте его на ноутбуке по тому же адресу и проверьте интернет.</div>' +
          '<button class="btn primary" onclick="UI.reload()">Попробовать снова</button>' : '') +
        '</div>';
    }

    var html = '<div class="phone hostphone">';
    html += '<div class="phead">Ведущий · комната ' + esc(v.room) + '</div>';

    if (v.phase === 'lobby') {
      html += '<div class="card"><h3>Лобби (' + v.players.length + ')</h3>' +
        '<div class="chips">' + v.players.map(function (p) { return '<span class="chip' + (p.connected ? '' : ' off') + '">' + esc(p.nick) + '</span>'; }).join('') + '</div>' +
        '<button class="btn primary big" ' + (v.players.length < 2 ? 'disabled' : '') + ' onclick="UI.cmd({action:\'start\'})">Начать игру</button>' +
        (v.players.length < 2 ? '<div class="muted">Нужно минимум 2 игрока</div>' : '') +
        '</div>';
      html += '<div class="card center"><h3>Ссылка для игроков</h3>' +
        '<div class="linktext">' + esc(joinUrl('player')) + '</div>' +
        '<button class="btn" onclick="UI.copyLink(\'' + esc(joinUrl('player')) + '\', this)">Скопировать ссылку</button>' +
        '<div class="muted">Отправьте эту ссылку в чат игрокам — они откроют её на своих телефонах. Или пусть введут код комнаты на ' + esc(shortAddr()) + '</div>' +
        '</div>';
      html += '<div class="card"><h3>Настройки</h3>' +
        '<label>Имя ведущего (для клетки «Детские фото» 1500)</label>' +
        '<div class="row"><input id="hostName" value="' + esc(v.hostName) + '" maxlength="20">' +
        '<button class="btn" onclick="UI.setHostName()">Сохранить</button></div></div>';
    }

    if (v.phase === 'board') {
      var sel = playerById(v, v.selectorId);
      html += '<div class="card"><div class="hintline">Клетку выбирает: <b>' + esc(sel ? sel.nick : '') + '</b></div>' +
        gridHTML(v, true) + '</div>';
      html += '<div class="card">' + endGameBtn() + '</div>';
    }

    if (v.phase === 'question') {
      var c = v.cell;
      html += '<div class="card"><div class="qtheme">' + esc(c.themeName) + ' · ' + c.value + '</div>';
      html += '<div class="qtext small">' + esc(c.text) + '</div>';
      if (c.rapLine) html += '<div class="rap small">' + esc(c.rapLine).replace(/\n/g, '<br>') + '</div>';
      if (c.options) html += '<div class="qopts">' + c.options.map(function (o) { return '<div class="qopt">' + esc(o) + '</div>'; }).join('') + '</div>';
      if (c.answer) html += '<div class="answerbox"><b>Ответ:</b> ' + esc(c.answer) + (c.note ? '<div class="muted">' + esc(c.note) + '</div>' : '') + '</div>';
      html += '</div>';

      html += '<div class="card actions">';
      if (!v.answerShown) {
        if (!v.answerOpen && !v.buzzedId && !v.cellDone) {
          html += '<button class="btn primary big" onclick="UI.cmd({action:\'openAnswers\'})">Открыть для ответов</button>';
        }
        if (v.buzzedId) {
          var bp = playerById(v, v.buzzedId);
          html += '<div class="hintline">Отвечает: <b>' + esc(bp ? bp.nick : '') + '</b></div>';
          html += '<button class="btn good big" onclick="UI.cmd({action:\'correct\'})">Верно</button>';
          html += '<button class="btn bad big" onclick="UI.cmd({action:\'wrong\'})">Неверно</button>';
        }
        if (!v.cellDone) {
          html += '<button class="btn" onclick="UI.cmd({action:\'skip\'})">Пропустить (никто не ответил)</button>';
        }
        html += '<button class="btn" onclick="UI.cmd({action:\'showAnswer\'})">Показать ответ на ТВ</button>';
      } else {
        html += '<button class="btn primary big" onclick="UI.cmd({action:\'next\'})">Дальше →</button>';
      }
      html += '</div>';
      html += hostTools(v);
    }

    if (v.phase === 'modifier') {
      var ms = v.modState;
      html += '<div class="card"><div class="modbig small">МОДИФИКАТОР</div>';
      if (!ms.revealed) {
        html += '<div class="muted">Клетка-модификатор. Откройте кнопки, кто первым нажмёт — тот и получает.</div>';
        if (!v.answerOpen) html += '<button class="btn primary big" onclick="UI.cmd({action:\'openAnswers\'})">Открыть для ответов</button>';
        else html += '<div class="hintline">Ждём нажатия…</div>';
      } else {
        var mp = playerById(v, ms.playerId);
        html += '<div class="modname">' + esc(ms.name) + '</div><div class="moddesc">' + esc(ms.desc) + '</div>' +
          '<div class="hintline">Достался: <b>' + esc(mp ? mp.nick : '') + '</b></div>';
        if (ms.stage === 'input') html += '<div class="hintline">Ждём выбор игрока на телефоне…</div>';
        else html += '<button class="btn primary big" onclick="UI.cmd({action:\'next\'})">Дальше →</button>';
      }
      html += '</div>';
      html += hostTools(v);
    }

    if (v.phase === 'casino') {
      html += '<div class="card"><h3>' + (v.casino.type === 'vabank' ? 'ВА-БАНК' : 'РУЛЕТКА') + '</h3>' +
        '<div class="muted">Результат применяется автоматически. Игрок выбирает цвет на своём телефоне.</div>' +
        (v.casino.stage === 'result' ? '<div class="casinores ' + v.casino.result + '">' + v.casino.number + ' → ' + (v.casino.delta > 0 ? '+' : '') + v.casino.delta + '</div>' : '<div class="hintline">Ждём выбор цвета…</div>') +
        (v.casino.stage === 'result' ? '<button class="btn primary big" onclick="UI.cmd({action:\'next\'})">Дальше →</button>' : '') +
        '</div>';
      html += hostTools(v);
    }

    if (v.phase === 'final') {
      var f = v.final;
      html += '<div class="card"><h3>Финал</h3>';
      if (f.stage === 'wagers') {
        html += '<div class="muted">Ставки: ' + f.finalistIds.filter(function (id) { return f.wagers[id]; }).length + ' из ' + f.finalistIds.length + '</div>';
        html += '<button class="btn primary big" onclick="UI.cmd({action:\'finalShowQuestion\'})">Показать вопрос</button>';
      } else if (f.stage === 'question') {
        html += '<div class="qtext small">' + esc(f.question.text) + '</div>';
        html += '<div class="answerbox"><b>Ответ:</b> ' + esc(f.question.answer) + '</div>';
        html += '<button class="btn primary big" onclick="UI.cmd({action:\'finalOpenAnswers\'})">Открыть ответы</button>';
      } else if (f.stage === 'answers' || f.stage === 'judging') {
        html += '<div class="qtext small">' + esc(f.question.text) + '</div>';
        html += '<div class="answerbox"><b>Ответ:</b> ' + esc(f.question.answer) + '</div>';
        f.finalistIds.forEach(function (id) {
          var p = playerById(v, id);
          var j = f.judged ? f.judged[id] : undefined;
          html += '<div class="judgecard"><div><b>' + esc(p ? p.nick : '') + '</b><div class="muted">ответ: ' + esc((f.answers && f.answers[id]) || '—') + ' · ставка ' + (f.wagers[id] || 0) + '</div></div>' +
            '<div class="jr"><button class="btn good' + (j === true ? ' sel' : '') + '" onclick="UI.cmd({action:\'finalJudge\', playerId:\'' + id + '\', correct:true})">✔</button>' +
            '<button class="btn bad' + (j === false ? ' sel' : '') + '" onclick="UI.cmd({action:\'finalJudge\', playerId:\'' + id + '\', correct:false})">✘</button></div></div>';
        });
      } else {
        html += '<div class="muted">Финал завершён.</div>';
      }
      html += '</div>';
      html += hostTools(v);
    }

    if (v.phase === 'results') {
      html += '<div class="card"><h3>Игра окончена</h3>' +
        '<button class="btn" onclick="UI.cmd({action:\'restart\'})">Новая игра (сбросить всё)</button></div>';
    }

    html += '</div>';
    return html;
  }

  function endGameBtn() {
    return '<button class="btn bad" onclick="UI.cmd({action:\'endGame\'})">Закончить игру досрочно</button>';
  }

  function hostTools(v) {
    var html = '<div class="card tools"><h3>Инструменты ведущего</h3>';
    html += '<button class="btn" onclick="UI.cmd({action:\'undo\'})">Отменить последнее действие со счётом</button>';
    html += '<div class="scoreedit"><div class="muted">Изменить баллы игрока:</div>';
    v.players.forEach(function (p) {
      html += '<div class="srow"><span>' + esc(p.nick) + '</span><span class="sv">' + p.score + '</span>' +
        '<button class="btn tiny" onclick="UI.editScore(\'' + p.id + '\',' + p.score + ')">изменить</button>' +
        (p.approx ? '<button class="btn tiny" onclick="UI.cmd({action:\'removeApprox\', playerId:\'' + p.id + '\'})">снять ≈</button>' : '') +
        '</div>';
    });
    html += '</div>';
    html += endGameBtn();
    html += '</div>';
    return html;
  }

  function gridHTML(v, interactive) {
    var rd = App.content.rounds[v.round];
    var html = '<div class="grid phonegrid">';
    rd.themes.forEach(function (th) {
      html += '<div class="theme">' + esc(th.name) + '</div>';
    });
    for (var qi = 0; qi < 5; qi++) {
      rd.themes.forEach(function (th, ti) {
        var q = th.questions[qi];
        var id = Game.cellId(v.round, ti, qi);
        var used = v.used.indexOf(id) >= 0;
        var cls = 'cell' + (used ? ' used' : '');
        if (q.type === 'casino' || q.type === 'vabank') cls += ' casino';
        html += '<div class="' + cls + '" ' + (interactive && !used ? 'onclick="UI.pick(\'' + id + '\')"' : '') + '>' +
          q.value + (q.type === 'vabank' ? ' 🎲' : (q.type === 'casino' ? ' 🎰' : '')) + '</div>';
      });
    }
    html += '</div>';
    return html;
  }

  /* ---------------- ТЕЛЕФОН ИГРОКА ---------------- */

  function playerHTML() {
    if (!App.joined) {
      var html = '<div class="phone">' +
        '<div class="phead">СВОЯК · комната ' + esc(App.room) + '</div>';
      if (App.reject) html += '<div class="reject">' + esc(App.reject) + '</div>';
      if (!App.connected) {
        html += '<div class="card"><div class="fatal">Подключение к табло…</div>';
        if (App.slow) {
          html += '<div class="slowhint">Табло не отвечает. Проверьте, что оно открыто на ноутбуке и показывает ту же комнату ' +
            esc(App.room) + ', и что у обоих устройств есть интернет.</div>' +
            '<button class="btn primary" onclick="UI.reload()">Попробовать снова</button>';
        }
        html += '</div>';
      } else {
        html += '<div class="card"><h3>Введите никнейм</h3>' +
          '<input id="nick" maxlength="' + App.config.players.nickMax + '" value="' + esc(App.nick) + '" placeholder="до ' + App.config.players.nickMax + ' символов">' +
          '<button class="btn primary big" onclick="UI.join()">Войти в игру</button>' +
          (App.slow ? '<div class="slowhint">Табло не отвечает. Проверьте, что оно открыто на ноутбуке и показывает ту же комнату ' +
            esc(App.room) + ', и что у обоих устройств есть интернет.</div>' +
            '<button class="btn" onclick="UI.reload()">Попробовать снова</button>' : '') +
          '</div>';
      }
      html += '</div>';
      return html;
    }

    var v = App.view;
    var me = playerById(v, App.myId);
    var html2 = '<div class="phone">';
    html2 += '<div class="phead">' + esc(me ? me.nick : '') + ' · ' + (me ? me.score : 0) + ' очков</div>';

    if (v.phase === 'lobby') {
      html2 += '<div class="card center"><div class="bigmsg">Ожидаем начала</div>' +
        '<div class="muted">Ведущий нажмёт «Начать игру»</div></div>';
    }

    if (v.phase === 'board') {
      var sel = playerById(v, v.selectorId);
      html2 += '<div class="card center">' +
        (sel && sel.id === App.myId
          ? '<div class="bigmsg">Твой выбор клетки!</div><div class="muted">Назови тему и номинал вслух</div>'
          : '<div class="muted">Клетку выбирает <b>' + esc(sel ? sel.nick : '') + '</b></div>') +
        '</div>';
    }

    if (v.phase === 'question' || v.phase === 'modifier') {
      var canBuzz = v.answerOpen && !v.buzzedId && !(v.modState && v.modState.playerId) &&
        v.lockedIds.indexOf(App.myId) < 0 &&
        (!v.forcedPlayerId || v.forcedPlayerId === App.myId);

      html2 += '<div class="buzzzone">';
      html2 += '<button class="buzzbtn" ' + (canBuzz ? '' : 'disabled') + ' onclick="UI.buzz()">ЖМУ!</button>';
      if (v.buzzedId) {
        var bp = playerById(v, v.buzzedId);
        html2 += '<div class="muted center">Отвечает: <b>' + esc(bp ? bp.nick : '') + '</b></div>';
      } else if (v.lockedIds.indexOf(App.myId) >= 0) {
        html2 += '<div class="muted center">Ты уже ошибся в этом вопросе</div>';
      } else if (!v.answerOpen && !v.answerShown) {
        html2 += '<div class="muted center">Ждём, когда ведущий откроет кнопки</div>';
      }
      html2 += '</div>';

      // ввод для модификаторов
      if (v.modState && v.modState.playerId === App.myId && v.modState.stage === 'input') {
        var inp = v.modState.input || {};
        html2 += '<div class="card"><h3>' + esc(v.modState.name) + '</h3><div class="muted">' + esc(v.modState.desc) + '</div>';
        if (inp.kind === 'points') {
          html2 += '<label>Сколько баллов получить? (максимум ' + inp.max + ')</label>' +
            '<input id="modPoints" type="number" min="0" max="' + inp.max + '" value="' + inp.max + '">' +
            '<button class="btn primary big" onclick="UI.modPoints()">Получить</button>';
        } else {
          html2 += '<label>Выбери игрока:</label><div class="targets">';
          v.players.forEach(function (p) {
            if (p.id === App.myId) return;
            html2 += '<button class="btn target" onclick="UI.modTarget(\'' + p.id + '\')">' + esc(p.nick) + ' (' + p.score + ')</button>';
          });
          html2 += '</div>';
        }
        html2 += '</div>';
      }
    }

    if (v.phase === 'casino') {
      var c = v.casino;
      if (c.playerId === App.myId && c.stage === 'choose') {
        html2 += '<div class="card center"><h3>' + (c.type === 'vabank' ? 'ВА-БАНК' : 'РУЛЕТКА') + ' · ' + c.value + '</h3>' +
          '<div class="muted">Ставка: ' + (c.type === 'vabank' ? 'весь счёт (не больше 3 000)' : c.value) + '</div>' +
          '<div class="colors">' +
          '<button class="btn red big" onclick="UI.color(\'red\')">КРАСНОЕ</button>' +
          '<button class="btn black big" onclick="UI.color(\'black\')">ЧЁРНОЕ</button>' +
          '</div></div>';
      } else {
        var cp = playerById(v, c.playerId);
        html2 += '<div class="card center"><div class="muted">' +
          (c.stage === 'choose' ? 'Играет ' + esc(cp ? cp.nick : '') : 'Результат: ' + c.number + ' → ' + (c.delta > 0 ? '+' : '') + c.delta) +
          '</div></div>';
      }
    }

    if (v.phase === 'final') {
      var f = v.final;
      if (f.stage === 'wagers' && isFinalist(v, App.myId)) {
        var maxW = Math.min(me.score, App.config.final.maxWager);
        html2 += '<div class="card"><h3>Ставка</h3>' +
          '<label>От 1 до ' + maxW + '</label>' +
          '<input id="wager" type="number" min="1" max="' + maxW + '" value="' + (f.myWager || maxW) + '">' +
          '<button class="btn primary big" onclick="UI.wager()">Сделать ставку</button></div>';
      } else if (f.stage === 'wagers') {
        html2 += '<div class="card center"><div class="muted">Ты не в финале — счёт не больше нуля</div></div>';
      } else if (f.stage === 'question' && isFinalist(v, App.myId)) {
        html2 += '<div class="card"><h3>Финал</h3><div class="qtext small">' + esc(f.question ? f.question.text : '') + '</div>' +
          (f.myAnswer
            ? '<div class="muted">Ответ отправлен: ' + esc(f.myAnswer) + '</div>'
            : '<input id="finalAnswer" placeholder="Ваш ответ">' +
              '<button class="btn primary big" onclick="UI.finalAnswer()">Отправить ответ</button>') +
          '</div>';
      } else if (f.stage === 'question') {
        html2 += '<div class="card center"><div class="muted">Финал идёт без тебя</div></div>';
      } else {
        html2 += '<div class="card center"><div class="muted">Ждём ведущего…</div></div>';
      }
    }

    if (v.phase === 'results') {
      var sorted = v.players.slice().sort(function (a, b) { return b.score - a.score; });
      var place = sorted.findIndex(function (p) { return p.id === App.myId; }) + 1;
      html2 += '<div class="card center"><div class="bigmsg">' + (v.winnerIds.indexOf(App.myId) >= 0 ? 'Победа!' : place + '-е место') + '</div>' +
        '<div class="muted">Твой счёт: ' + (me ? me.score : 0) + '</div></div>';
    }

    html2 += '</div>';
    return html2;
  }

  /* ================================================================
     ПОСТ-РЕНДЕР: конфетти, рулетка
     ================================================================ */

  function afterRender() {
    if (App.mode !== 'board') return;

    // конфетти в финале
    if (App.state.phase === 'results' && typeof confetti === 'function' && !App.confettiDone) {
      App.confettiDone = true;
      confetti({ particleCount: 220, spread: 100, origin: { y: 0.6 } });
      setTimeout(function () { confetti({ particleCount: 120, spread: 140, origin: { y: 0.4 } }); }, 600);
    }
    if (App.state.phase !== 'results') App.confettiDone = false;
  }

  /* ================================================================
     ГЛОБАЛЬНЫЕ ОБРАБОТЧИКИ (onclick)
     ================================================================ */

  var UI = {
    reload: function () { location.reload(); },
    joinRoom: function () {
      var el = document.getElementById('joinCode');
      var errEl = document.getElementById('joinErr');
      var code = String(el ? el.value : '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (code.length < 4) {
        if (errEl) { errEl.style.display = ''; errEl.textContent = 'Введите код комнаты с табло'; }
        return;
      }
      try { localStorage.setItem('svoyak_last_room', code); } catch (e) {}
      App.room = code;
      App.mode = 'player';
      try { history.replaceState(null, '', '?role=player&room=' + encodeURIComponent(code)); } catch (e2) {}
      clientInit();
    },
    ageOk: function () {
      App.ageOk = true;
      localStorage.setItem('svoyak_age_ok', '1');
      render();
    },
    pick: function (cellId) { sendCmd({ action: 'pickCell', cellId: cellId }); },
    cmd: function (cmd) { sendCmd(cmd); },
    buzz: function () { sendCmd({ action: 'buzz' }); },
    color: function (color) { sendCmd({ action: 'casinoColor', color: color }); },
    wager: function () {
      var el = document.getElementById('wager');
      sendCmd({ action: 'wager', amount: parseInt(el && el.value, 10) });
    },
    finalAnswer: function () {
      var el = document.getElementById('finalAnswer');
      sendCmd({ action: 'finalAnswer', text: el ? el.value : '' });
    },
    modPoints: function () {
      var el = document.getElementById('modPoints');
      sendCmd({ action: 'modifierPayload', payload: { amount: parseInt(el && el.value, 10) } });
    },
    modTarget: function (id) { sendCmd({ action: 'modifierPayload', payload: { targetId: id } }); },
    join: function () {
      var el = document.getElementById('nick');
      App.nick = el ? el.value.trim() : '';
      if (!App.nick) { App.reject = 'Введите никнейм'; render(); return; }
      App.reject = '';
      try { localStorage.setItem('svoyak_nick_' + App.room, App.nick); } catch (e) {}
      sendHello();
      waitForBoard();
      render();
    },
    editScore: function (playerId, current) {
      var val = prompt('Новый счёт игрока:', String(current));
      if (val === null) return;
      sendCmd({ action: 'setScore', playerId: playerId, value: parseInt(val, 10) });
    },
    setHostName: function () {
      var el = document.getElementById('hostName');
      sendCmd({ action: 'setHostName', value: el ? el.value : 'Ведущий' });
    },
    copyLink: function (url, btn) {
      function done(ok) {
        if (!btn) return;
        var old = btn.textContent;
        btn.textContent = ok ? 'Скопировано ✓' : 'Скопируйте вручную';
        setTimeout(function () { btn.textContent = old; }, 1800);
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(function () { done(true); }, function () { done(false); });
      } else {
        var ta = document.createElement('textarea');
        ta.value = url;
        document.body.appendChild(ta);
        ta.select();
        var ok = false;
        try { ok = document.execCommand('copy'); } catch (e) {}
        document.body.removeChild(ta);
        done(ok);
      }
    },
    imgFail: function (el) {
      var name = el.getAttribute('data-name') || 'image';
      var src = el.getAttribute('src') || '';
      // не нашлось в папке images/ — пробуем ту же картинку рядом с index.html
      if (src.indexOf('/') >= 0 && !el.getAttribute('data-try')) {
        el.setAttribute('data-try', '1');
        el.setAttribute('src', name);
        return;
      }
      var div = document.createElement('div');
      div.className = 'imgph';
      div.textContent = name;
      el.parentNode.replaceChild(div, el);
    }
  };
  window.UI = UI;

  boot();
})();
