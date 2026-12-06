# 冷链证据网关

设备经过多个接力站时，记录可能在断线后成批补发。网关核验设备签名与区段授权，收齐封签承诺的采样，记录站点见证，并按温湿度和监测间隔判断一张运单能否交接。始发站签发单次放行凭据，目的站核销。区段争议、凭据和核销结果可按运单查询。

## 运行

使用 Node.js 22.23.4 和 npm 10.9.9。运行时依赖 Node 自带的 HTTP、密码学和 SQLite 模块。

```sh
npm test
npm run build
npm run acceptance
npm run cross-acceptance
npm start -- --config ./registry.json --database ./ledger.sqlite --port 8080
```

`npm run acceptance` 在环回地址启动服务，临时生成合成运单、站点登录凭据和设备签名密钥，结束后清理数据库，覆盖在线单站收件、见证、签发、核销与争议撤销。`npm run cross-acceptance` 同样在环回地址演示两站跨站确认、范围转交、合并去重、断线见证采纳和合并证据的离线复核。日常部署应为服务配置受控的本地 SQLite 目录及限权的文件访问。服务监听 `127.0.0.1`，对外接入时由部署方提供 TLS 终止、连接限额和来源网络控制。服务依赖各站为设备与网关维持可靠时钟，凭据签发和到期使用网关时钟。

## 登记配置

注册表是 UTF-8 JSON，顶层字段为 `version`（当前为 1）、`futureSkewMs`、`maxPermitTtlMs`、`sites`、`devices`、`operators`、`shipments`。所有时间都是 UTC Unix 毫秒。标识符由 1 到 64 个 ASCII 字母、数字、短横线或下划线组成，首字符须是字母或数字。可运行的配置生成示例见 `samples/route.js`。

| 项目 | 字段和含义 |
| --- | --- |
| 站点 | `sites` 每项是一个站点标识符 |
| 设备 | `id` 和 `publicKey`，公钥是无填充 base64url 的 Ed25519 DER SPKI |
| 操作员 | `id`、`site`、`tokenHash`、`capabilities`。`tokenHash` 是 Bearer 凭据原文的十六进制 SHA-256，使用私下分发的高熵凭据 |
| 运单 | `id`、`policy`、`legs`。每段包含 `id`、`deviceId`、`from`、`to`、`startsAt`、`endsAt`，依运输顺序首尾相接 |
| 温控策略 | `minTemperatureMilliC`、`maxTemperatureMilliC`、`minHumidityMilliPct`、`maxHumidityMilliPct`、`maxGapMs`。温度用千分之一摄氏度，湿度用千分之一百分点 |

设备身份绑定公钥。每段到达站须配置 `witness`，始发站须配置 `issue`，最终到达站须配置 `redeem`。运输站点中具有 `inspect` 的操作员可读运单证据。运行账本绑定注册表的内容，重开时允许字段和无序清单重排。SQLite 数据库及设备私钥应由各自的服务账户保管。

## 设备消息

设备提交包含 `statement` 和 `signature` 的对象。签名文本以 `coldchain-gateway:signed-envelope:v1` 加一个换行开头，后续为以下字段顺序的紧凑 JSON：

```
protocol, shipmentId, legId, deviceId, kind, capturedAt, payload
```

`protocol` 为 `coldchain.evidence.v1`。采样的 `kind` 为 `sample`，`payload` 字段顺序为 `seq`、`temperatureMilliC`、`humidityMilliPct`。序号从零开始，最大为 4095，采样时刻允许落在区段端点。封签的 `kind` 为 `seal`，`payload` 字段顺序为 `sampleCount`、`manifest`。封签时刻不得早于区段结束，所声明的 1 到 4096 条采样覆盖从序号零开始的连续区间。

签名在完整 UTF-8 文本上使用 Ed25519，`signature` 是无填充 base64url。消息摘要是同一文本的十六进制 SHA-256。清单摘要取以下文本的 SHA-256：`coldchain-gateway:leg-manifest:v1`、换行、按序号排好的各条采样消息摘要，每条摘要后有一个换行。请求外层 JSON 的空白和对象字段顺序可不同。重复字段、超出范围的值和未知字段会被拒绝。

