/* ES5. Client-side stand-in for serve_1404.py's /cmd /result /jb /jbstat.
   Lets the 14.04 chain run from a static / AppCache host without Python.
   Load this BEFORE chain_afunix.js. Does not edit the bootstrap. */
(function () {
  "use strict";

  var STAGES = [
    {
      label: "kernel chain + .text patches",
      path: "stages/01_fire_bh.js",
      gate: ['"JLE":true', '"bad":0,"sy_call":true']
    },
    {
      label: "safe-exit gate",
      lit:
        '(function(){return JSON.stringify({safe:window.__SR_SAFE===true,' +
        'verdict:(window.__SR&&window.__SR.VERDICT)||null});})()',
      gate: ['"verdict":"SAFE-TO-DIE"']
    },
    { label: "HEN loader", path: "stages/02_hen_def.js", gate: ["H4 ready"] },
    { label: "payload allowlist", lit: "H4.load()", gate: ['"passed":true'] },
    { label: "map RWX + copy", lit: "H4.mapit()", gate: ['"spotBad":0'] },
    { label: "byte read-back", lit: "H4.check()", gate: ['"ready":true'] },
    { label: "launch", lit: "H4.go('LAUNCH')", gate: ['"started":true'] }
  ];

  var cmdQueue = [];
  var cmdWaiters = [];
  var inflight = null;
  var lastPoll = 0;
  var jb = {
    state: "idle",
    step: 0,
    total: STAGES.length,
    phase: "",
    ok: null,
    err: null,
    steps: [],
    started: null
  };
  var resultWaiters = [];

  function nowIso() {
    try {
      return new Date().toISOString();
    } catch (e) {
      return "";
    }
  }

  function routeOf(url) {
    var u = String(url || "");
    var q = u.indexOf("?");
    if (q >= 0) u = u.slice(0, q);
    // Absolute (/cmd) or relative; match the leaf path.
    var parts = u.split("/");
    return parts[parts.length - 1] || "";
  }

  function pushCmd(text) {
    if (cmdWaiters.length) {
      var w = cmdWaiters.shift();
      inflight = text;
      w(text);
    } else {
      cmdQueue.push(text);
    }
  }

  function waitCmd(cb) {
    lastPoll = +new Date();
    if (inflight != null) {
      // Busy: mirror server's 204 while a command is in flight.
      setTimeout(function () {
        cb(null);
      }, 800);
      return;
    }
    if (cmdQueue.length) {
      inflight = cmdQueue.shift();
      cb(inflight);
      return;
    }
    var done = false;
    var timer = setTimeout(function () {
      if (done) return;
      done = true;
      // Drop this waiter; long-poll timed out → 204.
      for (var i = 0; i < cmdWaiters.length; i++) {
        if (cmdWaiters[i] === onReady) {
          cmdWaiters.splice(i, 1);
          break;
        }
      }
      cb(null);
    }, 25000);
    function onReady(text) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      cb(text);
    }
    cmdWaiters.push(onReady);
  }

  function takeResult(raw) {
    inflight = null;
    var waiters = resultWaiters.slice();
    resultWaiters.length = 0;
    for (var i = 0; i < waiters.length; i++) waiters[i](raw);
  }

  function waitResult(timeoutMs, cb) {
    var done = false;
    var timer = setTimeout(function () {
      if (done) return;
      done = true;
      cb(null);
    }, timeoutMs);
    resultWaiters.push(function (raw) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      cb(raw);
    });
  }

  function jbCands(raw) {
    var out = [raw];
    var s = raw;
    for (var n = 0; n < 4; n++) {
      var t = String(s).replace(/^\s+|\s+$/g, "");
      if (t.length < 2 || t.charAt(0) !== '"' || t.charAt(t.length - 1) !== '"')
        break;
      try {
        s = JSON.parse(t);
      } catch (e) {
        break;
      }
      if (typeof s !== "string") break;
      out.push(s);
    }
    return out;
  }

  function xhrGetText(url, cb) {
    var x = new XMLHttpRequest();
    // Bypass our own shim for static file fetches.
    x.__shimBypass = true;
    x.open("GET", url, true);
    x.onreadystatechange = function () {
      if (x.readyState !== 4) return;
      if (x.status >= 200 && x.status < 300) cb(null, x.responseText);
      else cb(new Error("http " + x.status + " for " + url), null);
    };
    try {
      x.send(null);
    } catch (e) {
      cb(e, null);
    }
  }

  function gateOk(raw, gates) {
    var cands = jbCands(raw == null ? "" : String(raw));
    for (var i = 0; i < gates.length; i++) {
      var g = gates[i];
      var hit = false;
      for (var j = 0; j < cands.length; j++) {
        if (String(cands[j]).indexOf(g) >= 0) {
          hit = true;
          break;
        }
      }
      if (!hit) return false;
    }
    return true;
  }

  function runJb(fromStep) {
    var i = Math.max(0, (fromStep || 1) - 1);

    function fail(msg) {
      jb.state = "failed";
      jb.ok = false;
      jb.err = msg;
    }

    function next() {
      if (i >= STAGES.length) {
        jb.state = "done";
        jb.ok = true;
        jb.phase = "HEN launched";
        return;
      }
      var stage = STAGES[i];
      var n = i + 1;
      jb.step = n;
      jb.phase = stage.label;
      jb.state = "running";

      function sendAndWait(body, timeoutMs) {
        pushCmd(body);
        waitResult(timeoutMs, function (raw) {
          if (raw == null) {
            jb.steps.push({ n: n, label: stage.label, ok: false, res: null });
            fail(
              "step " + n + " (" + stage.label + ") returned nothing"
            );
            return;
          }
          var good = gateOk(raw, stage.gate);
          jb.steps.push({
            n: n,
            label: stage.label,
            ok: good,
            gate: stage.gate,
            res: String(raw).slice(0, 400)
          });
          if (!good) {
            fail(
              "step " +
                n +
                " (" +
                stage.label +
                "): the console's answer does not contain " +
                JSON.stringify(stage.gate) +
                " -- stopping before the next step"
            );
            return;
          }
          i++;
          next();
        });
      }

      if (stage.path) {
        xhrGetText(stage.path, function (err, text) {
          if (err) {
            fail("cannot read " + stage.path + ": " + err.message);
            return;
          }
          // Fire stage can take ~200s on hardware.
          sendAndWait(text, 600000);
        });
      } else {
        sendAndWait(stage.lit, 180000);
      }
    }

    next();
  }

  function jsonResponse(xhr, obj, status) {
    var body = JSON.stringify(obj);
    Object.defineProperty(xhr, "status", { value: status || 200 });
    Object.defineProperty(xhr, "readyState", { value: 4 });
    Object.defineProperty(xhr, "responseText", { value: body });
    Object.defineProperty(xhr, "response", { value: body });
    if (typeof xhr.onreadystatechange === "function") {
      try {
        xhr.onreadystatechange();
      } catch (e) {}
    }
    if (typeof xhr.onload === "function") {
      try {
        xhr.onload();
      } catch (e) {}
    }
  }

  function textResponse(xhr, text, status) {
    var body = text == null ? "" : String(text);
    Object.defineProperty(xhr, "status", { value: status || 200 });
    Object.defineProperty(xhr, "readyState", { value: 4 });
    Object.defineProperty(xhr, "responseText", { value: body });
    Object.defineProperty(xhr, "response", { value: body });
    if (typeof xhr.onreadystatechange === "function") {
      try {
        xhr.onreadystatechange();
      } catch (e) {}
    }
    if (typeof xhr.onload === "function") {
      try {
        xhr.onload();
      } catch (e) {}
    }
  }

  var XO = XMLHttpRequest.prototype.open;
  var XS = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url) {
    this.__shimMethod = method;
    this.__shimUrl = url;
    // Still call native open so the object stays valid for bypassed requests.
    return XO.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function (body) {
    if (this.__shimBypass) return XS.apply(this, arguments);

    var method = String(this.__shimMethod || "GET").toUpperCase();
    var leaf = routeOf(this.__shimUrl);
    var xhr = this;

    if (method === "GET" && leaf === "cmd") {
      waitCmd(function (text) {
        if (text == null) textResponse(xhr, "", 204);
        else textResponse(xhr, text, 200);
      });
      return;
    }

    if (method === "POST" && leaf === "result") {
      takeResult(body == null ? "" : String(body));
      textResponse(xhr, "ok", 200);
      return;
    }

    if (method === "GET" && leaf === "jb") {
      if (jb.state === "running" || jb.state === "done") {
        jsonResponse(xhr, {
          ok: false,
          state: jb.state,
          why: "already " + jb.state
        });
        return;
      }
      var from = 1;
      var q = String(this.__shimUrl || "");
      var m = /(?:^|[?&])from=(\d+)/.exec(q);
      if (m) {
        from = Math.max(1, Math.min(STAGES.length, parseInt(m[1], 10)));
      }
      jb.state = "running";
      jb.step = 0;
      jb.phase = "starting";
      jb.ok = null;
      jb.err = null;
      jb.steps = [];
      jb.started = nowIso();
      setTimeout(function () {
        runJb(from);
      }, 0);
      jsonResponse(xhr, {
        ok: true,
        state: "running",
        from: from,
        total: STAGES.length
      });
      return;
    }

    if (method === "GET" && leaf === "jbstat") {
      var age = lastPoll ? (+new Date() - lastPoll) / 1000 : null;
      jsonResponse(xhr, {
        state: jb.state,
        step: jb.step,
        total: jb.total,
        phase: jb.phase,
        ok: jb.ok,
        err: jb.err,
        steps: jb.steps,
        started: jb.started,
        page_alive: age != null && age < 32,
        tail: []
      });
      return;
    }

    if (method === "POST" && leaf === "t") {
      // Telemetry / progress posts from the chain — acknowledge, drop.
      textResponse(xhr, "ok", 200);
      return;
    }

    return XS.apply(this, arguments);
  };

  // Expose a tiny debug handle.
  window.__TOPTECH_1404_SHIM = {
    jb: function () {
      return jb;
    },
    queueLen: function () {
      return cmdQueue.length;
    }
  };
})();
