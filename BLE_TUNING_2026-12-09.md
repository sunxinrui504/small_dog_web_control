# BLE 写入 / 重连优化 — 变更与回滚记录

日期：2026-12-09
备份目录：`.backups/20261209_155831/`（含改动前的 `index.html` 与整个 `src/`）
本项目**不是 git 仓库**，回滚只能靠这个备份目录。

自动测试：`npm run test:ble`（57 项，全部通过）

---

## 0. 真机日志暴露的三个结论（2026-12-09 第二轮）

用户实测日志关键行：

```
16:31:47.204 Write path: writeValueWithResponse — props [WN]
16:31:58.685 TX 72 72  (Shake via button)
16:32:07.689 Write failed (Handshake via button): GATT operation failed for unknown reason.
16:32:07.694 GATT disconnected
16:32:09.719 GATT connected to JDY-23
16:32:14.445 [button] Sit — NOT sent: not connected        ← 说"connected"却发不出去
16:32:20.270 Connection failed: Cannot read properties of null (reading 'getPrimaryServices')
```

### 结论 1：这台 JDY-23 不支持 write-without-response

`props [WN]` = **W**rite（带应答）+ **N**otify，**没有 w**（writeWithoutResponse）。
所以第 2.1 项优化在这块模块上不会生效，日志已如实显示 `Write path: writeValueWithResponse`。
**真正的防线是 2.2 的队列合并 + 2.3 的 150ms 节流**，不是写入模式切换。

### 结论 2：断连不是"写"造成的，是空闲掉线

最后一次成功写入 16:31:58.685，失败发生在 16:32:07.689 —— 中间 **9 秒完全空闲**。
也就是说链路早在按下 Handshake 之前就已经死了，那次写入只是**第一个发现它死了的操作**。
带应答写入有链路层确认，所以能立刻暴露；如果模块支持 without-response，
这条指令会静默丢失，狗毫无反应且页面还显示"已连接" —— 那更难排查。

### 结论 3：`Cannot read properties of null` 是我引入的并发 bug（已修）

`_findWriteCharacteristic()` 读的是可变字段 `this.server`。
`gattserverdisconnected` 在服务发现 await 期间触发 → `_cleanup()` 把 `this.server` 置 null
→ 发现流程恢复后 `null.getPrimaryServices()` **同步抛 TypeError**。
`.catch(() => [])` 拦不住同步异常，于是 `_connectGatt` 崩在半路，
状态栏却已经打印过 `GATT connected` —— 这就是"说连上了却发不出去"的来源。

---

## 0.1 为什么原来的 APK 不会出现这种情况

对照反编译的 `MainActivity.java`，有四点实质差异：

| | 原 APK（Android） | 本项目（Web Bluetooth / Windows Chrome） |
|---|---|---|
| **自动重连** | **完全没有**。`onConnectionStateChange` status==0 只打印 `Disconnected` 并清队列，要用户手动再点 | 有退避重连，于是把一次简单掉线放大成 30 秒的半连接级联 |
| **连接前清理** | 每次 `connect()` 前先 `closeGatt()` = `disconnect()` **+ `gatt.close()`**，释放 native GATT client，栈回到干净状态 | Web Bluetooth **没有 `close()` 等价 API**，脏链路只能靠 `disconnect()` + 等待（见 2.7） |
| **服务发现** | `discoverServices()` 由系统栈异步驱动，`onServicesDiscovered` 回调，是栈内状态机 | `getPrimaryService()` 是挂在链路上的 RPC，链路已死时会一直挂到 Chrome ~10s 超时 |
| **运行环境** | 手机蓝牙栈对空闲 LE 连接的维持较好，且 App 通常是唯一客户端 | Windows 桌面蓝牙栈常把空闲 LE 连接降优先级/断开；JDY-23 的 supervision timeout 一到就掉 |

**要点：原 APK 同样会掉这条链路**，差别在于它掉线后就停在 `Disconnected` 等你手点，
状态干净、不会自相矛盾；而我们的自动重连在撞上上面那个 null bug 后，
进入了"打印 connected → 发不出去 → 重连 → 崩溃 → 再重连"的循环。

所以这次改动**不是**"让 Web 版比 App 更会重连"，而是先把重连做对：
链路状态判定要基于 `gatt.connected` 这个权威信号，且发现流程不能被并发清理打断。

---

## 2.7 第二轮修复（并发与超时）

