# 冷链证据网关

设备经过多个接力站时，记录可能在断线后成批补发。网关核验设备签名与区段授权，收齐封签承诺的采样，记录站点见证，并按温湿度和监测间隔判断一张运单能否交接。始发站签发单次放行凭据，目的站核销。区段争议、凭据和核销结果可按运单查询。

## 运行

使用 Node.js 22.23.4 和 npm 10.9.9。运行时依赖 Node 自带的 HTTP、密码学和 SQLite 模块。

```sh
npm test
npm run build
npm run acceptance
npm start -- --config ./registry.json --database ./ledger.sqlite --port 8080
```

`npm run acceptance` 在环回地址启动服务，临时生成合成运单、站点登录凭据和设备签名密钥，结束后清理数据库。日常部署应为服务配置受控的本地 SQLite 目录及限权的文件访问。服务监听 `127.0.0.1`，对外接入时由部署方提供 TLS 终止、连接限额和来源网络控制。服务依赖各站为设备与网关维持可靠时钟，凭据签发和到期使用网关时钟。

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

## 模块

`src/wire` 负责消息格式和设备、站点身份范围。 `src/chain` 负责区段拼接、争议、温控判断和见证。 `src/release` 负责签发、证明和核销。 `src/local` 管理 HTTP 与 SQLite 持久化。一项造成凭据撤销的来件和相关审计在同一 SQLite 事务中保存，重启后可以凭原请求重新确认操作结果。

## 离线复核

按凭据查询结果摘取 `permit` 和 `proof`，将各区段的原始证据页中的 `evidence` 数组按区段标识符归集到同一对象的 `evidence` 字段。使用签发时的可信注册表运行以下命令。

```sh
npm start -- --config ./registry.json --verify ./audit-bundle.json
```

复核程序验证原始设备签名、采样序号、清单、温控结论和已登记的见证身份，并重算签发依据摘要。签发和见证记录来自可信网关导出，摘要用于交叉复核内容。凭据当前是否可使用、是否已核销及是否存在之后到达的争议，由在线网关确认。