封签可先于采样抵达。相同消息补发沿用首次接收时间。带有效签名的同槽矛盾、封签遗漏已收采样、封签之后送来声明范围外的采样会形成首个可核验的区段争议，并关闭该区段的后续新收件。无效签名或设备越权无法修改区段状态。只有清单匹配后才评估温湿度和时间完整性，采样时刻须按序号非递减，起讫两端也计算在监测间隔内。

## HTTP 接口

所有写入接口接收最多 8 KiB 的 UTF-8 `application/json`。操作员请求使用 `Authorization: Bearer …`。下表中的 `S`、`L`、`P`、`D` 分别为运单、区段、凭据标识符和消息摘要。

| 操作 | 路径 | 内容或权限 |
| --- | --- | --- |
| POST | `/v1/messages` | 签名消息。首次保存返回 201，确认已有消息返回 200，首次保存矛盾并暂扣返回 202，关闭后收到其他新消息返回 409 |
| POST | `/v1/shipments/S/legs/L/review` | 到达站见证，提供 `requestId`、`sealDigest`、`decision`（`approve` 或 `hold`）和 `note`。暂扣见证须说明理由 |
| POST | `/v1/shipments/S/permits` | 始发站申请签发，提供 `requestId` 和 `ttlMs`，最短 1000 毫秒 |
| POST | `/v1/shipments/S/permits/P/redeem` | 目的站核销，提供 `requestId` |
| GET | `/v1/shipments/S` | 运单状态、当前区段缺口和阻塞原因 |
| GET | `/v1/shipments/S/permits/P` | 凭据现状、签发时的固定依据及实际核销回执 |
| GET | `/v1/shipments/S/legs/L/evidence` | 按槽位读取区段原始签名证据。封签占槽位 -1 |
| GET | `/v1/shipments/S/legs/L/evidence/D` | 按消息摘要查询原始证据，包括导致暂扣的首个矛盾消息 |
| GET | `/v1/shipments/S/audit` | 按事件 ID 读取操作审计 |

见证必须绑定区段已核验的封签，且一旦登记便固定。正向见证只证明现场核验，温控或缺测违规仍会阻止整车签发。每个运单限一张可使用的凭据，凭据到期可重新申请，同一张凭据从到期时刻起无法核销。成功核销后该运单交接结束。见证、签发和核销的首次成功返回 201，同一操作员用相同请求重试返回 200。签发的重试读出原凭据的当前状态，核销的重试读出原回执。

签发时的依据包含各段封签摘要、序号清单承诺、温控结论、见证及适用策略。之后出现可核验的争议会撤销尚未核销的凭据。若交接已完成，运单保留原来核销并另记争议。分页接口接受开区间起点 `after` 和页大小 `limit`，分别返回区段槽位或审计事件 ID 类型的 `nextCursor`。在收件尚未关闭的区段，较低槽位可能在翻页后补到，需要从头重新读取或等封签核验后读取完整清单。

## 跨站确认与合并

冷链列车在边境靠站时，箱上发送器可能同时连到口岸站和后方分拨站，两站到中心的线路都不稳定。网关把“站点各自真正持久收下的报文”与“中心合并后的唯一视图”分开记账：每个站点的收件、回执和权威范围独立留存，合并时按签名摘要去重、按槽位对撞，并把来源与责任站一路保留到签发依据和审计。`npm run cross-acceptance` 会在环回地址上演示完整流程（两站重叠+独有采样、授权转交、持久回执、断线见证、合并、离线复核与核销）。

### 站点收件与可释放缓存的回执

| 操作 | 路径 | 内容或权限 |
| --- | --- | --- |
| 站点收件 | `POST /v1/stations/SITE/messages` | 路径站点的 `confirm` 操作员 Bearer；请求体仍是设备信封 `{statement, signature}`。首次持久保存返回 201，同站同摘要重发返回 200 |
| 设备对账 | `POST /v1/stations/SITE/ack` | 无需操作员凭据（摘要即能力），体为 `{requestId?, digests:[D…]}`，只返回该站已落库的有效回执与 `unconfirmed` |
| 回执分页 | `GET /v1/stations/SITE/receipts?after=&limit=&leg=` | 本站 `confirm` 或 `inspect` 操作员；`after` 为行游标，`limit` 1–100 |