| 问题 | 修法 |
|---|---|
| 发现流程读可变 `this.server`，被并发 `_cleanup()` 掏空 | `_connectGatt` 把 `connect()` 返回值存进局部 `server`，**作为参数传给** `_findWriteCharacteristic(server, ...)`，全程不再读 `this.server` |
| 过期的连接尝试会覆盖新尝试的状态 | 引入 `this._epoch`，每个 await 点检查 `this._epoch !== epoch` → 抛 `SUPERSEDED`；只有当前尝试才执行 `_cleanup()` / 改状态 |
| `getPrimaryService()` 挂满 Chrome 10s 超时 | `withTimeout(..., DISCOVERY_TIMEOUT_MS = 5000)`，超时明确报 `service discovery timed out after 5000ms` |
| 半死链路让下一次 `connect()` 挂住 | `_clearStaleLink()`：连接前若 `gatt.connected` 仍为 true，先 `disconnect()` + 等 `STALE_LINK_SETTLE_MS = 400ms`（对应 APK 的 `closeGatt()`） |
| 发现成功但链路其实已死 → 假 "connected" | 发现完成后校验 `linkAlive()`，不成立则报 `Link dropped during service discovery` |
| 手动 Reconnect 与自动重连互相抢 | `_connGen` 世代号 + `_yieldToUserAction()`；`scanAndConnect` / `reconnect` / `disconnect` 都会让旧的自动循环立刻退出（`_runReconnectLoop` 由递归改为带 `gen` 检查的 while 循环） |
| 空闲掉线后按按钮，报的是含糊的 GATT 错误 | `send()` 先查 `linkAlive()`，直接报 `Link already dead — "X" was NOT sent` |
| 重新扫描换狗，旧狗链路仍连着且继续触发事件 | `scanAndConnect` 先 `removeEventListener` + `disconnect()` 掉 `prevDevice` |
| `_clearStaleLink()` 自己触发的 `gattserverdisconnected` 会派生出一条新的重连循环，与正在进行的连接尝试互相抢 | `_connecting` 标志：连接尝试进行中收到的断开事件只清理状态，不启动重连循环（尝试结束后真实断开仍会正常启动，测试 14 覆盖） |
| Chrome 异步投递的**过期**断开事件在新链路已建立之后才到达，误判为掉线把健康链路拆掉 | `_handleDisconnected` 入口先判 `state === 'connected' && gatt.connected` → 记 `Ignoring stale disconnect event` 并返回。该判断必须在 `_cleanup()` **之前**，否则破坏已经发生（测试 15 覆盖） |

---


## 1. 本次改动清单

| 文件 | 改动 |
|---|---|
| `src/ble/ble-manager.js` | 写队列合并 + 上限、`writeValueWithoutResponse` 优先 + 失败降级重试、按连接状态判定错误类型、断连后退避重连（首档 1500ms）、暴露 `gattId`；**第二轮**：连接世代 `epoch` / `connGen` 防并发覆盖、发现流程改用局部 server、5s 发现超时、连接前清残留链路、发现后校验链路存活、换狗时释放旧链路；**第三轮**：`_dropQueue()` 记住单次按键、重连成功后 `_redeliverIfPending()` 补发一次（8s 窗口，手动断连/换狗即取消）；**第四轮**：`_startKeepAlive()` 空闲保活（静默写入、失败不登记补发）、`send()` 增加 `quiet`/`redelivered` 标记、补发不再连锁 |
| `src/config/settings.js` | **第四轮**新增 `keepAlive:false`、`keepAliveMs:4000`、`keepAliveHex:'7A 7A'` |
| `src/ui/settings-panel.js` | keep-alive 三个字段接线（含 HEX 校验与 1000~5500ms 钳制）；HEX 表新增「⚠ candidate」三态标记 |
| `index.html` | **第四轮**：Settings 内新增 `#set-keepalive` / `#set-keepalive-ms` / `#set-keepalive-hex`；CONNECTION 卡片内新增 `#device-id` 区块与 `#btn-identify` 按钮 |
| `src/ui/controls.js` | 新增并导出 `THROTTLE_MS = 150` 与 `createThrottle()` |
| `src/main.js` | 指令派发接入 150ms 节流（`stop` 例外）、连接身份面板 + Identify 按钮、补发/丢指令 toast、**第四轮**：未验证码首次按下弹警告 + 保存设置后 `ble.refreshKeepAlive()` |
| `src/styles.css` | 新增 `.device-id` 系列样式 |
| `src/config/commands.js` | dance/pee 由 `null` 改为**候选值** `61` / `62`（`verified` 仍为 `false`），注释写明出处与 `31` 探针流程 |
| `scripts/test-ble-queue.mjs` | 新增：写入队列 + 节流 + 连接并发/超时 + 指令重投 + keep-alive 单元测试（57 项） |
| `package.json` | 新增 `test:ble` 脚本 |
| `vite.config.js` | （上一轮）固定 `port: 5180, strictPort: true` |

---

## 2. 逐项说明

### 2.1 写入优先用 writeValueWithoutResponse

`src/ble/ble-manager.js` → `_writeOnce()`：

```js
const canNoResp = !!ch.properties.writeWithoutResponse && typeof ch.writeValueWithoutResponse === 'function';
const canResp   = !!ch.properties.write && typeof ch.writeValueWithResponse === 'function';
if (canNoResp && !forceResponse)  await ch.writeValueWithoutResponse(bytes);
else if (canResp)                 await ch.writeValueWithResponse(bytes);
else if (canNoResp)               await ch.writeValueWithoutResponse(bytes);
else throw new Error('...exposes no writable property');
```

只有在特征值**没有** `writeWithoutResponse` 属性时才退回 `writeValueWithResponse`。
连接成功后 TX 日志前会打印一行 `Write path: ...`，可直接看到实际走了哪条路。

