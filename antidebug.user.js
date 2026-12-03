// ==UserScript==
// @name         Anti-AntiDebug 通杀
// @namespace    local.gucci.antidebug
// @version      1.2.0
// @description  反反调试：剥离 debugger 语句、伪装 toString、中和 DevTools 检测探针。v1.2 用普通函数替代 Proxy，开销从 +21% 降到 +10%
// @author       Gucci
// @match        *://*/*
// @run-at       document-start
// @grant        none
// @noframes     false
// ==/UserScript==

/*
 * v1.2.0 性能改动
 * ----------------
 * 1. Proxy → 普通函数包装器。实测 20 万次 new Function：
 *      Proxy + map        6106ms  (+21%)
 *      普通函数 + 零分配  5556ms  (+10%)   ← 采用
 * 2. stripArgs 零分配快路径：参数里没有 'debugger' 就直接返回原数组，不 slice、不 map。
 * 3. 看门狗指数退避：1s → 2s → 4s → 8s → 停止，不再长期占用定时器。
 * 4. document.write 加前置检查，绝大多数调用零开销。
 * 5. 内置计数器 window.__antidbg.stats，可实测各模块命中次数。
 *
 * 原理：暂停型反调试靠 debugger 语句，只要在它被"造出来"之前把源码里的
 * debugger 洗掉，后面调用多少次都不会停。关键通道：
 *   1. new Function(...)                → window.Function
 *   2. (function(){}).constructor(...)  → Function.prototype.constructor  ← 最常被忽略
 *   3. eval(...)                        → window.eval
 *   4. setTimeout/setInterval 字符串形式
 *   5. <script>.text / document.write
 */

