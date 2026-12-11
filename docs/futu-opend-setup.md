# Futu OpenD 接入指南（可选扩展）

本指南介绍如何在 `pi-stock-investment` 中启用可选的 **Futu OpenD** 数据源与持仓同步能力。

> **零破坏性说明**：`futu-api` 为完全可选依赖。未安装 `futu-api` 或本地未运行 OpenD 时，系统会自动静默回退至默认的 Yahoo Finance / Binance 数据源，所有原有工作流不受影响。
>
> **只读安全边界**：本项目仅调用 Futu OpenD 的行情与账户/持仓**只读查询接口**，不包含任何下单、改单、撤单或交易密码解锁逻辑。

---

## 1. 安装与环境准备

### 1.1 安装并启动 Futu OpenD
1. 前往富途官网下载并启动本地 **Futu OpenD**（默认监听 `127.0.0.1:11111`）。
2. 在 OpenD 中登录你的富途账户。

### 1.2 安装 Python 可选依赖
在仓库根目录安装 `futu` 可选依赖组：

```bash
pip install -e ".[futu]"
# 或使用 uv：
uv pip install futu-api
```

### 1.3 配置 `.env`
将 `.env.example` 复制为 `.env`（如尚未创建），按需调整 Futu 配置项：

```dotenv
# auto: 自动探测连通性，在线则启用，离线静默回退 | on: 强制启用 | off: 禁用
FUTU_ENABLED=auto
FUTU_HOST=127.0.0.1
FUTU_PORT=11111
# 仅同步实盘账户，防止模拟盘资金混入风控计算 (REAL | SIMULATE)
FUTU_TRD_ENV=REAL
# 可选：指定同步的账户 ID 白名单（逗号分隔），留空则同步所有 ACTIVE 实盘账户
FUTU_ACC_IDS=
# 7天历史 K 线剩余配额安全阈值，低于此值时非持仓标的自动降级到外部数据源
FUTU_KLINE_QUOTA_MIN=20
```

运行环境体检验证连通性、各市场行情权限与剩余配额：

```bash
just doctor
# 或在投委会 TUI 界面中输入：
/doctor
```

---

## 2. 行情权限与双源互补路由

系统会自动探测并缓存当前账号的行情权限（`.cache/futu_capabilities.json`，默认缓存 10 分钟，`/doctor` 会强制刷新）：

| 数据类型 | OpenD 在线且具备权限 | 无权限或 OpenD 离线 |
|---|---|---|
| **实时快照与基础估值**（现价、PE TTM、PB、股息率、市值、换手率、每手股数 `lot_size`） | 优先走 OpenD `get_market_snapshot`（内置 30s 短时并发缓存） | 自动回退 Yahoo Finance / Binance |
| **港股特色因子**（资金流向、资金分布） | 走 OpenD 只读接口，供技术与情绪专家按需调用 | 返回空，静默跳过 |
| **前复权日线 K 线**（`AuType.QFQ`） | 增量拉取（重叠前 1 交易日），若重叠日收盘价偏差 `> 0.5%` 自动触发全量重拉 | 自动回退 Yahoo Finance / Binance |
| **深度财报三表 / 加密衍生品情绪 / FRED 宏观** | 继续保留原有外部接口 | 继续使用原有外部接口 |

### 港股整手（`lot_size`）风控约束
当标的为港股（如 `00700` / `0700.HK`）且元数据包含 `lot_size > 1`（例如每手 100 股）时，风险经理会将建议买入股数按 `lot_size` **向下取整为整手**；若单笔风险预算不足买入 1 手，直接判定无法开仓并说明原因。

---

## 3. 配额省流与防频控机制

Futu OpenD 对 **7 天历史 K 线拉取额度**与**高频 RPC 请求**有限制，项目内置以下保护：

1. **并发短时文件缓存（`.cache/futu_rpc/`）**：
   - 对 `get_market_snapshot`（30s）、`accinfo_query`（60s）、`position_list_query`（60s）启用跨进程原子文件缓存，防止多专家并行调用触发 `FREQUENCY_LIMIT`。
2. **历史 K 线配额熔断（`QuotaGuard`）**：
   - 当 7 天历史 K 线剩余配额低于 `FUTU_KLINE_QUOTA_MIN`（默认 `20`）时，**非当前持仓标的**自动降级到 Yahoo / Binance 拉取，将宝贵配额保留给当前实盘持仓标的。
3. **0 Token 实时盯盘（`just futu-watch`）**：
   - 使用 OpenD `StockQuoteHandlerBase` 实时推送订阅决议台账（`journal/decisions.json`）中的未关闭价格触发条件，平时 **0 LLM Token 消耗**；仅在击穿阈值且不在 4 小时冷却窗口内时，自动唤醒 `just review <SYMBOL>`。

```bash
# 启动事件驱动盯盘（支持 --dry-run 与 --cooldown-hours）
just futu-watch
just futu-watch --dry-run
```

---

## 4. 全账户持仓同步与隐私脱敏

### 4.1 同步实盘持仓
```bash
# 手动同步到 portfolio.json
just sync-futu

# 或在投委会 TUI 界面中直接输入：
/sync
```
- 默认仅同步 `trd_env == REAL` 且 `acc_status == ACTIVE` 的实盘账户，自动过滤 `SIMULATE` 模拟盘。
- 对综合账户（统一购买力）按账户组与币种自动去重，防止可用现金重复累加。
- 优先通过 OpenD 免费实时外汇快照（`FX.USDHKD`、`FX.USDCNH` 等）将多币种资产折算为 USD，并保留原 `portfolio.json` 中已设置的 `stop`（止损价）与 `limits`（风控限额）。
- 每次执行 `just pi-pm` 或 `just review` 前（`FUTU_ENABLED != off` 时）会自动静默同步一次，离线或失败不会中断主流程。

### 4.2 合并非富途外部资产（银行现金 / 冷钱包等）
复制模板文件并按需填写：

```bash
cp external_assets.example.json external_assets.json
```

`external_assets.json` 已被 `.gitignore` 忽略，同步时会自动合并进 `portfolio.json`。

### 4.3 隐私脱敏缩放（`--normalize`）
如果希望向云端大模型隐藏真实绝对资产规模，同时保持完全一致的仓位权重、行业集中度与风险敞口比例，可使用 `--normalize` 参数：

```bash
# 将总净值、现金与全部持仓数量按同一比例缩放至 $100,000 基准
just sync-futu --normalize 100000

# TUI 界面同样支持：
/sync --normalize 100000
```

> 缩放仅按统一比例调整 `account_equity`、`cash_usd` 与各持仓 `quantity`，每股成本与止损价不变，因此所有持仓权重与单笔/在途止损风险占比严格守恒。