> **真机已确认**：这台 JDY-23 的 FFE1 属性是 `[WN]`，即只有带应答写 + notify，
> **不支持** write-without-response，所以本项优化在该模块上不会生效，日志会显示
> `Write path: writeValueWithResponse`。这不是 bug，是模块能力限制。
> 实际防连点的是 2.2 队列合并与 2.3 节流。
> 若后续换成支持 `[wN]` 的模块，这段代码会自动切到 without-response，无需改动。

### 2.2 异步写队列（合并 + 上限）

`send()` 原来每次点击都 push 一条，连点会排出一串 GATT 写请求；现在：

- **连续相同指令合并**成一条，日志显示 `TX 6C 64 (Sleep via button x3)`
- **队列上限 8 条**（`maxQueueItems`），超了丢最旧的并记 info
- `_flush()` 串行消费，条目之间留 20ms；写失败后等 60ms 改用带应答路径重试一次
- 实测：连点 8 次 Sleep → 最多 2 次 GATT 写入（第 1 次立即发出，后 7 次合并成 1 条）

### 2.3 按钮节流 150ms

`createThrottle()` 在 `src/ui/controls.js`，`src/main.js` 里用
`createThrottle(THROTTLE_MS, { bypass: ['stop'] })` 包住 `ble.send()`：

- 按**指令 ID 分别**节流，「前进」刚发过不影响马上发「停止」
- `stop` 完全不受节流限制（安全优先）
- 节流检查放在 HEX 校验和连接检查**之后**，所以未连接时仍然正常弹提示，不会静默吞掉
- 被节流挡掉的点击不会顺延窗口（150ms 到点就放行）

### 2.4 错误分类：不再靠错误文本判断

这是本次最关键的一处修正。Chrome 对**两种完全不同的故障**用了同一句
`GATT operation failed for unknown reason`：

| 实际情况 | 期望行为 |
|---|---|
| 写请求撞车（链路还在） | **应该**降级重试 —— 这正是用户报的错 |
| 链路已断 | **不该**重试，交给重连逻辑 |

所以最初按 `/GATT operation failed/` 正则分类是错的（单元测试第 6 项把它抓出来了）。
现在改为看**真实链路状态**：

```js
linkAlive() { return !!this.writeChar && this.device?.gatt?.connected === true; }

function isHardLinkError(err, linkAlive) {
  if (!linkAlive) return true;
  const name = String(err?.name || '');
  return name === 'InvalidStateError' || name === 'NotFoundError';
}
```

`gatt.connected` 在链路断的瞬间就翻 false，比 `gattserverdisconnected` 事件和 `this.state` 都早，
因此用它做判据。

### 2.5 断连后退避重连

`_tryAutoReconnect()`，`RECONNECT_BASE_MS = 1500`：

| 次数 | 等待 |
|---|---|
| 1 | 1.5s |
| 2 | 3s |
| 3 | 6s |
| 4 | 12s |

超过 4 次放弃，状态栏提示手动 Reconnect / Scan & Connect。
另加 `reconnecting` 标志，避免 `gattserverdisconnected` 重复触发时开出多条重连链；
手动 `disconnect()` 会清掉该标志与计数。

**行为变化（重要）**：判定为链路已断时，`_dropQueue()` 会**清空整个待写队列**并记
`"X" and N queued command(s) were NOT delivered — resend after reconnect`。
理由：重连成功后突然执行几秒前按下的「前进」，比丢一条指令危险得多。

### 2.6 多机身份识别

`BleManager` 在 status 事件里带上 `gattId`（来自 `device.gatt.id`，
Chrome 给每个「设备 × 浏览器源」分配的固定 ID）。连接后 CONNECTION 卡片显示：

```
THIS LINK   JDY-23 · link #…3f2a9c        [ 🐾 Identify (wave) ]
```

`Identify` 发送 `shake`（HEX `72 72`，厂商表第 6 条「摇摆」），看哪只狗真的摇起来就知道连的是哪只。
未连接时该区块隐藏。

---

## 2.8 第三轮：真机确认「空闲掉线」，并补上指令重投

### 真机数据定性（17:25–17:27 日志）

**决定性对照**：同一条 Sleep/Stand 指令，唯一差别是距上一次成功写入的空闲时长。

| 相邻写入间隔 | 结果 |
|---|---|
| 1.8 ~ 3.5s（17:26:23.9→40.9，Sleep/Stand 交替 **8 次**） | **全部成功** |
| 6.0s | ✗ |
| 8.6s | ✗ |
| 10.1s | ✗ |
| 10.4s | ✗ |

Sleep 和 Stand 在 17 秒内连发 8 次一次没断 —— 若这两个动作的电流冲击是元凶，这段必然翻车。
所以**掉线与具体动作无关，只与空闲时长有关**：链路在静默约 6~10 秒后被断开。