站点收件先完成与 `/v1/messages` 相同的 Ed25519 验签、设备/区段绑定、未来时钟和观测窗口校验，然后在一个 SQLite 事务里写入 `station_messages`（站点持久收件）和 `station_receipts`（缓存释放回执）。回执含 `receiptId`、`digest`、`slot`（封签为 -1）、`site`（确认责任站）、`scope`、`issuedAt` 与 `receiptDigest`（回执规范字段的 SHA-256），重启后凭原 `receiptId`/`issuedAt` 可查、可重试。只有同时满足以下条件的来件才会写进允许设备删除缓存的回执：

1. 签名与身份范围已验证（无效签名返回 401 且不写任何站点行）；
2. 已在 SQLite 事务中持久提交（网关没有任何内存回执表，进程重启不影响回执效力）；
3. 收件时刻该站对 `(运单, 区段, 槽位)` 持有当前确认范围（见下）。

超出范围的来件仍作为该站材料持久保存、可参与中心合并，但响应 `receipt: null`、`reason: outside_confirmation_scope`，其 `ack` 也查不到回执。

### 确认范围的授予与途中转交

操作员能力在原有 `witness`、`issue`、`redeem`、`inspect` 之外新增 `confirm`（站点收件/回执）和 `transfer`（确认范围管理）。具有 `transfer` 且属该运单途经站点的操作员，或运单始发站的 `issue` 操作员，可以管理区段确认范围。范围体为 `{requestId, seqFrom?, seqThrough?, includeSeal?, effectiveAt?, note?}`：序号区间默认 `0..4095`，`includeSeal` 默认 `true`，生效时间默认网关当前时钟且不得早于区段开始、不得超过未来时钟偏差。

| 操作 | 路径 | 说明 |
| --- | --- | --- |
| 授予范围 | `POST /v1/shipments/S/legs/L/grants` | 体额外含 `site`；把一个接收范围授予某注册站点，支持多站并行持有重叠范围（两站确认同一签名内容是常态） |
| 途中转交 | `POST /v1/shipments/S/legs/L/transfers` | 体含 `fromSite?`、`toSite` 和范围；转交前校验 `fromSite` 确实持有整个范围（否则 409 `transfer_scope_not_held`）。生效后 `fromSite` 对该范围的新确认被撤销，`toSite` 获得同一范围 |
| 权威时间线 | `GET /v1/shipments/S/legs/L/transfers` | 返回 `grants` 与 `transfers` 历史；`requestId` 首次成功 201、同请求重试 200，绑定不同细节返回 409 |

每段默认由区段到达站（注册表 `leg.to`）持有覆盖整段（全部采样槽与封签）的初始权威。权威解析按事件时间与范围计算，只影响“当下能否签发新回执”；转交前正常给出的回执不可变，永久保留原 `site` 与 `issuedAt`，重放旧消息仍返回原回执。转交后旧站补来的材料走普通站点收件并进入合并，与它此刻能否再向设备确认是两件事。

### 中心合并与跨站矛盾

| 操作 | 路径 | 说明 |
| --- | --- | --- |
| 合并站点来源 | `POST /v1/shipments/S/legs/L/merge` | `inspect` 操作员；幂等合并全部 `station_messages` 到中心 canonical 证据，返回 `adopted`/`duplicates`/`conflict` 与合并后的区段评估 |

合并沿用既有槽位与封签规则，并增加跨站来源语义：同一签名摘要被多站确认时只采纳一份采样（canonical 每槽唯一），各站来源与各自回执仍保留在 `station_messages`/`station_receipts` 中。两边各自确认的不同签名内容落在同一槽位时，形成首个可核验争议 `cross_station_slot_conflict`（审计事件仍为 `leg_quarantined`，facts 带 `incomingSources`/`existingSources`），该段即使序号齐全也进入隔离、关闭后续新 canonical 收件，并在同一事务中撤销尚未核销的凭据（已核销运单另记争议）。合并采纳时保留各站最早接收时间，保证见证时序与离线复核含义不变。合并后的区段直接进入既有的封签清单、温湿度/间隔、见证与签发评估；`GET .../legs/L/evidence`、`GET .../audit`、凭据证明和 `--verify` 离线复核对合并产物同样适用。

