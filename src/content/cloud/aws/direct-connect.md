---
title: 'AWS Direct Connect 功能介绍与最佳实践'
description: '梳理 AWS Direct Connect 的连接类型、三种 Virtual Interface、Direct Connect Gateway、LAG、弹性模型、BFD、MACsec 与 VPN 备份，并给出最佳实践与 SAA 考点。'
pubDate: '2026-12-02'
draft: true
---

## 概述

AWS Direct Connect（DX）通过一根标准以太网光纤，把你的网络连到某个 Direct Connect location：一端接你的路由器，另一端接 AWS 的 DX 路由器。在此之上创建 Virtual Interface（VIF），即可绕过 ISP，直接访问 Amazon VPC 或 S3 等公有服务。

- 解决的问题：专线级的私有接入，替代走公网的访问路径。
- 位置与区域：一个 location 关联一个 AWS Region；在公有 Region（或 GovCloud）中的单条连接可以访问其他所有公有 Region 的公共服务。
- 与相关服务：
  - Site-to-Site VPN：走公网的 IPsec，部署快；DX 是物理专线，交付周期更长。
  - Transit Gateway / Virtual Private Gateway：DX 的 AWS 侧落点，通过 Direct Connect Gateway 关联。
  - CloudWatch / CloudTrail：监控与审计。

接入前提（满足其一）：在 DX location 内有托管设备；通过 APN 的 Direct Connect 合作伙伴接入；或通过独立服务商接入。

## 核心概念

| 概念 | 说明 |
| --- | --- |
| Dedicated Connection | 与单一客户绑定的物理以太网端口，可通过控制台、CLI、API 申请；端口速率 1 / 10 / 100 / 400 Gbps |
| Hosted Connection | 由 DX 合作伙伴代为开通，客户不能在控制台申请；速率 50 Mbps 到 25 Gbps 多档，需接受（accept）后使用 |
| Virtual Interface（VIF） | 逻辑接口，分 Private / Public / Transit 三种，基于 802.1Q VLAN + BGP |
| Direct Connect Gateway | 全球可用的资源，把一个 VIF 连到多个 Region 的 VGW / Transit Gateway / Cloud WAN |
| LAG | 用 LACP 把同一 DX endpoint 上的多条 Dedicated Connection 聚合成一条逻辑连接 |
| LOA-CFA | 授权你（或你的服务商）下单 cross connect 的授权文件 |
| Resiliency Toolkit | 控制台向导，按弹性模型帮你下单合适数量的连接 |
| SiteLink | 可选功能，让两个 DX PoP 之间经 AWS 网络互通，不必绕经 Region |

网络要求要点：单模光纤（1G 为 1000BASE-LX，10G 为 10GBASE-LR，100G 为 100GBASE-LR4，400G 为 400GBASE-LR4）；整条链路支持 802.1Q VLAN；设备支持 BGP 和 BGP MD5 认证；支持 IPv4 和 IPv6。

## 常用功能

### 1. Dedicated 与 Hosted 连接

- 做什么：提供物理接入。Dedicated 是独占端口；Hosted 是合作伙伴切分后交付。
- 典型用法：自有机柜在 DX location 或有合作伙伴时用 Dedicated；只需要 1 Gbps 以下的小带宽用 Hosted。
- 注意点：
  - Dedicated 创建后不能改端口速率，要换速率须新建连接。
  - Hosted 的速率只能由合作伙伴调整，且 AWS 对 Hosted 做流量整形（policing），超过配置速率的流量会被丢弃，突发流量吞吐可能偏低。
  - 每条 Hosted 连接只能有 1 个 VIF。
  - MACsec 不支持 Hosted 连接。
  - 下单后 AWS 审核预配最长可能需要 72 个工作小时；若被要求补充信息，需在 7 天内回复，否则连接被删除。

### 2. Private VIF

- 做什么：用私有 IP 访问 VPC。
- 用法：直接挂到单个 VPC 的 VGW（同 Region），或挂到 Direct Connect Gateway 访问任意账号、任意 Region 的多个 VGW（中国区除外）。
- 注意点：
  - MTU 可选 1500 或 9001（jumbo frames）。
  - 直接挂 VGW 时 Amazon 侧 BGP 使用 VGW 的 ASN；挂 DX Gateway 时使用 DX Gateway 的 ASN。
  - 默认每个 BGP 会话最多接收 100 条 IPv4 / 100 条 IPv6 前缀，超出会话进入 idle 状态（DOWN）；可通过 prefix controls 提升到各 1,000。