**Shake 已被排除**：日志里 `TX 72 72 (Shake via button)` 每次都成功送达，
它只是恰好排在一次 8.6 秒空闲之前。`72 72`(Shake) 与 `72 75`(Sit) 首字节相同只是 ASCII `'r'` 的巧合。
（勘误：本段最初把 `72 75` 写成了 Handshake，实际 Handshake 是 `6C 75`「lu」、Sit 才是 `72 75`「ru」，
以 `src/config/commands.js` 与 12-10 真机日志为准。）

### 新增：断线后自动重投那一次按键

日志暴露的真实痛点不是崩栈，而是「我按了 Sleep，狗没反应，重连上了也没补发」。
现在 `_dropQueue()` 会记住**最后那一次单独按键**，重连成功后由
`_redeliverIfPending()` 补发一次，并 toast 提示。

安全边界（都有测试）：

| 情况 | 是否补发 | 原因 |
|---|---|---|
| 单独按一次（`count === 1`） | ✅ 补发一次 | 这正是用户想要但没送达的指令 |
| 连点被合并成 `xN` | ❌ 不补发 | 补发一个被狂按过的按钮等于让狗无人看管时自己动 |
| 按键距今超过 `redeliverWindowMs = 8000ms` | ❌ 跳过并记日志 | 太旧，用户意图可能已变 |
| 用户手动 Disconnect / 重新扫描换狗 | ❌ 清空 | 用户已接管 |
| 同一次丢失 | 最多补发 1 次 | 用完即清，不会反复 |

带应答写入失败意味着链路层没有确认，指令基本没执行过，所以补发不会造成重复动作。

### 仍然无法在软件层解决的部分

链路空闲被断开这件事，**Web Bluetooth 没有任何 API 可以阻止**：
无法设置 connection interval、supervision timeout。
原 APK 在 Android 上同样没设置这些，只是手机栈默认值宽松得多。

> **勘误（12-10 更正）**：本段原来写「发任何字节都会真的驱动舵机」，这是错的。
> STM32 只认指令表里的具体码值，**不在表内的字节对应当是空操作** ——
> 这正好提供了 keepalive 的可行性，见 2.9。

可尝试的环境侧缓解（按成本排序）：

1. 设备管理器 → 蓝牙适配器 → 电源管理 → **取消**「允许计算机关闭此设备以节约电源」
2. 换 USB 蓝牙适配器 / 避开机箱金属屏蔽
3. 用手机 Chrome/Edge 打开同一页面做对照 —— 若手机不断线，就确认是 PC 蓝牙栈问题
4. 硬件：JDY-23 供电加 LC 滤波或独立 LDO

---

## 2.9 第四轮（12-10）：把掉线间隔量准了，并加上空闲 keep-alive

### 真机数据（10:53–10:54 日志）—— 6 次失败全部落在最后一次成功写入后 6.0~6.8 秒

| 最后一次成功 TX | Write failed | Δ |
|---|---|---|
| 10:53:39.041 Handshake `6C 75` | 10:53:45.074 | **6.03s** |
| 10:53:54.621 Sit `72 75` | 10:54:00.899 | **6.28s** |
| 10:54:06.011 Shake `72 72` | 10:54:12.408 | **6.40s** |
| 10:54:21.793 Sit `72 75` | 10:54:27.854 | **6.06s** |
| 10:54:32.958 Shake `72 72` | 10:54:39.738 | **6.78s** |
| 10:54:45.585 Handshake（补发） | 10:54:51.654 | **6.07s** |

σ ≈ 0.28s。上一轮日志的间隔是 6.0 / 8.6 / 10.1 / 10.4（离散），本轮紧紧贴在 6.0~6.8，
两者共同的解释只有一条：**模块在收到最后一个字节后约 6 秒主动断链**，
写入是在断链那一刻失败的，而不是「空闲越久越容易翻」。

最后一行还给出一个独立证据：补发写入在 45.585 发出、51.654 才报错，
**单笔 `writeValueWithResponse` 挂了整整 6.07 秒** —— 链路当时已经不可达，
Chrome 一直等到链路层放弃才回错。6.0s 恰好也是 BLE 规范里 supervision timeout 的上限（0x0C80）。

### Handshake 不是元凶

本轮 5 次失败标的是 Handshake，只是因为用户在反复按那一格；
同一份日志里 Handshake `6C 75` 成功发出了 4 次（39.041 / 03.731 / 15.881 / 31.241），
而失败的前一条有时是 Shake、有时是 Sit。真正的自变量只有「距上一次成功写入过了多久」。
补发链也是本轮暴露的：一次 Handshake 掉线 → 补发 → 补发又掉线 → 又登记为可补发，
`Will retry "Handshake via button (redelivered)"` 就是这样来的。

### 新增 1：空闲 keep-alive（默认关闭）

`src/config/settings.js` 增加 `keepAlive:false` / `keepAliveMs:4000` / `keepAliveHex:'7A 7A'`；
`src/ble/ble-manager.js` 新增 `_startKeepAlive()` / `_stopKeepAlive()` / `refreshKeepAlive()`，
连接成功后启动，`_cleanup()` 与断链时停止。

- 载荷是厂商 10 条码值（`ff aa ls rs pp lu ru ld ll rr`）里**不存在的**字母对 `7A 7A`（"zz"），
  预期对 STM32 是空操作，但足以让模块认为链路在用。
