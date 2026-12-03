# Anti-AntiDebug 通杀

通用反反调试用户脚本。一个脚本，通杀主流的前端反调试手段。

支持 Tampermonkey / ScriptCat（脚本猫）/ Violentmonkey。

> **许可证：PolyForm Noncommercial 1.0.0 —— 允许个人使用、学习、研究、修改、分发，禁止任何商业用途。**

---

## 它解决什么问题

很多网站会在前端埋反调试代码。你一打开 DevTools，页面就卡死、跳转、或者无限暂停。

常见的几种：

```js
// 1. 裸 debugger 语句
debugger;

// 2. 构造函数注入
new Function('debugger')();
(function(){}).constructor('debugger')();   // ← 最常被漏掉的一条
eval('debugger');

// 3. 定时器字符串形式
setTimeout('debugger', 100);

// 4. 内联 script 注入
script.text = 'debugger';

// 5. console 探针（DevTools 展开时才触发 getter）
console.log({ get x() { /* 检测到调试器 */ } });
```

这个脚本在文档创建时就把所有能产生 `debugger` 的通道接管，把源码里的 `debugger` 关键字洗成 `void 0`。后面站点无论重建多少次、用哪条通道，都不会暂停。

---

## 安装

### 脚本猫 / Tampermonkey

1. 打开脚本管理器 → 添加新脚本
2. 粘贴 [`antidebug.user.js`](./antidebug.user.js) 全文
3. 保存

或直接访问 raw 地址，脚本管理器会自动弹出安装页。

### 关键：三个元数据不能改

```js
// @run-at   document-start     ← 必须在页面脚本之前执行
// @grant    none               ← 必须在页面主世界，不能用沙箱
// @match    *://*/*            ← 全站生效
```

`@grant none` 如果写成别的，脚本会跑在隔离沙箱里，改的是沙箱的 `Function`，页面的 `debugger` 一个都拦不住。

---

## 覆盖范围

| # | 模块 | 目标 | 默认 |
|---|---|---|---|
| 1 | `Function.prototype.toString` 伪装 | 让所有补丁看起来像原生代码 | 开 |
| 2 | `debugger` 关键字剥离 | 核心 | 开 |
| 3 | `window.Function` | `new Function(...)` | 开 |
| 4 | `Function.prototype.constructor` | `(function(){}).constructor(...)` | 开 |
| 5 | `eval` | 直接求值 | 开 |
| 6 | `setTimeout` / `setInterval` | 字符串形式 | 开 |
| 7 | `AsyncFunction` / `GeneratorFunction` | 冷门构造器 | 开 |
| 8 | `<script>.text` + `document.write` | 内联注入 | 开 |
| 9 | console 探针中和 | getter 陷阱 | 开 |
| 10 | 计时抹平 | `Date.now` / `performance.now` 跳跃 | **关** |
| 11 | 堆栈伪造 | `Error.prepareStackTrace` | **关** |
| 12 | 看门狗 | 站点把补丁改回去时自动恢复 | 开 |

### 为什么 3 和 4 是两个模块

`window.Function` 和 `Function.prototype.constructor` 是**不同的引用**。只替换前者，下面这行照样能造出暂停点：

```js
(function(){}).constructor('debugger')()
```

这是绝大多数反反调试脚本的漏网之处。

---

## 配置

运行时改，不用重装：

```js
// 开启计时抹平（对付"测时间差"型的检测）
__antidbg.cfg.smoothTiming = true;

// 关闭 console 中和（如果你要看原始对象）
__antidbg.cfg.killConsoleTraps = false;

// 调整 console 拍平深度
__antidbg.cfg.consoleDepth = 2;

// 关闭看门狗
__antidbg.cfg.watchdog = false;
```

查看运行状态：

```js
__antidbg.stats
// {
//   functionCalls: 41,    Function 被调用次数
//   stripped: 39,         真正洗掉 debugger 的次数
//   evalCalls: 0,
//   timerCalls: 38,
//   consoleCalls: 1,
//   toStringCalls: 8627,
//   watchdogFixes: 0
// }
```