### 断线见证与充分性说明

| 操作 | 路径 | 说明 |
| --- | --- | --- |
| 登记本地见证 | `POST /v1/shipments/S/legs/L/local-review` | 到达站 `witness` 操作员；体同正式见证 `{requestId, sealDigest, decision, note}`。不要求中心已合并完整，只要求所引封签在该站持久收件快照中 |
| 见证列表/状态 | `GET /v1/shipments/S/legs/L/local-reviews`、`GET .../local-reviews/{id}` | 每条见证附带当前合并视图下的 `sufficiency`：`verdict`（`sufficient`/`insufficient`）、`reasons` 与 `explanation` |
| 采纳为正式见证 | `POST .../local-reviews/{id}/adopt` | 到达站 `witness`；仅当充分时成功，写入不可变 `reviews`（时间为采纳时刻），原见证、本地快照与原始时间留在 `station_witnesses` 和审计中；重复采纳返回原正式见证 |

充分性检查包括：见证身份仍是该段到达站授权操作员、决定为 `approve`、时间不早于区段结束、所引封签确在该站本地持久证据中且不晚于见证时间、合并未隔离、合并 canonical 封签与所引一致、清单重算匹配。合并出的完整视图若与口岸本地视图不同（例如出现跨站同槽矛盾或封签不是同一份），状态接口会给出对应原因（如 `cross_station_slot_conflict`、`witness_seal_differs_from_merged`、`merged_manifest_not_verified`），说明原见证能否支持本次正式放行；温控、湿度和监测间隔违规仍按既有规则独立阻止签发，正向见证不豁免。

### 缺口与补齐责任

`GET /v1/shipments/S/reception`（及区段级 `GET .../legs/L/reception`）汇总：各站收件数、槽位与回执；授权时间线；以 canonical 封签或各站一致的封签计数推出的 `coverage` 期望范围；中心 `gaps`；`unmergedReceipts`（已发回执但尚未进入 canonical 的摘要）；以及 `backfill`。每个缺失槽位给出 `responsibleSite`、`deviceCacheCleared`、该槽全部回执与持有站和 `action`：

- `station_relay_receipted_copy`：设备已凭某站有效持久回执合法清理缓存，该回执来源站握有可补齐的持久副本，线路恢复后由该站负责补送合并；
- `station_relay_stored_copy`：站点存有材料但未发释放回执，由持有站补送；
- `device_recapture`：没有任何站点持有，只能请设备重新采集。

负责确认的站短暂离线时，该视图直接指出哪一段（槽位区间）还缺可用证据以及对应责任站。

现有 `POST /v1/messages` 在线单站直收、`POST /v1/shipments/S/legs/L/review` 正式见证、`POST /v1/shipments/S/permits` 签发与 `.../permits/P/redeem` 目的站核销保持原语义，与上述跨站接收方式并行运行；跨站合并并采纳见证后，签发、核销和离线复核走同一套凭据与证明管线。

## 模块

`src/wire` 负责消息格式和设备、站点身份范围。 `src/chain` 负责区段拼接、争议、温控判断和见证。 `src/cross` 负责跨站确认范围的授予与转交、站点持久回执和设备对账、多站来源合并与同槽矛盾、断线本地见证的充分性与采纳，以及缺口和补齐责任视图。 `src/release` 负责签发、证明和核销。 `src/local` 管理 HTTP 与 SQLite 持久化（账本版本 2，可从版本 1 增量加表）。一项造成凭据撤销的来件和相关审计在同一 SQLite 事务中保存，重启后可以凭原请求重新确认操作结果。

## 离线复核

按凭据查询结果摘取 `permit` 和 `proof`，将各区段的原始证据页中的 `evidence` 数组按区段标识符归集到同一对象的 `evidence` 字段。使用签发时的可信注册表运行以下命令。

```sh
npm start -- --config ./registry.json --verify ./audit-bundle.json
```

复核程序验证原始设备签名、采样序号、清单、温控结论和已登记的见证身份，并重算签发依据摘要。签发和见证记录来自可信网关导出，摘要用于交叉复核内容。凭据当前是否可使用、是否已核销及是否存在之后到达的争议，由在线网关确认。
