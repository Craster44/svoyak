/* game.js — вся игровая логика без привязки к DOM.
   Используется табло (авторитетный узел), телефонами (только отрисовка) и тестами. */
(function (global) {
  'use strict';

  var RED = [1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36];

  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function isInt(n) { return typeof n === 'number' && isFinite(n) && Math.floor(n) === n; }

  var Game = {};

  /* ---------------- состояние ---------------- */

  Game.createState = function (opts) {
    return {
      room: opts.room,
      config: opts.config,
      content: opts.content,
      phase: 'lobby',          // lobby | board | question | modifier | casino | final | results
      players: [],             // {id, nick, token, score, connected, hasApprox}
      round: 0,
      used: {},                // cellId -> true
      modifiers: {},           // round -> {cellId: modId}
      modUsage: {},            // modId -> count за игру
      modRound: {},            // round -> {modId: count}
      selectorId: null,        // кто выбирает клетку
      cell: null,              // {id, order?}
      answerOpen: false,
      buzzedId: null,
      lockedIds: [],
      answerShown: false,
      cellDone: false,
      forcedPlayerId: null,    // «Отдать свой вопрос»
      forcedPending: false,    // принуждение ждёт следующего вопроса
      modState: null,          // {modId, stage, playerId, data}
      casino: null,
      final: null,
      scoreLog: [],            // для «Отменить последнее действие со счётом»
      finished: false,
      winnerIds: [],
      settings: { hostName: 'Ведущий' },
      lastEvent: null
    };
  };

  Game.getPlayer = function (state, id) {
    for (var i = 0; i < state.players.length; i++) if (state.players[i].id === id) return state.players[i];
    return null;
  };

  function player(state, id) { return Game.getPlayer(state, id); }

  function setScore(state, pid, value, reason) {
    var p = player(state, pid);
    if (!p) return;
    state.scoreLog.push({ playerId: pid, before: p.score, reason: reason || '' });
    p.score = value;
    state.lastEvent = { type: 'score', playerId: pid, value: value };
  }

  function addScore(state, pid, delta, reason) {
    var p = player(state, pid);
    if (!p) return;
    setScore(state, pid, p.score + delta, reason);
  }

  Game.modifierDef = function (state, id) {
    var list = state.config.modifiers.list;
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  };

  /* ---------------- лобби ---------------- */

  Game.validateNick = function (state, nick) {
    var max = state.config.players.nickMax;
    var n = String(nick || '').trim();
    if (!n) return 'Введите никнейм';
    if (n.length > max) return 'Никнейм — не больше ' + max + ' символов';
    if (state.players.length >= state.config.players.max) return 'В игре уже максимум игроков';
    for (var i = 0; i < state.players.length; i++) {
      if (state.players[i].nick.toLowerCase() === n.toLowerCase()) return 'Такой никнейм уже занят';
    }
    return null;
  };

  Game.addPlayer = function (state, nick, token) {
    var id = 'p' + (state.players.length + 1);
    var p = {
      id: id,
      nick: String(nick).trim(),
      token: token || ('t' + Math.random().toString(36).slice(2, 12)),
      score: 0,
      connected: true,
      hasApprox: false
    };
    state.players.push(p);
    return p;
  };

  /* ---------------- старт ---------------- */

  Game.startGame = function (state, rng) {
    rng = rng || Math.random;
    if (state.phase !== 'lobby') return { ok: false, error: 'already_started' };
    var n = state.players.length;
    if (n < state.config.players.min) return { ok: false, error: 'too_few' };
    if (n > state.config.players.max) return { ok: false, error: 'too_many' };
    state.players.forEach(function (p) { p.score = 0; p.hasApprox = false; });
    state.round = 0;
    state.used = {};
    state.modifiers = {};
    state.modUsage = {};
    state.modRound = {};
    state.scoreLog = [];
    state.phase = 'board';
    state.selectorId = state.players[Math.floor(rng() * state.players.length)].id;
    Game.assignModifiers(state, 0, rng);
    return { ok: true };
  };

  /* ---------------- клетки ---------------- */

  Game.cellId = function (round, themeIdx, qIdx) {
    return 'r' + round + 't' + themeIdx + 'q' + qIdx;
  };

  Game.getCell = function (state, id) {
    var m = /^r(\d+)t(\d+)q(\d+)$/.exec(String(id));
    if (!m) return null;
    var round = state.content.rounds[+m[1]];
    if (!round) return null;
    var theme = round.themes[+m[2]];
    if (!theme) return null;
    var q = theme.questions[+m[3]];
    if (!q) return null;
    return {
      id: id, round: +m[1], themeIdx: +m[2], qIdx: +m[3],
      themeName: theme.name, question: q, value: q.value, type: q.type || 'text'
    };
  };

  Game.assignModifiers = function (state, round, rng) {
    rng = rng || Math.random;
    var cfg = state.config.modifiers;
    var rd = state.content.rounds[round];
    if (!rd) return {};
    var cells = [];
    rd.themes.forEach(function (th, ti) {
      th.questions.forEach(function (q, qi) {
        var type = q.type || 'text';
        if (type !== 'casino' && type !== 'vabank') cells.push(Game.cellId(round, ti, qi));
      });
    });
    var want = cfg.perRoundMin + Math.floor(rng() * (cfg.perRoundMax - cfg.perRoundMin + 1));
    if (want > cells.length) want = cells.length;
    var map = state.modifiers[round] = state.modifiers[round] || {};
    var usedThisRound = {};
    Object.keys(map).forEach(function (c) { usedThisRound[map[c]] = true; });
    var attempts = 0;
    while (Object.keys(map).length < want && attempts < 500) {
      attempts++;
      var cellId = cells[Math.floor(rng() * cells.length)];
      if (map[cellId]) continue;
      var avail = cfg.list.filter(function (m) {
        if ((m.minRound || 1) > round + 1) return false;
        if (usedThisRound[m.id]) return false;
        if (m.maxPerGame != null && (state.modUsage[m.id] || 0) >= m.maxPerGame) return false;
        if (m.maxPerRound != null && ((state.modRound[round] && state.modRound[round][m.id]) || 0) >= m.maxPerRound) return false;
        return true;
      });
      if (!avail.length) break;
      var mod = avail[Math.floor(rng() * avail.length)];
      map[cellId] = mod.id;
      usedThisRound[mod.id] = true;
      state.modUsage[mod.id] = (state.modUsage[mod.id] || 0) + 1;
      state.modRound[round] = state.modRound[round] || {};
      state.modRound[round][mod.id] = (state.modRound[round][mod.id] || 0) + 1;
    }
    return map;
  };

  Game.pickCell = function (state, cellId, rng) {
    rng = rng || Math.random;
    if (state.phase !== 'board') return { ok: false, error: 'not_board' };
    if (state.used[cellId]) return { ok: false, error: 'used' };
    var c = Game.getCell(state, cellId);
    if (!c) return { ok: false, error: 'no_cell' };

    state.used[cellId] = true;
    state.answerOpen = false;
    state.buzzedId = null;
    state.lockedIds = [];
    state.answerShown = false;
    state.cellDone = false;
    state.modState = null;
    state.casino = null;
    state.cell = { id: cellId };

    // перемешивание вариантов ответа
    var q = c.question;
    if (q.options && q.shuffle) {
      var order = q.options.map(function (_, i) { return i; });
      for (var i = order.length - 1; i > 0; i--) {
        var j = Math.floor(rng() * (i + 1));
        var t = order[i]; order[i] = order[j]; order[j] = t;
      }
      state.cell.order = order;
    } else if (q.options) {
      state.cell.order = q.options.map(function (_, i) { return i; });
    }

    if (c.type === 'casino' || c.type === 'vabank') {
      state.phase = 'casino';
      state.casino = {
        cellId: cellId, type: c.type, value: c.value,
        stage: 'choose', playerId: state.selectorId,
        color: null, number: null, result: null, stake: null, delta: null
      };
      return { ok: true, phase: 'casino' };
    }

    var modId = state.modifiers[state.round] && state.modifiers[state.round][cellId];
    if (modId) {
      state.phase = 'modifier';
      state.modState = { modId: modId, stage: 'buzzing', playerId: null, data: null };
      return { ok: true, phase: 'modifier' };
    }

    state.phase = 'question';
    if (state.forcedPending) state.forcedPending = false;
    return { ok: true, phase: 'question' };
  };

  Game.openAnswers = function (state) {
    if (state.phase !== 'question' && state.phase !== 'modifier') return { ok: false };
    state.answerOpen = true;
    if (state.phase === 'question' && state.forcedPlayerId) {
      state.buzzedId = state.forcedPlayerId;
      state.answerOpen = false;
    }
    return { ok: true };
  };

  Game.buzz = function (state, playerId) {
    var p = player(state, playerId);
    if (!p) return { ok: false, error: 'no_player' };

    if (state.phase === 'question') {
      if (state.cellDone) return { ok: false, error: 'done' };
      if (!state.answerOpen) return { ok: false, error: 'closed' };
      if (state.buzzedId) return { ok: false, error: 'taken' };
      if (state.lockedIds.indexOf(playerId) >= 0) return { ok: false, error: 'locked' };
      if (state.forcedPlayerId && state.forcedPlayerId !== playerId) return { ok: false, error: 'forced' };
      state.buzzedId = playerId;
      state.answerOpen = false;
      state.lastEvent = { type: 'buzz', playerId: playerId };
      return { ok: true };
    }

    if (state.phase === 'modifier') {
      if (!state.answerOpen) return { ok: false, error: 'closed' };
      if (state.modState.playerId) return { ok: false, error: 'taken' };
      state.answerOpen = false;
      state.modState.playerId = playerId;
      Game.applyModifier(state, playerId, null);
      return { ok: true };
    }
    return { ok: false, error: 'phase' };
  };

  /* ---------------- модификаторы ---------------- */

  Game.maxPoints = function (state) {
    var best = 0;
    state.players.forEach(function (p) { if (p.score > best) best = p.score; });
    if (best <= 0) return state.config.limits.anyPointsFallback;
    return best;
  };

  Game.applyModifier = function (state, playerId, payload) {
    var ms = state.modState;
    if (!ms) return { ok: false, error: 'no_mod' };
    if (ms.playerId !== playerId) return { ok: false, error: 'not_yours' };
    var p = player(state, playerId);
    if (!p) return { ok: false, error: 'no_player' };

    switch (ms.modId) {
      case 'plusMinus':
        setScore(state, playerId, -p.score, 'mod:plusMinus');
        ms.stage = 'done';
        return { ok: true };

      case 'anyPoints': {
        if (payload == null) {
          ms.stage = 'input';
          ms.data = { kind: 'points', max: Game.maxPoints(state) };
          return { ok: true, input: true };
        }
        var amount = Math.floor(Number(payload.amount));
        if (!isFinite(amount) || amount < 0) return { ok: false, error: 'bad_amount' };
        var max = Game.maxPoints(state);
        if (amount > max) amount = max;
        addScore(state, playerId, amount, 'mod:anyPoints');
        ms.stage = 'done';
        ms.data = { amount: amount };
        return { ok: true, amount: amount };
      }

      case 'approxAnswer':
        p.hasApprox = true;
        ms.stage = 'done';
        return { ok: true };

      case 'giveAway': {
        if (payload == null) {
          ms.stage = 'input';
          ms.data = { kind: 'target' };
          return { ok: true, input: true };
        }
        var target = player(state, payload.targetId);
        if (!target || target.id === playerId) return { ok: false, error: 'bad_target' };
        state.forcedPlayerId = target.id;
        state.forcedPending = true;
        ms.stage = 'done';
        ms.data = { targetId: target.id, targetNick: target.nick };
        return { ok: true };
      }

      case 'take2000': {
        if (payload == null) {
          ms.stage = 'input';
          ms.data = { kind: 'target' };
          return { ok: true, input: true };
        }
        var victim = player(state, payload.targetId);
        if (!victim || victim.id === playerId) return { ok: false, error: 'bad_target' };
        var amount2 = state.config.limits.takeAmount;
        addScore(state, victim.id, -amount2, 'mod:take2000');
        addScore(state, playerId, amount2, 'mod:take2000');
        ms.stage = 'done';
        ms.data = { targetId: victim.id, targetNick: victim.nick, amount: amount2 };
        return { ok: true };
      }

      case 'fine': {
        var def = Game.modifierDef(state, 'fine');
        var vals = (def && def.fineValues) || [500, 1000];
        var fine = vals[Math.floor(Math.random() * vals.length)];
        addScore(state, playerId, -fine, 'mod:fine');
        ms.stage = 'done';
        ms.data = { amount: fine };
        return { ok: true, amount: fine };
      }
    }
    return { ok: false, error: 'unknown_mod' };
  };

  /* ---------------- судейство ---------------- */

  Game.judge = function (state, correct) {
    if (state.phase !== 'question' || !state.buzzedId || state.cellDone) return { ok: false };
    var c = Game.getCell(state, state.cell.id);
    var value = c.value;
    var pid = state.buzzedId;

    if (correct) {
      addScore(state, pid, value, 'correct');
      if (state.forcedPlayerId) { state.forcedPlayerId = null; state.forcedPending = false; }
      state.selectorId = pid;
      state.answerShown = true;
      state.cellDone = true;
      state.buzzedId = null;
      state.lastEvent = { type: 'correct', playerId: pid, value: value };
      return { ok: true };
    }

    addScore(state, pid, -value, 'wrong');
    state.lockedIds.push(pid);
    state.buzzedId = null;
    state.lastEvent = { type: 'wrong', playerId: pid, value: value };

    var everyone = state.players.length <= state.lockedIds.length;
    if (state.forcedPlayerId || everyone) {
      state.answerShown = true;
      state.cellDone = true;
      if (state.forcedPlayerId) { state.forcedPlayerId = null; state.forcedPending = false; }
      else Game.selectorLowest(state);
      return { ok: true, closed: true };
    }
    state.answerOpen = true;
    return { ok: true, closed: false };
  };

  Game.selectorLowest = function (state) {
    var min = null;
    state.players.forEach(function (p) {
      if (!min || p.score < min.score) min = p;
    });
    state.selectorId = min ? min.id : null;
    return min ? min.id : null;
  };

  Game.skipQuestion = function (state) {
    if (state.phase !== 'question' && state.phase !== 'modifier' && state.phase !== 'casino') return { ok: false };
    if (state.phase === 'question') {
      state.answerShown = true;
      state.cellDone = true;
      state.buzzedId = null;
      if (state.forcedPlayerId) { state.forcedPlayerId = null; state.forcedPending = false; }
      Game.selectorLowest(state);
    } else {
      state.cellDone = true;
    }
    state.lastEvent = { type: 'skip' };
    return { ok: true };
  };

  Game.showAnswer = function (state) {
    state.answerShown = true;
    return { ok: true };
  };

  Game.nextCell = function (state) {
    if (!state.cell) return { ok: false };
    state.cell = null;
    state.buzzedId = null;
    state.lockedIds = [];
    state.answerOpen = false;
    state.answerShown = false;
    state.cellDone = false;
    state.modState = null;
    state.casino = null;
    if (!state.forcedPending) state.forcedPlayerId = null;
    state.phase = 'board';

    if (Game.roundComplete(state)) {
      if (state.round < state.content.rounds.length - 1) {
        state.round++;
        Game.assignModifiers(state, state.round);
      } else {
        Game.startFinal(state);
      }
    }
    return { ok: true };
  };

  Game.roundComplete = function (state) {
    var rd = state.content.rounds[state.round];
    for (var ti = 0; ti < rd.themes.length; ti++) {
      for (var qi = 0; qi < rd.themes[ti].questions.length; qi++) {
        if (!state.used[Game.cellId(state.round, ti, qi)]) return false;
      }
    }
    return true;
  };

  /* ---------------- казино ---------------- */

  Game.vabankStake = function (state, p) {
    if (p.score > 0) return Math.min(p.score, state.config.casino.vabankCap);
    return state.config.casino.vabankFixed;
  };

  Game.spinRoulette = function (state, playerId, color, rng) {
    rng = rng || Math.random;
    if (state.phase !== 'casino' || !state.casino) return { ok: false, error: 'no_casino' };
    if (state.casino.stage !== 'choose') return { ok: false, error: 'spun' };
    if (state.casino.playerId !== playerId) return { ok: false, error: 'not_yours' };
    if (color !== 'red' && color !== 'black') return { ok: false, error: 'bad_color' };

    var num = Math.floor(rng() * 37); // 0..36
    var isRed = RED.indexOf(num) >= 0;
    var result;
    if (num === 0) result = 'zero';
    else if ((color === 'red' && isRed) || (color === 'black' && !isRed)) result = 'win';
    else result = 'lose';

    var c = state.casino;
    var stake, delta;
    if (c.type === 'vabank') {
      stake = Game.vabankStake(state, player(state, playerId));
      if (result === 'win') delta = stake;
      else if (result === 'lose') delta = -stake;
      else delta = -2 * stake;
    } else {
      stake = c.value;
      if (result === 'win') delta = c.value;
      else if (result === 'lose') delta = -c.value;
      else delta = -2 * c.value;
    }

    addScore(state, playerId, delta, 'casino:' + result);
    c.stage = 'result';
    c.color = color;
    c.number = num;
    c.result = result;
    c.stake = stake;
    c.delta = delta;
    state.lastEvent = { type: 'roulette', number: num, result: result, playerId: playerId, delta: delta };
    return { ok: true, number: num, result: result, delta: delta };
  };

  /* ---------------- финал ---------------- */

  Game.startFinal = function (state) {
    var finalists = state.players.filter(function (p) { return p.score > 0; }).map(function (p) { return p.id; });
    if (!finalists.length) {
      state.phase = 'results';
      state.finished = true;
      state.winnerIds = Game.winners(state);
      return { ok: true, noFinalists: true };
    }
    state.phase = 'final';
    state.final = { stage: 'wagers', finalistIds: finalists, wagers: {}, answers: {}, judged: {} };
    return { ok: true };
  };

  Game.setWager = function (state, playerId, amount) {
    var f = state.final;
    if (!f || f.stage !== 'wagers') return { ok: false };
    if (f.finalistIds.indexOf(playerId) < 0) return { ok: false, error: 'not_finalist' };
    var p = player(state, playerId);
    var max = Math.min(p.score, state.config.final.maxWager);
    var min = state.config.final.minWager;
    var a = Math.floor(Number(amount));
    if (!isFinite(a) || a < min || a > max) return { ok: false, error: 'bad_wager', min: min, max: max };
    f.wagers[playerId] = a;
    return { ok: true };
  };

  Game.showFinalQuestion = function (state) {
    if (!state.final || state.final.stage !== 'wagers') return { ok: false };
    state.final.stage = 'question';
    return { ok: true };
  };

  Game.submitFinalAnswer = function (state, playerId, text) {
    var f = state.final;
    if (!f || f.stage !== 'question') return { ok: false };
    if (f.finalistIds.indexOf(playerId) < 0) return { ok: false, error: 'not_finalist' };
    f.answers[playerId] = String(text == null ? '' : text).slice(0, 200);
    return { ok: true };
  };

  Game.openFinalAnswers = function (state) {
    if (!state.final || state.final.stage !== 'question') return { ok: false };
    state.final.stage = 'answers';
    return { ok: true };
  };

  Game.judgeFinal = function (state, playerId, correct) {
    var f = state.final;
    if (!f || (f.stage !== 'answers' && f.stage !== 'judging')) return { ok: false };
    if (f.finalistIds.indexOf(playerId) < 0) return { ok: false };
    f.stage = 'judging';

    var wager = f.wagers[playerId] || 0;
    var prev = f.judged[playerId];
    if (prev !== undefined) addScore(state, playerId, prev ? -wager : wager, 'final:revert');
    addScore(state, playerId, correct ? wager : -wager, 'final');
    f.judged[playerId] = !!correct;

    var all = f.finalistIds.every(function (id) { return f.judged[id] !== undefined; });
    if (all) {
      f.stage = 'done';
      state.phase = 'results';
      state.finished = true;
      state.winnerIds = Game.winners(state);
    }
    return { ok: true, done: all };
  };

  Game.winners = function (state) {
    var best = -Infinity;
    state.players.forEach(function (p) { if (p.score > best) best = p.score; });
    return state.players.filter(function (p) { return p.score === best; }).map(function (p) { return p.id; });
  };

  Game.endGame = function (state) {
    state.phase = 'results';
    state.finished = true;
    state.winnerIds = Game.winners(state);
    return { ok: true };
  };

  /* ---------------- ручные действия ведущего ---------------- */

  Game.undoLastScore = function (state) {
    if (!state.scoreLog.length) return { ok: false };
    var last = state.scoreLog.pop();
    var p = player(state, last.playerId);
    if (p) p.score = last.before;
    return { ok: true, playerId: last.playerId };
  };

  Game.setScoreManual = function (state, playerId, value) {
    var p = player(state, playerId);
    if (!p) return { ok: false };
    var v = Math.floor(Number(value));
    if (!isFinite(v)) return { ok: false };
    setScore(state, playerId, v, 'manual');
    return { ok: true };
  };

  Game.removeApprox = function (state, playerId) {
    var p = player(state, playerId);
    if (!p) return { ok: false };
    p.hasApprox = false;
    return { ok: true };
  };

  /* ---------------- представление состояния (для экранов) ---------------- */

  Game.viewState = function (state, viewer) {
    viewer = viewer || { role: 'board' };
    var isHost = viewer.role === 'host' || viewer.role === 'board';
    var hostName = (state.settings && state.settings.hostName) || 'Ведущий';

    function subst(s) {
      if (typeof s !== 'string') return s;
      return s.replace(/\{host\}/g, hostName);
    }

    var v = {
      room: state.room,
      role: viewer.role,
      you: viewer.role === 'player' ? viewer.playerId : null,
      phase: state.phase,
      round: state.round,
      players: state.players.map(function (p) {
        return { id: p.id, nick: p.nick, score: p.score, connected: p.connected, approx: !!p.hasApprox };
      }),
      used: Object.keys(state.used),
      selectorId: state.selectorId,
      answerOpen: state.answerOpen,
      buzzedId: state.buzzedId,
      lockedIds: state.lockedIds.slice(),
      answerShown: state.answerShown,
      cellDone: state.cellDone,
      forcedPlayerId: state.forcedPlayerId,
      finished: state.finished,
      winnerIds: state.winnerIds,
      hostName: hostName,
      lastEvent: state.lastEvent,
      cell: null,
      modState: null,
      casino: null,
      final: null
    };

    if (state.cell) {
      var c = Game.getCell(state, state.cell.id);
      var q = c.question;
      var opts = null;
      if (q.options) {
        var order = state.cell.order || q.options.map(function (_, i) { return i; });
        opts = order.map(function (idx) {
          var o = q.options[idx];
          return typeof o === 'string' ? o : o.text;
        });
      }
      var rap = null;
      if (q.rapLine && state.content.rapLines && state.content.rapLines[q.rapLine]) {
        rap = state.content.rapLines[q.rapLine].text;
      }
      v.cell = {
        id: c.id,
        themeName: c.themeName,
        value: c.value,
        type: c.type,
        text: subst(q.text || ''),
        image: q.image || null,
        emoji: q.emoji || null,
        crop: q.crop || null,
        options: opts,
        rapLine: rap,
        answer: (isHost || state.answerShown) ? subst(q.answer || '') : null,
        note: isHost ? (q.note || null) : null,
        answerShown: state.answerShown
      };
    }

    if (state.modState) {
      var def = Game.modifierDef(state, state.modState.modId);
      v.modState = {
        stage: state.modState.stage,
        playerId: state.modState.playerId,
        name: def ? def.name : state.modState.modId,
        desc: def ? def.desc : '',
        input: state.modState.data || null,
        revealed: state.modState.playerId !== null
      };
    }

    if (state.casino) {
      v.casino = {
        cellId: state.casino.cellId,
        type: state.casino.type,
        value: state.casino.value,
        stage: state.casino.stage,
        playerId: state.casino.playerId,
        color: state.casino.color,
        number: state.casino.number,
        result: state.casino.result,
        stake: state.casino.stake,
        delta: state.casino.delta
      };
    }

    if (state.final) {
      var f = state.final;
      var wagers = {};
      Object.keys(f.wagers).forEach(function (id) {
        wagers[id] = isHost ? f.wagers[id] : true;
      });
      v.final = {
        stage: f.stage,
        finalistIds: f.finalistIds.slice(),
        wagers: wagers,
        myWager: (viewer.role === 'player' && f.wagers[viewer.playerId]) ? f.wagers[viewer.playerId] : null,
        answers: (isHost || f.stage === 'answers' || f.stage === 'judging' || f.stage === 'done') ? f.answers : null,
        myAnswer: (viewer.role === 'player' && f.answers[viewer.playerId]) ? f.answers[viewer.playerId] : null,
        judged: (isHost || f.stage === 'judging' || f.stage === 'done') ? f.judged : null,
        question: f.stage !== 'wagers' ? {
          text: subst(state.content.final.text),
          answer: isHost ? subst(state.content.final.answer) : null,
          note: isHost ? (state.content.final.note || null) : null
        } : null
      };
    }

    return v;
  };

  /* для тестов и отладки */
  Game._RED = RED;
  Game._clone = clone;

  global.Game = Game;
  if (typeof module !== 'undefined' && module.exports) module.exports = Game;
})(typeof window !== 'undefined' ? window : globalThis);