`functionCalls` 就是脚本的绝对开销来源 —— 这个数字小，说明脚本几乎不拖慢页面。

---

## 性能

v1.2 用普通函数替代了 Proxy。实测 20 万次 `new Function`：

| 方案 | 耗时 | 相对原生 |
|---|---|---|
| 原生 `Function` | 5053 ms | — |
| Proxy + map（v1.1） | 6106 ms | +21% |
| **普通函数 + 零分配快路径（v1.2）** | **5556 ms** | **+10%** |
| 普通函数 + map | 7120 ms | +41% |

两处关键优化：

1. **Proxy → 普通函数包装器**。V8 里 Proxy 调用走解释器路径，比直接调用慢一截。
2. **`stripArgs` 零分配快路径**。绝大多数调用里没有 `debugger`，先用 `indexOf` 扫一遍，没命中就直接返回原数组，不 `slice`、不 `map`。

`Function.prototype.toString` 和 console 补丁实测不是瓶颈（`toString` 补丁甚至比原生快 11%），没有动。

---

## 已知局限

**一、Worker 里的 `debugger` 拦不住。** 用户脚本跑在主线程，Worker 是独立 realm。要治得在 `Worker` 构造时改写脚本内容。

**二、检测型反调试只覆盖了一部分。** console 探针、计时、堆栈三类已做，但还有更隐蔽的：

- `window.outerWidth - innerWidth` 判断 DevTools 是否占位
- `RegExp.prototype.toString` 陷阱
- `requestAnimationFrame` 频率检测
- CSS 断点检测

**三、站点如果校验 `Function.prototype.constructor` 的属性描述符**（不只是 `toString`），理论上能识破。目前只伪装了 `toString` 的返回值。

**四、副作用。** 如果站点自己的混淆代码也大量用 `Function.prototype.constructor` 做字符串解码，替换后可能导致部分功能异常。这种情况可以只开模块 2、3、5，关掉 4：

```js
__antidbg.cfg.patchFunctionCtor = false;   // 慎用，会漏掉最常见的一条通道
```

---

## 排查方法

如果某个站点用了没覆盖的通道，定位流程：

1. **先排除环境因素** —— 干净 profile + `--disable-extensions` 复现，确认是站点自带还是扩展干扰
2. **运行时抓栈，不要静态搜索** —— 混淆器会把 `"debugger"` 拆成 `i(528) + i(493)`，全文搜索搜不到
3. **在 `Function` 和 `Function.prototype.constructor` 上打日志**

```js
const OrigFunction = Function;
const report = (src, kind) => {
  if (typeof src === 'string' && /debugger/i.test(src)) {
    console.log('[ANTIDBG]', kind, new Error().stack);
  }
};
window.Function = new Proxy(OrigFunction, {
  apply(t, thisArg, args) { report(args.at(-1), 'apply'); return Reflect.apply(t, thisArg, args); },
  construct(t, args) { report(args.at(-1), 'construct'); return Reflect.construct(t, args); },
});
Object.defineProperty(OrigFunction.prototype, 'constructor', {
  value: window.Function, writable: true, configurable: true,
});
```

**这个探针只打日志、不改行为** —— 页面照常工作，不会因为你插了探针就崩。改行为的补丁是下一步的事。

4. **看是一次性爆发还是常驻定时器**

```js
e > 37 || o(++e)      // 一次性，跑完就没了 → "先加载完再开 DevTools" 就能绕过
setInterval(fn, 500)  // 常驻 → 必须堵生成
```

---

## 免责

本项目仅用于前端安全研究、调试技术学习、以及访问你自己有权访问的网站。

使用者应自行确保其使用行为符合当地法律法规及目标网站的服务条款。作者不对任何滥用行为承担责任。

---

## 许可证

[PolyForm Noncommercial License 1.0.0](./LICENSE)

你可以：个人使用、学习、研究、修改、分发。
你不可以：任何商业用途。

商业授权请联系仓库所有者。
