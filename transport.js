/* transport.js — сетевой слой.

   Как работает: все устройства (табло, телефон ведущего, телефоны игроков) подключаются
   к публичному MQTT-брокеру по WebSocket (WSS) и подписываются на один топик комнаты.
   Сообщения — обычный JSON. Прямого соединения между устройствами НЕТ, поэтому связь
   работает на любых сетях: мобильный интернет, Wi-Fi с изоляцией клиентов, разные NAT.

   Интерфейс (тот же, что был у прежних транспортов):
     host:   { send(clientId, msg), broadcast(msg), close() }
     client: { send(msg), close() }

   Сообщения от хоста помечаются from: 'host', to: clientId или '*'.
   Сообщения клиента помечаются from: его случайный id.
*/

(function (global) {
  'use strict';
  var NS = global.SV = global.SV || {};

  /* Публичные брокеры: первый рабочий и используется, остальные — запасные. */
  var BROKERS = [
    'wss://broker.emqx.io:8084/mqtt',
    'wss://broker.hivemq.com:8884/mqtt'
  ];

  /* ---------------- мелкие утилиты ---------------- */

  function utf8(str) {
    var s = unescape(encodeURIComponent(String(str)));
    var out = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }

  function fromUtf8(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    try { return decodeURIComponent(escape(s)); } catch (e) { return s; }
  }

  function concat(parts) {
    var len = 0, i;
    for (i = 0; i < parts.length; i++) len += parts[i].length;
    var out = new Uint8Array(len), off = 0;
    for (i = 0; i < parts.length; i++) { out.set(parts[i], off); off += parts[i].length; }
    return out;
  }

  function encStr(s) {
    var b = utf8(s);
    return concat([new Uint8Array([b.length >> 8, b.length & 255]), b]);
  }

  /* MQTT-пакет: тип + флаги в первом байте, длина — variable-byte integer */
  function packet(type, flags, body) {
    var len = body.length, lenBytes = [];
    do {
      var d = len % 128;
      len = Math.floor(len / 128);
      if (len > 0) d |= 128;
      lenBytes.push(d);
    } while (len > 0);

    var out = new Uint8Array(1 + lenBytes.length + body.length);
    out[0] = (type << 4) | flags;
    for (var i = 0; i < lenBytes.length; i++) out[1 + i] = lenBytes[i];
    out.set(body, 1 + lenBytes.length);
    return out;
  }

  var PINGREQ = new Uint8Array([0xC0, 0x00]);

  function connectPacket(clientId) {
    /* протокол "MQTT", уровень 4, clean session, keepalive 60 секунд */
    return packet(1, 0, concat([
      encStr('MQTT'),
      new Uint8Array([4, 2, 0, 60]),
      encStr(clientId)
    ]));
  }

  function subscribePacket(id, topic) {
    return packet(8, 2, concat([
      new Uint8Array([id >> 8, id & 255]),
      encStr(topic),
      new Uint8Array([0]) /* QoS 0 */
    ]));
  }

  function publishPacket(topic, text) {
    return packet(3, 0, concat([encStr(topic), utf8(text)]));
  }

  function toBytes(data) {
    if (!data) return new Uint8Array(0);
    if (typeof data === 'string') return utf8(data);
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (data.buffer instanceof ArrayBuffer) return new Uint8Array(data.buffer, data.byteOffset || 0, data.byteLength);
    return new Uint8Array(0);
  }

  /* ---------------- сессия MQTT поверх WebSocket ---------------- */

  function session(topic, opts) {
    var bi = 0, ws = null, stopped = false, ready = false;
    var rx = new Uint8Array(0), pingTimer = null, retryTimer = null;
    var pid = 1, fails = 0, warned = false;

    function retry() {
      if (stopped) return;
      clearTimeout(retryTimer);
      retryTimer = setTimeout(connect, 1800 + Math.floor(Math.random() * 1400));
    }

    function handlePacket(type, body) {
      if (type === 2) {                       // CONNACK
        if (body.length < 2 || body[1] !== 0) { try { ws.close(); } catch (e) {} return; }
        pid = (pid % 60000) + 1;
        try { ws.send(subscribePacket(pid, topic)); } catch (e) {}
      } else if (type === 9) {                // SUBACK — можно работать
        ready = true; fails = 0; warned = false;
        clearInterval(pingTimer);
        pingTimer = setInterval(function () {
          if (ready && ws && ws.readyState === 1) { try { ws.send(PINGREQ); } catch (e) {} }
        }, 25000);
        if (opts.onReady) opts.onReady();
      } else if (type === 3) {                // PUBLISH (QoS 0: без packet id)
        var tlen = (body[0] << 8) | body[1];
        var payload = body.subarray(2 + tlen);
        if (opts.onMessage) opts.onMessage(fromUtf8(payload));
      }
    }

    function handleChunk(data) {
      var chunk = toBytes(data);
      if (!chunk.length) return;
      rx = concat([rx, chunk]);

      while (rx.length >= 2) {
        var type = rx[0] >> 4;
        var mult = 1, len = 0, i = 1, complete = false;
        while (i < rx.length) {
          var b = rx[i++];
          len += (b & 127) * mult;
          mult *= 128;
          if ((b & 128) === 0) { complete = true; break; }
          if (i > 4) break;
        }
        if (!complete) return;                // пакет ещё не целиком
        var total = i + len;
        if (rx.length < total) return;
        var body = rx.subarray(i, total);
        rx = rx.slice(total);
        handlePacket(type, body);
      }
    }

    function connect() {
      if (stopped) return;
      if (typeof WebSocket === 'undefined') {
        if (opts.onProblem) opts.onProblem('Браузер не поддерживает WebSocket');
        return;
      }

      var url = BROKERS[bi % BROKERS.length];
      try {
        ws = new WebSocket(url, 'mqtt');
      } catch (e) {
        bi++; fails++; retry(); return;
      }
      try { ws.binaryType = 'arraybuffer'; } catch (e2) {}

      ws.onopen = function () {
        rx = new Uint8Array(0);
        try { ws.send(connectPacket('sv' + Math.random().toString(36).slice(2, 10))); } catch (e) {}
      };
      ws.onmessage = function (ev) { handleChunk(ev.data); };
      ws.onerror = function () { /* обработаем в onclose */ };
      ws.onclose = function () {
        var wasReady = ready;
        ready = false;
        clearInterval(pingTimer);
        if (stopped) return;
        if (wasReady) {
          if (opts.onDown) opts.onDown();
        } else {
          fails++;
          if (!warned && fails >= 2) {
            warned = true;
            if (opts.onProblem) opts.onProblem('Нет связи с сервером комнаты. Проверьте интернет.');
          }
        }
        bi++;
        retry();
      };
    }

    connect();

    return {
      publish: function (text) {
        if (!ready || !ws || ws.readyState !== 1) return false;
        try { ws.send(publishPacket(topic, text)); return true; } catch (e) { return false; }
      },
      close: function () {
        stopped = true;
        clearInterval(pingTimer);
        clearTimeout(retryTimer);
        try { if (ws) ws.close(); } catch (e) {}
      },
      isReady: function () { return ready; }
    };
  }

  function clone(obj) {
    var out = {};
    Object.keys(obj).forEach(function (k) { out[k] = obj[k]; });
    return out;
  }

  /* ---------------- реализация транспорта ---------------- */

  function relayHost(room, handlers) {
    var topic = 'svoyak/v1/' + room;
    var s = session(topic, {
      onMessage: function (text) {
        var m;
        try { m = JSON.parse(text); } catch (e) { return; }
        if (!m || m.from === 'host') return;            // свои же сообщения
        if (m.type === 'hello') handlers.onJoin(m.from, m.meta);
        else if (m.type === 'cmd') handlers.onMessage(m.from, m.cmd);
        else if (m.type === 'bye') handlers.onLeave(m.from);
      },
      onReady: function () { if (handlers.onOpen) handlers.onOpen(); },
      onDown: function () { /* переподключимся сами */ },
      onProblem: function (text) { if (handlers.onError) handlers.onError(text); }
    });

    return {
      kind: 'relay-host',
      send: function (clientId, msg) {
        var out = clone(msg);
        out.from = 'host';
        out.to = clientId;
        s.publish(JSON.stringify(out));
      },
      broadcast: function (msg) {
        var out = clone(msg);
        out.from = 'host';
        out.to = '*';
        s.publish(JSON.stringify(out));
      },
      close: function () { s.close(); }
    };
  }

  function relayClient(room, handlers) {
    var id = 'c' + Math.random().toString(36).slice(2, 10);
    var topic = 'svoyak/v1/' + room;

    var s = session(topic, {
      onMessage: function (text) {
        var m;
        try { m = JSON.parse(text); } catch (e) { return; }
        if (!m || m.from === id) return;                // эхо своего же сообщения
        if (m.from !== 'host') return;
        if (m.to !== '*' && m.to !== id) return;
        if (m.type === 'state') handlers.onState(m.state);
        else if (m.type === 'reject') handlers.onReject(m.reason);
      },
      onReady: function () { if (handlers.onOpen) handlers.onOpen(); },
      onDown: function () { if (handlers.onClose) handlers.onClose(); },
      onProblem: function (text) { if (handlers.onReject) handlers.onReject(text); }
    });

    return {
      kind: 'relay-client',
      send: function (msg) {
        var out = clone(msg);
        out.from = id;
        s.publish(JSON.stringify(out));
      },
      close: function () {
        try { s.publish(JSON.stringify({ from: id, type: 'bye' })); } catch (e) {}
        s.close();
      }
    };
  }

  NS.createHostTransport = function (room, handlers) {
    return relayHost(room, handlers);
  };
  NS.createClientTransport = function (room, handlers) {
    return relayClient(room, handlers);
  };
  NS.topicForRoom = function (room) { return 'svoyak/v1/' + room; };
  NS.brokers = BROKERS;
})(window);