### 3. Public VIF

- 做什么：用公网 IP 访问所有 AWS 公共服务（如 S3、各类 API endpoint）。
- 注意点：
  - 必须通告你自己拥有且已在 RIR 登记的公网前缀，至少 1 条，最多 1,000 条。
  - AWS 不会把你的前缀转发给其他客户或公网；你通告的前缀对所有 AWS 客户可见。
  - AWS 通告的路由都带 `NO_EXPORT`，不得泄漏到公网路由表。
  - 官方建议用防火墙过滤来控制与某些前缀之间的流量。

### 4. Transit VIF

- 做什么：连接与 Direct Connect Gateway 关联的 Transit Gateway（或 Cloud WAN core network），一个入口接入多个 VPC。
- 注意点：
  - MTU 可选 1500 或 8500。
  - 每条 Dedicated 连接最多 4 个 Transit VIF，且计入 51 个 VIF 的总上限。
  - 可用于任意速率的 Dedicated 或 Hosted 连接。

### 5. Direct Connect Gateway

- 做什么：全球可用，作为分布式 BGP route reflector，不在数据面路径上，自身没有单点故障，无需部署多个以求高可用。
- 用法：关联 VGW、Transit Gateway 或 Cloud WAN；支持跨账号：账号 A 发起关联提案，网关所有者（账号 Z）接受，并可修改 allowed prefixes。
- 注意点：
  - 默认挂在同一个 DX Gateway 上的各关联之间不能互相转发流量；但当本地通告了覆盖各 VPC 的超网（如 10.0.0.0/8 或 0.0.0.0/0）且在同一 VIF 上时，VPC 之间可能经由 DX 互通。
  - 要避免 VPC 互通：用安全组限制、不要通告重叠的超网、或为每个 VPC 使用独立的 DX Gateway；Transit Gateway 场景可用带 blackhole 的路由表。
  - 不包含 AWS 中国区。

### 6. LAG

- 做什么：用 LACP 聚合同一 endpoint 上的多条 Dedicated Connection，当作一条连接管理，所有成员 Active/Active。
- 规则：成员必须是 Dedicated、同速率、终止于同一 DX endpoint；100G / 400G 最多 2 条，小于 100G 最多 4 条；支持 public / private / transit 全部 VIF 类型。
- 注意点：
  - 不支持 MLAG（跨设备聚合）。
  - 最小在线链路数（minimum links）属性默认为 0，调高后低于阈值整个 LAG 会下线，可防止剩余链路过载。
  - 创建 LAG 或加成员时，AWS 可能无法保证该 endpoint 有足够空闲端口。

### 7. 弹性（Resiliency）模型

通过 Resiliency Toolkit 的 Connection wizard 下单：

| 模型 | 拓扑 | SLA 目标 / 防护范围 |
| --- | --- | --- |
| Maximum resiliency | 多个 location，每个 location 内连接终止在不同设备 | 99.99%；可抵御设备、链路与整个 location 故障 |
| High resiliency | 两条独立连接分别连到不同 location | 99.9%；可抵御光纤中断或设备故障 |
| Development and test | 同一 location 内、终止在不同设备的多条连接 | 适合非关键负载；只防设备故障，不防 location 故障 |

注意：达成 SLA 需满足 DX SLA 文档中的全部条件；向导还提供 failover 测试（与 AWS 配合断开 BGP 会话，验证流量切到冗余 VIF）。

### 8. BFD

- 异步 BFD 在每个 DX VIF 上由 AWS 自动启用，但需要你在自己的路由器上配置才会生效。
- 作用：加快故障检测，让 BGP 更快收敛（该收敛效果为通用 BFD 知识，官方页面只说明了启用方式，具体时间参数待核实）。

### 9. MACsec

- 在你的路由器与 DX location 之间的 cross-connect 上提供二层点对点加密，保证机密性、完整性与源认证；不是端到端加密。
- 支持范围：10 / 100 / 400 Gbps Dedicated 连接及 LAG（部分 PoP），不支持 Hosted；无额外费用。
- 要点：
  - 只支持 static CAK 模式、256-bit 密钥（64 位十六进制 CKN/CAK）。
  - 100G / 400G 要求 GCM-AES-XPN-256；10G 支持 GCM-AES-256 与 GCM-AES-XPN-256。
  - 加密模式 `should_encrypt`（失败回落明文，默认）与 `must_encrypt`（失败则不转发）。
  - 一个 keychain 最多存 3 组 CKN/CAK，可手动平滑轮换；SAK 自动轮换。
  - LAG 内所有成员须同速率且均支持 MACsec，同一时刻只用一个密钥。