- 间隔钳制在 1000~5500ms，必须小于 6s 死线；默认 4s。
- keepalive 写入**不进 TX 日志**（否则每 4 秒刷一条），但失败会照常报错，
  于是「keepalive 写失败」本身就成了一次免费的掉线探测。
- keepalive 失败时 `_dropQueue()` **不登记补发**、不弹「指令没送达」提示，并立刻停掉定时器。

⚠️ 启用前先验证：Settings 的 HEX 表把 Dance 临时填成 `7A 7A` → Save → 点 Dance →
狗必须**毫无反应**。若有任何动作，说明解析器比预想的宽松，就别开这个选项。

### 新增 2：补发不再连锁

`send()` 增加 `{ quiet, redelivered }` 标记，`_dropQueue()` 只在
`count === 1 && !quiet && !redelivered` 时登记补发。一次丢失最多补发一次，不会自我延续。

### 顺带生效的两处既有防线（本轮日志可见）

```
10:54:53.716 GATT connected to JDY-23
10:54:58.729 Connection failed: service discovery timed out after 5000ms   ← 2.7 的 5s 发现超时
10:54:13.674 [button] Handshake (6C 75) — NOT sent: not connected         ← 断链窗口内明确拒绝
```
没有出现 `Cannot read properties of null`，也没有出现「说连上了却发不出去」的假 connected。

---

## 3. 回滚方法

### 3.1 全部回滚

```bash
cd /d/robot-dog-controller
cp .backups/20261209_155831/index.html ./index.html
rm -rf src && cp -r .backups/20261209_155831/src ./src
rm scripts/test-ble-queue.mjs
# 再手动把 package.json 里的 "test:ble" 一行删掉
```

`vite.config.js` 不在备份里（端口那条改动是上一轮做的；如需回滚把 `server` 改回 `{ host: true }`）。

### 3.2 只回滚某一项

| 想撤销 | 操作 |
|---|---|
| 150ms 节流 | `main.js` 删掉 `const throttled = ...` 和 `if (!throttled(id)) return;`；`controls.js` 删 `createThrottle`/`THROTTLE_MS` |
| 队列合并 | `ble-manager.js` 的 `send()` 去掉 `sameBytes` 分支与 `maxQueueItems` 分支 |
| withoutResponse 优先 | `_writeOnce()` 改成只调 `writeValueWithResponse`（本模块实测不支持，改不改无差别） |
| 错误分类改动 | **不建议回滚**，见 2.4；这是修 bug 的核心 |
| 退避重连 | `RECONNECT_BASE_MS` 改回 `800`、`_runReconnectLoop` 里 `MAX` 改回 `3`、延迟公式改回 `800 * attempts` |
| 断连清队列 | `_dropQueue(item.label)` 换回 `this.queue.unshift(item)` |
| 断线后补发（第三轮） | 删掉 `ble-manager.js` 的 `_redeliverIfPending()` 及其在 `_connectGatt()` 末尾的调用、`_dropQueue()` 里设置 `this.redeliverable` 的分支、构造函数里的 `redeliverable`/`redeliverWindowMs`；`main.js` 删 `redelivered`/`lostCommand` 两个 toast 分支。**会导致测试 17~19 变红** |
| 空闲 keep-alive（第四轮） | 关掉 Settings 里的勾选即停用（无需改码）。彻底移除：删 `settings.js` 的 `keepAlive*` 三项、`ble-manager.js` 的 `_startKeepAlive`/`_stopKeepAlive`/`refreshKeepAlive` 及构造函数里的 `_kaTimer`、`_connectGatt()` 末尾与 `_cleanup()` 首行的调用、`send()`/`_flush()`/`_dropQueue()` 里的 `quiet` 分支、`index.html` 三个 `#set-keepalive*` 控件、`settings-panel.js` 对应接线。**会导致测试 20~23 变红** |
| dance/pee 候选值（第四轮） | `commands.js` 里把 `hex: '61'` / `hex: '62'` 改回 `hex: null` 即恢复「未设置」行为（点按钮只提示不发送）。注意：即使改回 `null`，用户仍可能在 Settings 里用 `hexOverrides` 填过值，需一并清理 localStorage `robot-dog-settings-v1` |
| 发现超时 | `DISCOVERY_TIMEOUT_MS` 调大（如 `15000`）或去掉 `withTimeout` 包装 |
| 连接前清残留链路 | 去掉 `_connectGatt()` 里的 `await this._clearStaleLink()` |
| 发现后链路存活校验 | 去掉 `if (!this.linkAlive()) throw new Error('Link dropped during service discovery');`（**不建议**，这是假 connected 的唯一防线） |
| epoch / connGen 并发保护 | **强烈不建议回滚**，见 0 节结论 3；回滚即恢复 `Cannot read properties of null` 崩溃 |
| 空闲死链检查 | 去掉 `send()` 里的 `if (!this.linkAlive())` 分支 |
| 身份面板 | 删 `index.html` 的 `#device-id`、`main.js` 的 `deviceId*`/`identifyBtn`、`styles.css` 的 `.device-id*`、`ble-manager.js` 的 `gattId` |