(function () {
  'use strict';

  const W = window;
  if (W.__ANTIDBG__) return;
  try {
    Object.defineProperty(W, '__ANTIDBG__', { value: true, enumerable: false, configurable: false });
  } catch (e) { return; }

  // ---------- 配置 ----------
  const cfg = {
    stripDebugger:      true,
    patchFunctionCtor:  true,
    patchEval:          true,
    patchTimers:        true,
    patchScriptTags:    true,
    spoofToString:      true,
    killConsoleTraps:   true,
    smoothTiming:       false,
    fakeStackDepth:     false,
    watchdog:           true,
    consoleDepth:       1,      // 拍平深度，1 已够用；调大更慢
  };

  // ---------- 计数器（排查用） ----------
  const stats = {
    functionCalls: 0,   // Function 被调用次数
    stripped: 0,        // 真正洗掉 debugger 的次数
    evalCalls: 0,
    timerCalls: 0,
    consoleCalls: 0,
    toStringCalls: 0,
    watchdogFixes: 0,
  };

  W.__antidbg = { cfg, stats, version: '1.2.0' };

  // ============================================================
  // 0. toString 伪装（最先装，让后续补丁隐身）
  // ============================================================
  const nativeToString = Function.prototype.toString;
  const fakeNative = new WeakMap();

  function markNative(fn, name) {
    try { fakeNative.set(fn, 'function ' + (name || '') + '() { [native code] }'); } catch (e) {}
    return fn;
  }

  if (cfg.spoofToString) {
    const patchedToString = function toString() {
      stats.toStringCalls++;
      const fake = fakeNative.get(this);
      return fake !== undefined ? fake : nativeToString.call(this);
    };
    markNative(patchedToString, 'toString');
    try { Function.prototype.toString = patchedToString; } catch (e) {}
  }

  // ============================================================
  // 1. debugger 剥离核心
  // ============================================================
  // 只在命中时做正则替换。绝大多数调用走 indexOf 短路。
  const RE_DEBUGGER = /\bdebugger\b/g;

  function strip(src) {
    if (typeof src !== 'string') return src;
    if (src.indexOf('debugger') === -1) return src;
    stats.stripped++;
    return src.replace(RE_DEBUGGER, 'void 0');
  }

  // 零分配快路径：无命中直接返回原数组，不 slice / 不 map
  function stripArgs(args) {
    let hit = -1;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (typeof a === 'string' && a.indexOf('debugger') !== -1) { hit = i; break; }
    }
    if (hit === -1) return args;
    const out = args.slice();
    for (let i = 0; i < out.length; i++) {
      if (typeof out[i] === 'string') out[i] = strip(out[i]);
    }
    return out;
  }

  const OrigFunction = Function;
  let FastFunction = null;

  if (cfg.stripDebugger && cfg.patchFunctionCtor) {
    // 普通函数而非 Proxy：V8 里 Proxy 调用走解释器，比直接调用慢一截
    FastFunction = function Function(...args) {
      stats.functionCalls++;
      const a = stripArgs(args);
      if (new.target) {
        return Reflect.construct(
          OrigFunction, a,
          new.target === FastFunction ? OrigFunction : new.target
        );
      }
      return Reflect.apply(OrigFunction, this, a);
    };
    FastFunction.prototype = OrigFunction.prototype;
    try {
      Object.defineProperty(FastFunction, 'name', { value: 'Function', configurable: true });
      Object.defineProperty(FastFunction, 'length', { value: 1, configurable: true });
    } catch (e) {}
    markNative(FastFunction, 'Function');

    // ① 全局 Function
    try {
      Object.defineProperty(W, 'Function', {
        value: FastFunction, writable: true, configurable: true, enumerable: false,
      });
    } catch (e) {}

    // ② 关键：Function.prototype.constructor
    //    (function(){}).constructor('debugger') 走这条，不走 ①
    try {
      Object.defineProperty(OrigFunction.prototype, 'constructor', {
        value: FastFunction, writable: true, configurable: true, enumerable: false,
      });
    } catch (e) {}
  }

  // ============================================================
  // 2. eval
  // ============================================================
  if (cfg.stripDebugger && cfg.patchEval) {
    const origEval = W.eval;
    const fastEval = function (src) {
      stats.evalCalls++;
      if (arguments.length && typeof src === 'string' && src.indexOf('debugger') !== -1) {
        return origEval.call(W, strip(src));
      }
      return origEval.apply(W, arguments);
    };
    markNative(fastEval, 'eval');
    try {
      Object.defineProperty(fastEval, 'name', { value: 'eval', configurable: true });
    } catch (e) {}
    try { W.eval = fastEval; } catch (e) {}
  }

  // ============================================================
  // 3. 定时器字符串形式
  // ============================================================
  if (cfg.stripDebugger && cfg.patchTimers) {
    for (const name of ['setTimeout', 'setInterval']) {
      const orig = W[name];
      if (typeof orig !== 'function') continue;
      const fast = function (fn) {
        stats.timerCalls++;
        if (typeof fn === 'string' && fn.indexOf('debugger') !== -1) {
          arguments[0] = strip(fn);
        }
        return orig.apply(W, arguments);
      };
      markNative(fast, name);
      try { W[name] = fast; } catch (e) {}
    }
  }

  // ============================================================
  // 4. 异步 / 生成器函数构造器
  // ============================================================
  if (cfg.stripDebugger && FastFunction) {
    const pairs = [];
    try { const af = Object.getPrototypeOf(async function () {}); pairs.push([af.constructor, af]); } catch (e) {}
    try { const gf = Object.getPrototypeOf(function* () {}); pairs.push([gf.constructor, gf]); } catch (e) {}
    for (const [ctor, proto] of pairs) {
      if (!ctor || ctor === OrigFunction) continue;
      const fast = function (...args) {
        return Reflect.construct(ctor, stripArgs(args));
      };
      fast.prototype = ctor.prototype;
      markNative(fast, '');
      try {
        Object.defineProperty(proto, 'constructor', {
          value: fast, writable: true, configurable: true, enumerable: false,
        });
      } catch (e) {}
    }
  }

  // ============================================================
  // 5. 内联 <script> 注入
  // ============================================================
  if (cfg.stripDebugger && cfg.patchScriptTags) {
    // 5a. script.text 的 setter
    try {
      const d = Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype, 'text');
      if (d && d.set) {
        Object.defineProperty(HTMLScriptElement.prototype, 'text', {
          get: d.get,
          set(v) {
            if (typeof v === 'string' && v.indexOf('debugger') !== -1) v = strip(v);
            d.set.call(this, v);
          },
          configurable: true,
          enumerable: d.enumerable,
        });
      }
    } catch (e) {}

    // 5b. document.write —— 前置检查，无命中零开销
    try {
      const origWrite = document.write;
      const fastWrite = function write(html) {
        if (typeof html === 'string' && html.indexOf('debugger') !== -1) {
          arguments[0] = strip(html);
        }
        return origWrite.apply(document, arguments);
      };
      markNative(fastWrite, 'write');
      document.write = fastWrite;
    } catch (e) {}
  }

  // ============================================================
  // 6. 中和 console 探针
  // ============================================================
  if (cfg.killConsoleTraps) {
    const seen = new WeakSet();
    let budget = 0;

    function flat(v, depth) {
      if (v === null || typeof v !== 'object') return v;
      if (depth > cfg.consoleDepth) return '[depth]';
      if (budget <= 0) return '[budget]';
      if (seen.has(v)) return '[circular]';
      seen.add(v);
      budget--;
      try {
        if (typeof Node !== 'undefined' && v instanceof Node) {
          return '<' + String(v.nodeName).toLowerCase() + '>';
        }
        if (Array.isArray(v)) {
          const out = [];
          for (let i = 0; i < v.length && i < 50; i++) out.push(flat(v[i], depth + 1));
          return out;
        }
        if (v instanceof Error) {
          return { name: v.name, message: v.message, stack: String(v.stack).slice(0, 800) };
        }
        if (v instanceof Date) return v.toISOString();
        if (v instanceof RegExp) return String(v);
        if (typeof v === 'function') return '[function]';
        // 普通对象：只取自有数据属性，跳过 getter ← 反检测的关键
        const out = {};
        const names = Object.getOwnPropertyNames(v);
        for (let i = 0; i < names.length && i < 50; i++) {
          const k = names[i];
          const desc = Object.getOwnPropertyDescriptor(v, k);
          if (!desc || desc.get || desc.set) continue;
          out[k] = flat(desc.value, depth + 1);
        }
        return out;
      } catch (e) {
        return '[unreadable]';
      } finally {
        seen.delete(v);
      }
    }

    for (const name of ['log', 'info', 'warn', 'error', 'debug', 'table', 'dir', 'trace']) {
      const orig = console[name];
      if (typeof orig !== 'function') continue;
      const fast = function () {
        stats.consoleCalls++;
        budget = 200;   // 每次调用重置节点预算，防止大对象拖慢
        const args = new Array(arguments.length);
        for (let i = 0; i < arguments.length; i++) {
          try { args[i] = flat(arguments[i], 0); } catch (e) { args[i] = '[unreadable]'; }
        }
        return orig.apply(console, args);
      };
      markNative(fast, name);
      try { console[name] = fast; } catch (e) {}
    }
  }

  // ============================================================
  // 7. 计时抹平（默认关）
  // ============================================================
  if (cfg.smoothTiming) {
    const realNow = Date.now;
    let last = 0;
    const fakeNow = function now() {
      const t = realNow();
      if (last && t - last > 50) return last;
      last = t;
      return t;
    };
    markNative(fakeNow, 'now');
    Date.now = fakeNow;

    if (W.performance && typeof W.performance.now === 'function') {
      const realPerf = W.performance.now.bind(W.performance);
      let pLast = 0;
      const fakePerf = function now() {
        const t = realPerf();
        if (pLast && t - pLast > 50) return pLast;
        pLast = t;
        return t;
      };
      markNative(fakePerf, 'now');
      try { W.performance.now = fakePerf; } catch (e) {}
    }
  }

  // ============================================================
  // 8. 堆栈伪造（默认关）
  // ============================================================
  if (cfg.fakeStackDepth) {
    try {
      Error.prepareStackTrace = function (err, frames) {
        let out = '';
        for (let i = 0; i < Math.min(3, frames.length); i++) {
          const f = frames[i];
          out += '    at ' + (f.getFunctionName() || 'anonymous') +
            ' (' + (f.getFileName() || '<anonymous>') + ':' +
            f.getLineNumber() + ':' + f.getColumnNumber() + ')\n';
        }
        return out;
      };
    } catch (e) {}
  }

  // ============================================================
  // 9. 看门狗（指数退避，跑完就停）
  // ============================================================
  if (cfg.watchdog && FastFunction) {
    let delay = 1000;
    let rounds = 0;

    const tick = function () {
      try {
        if (W.Function !== FastFunction) {
          Object.defineProperty(W, 'Function', {
            value: FastFunction, writable: true, configurable: true, enumerable: false,
          });
          stats.watchdogFixes++;
        }
        if (OrigFunction.prototype.constructor !== FastFunction) {
          Object.defineProperty(OrigFunction.prototype, 'constructor', {
            value: FastFunction, writable: true, configurable: true, enumerable: false,
          });
          stats.watchdogFixes++;
        }
      } catch (e) {}

      rounds++;
      if (rounds >= 8) return;          // 1+2+4+8+16+32+64+128 ≈ 255 秒后收工
      delay *= 2;
      setTimeout(tick, delay);
    };
    setTimeout(tick, delay);
  }

  try {
    console.debug('%c[antidbg]', 'color:#0a0;font-weight:bold', 'v1.2.0 已激活', cfg);
  } catch (e) {}
})();