### 10. 路由控制与 BGP community

- Private / Transit VIF 的选路顺序：最长前缀 → local preference → AS_PATH 长度 → MED；相同条件下 AWS 使用 ECMP。
- Local preference community：`7224:7100` 低、`7224:7200` 中、`7224:7300` 高；主备用高/低区分，双活用相同值。
- Public VIF 的范围 community：`7224:9100` 本 Region、`7224:9200` 本洲、`7224:9300` 全球（未打标默认全球）。
- 计划维护时 AWS 会同时用 AS_PATH 额外 prepend 3 次、`7224:2200`、`65535:0`（GRACEFUL_SHUTDOWN）信号；后两者需你配置入向策略才会生效。
- 不要把从 AWS 学到的路由再经另一个 VIF 回灌给 AWS，AS_PATH 中含 7224 两次及以上会被当作环路丢弃。

### 11. SiteLink

- 仅支持 Transit VIF，以及挂到 DX Gateway 的 Private VIF；不支持直接挂 VGW 的 Private VIF 和 Public VIF；GovCloud 与中国区不可用；另行计费。
- 若本地路由器在多个 VIF 上通告同一路由，SiteLink 不工作。

### 12. Private IP VPN over DX

- 在 Transit VIF 上跑 IPsec，隧道两端使用私网 IP（RFC1918 或 RFC6598），无需公网 IP 或第三方 VPN 设备；需要 DX Gateway + Transit Gateway。适合有合规要求的场景。

## 典型架构

```text
 本地数据中心 A                                     本地数据中心 B
  ┌──────────┐                                       ┌──────────┐
  │ Router-1 │──┐                                 ┌──│ Router-2 │
  └──────────┘  │                                 │  └──────────┘
                │ LAG / 专线                       │
        ┌───────▼───────┐                 ┌───────▼───────┐
        │ DX Location 1 │                 │ DX Location 2 │   <- 不同 location，不同设备
        │ (设备 A / B)  │                 │ (设备 C / D)  │
        └───────┬───────┘                 └───────┬───────┘
                │ Transit VIF                     │ Transit VIF
                └───────────────┬─────────────────┘
                        ┌───────▼────────┐
                        │ Direct Connect │  (全球资源, BGP route reflector)
                        │    Gateway     │
                        └───────┬────────┘
              ┌─────────────────┼──────────────────┐
        ┌─────▼─────┐     ┌─────▼─────┐      ┌─────▼─────┐
        │    TGW    │     │    TGW    │      │    VGW    │
        │ Region A  │     │ Region B  │      │ Region C  │
        └─┬───┬───┬─┘     └─┬───┬───┬─┘      └─────┬─────┘
         VPC VPC VPC       VPC VPC VPC            VPC

 备份路径（可选）:  本地路由器 ==== Site-to-Site VPN（公网）====> TGW / VGW
```

## 最佳实践

### 安全
- 默认链路不加密，对机密流量在支持的 PoP 上启用 MACsec，或用 Private IP VPN over Transit VIF 做 IPsec 加密，两者可叠加使用。
- MACsec 稳定后评估从 `should_encrypt` 切到 `must_encrypt`，以防静默回落明文；但要意识到协商失败会中断流量。
- 为 MACsec 的 CKN/CAK 制定自己的轮换流程（只支持 static CAK），并且不要在 Secrets Manager 里随意删除 AWS 代管的密钥，否则 CKN 不可读，会影响连接。
- Public VIF 通告的前缀对所有 AWS 客户可见，用防火墙与 prefix 过滤约束流量范围。
- 用 DX Gateway 跨账号共享时，由网关所有者审批关联提案并限定 allowed prefixes。