### 3.3 确认当前状态

```bash
diff -r .backups/20261209_155831/src src        # 看改了哪些文件
npm run test:ble                                 # 队列 + 节流 + 连接并发/超时 + 重投 + keep-alive（57 项）
npm run build                                    # 语法/打包自检
curl -s http://localhost:5180/ | grep device-id  # 页面是否已更新
```

> 并发相关的三个修复（epoch / 局部 server / linkAlive 校验）都有对应单元测试，
> 回滚其中任何一个都会让 `npm run test:ble` 变红 —— 这是有意设计，便于验证。

---

## 4. 两个待确认问题

### Q1：同时开多只小狗，怎么确定连的是哪只？

Web Bluetooth 的限制：**一个页面同一时刻只能持有一条 GATT 连接**。
所以「多只小狗」的正确用法是**每个标签页 / 每台设备连一只**，再靠新加的 `THIS LINK` 身份栏区分。

三层识别手段，从强到弱：

1. **`link #…<6位>`** — 来自 `device.gatt.id`，同一浏览器里对同一只狗永远不变，最可靠。
2. **设备名** — 但 JDY-23 出厂默认同名（`JDY-23`），多机时**没有区分度**。
   建议用厂商蓝牙调试器（`D:\small_dog_bluetooth\1778316104807346\蓝牙配置\蓝牙调试器.zip`）
   按 `AT+NAME` 给每只改成 `DOG-01` / `DOG-02`；改名后扫描列表和身份栏都能直接看出。
3. **Identify (wave)** — 发一条真实动作指令，看哪只物理机器狗动起来，最直观。

另外 Settings 里 `Only show devices advertising the service UUID` 勾上后，
选择器只列广播 FFE0 服务的设备，能过滤掉无关蓝牙设备，但**分不开同型号的多只狗**。

> 注意：`device.gatt.id` 是按浏览器源隔离的，换浏览器 / 清站点数据后会变，不能当永久序列号用。

### Q2：Dance 和 Pee 为什么是 "not set"？

> **12-10 更新**：`commands.js` 里这两条已从 `null` 改为**候选值** dance=`61`、pee=`62`，
> 但 `verified` 仍是 `false`，Settings 表里标成「⚠ candidate」，首次按下会弹一次警告。
> 理由见本节末尾的厂商说明书证据 —— 动作确实存在，缺的只是 BLE 码值。

因为**手头资料里确实没有这两条的 BLE 指令**。已核对四处：

| 来源 | 内容 | 有 dance/pee？ |
|---|---|---|
| `运动指令表.png`（厂商，10 条） | 立正/前进/后退/左转/右转/摇摆/握手/坐/睡觉/制动 | ❌ 无 |
| `Puppy-BT-Control.apk` 反编译 `MainActivity.java` | `ACTIONS[]` 只有 Stand/Sway/Handshake/Sit/Sleep 五个 | ❌ 无 |
| `small_dog_voice_control.txt`（语音模块钩子） | `case 10: Serial.print("a")`、`case 11: Serial.print("b")` | ⚠️ 见下 |
| **`1778316040161264.docx`（厂商说明书）** | 语音命令词逐条列出 11 个：「立正、前进、后退、左转、右转、握手、坐、睡觉、摇摆、**跳舞**、**撒尿**」；并写明「**Keil 文件是动作源码**」 | ✅ **动作确实存在** |

关键在第三行：语音模块识别到 "dance" / "pee" 时，向 STM32 的 UART 发的是**单字符**。
逐条核对 `small_dog_voice_control.txt` 的 ID 表与 `ASR_CODE()` 分支，
整套**第二协议**已经完整暴露在文件里：

| ID | ASR 词 | `Serial.print` | HEX |
|---|---|---|---|
| 1 | stand | `"1"` | `31` |
| 2 | forward | `"2"` | `32` |
| 3 | back | `"3"` | `33` |
| 4 | turn left | `"4"` | `34` |
| 5 | turn right | `"5"` | `35` |
| 6 | shake hands | `"6"` | `36` |
| 7 | sit | `"7"` | `37` |
| 8 | sleep | `"8"` | `38` |
| 9 | shake | `"9"` | `39` |
| **10** | **dance** | **`"a"`** | **`61`** |
| **11** | **pee** | **`"b"`** | **`62`** |

也就是说：**如果 STM32 的两种来源共用同一个指令解析器，dance = `61`、pee = `62`。**

但这条通路原本是 **语音模块 → STM32 串口**，不经蓝牙；BLE 走的是 JDY-23 → STM32。
两个通路是否接到同一个 UART、解析器是否兼容单字符，**手头资料无法证明**，
而且厂商那 10 条全是 2 字节 ASCII，没有任何一条是单字符。所以仍然不能直接填进表里。

### 决定性实验：先探 `31`，别先探 dance

不要直接试 `61` —— 在 2 字节方案里 `61 61` 是**后退**，单发一个 `61` 若被当成前半截，
你会看到狗后退，然后误判成"协议不兼容"，其实什么都没测出来。