### 高可用
- 关键负载使用 Maximum resiliency：多 location、多设备，才能覆盖设备、链路和整个 location 故障。
- 用 Resiliency Toolkit 向导下单，它保证冗余连接同速率并避免终止在同一设备上，且提供 failover 测试，应定期演练。
- 在自己的路由器上配置 BFD（AWS 侧已自动启用），缩短故障检测时间。
- 用 local preference community 明确主备或双活；主备路径也可以用更长前缀引导流量。
- 响应维护信号：配置对 `7224:2200` 与 `65535:0` 的入向策略，让流量在维护前先切走。
- 保留一条 Site-to-Site VPN 作为备份路径（官方文档中的具体配置步骤未在本次阅读范围内，待核实）。

### 性能
- 需要更大带宽时用 LAG（同速率、同 endpoint），并设置合适的 minimum links 防止过载。
- 链路层和 VIF 两端都满足时才启用 jumbo frames（Private VIF 9001、Transit VIF 8500）；开启可能使底层连接更新，使该连接上所有 VIF 中断最长约 30 秒，应放在维护窗口。
- 同一前缀在 DX 与 VPN 或不同 MTU 的 VIF 上都有通告时 MTU 回落到 1500，要避免路径混用造成 MTU 不一致。
- Hosted 连接有速率整形，对突发流量敏感的业务应选足够带宽或改用 Dedicated。
- 用 ECMP：相同 AS_PATH 与属性的多条 VIF 可分担负载。

### 成本
- 计费维度是端口小时（取决于容量和连接类型）与出向数据传输（Data Transfer Out）；SiteLink 另行收费；MACsec 无额外费用。
- 私有 VIF 与 Transit VIF 的出向流量费用计入负责该流量的 AWS 账号，使用多账号 DX Gateway 本身无额外费用。
- 端口一旦发出 LOA 后，端口激活或满 90 天（以先到者为准）就开始计费；不要的连接应在此前删除。
- 小带宽需求优先考虑 Hosted，避免一开始就占用整条大端口。
- 用 Transit Gateway + 单个 DX Gateway 收敛多个 VPC，减少 VIF 与连接数量。

### 运维监控
- 用 CloudWatch 告警监控：`ConnectionState`、`VirtualInterfaceBgpStatus`、`ConnectionErrorCount`、`ConnectionLightLevelTx/Rx`（光功率）、`ConnectionEncryptionState`、`ConnectionBpsEgress/Ingress` 等；默认 5 分钟粒度，最小可用 1 分钟。
- 监控 `VirtualInterfaceBgpPrefixesAccepted/Advertised`，前缀超限会导致 BGP 会话 DOWN。
- 用 CloudTrail 记录 DX API 调用；用 DX 与 CloudWatch 控制台建立基线仪表盘。
- 对 Hosted VIF，所有者账号也能看到 `ConnectionState`。

## 常见坑与限制

- 默认不加密：Direct Connect 是私有链路但不是默认加密，需自行启用 MACsec 或 IPsec VPN。
- 交付周期长：申请需 AWS 审核（最长约 72 个工作小时），之后还要由服务商完成 cross connect；90 天内未激活将触发删除流程。
- Dedicated 速率不能事后修改；Hosted 的 VIF 数只有 1 个。
- Private / Transit VIF 的默认前缀上限 100（可调到 1,000），超限会话 DOWN；Transit Gateway 到本地方向每个 TGW 合计 200 条。
- DX Gateway 配额：每账号 200 个、每网关最多 20 个 VGW、6 个 Transit Gateway、30 个 Private / Transit VIF。
- 每条 Dedicated 连接最多 51 个 VIF（50 个 Private 或 Public + Transit 计入，其中 Transit 最多 4 个，且不可提升）。
- 每个 location、每 Region、每账号最多 10 条活动连接；每 Region 最多 10 个 LAG。
- VLAN 为 1 到 4094 且创建后不能修改；BGP 的 MD5 默认开启，不能关闭。
- 不支持跨连接的传递路由；AWS 不会把你的公网前缀转发出去。
- DX Gateway 不覆盖中国区；SiteLink 不可用于 GovCloud 与中国区。
- 如果多条链路用 LAG，要注意 AWS 不支持 MLAG，且必须同 endpoint。
- 带 jumbo frames 的包到达不支持的 EC2（C1、CC1、T1、M1 类）会被丢弃。

## 选型与对比

### Direct Connect vs Site-to-Site VPN

| 维度 | Direct Connect | Site-to-Site VPN |
| --- | --- | --- |
| 路径 | 专用物理链路，不走公网 | IPsec 隧道，通常走公网 |
| 加密 | 默认不加密，可加 MACsec / IPsec | 自带 IPsec 加密 |
| 交付 | 数周级（下单、审核、cross connect） | 几乎即时（具体耗时官方未在本次阅读中确认） |
| 带宽与稳定性 | 端口速率明确，路径更稳定 | 受公网质量影响 |
| 成本 | 端口小时 + 出向流量 | 本文未核实具体计费，见官方定价页 |
| 典型组合 | 主路径 + VPN 备份，或 VPN 跑在 DX 上加密 | 快速上线或作为 DX 备份 |

### 三种 VIF

| 维度 | Private VIF | Public VIF | Transit VIF |
| --- | --- | --- | --- |
| 访问目标 | VPC 私有 IP | AWS 公共服务公网 IP | Transit Gateway（经 DX Gateway） |
| 落点 | VGW 或 DX Gateway | AWS 公网前缀 | DX Gateway |
| 前缀 | 可为公私地址，默认上限 100 | 必须是自有公网前缀，最多 1,000 | 可为公私地址，默认上限 100 |
| MTU | 1500 / 9001 | 不适用（不支持 jumbo） | 1500 / 8500 |
| SiteLink | 仅限挂 DX Gateway 时 | 不支持 | 支持 |
| 每 Dedicated 连接数量 | 与 Public 合计 50 | 与 Private 合计 50 | 最多 4 |

### DX Gateway 与 Transit Gateway 的组合

- 单 Region、少量 VPC：Private VIF 直连 VGW 即可。
- 多 Region、多账号 VPC：Private VIF + DX Gateway + 多个 VGW。
- 同一 Region 内大量 VPC 或需要 VPN 汇聚：Transit VIF + DX Gateway + Transit Gateway（TGW 之间的跨 Region 互联不属于本文范围）。
- 需要 DX 上加密：Transit VIF + DX Gateway + TGW + Private IP VPN。

## SAA 考点速记

1. Direct Connect 是物理专线，绕过公网，但默认不加密；要加密用 MACsec（二层）或 IPsec VPN 叠加。
2. Dedicated 为 1 / 10 / 100 / 400 Gbps；需要更小带宽（50 Mbps 起）则找合作伙伴开通 Hosted 连接，每条 Hosted 只有 1 个 VIF。
3. 三种 VIF：Private 访问 VPC，Public 访问 S3 等公共服务，Transit 访问 Transit Gateway。
4. Direct Connect Gateway 是全球资源，一个 VIF 可连多 Region、多账号的 VPC；不含中国区。
5. 99.99% 对应 Maximum resiliency（多 location、多设备）；99.9% 对应 High resiliency；单 location 仅适合开发测试。
6. LAG 要求同速率、同 endpoint、LACP、Active/Active；不是跨 location 的冗余手段。
7. DX 主、VPN 备是低成本的备份方案；需要 DX 上加密、不想用公网 IP，用 Transit VIF 上的 Private IP VPN。
8. 计费看端口小时和出向数据传输；入向流量不收费这一点官方本次阅读页面未提及，待核实。

## 参考文档

- https://docs.aws.amazon.com/directconnect/latest/UserGuide/Welcome.html
- https://docs.aws.amazon.com/directconnect/latest/UserGuide/WorkingWithConnections.html
- https://docs.aws.amazon.com/directconnect/latest/UserGuide/dedicated_connection.html
- https://docs.aws.amazon.com/directconnect/latest/UserGuide/hosted_connection.html
- https://docs.aws.amazon.com/directconnect/latest/UserGuide/WorkingWithVirtualInterfaces.html
- https://docs.aws.amazon.com/directconnect/latest/UserGuide/direct-connect-gateways-intro.html
- https://docs.aws.amazon.com/directconnect/latest/UserGuide/lags.html
- https://docs.aws.amazon.com/directconnect/latest/UserGuide/resiliency_toolkit.html
- https://docs.aws.amazon.com/directconnect/latest/UserGuide/MACsec.html
- https://docs.aws.amazon.com/directconnect/latest/UserGuide/routing-and-bgp.html
- https://docs.aws.amazon.com/directconnect/latest/UserGuide/limits.html
- https://docs.aws.amazon.com/directconnect/latest/UserGuide/monitoring-overview.html
- https://docs.aws.amazon.com/directconnect/latest/UserGuide/monitoring-cloudwatch.html
- https://docs.aws.amazon.com/vpn/latest/s2svpn/private-ip-dx.html