**先发 `31`（单字符 stand）**，理由：`0x31` **在厂商 2 字节表里完全没出现过**
（表内字节只落在 `61`~`72`），所以它不可能是任何已知指令的碎片，结果无歧义。

| 发 `31` 后 | 结论 | 下一步 |
|---|---|---|
| 狗立正 | 单字符协议在 BLE 侧可用 | Settings 里 Dance 填 `61`、Pee 填 `62`，直接试 |
| 毫无反应 | 两条通路协议不同 | 见下方「拿不到就走这条路」 |

⚠️ **每次探测之间给机器狗断电重启**。如果解析器是"攒够 2 字节再执行"，
一个落单的前半截会留在缓冲区，污染下一条指令 —— 那样你会得到无法解释的怪异动作。

### 怎么在页面里做这个实验

不用改代码，Settings → HEX command table 就是现成的探针：
在 Dance 那行填候选值 → Save → 点 Dance 瓦片 → 观察狗。日志面板会显示实际发出的字节。

### 拿不到就走这条路

1. **要 Keil 工程**：厂商说明书原话「Keil 文件是动作源码，使用 keil5 软件打开」，
   资料包的百度网盘链接在 `1778316040161264.docx` 里。
   打开后直接搜串口解析分支，看除 `ff/aa/ls/rs/ll/pp/rr/lu/ru/ld` 外还认什么 —— 这是唯一能一次定案的路。
2. 向厂商要完整指令表（理由充分：说明书的语音命令词有 11 条、蓝牙表只有 10 条，正好缺 dance/pee）；
3. 用厂商蓝牙调试器 App 手发候选值，和网页交叉验证。

确认后再把 `src/config/commands.js` 的 `verified` 改成 `true`。
在此之前表里填的是**候选值**，所以 `verified:false` 会走「首次按下弹一次警告」的路径，
而不是假装这条指令已经查实。

> 顺带记一条说明书事实：厂商侧语音唤醒词是「**小智小智**」，且「超过 15 秒没有语音交互自动语音休眠」。
> 本项目网页版的唤醒词是可配置的 `puppy puppy`（Settings → Offline voice），两者互不影响。

> `D:\small_dog_rgb_web_` 是 ESP8285 的 RGB 灯带 + WebSocket 网页固件，
> 与 JDY-23 蓝牙指令通路无关，本次未从中取到 dance/pee 线索。

---

## 5. 实测清单（改动后需人工验证）

单元测试已覆盖的（`npm run test:ble`，57 项）：写入模式选择、队列合并与上限、串行不乱序、
失败降级重试、断链不重试且清队列、节流窗口与 `stop` 例外、
发现期间被并发清理不再崩、发现超时、手动 Reconnect 压制自动循环、空闲死链提前拒绝、
连接过程中的断开不派生重连循环、过期断开事件不会拆掉健康链路、
单次按键断线后重连补发一次 / 连点包不补发 / 超 8s 不补发 / 手动 Disconnect 取消补发。

仍需接真机验证：

- [x] 连上后 TX 日志出现 `Write path: ...` → 实测 `writeValueWithResponse`，props `[WN]`
- [ ] 快速连点 Sleep 5 次 → **不断连**；日志合并成一条带 `xN`
- [ ] 断连期间按按钮 → 现在应显示 `Link already dead — "X" was NOT sent`，而不是含糊的 GATT 错误
- [ ] 刚发过「前进」后立刻按 `STOP` → 必须生效
- [ ] 两个标签页各连一只狗 → 身份栏 `link #…` 后缀不同，Identify 能让对应的狗摇起来
- [ ] 重连不再出现 `Cannot read properties of null`；若发现超时会明确报 `service discovery timed out`
- [ ] 静置 10 秒后按一次 Sleep（触发掉线）→ 重连成功后狗**自动睡下**，并弹出
      `Reconnected — resent the command you pressed just before the drop`
- [ ] 静置 10 秒后**连点** Sleep 三下 → 重连后**不**补发（安全边界）
- [ ] dance / pee 编号探测：先单发 `31`（见 4 节 Q2）→ 立正则确认单字符协议可用，
      再在 Settings 填 Dance `61` / Pee `62` 验证；**每次探测之间断电重启**
- [ ] **keep-alive 载荷安全性**（开之前必做）：Settings 把 Dance 临时填 `7A 7A` → Save → 点 Dance
      → 狗必须毫无反应。有任何动作就不要启用，并把 Dance 改回 `61`
- [ ] 打开 `Send idle keep-alive byte pair` → 静置 60 秒不按任何键 → **不断连**；
      日志应出现一次 `Idle keep-alive on: 7A 7A every 4000ms`，之后不再有 6 秒掉线
- [ ] keep-alive 开着时断连 → 日志应显示 `Keep-alive write failed — link is dead`，
      且**不**弹「指令没送达」、**不**出现 `Will retry "keep-alive"`

### 关键实验：区分「空闲超时掉线」和「电源跌落掉线」

日志显示失败发生在 **9 秒空闲之后**，所以第一个要排除的不是电源，而是 LE 空闲超时。
两个实验就能定性：

**实验 A —— 保持活跃，不让链路空闲**
每 2 秒按一次 `Stand`（或开 Settings 勾选 hold repeat），连续做 60 秒。

| 结果 | 结论 | 下一步 |
|---|---|---|
| 全程不断连 | **空闲超时**：PC 蓝牙栈或 JDY-23 的 supervision timeout 太短 | 见下方对策 1 |
| 仍然断连 | 不是空闲问题 | 做实验 B |

**实验 B —— 排除电流工况**
连着不动 60 秒，然后只按一次 `Sleep`（舵机同时到位、电流最猛的动作）重复几次。

| 结果 | 结论 |
|---|---|
| 只在按 Sleep/Stand 的瞬间断 | **电源跌落**导致 JDY-23 复位，量 3.3V 轨 |
| 静置也会断 | 回到空闲超时结论 |

### 对策（按定性结果选）

1. **若是空闲超时**：Web Bluetooth 无法设置 connection interval / supervision timeout
   （这是 API 缺口，原 APK 在 Android 上同样没有设置，只是手机栈默认值更宽松）。
   可行的缓解是**换到手机 + Chrome/Edge 测试**，或在 PC 上关掉蓝牙适配器的
   「允许计算机关闭此设备以节约电源」（设备管理器 → 蓝牙适配器 → 电源管理）。
   另外 USB 蓝牙适配器 + 机箱金属屏蔽会造成间歇性链路劣化，值得换适配器对比。
2. **若是电源跌落**：软件层已做到「不重放旧指令 + 退避重连」，剩下只能改硬件
   （JDY-23 供电加 LC 滤波 / 独立 LDO，或舵机电源与逻辑电源分开）。
3. **无论哪种**：`writeValueWithResponse` 在这里反而是优点 —— 它有链路层确认，
   掉线时能立刻暴露；如果模块支持 without-response，同样的掉线会变成静默丢指令。

> **12-10 定性结论**：上面两个实验已被第 4 轮日志直接答掉了 —— 6 次掉线全部落在最后一次
> 成功写入后 **6.03~6.78 秒**，与按的是哪个动作无关，所以是**固定的约 6 秒空闲死线**，
> 不是电源跌落。对应的软件对策就是 2.9 的空闲 keep-alive（默认关闭，需先验证 `7A 7A` 是空操作）。

---

## 6. 网页语音控制现在认哪些词

来源：`src/config/commands.js` 的 `VOICE_ALIASES`（同一份表也是 Vosk 离线识别的语法表，
见 `src/voice/command-matcher.js` 的 `buildCommandGrammar()`）。识别链路是**完全离线的 Vosk**，
不联网、不走厂商那块「小智小智」语音板。

### 用法

1. 点麦克风 → 首次会下载离线模型（约 40MB，只一次）。
2. 说唤醒词 **"puppy puppy"**（Settings → Offline voice 可改，支持模糊匹配）。
3. 进入 15 秒指令窗口（`commandWindowSec` 可调 3~120），窗口内说下表任一词即下发对应 BLE 指令。
4. Settings 勾 `Skip wake word` 可跳过唤醒词持续监听；同一条指令 1.2 秒内重复识别会被去抖丢弃。

### 词表（11 组别名，覆盖 10 条已验证指令 + 2 条候选）

| 指令 | HEX | 可说的词 |
|---|---|---|
| Forward | `66 66` ✓ | forward / go forward / walk forward / forwards |
| Backward | `61 61` ✓ | backward / back / go back / backwards / walk backward |
| Turn Left | `6c 73` ✓ | turn left / left / go left |
| Turn Right | `72 73` ✓ | turn right / right / go right |
| Stand | `6c 6c` ✓ | stand / stand up / attention |
| Stop | `70 70` ✓ | （见下方说明） |
| Shake / Sway | `72 72` ✓ | shake / sway / shake body |
| Handshake | `6c 75` ✓ | handshake / shake hands / shake hand / give me your paw |
| Sit | `72 75` ✓ | sit / sit down / set |
| Sleep | `6c 64` ✓ | sleep / go to sleep |
| **Dance** | `61` ⚠ 候选 | dance / dancing |
| **Pee** | `62` ⚠ 候选 | pee / pea |

匹配是四级递进：精确别名 → 短语首尾包含 → 整句模糊（编辑距离 ≤1~2）→ 逐词模糊，
所以 "set" 能落到 sit、"pea" 能落到 pee。**注意 `shake` 与 `handshake` 的歧义**：
单说 "shake" 命中摇摆 `72 72`，要说 "shake hands" 才走握手 `6c 75`。

> ⚠️ 表里没有 `stop` 的别名。`ACTION_IDS` 只含 7 个动作瓦片，方向键和 `stop` 虽在
> `VOICE_ALIASES` 之外 —— 也就是说**目前语音说不出「停止」**，只能用按钮（且 `stop` 不受节流限制）。
> 这是本轮发现的一个安全向缺口，若要补，在 `VOICE_ALIASES` 加 `stop: ['stop','halt','stay','stop the dog']`
> 即可，无需改匹配器。
