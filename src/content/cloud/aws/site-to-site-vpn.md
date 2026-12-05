---
title: 'AWS Site-to-Site VPN 功能介绍与最佳实践'
description: '梳理 AWS Site-to-Site VPN 的核心概念（VGW / Transit Gateway 终结、Customer Gateway、双隧道、静态与 BGP 路由、Accelerated VPN）、常用功能、典型架构、最佳实践与 SAA 考点。'
pubDate: '2026-12-02'
draft: true
---

## 概述

AWS Site-to-Site VPN 通过 IPsec 在你的本地网络（或其他远端网络）与 AWS 之间建立加密连接。默认情况下 VPC 内的实例无法访问远端网络，创建 VPN 连接并配置路由之后，流量才会经由该连接转发。

- 解决的问题：不依赖专线，快速、低成本地让 VPC 与本地数据中心 / 分支机构互通，且链路加密。
- 每个 VPN 连接包含两条隧道（tunnel），设计目的就是同时使用以实现高可用。
- AWS 一侧的终结点（target gateway）可以是 Virtual Private Gateway（VGW）或 Transit Gateway（文档中还提到 Cloud WAN，本文不展开）。
- 与相关服务的关系：Direct Connect 提供专用物理链路但默认不加密，VPN 走公网（或在 Direct Connect 上跑 private IP VPN）并加密；两者常组合使用，VPN 作为 Direct Connect 的备份或加密层。

## 核心概念

| 概念 | 说明 |
| --- | --- |
| VPN connection | 本地设备与 VPC 之间的安全连接，一个连接含两条隧道 |
| VPN tunnel | 加密链路，每条隧道使用独立的 AWS 侧公网 IP；文档说明两条隧道分别终结在不同可用区 |
| Customer gateway（CGW） | AWS 里的资源，只是把你设备的信息（公网 IP、BGP ASN、可选证书）告诉 AWS，不会配置你的设备 |
| Customer gateway device | 你一侧的物理设备或软件（例如 AWS Marketplace 上的软件 VPN 设备），需要自己配置 |
| Virtual private gateway（VGW） | AWS 侧 VPN 终结点，一次只能挂到单个 VPC |
| Transit gateway（TGW） | 中转枢纽，可互联多个 VPC 与本地网络，也可作为 VPN 终结点 |
| Large Bandwidth Tunnel（LBT） | 每条隧道最高 5 Gbps（标准为 1.25 Gbps），仅 TGW / Cloud WAN 支持 |
| Accelerated VPN | 借助 AWS Global Accelerator 把流量就近接入 AWS 边缘节点，仅 TGW 支持 |

CGW 资源的关键字段：

- 设备外网接口 IP：必须是静态的，可以是 IPv4 或 IPv6（IPv6 仅 TGW / Cloud WAN 支持）；设备在 NAT 之后时填 NAT 设备的 IP，并放行 UDP 500（使用 NAT-T 时还有 4500）。
- BGP ASN（仅动态路由）：支持 1–4,294,967,295；没有公网 ASN 时可用私有 ASN 64,512–65,534 或 4,200,000,000–4,294,967,294，默认 64512；7224 等少数 ASN 被保留。
- 可选：使用 AWS Private CA 子 CA 签发、存放在 ACM 的私有证书做证书认证（此时若是公网 VPN 可不填 IP，但 AWS 侧主动发起 IKE 需要 IP）。

## 常用功能

### 1. 两种终结方式：VGW 与 Transit Gateway

- VGW：挂到单个 VPC，在 VPC 路由表里指向 VGW 即可，可开启路由传播（route propagation）自动写入动态与静态路由。适合单 VPC、简单场景。
- Transit Gateway：一个 VPN 连接可以服务多个 VPC；支持 ECMP、Large Bandwidth Tunnel、Accelerated VPN、IPv6 外层隧道 IP。VPN 连接按 TGW attachment 计入 attachment 配额。
- 注意：修改已有连接的 target gateway 会替换隧道终结点，两条隧道都会短暂不可用。

### 2. 静态路由与 BGP 动态路由

- 设备支持 BGP 就选动态路由，否则选静态路由并手工填写本地网络前缀；文档推荐尽量使用 BGP，因为 BGP 的存活检测更健壮，利于故障时切换到另一条隧道。
- 选了 BGP 就不能再指定静态路由。
- Site-to-Site VPN Concentrator 只支持 BGP。
- ECMP 仅在 Transit Gateway 上、且连接为动态路由时可用；VGW 不支持 ECMP。
- 路由优先级（VGW，前缀相同时，由高到低）：Direct Connect 的 BGP 传播路由 > 手工添加的静态路由 > VPN 的 BGP 传播路由；多个 BGP 连接时再比较 AS PATH 长度，最后比较 MED。隧道健康状态优先于其他路由属性，且最长前缀匹配先生效。
- VPC 路由表里，若传播路由与 VPC 本地路由重叠，本地路由优先；传播路由与静态路由目的 CIDR 相同时，指向 IGW、VGW、TGW 等目标的静态路由优先。

### 3. 隧道选项（Tunnel options）

- 创建连接时可以自定义部分隧道选项，不填则使用 AWS 默认值；AWS 终结点按自己的顺序评估你提出的提案，可用 `modify-vpn-connection-options` 限制可接受的选项。
- Startup action：默认由 CGW 设备发起 IKE 协商；也可设为由 AWS 发起（仅 IKEv2 支持，且需要 CGW 的公网 IP，没有超时，会一直重试）。
- DPD timeout action：默认 DPD 超时后停止 IKE 会话、隧道 down、路由撤销；也可设为由 AWS 重启 IKE 会话，或不做动作。
- 若未配置 AWS 侧发起，连接空闲（通常约 10 秒，视配置而定）后隧道可能 down，可用监控工具发保活 ping。
- 修改隧道选项会让被修改的那条隧道在更新期间不可用；修改连接级选项则两条隧道都会不可用。
- 隧道带宽可选标准（默认 1.25 Gbps）或 LBT（5 Gbps）；两条隧道必须用同一种带宽配置，LBT 不支持 Accelerated VPN，且 CGW 必须使用固定 IP。

### 4. Accelerated VPN

- 创建时可选开启，AWS 为每个连接托管两个 accelerator（每条隧道一个），你无法在 Global Accelerator 控制台或 API 中看到它们；隧道 IP 来自单独的地址池和两个不同 network zone。
- 限制：仅支持挂在 TGW 上的连接；不能与 Direct Connect public VIF 搭配；不能对已有连接开关加速（需新建连接后切换）；必须启用 NAT-T（默认开启）；IKE 必须由 CGW 侧发起；证书认证可能因 Global Accelerator 对分片支持有限而不兼容，除非设备支持 IKE 分片。

### 5. 证书认证与 IPv6

- 可用 AWS Private CA 的私有证书替代预共享密钥做认证。
- IPv6：内层 IPv6 流量与外层 IPv6 隧道 IP 都支持，但 VGW 上不支持 IPv6 流量；同一个连接不能同时承载 IPv4 与 IPv6，已有 IPv4 连接也不能改成 IPv6，需要新建。IPv6 VPN 的吞吐、MTU、路由限制与 IPv4 相同。

### 6. 日志与监控

- CloudWatch 指标：`TunnelState`、`TunnelDataIn`、`TunnelDataOut`（Concentrator 场景还有 `ConcentratorBandwidthUsage`），维度有 `VpnId`、`TunnelIpAddress`。
- VPN 日志可发布到 CloudWatch Logs，包含 IKE / IPsec / DPD 状态与 BGP 状态、路由更新，用来排查配置不匹配和隧道抖动。
- AWS Health 事件会通知隧道健康变化、最佳实践建议和接近扩展上限等情况。

## 典型架构

单 VPC，双隧道（VGW）：

```text
 On-premises                          AWS Region
+--------------+   tunnel 1 (IPsec)  +-------------------+
| Customer     |=====================|                   |
| Gateway      |   tunnel 2 (IPsec)  |  Virtual Private  |---- VPC (Private subnets)
| Device       |=====================|  Gateway (VGW)    |     route table: on-prem CIDR -> VGW
+--------------+  (two AWS endpoints)+-------------------+
```

多 VPC 汇聚（Transit Gateway）与设备冗余：

```text
 On-premises                                 AWS Region
+-----------+  VPN conn #1 (2 tunnels)     +-----------------+      +--------+
| CGW dev A |==============================|                 |------| VPC A  |
+-----------+                              |  Transit        |      +--------+
+-----------+  VPN conn #2 (2 tunnels)     |  Gateway        |      +--------+
| CGW dev B |==============================|  (ECMP / BGP)   |------| VPC B  |
+-----------+                              +-----------------+      +--------+
   两台设备通告相同前缀，BGP 决定路径，一台故障则流量切换到另一台
```

Direct Connect 主、VPN 备：

```text
 On-premises ===== Direct Connect (primary) =====> AWS
      ||
      ====== Site-to-Site VPN over internet (backup) ======> AWS
 由路由优先级保证 DX 优先；DX 故障后走 VPN
```

## 最佳实践

### 安全

- 优先使用 IKEv2：比 IKEv1 更简单、稳健、安全，仅在设备不支持时才用 IKEv1。
- 使用较新的加密选项（如 AES-256、SHA-2、较大的 DH 组，GCM 可兼顾加密和认证）：文档所列特性包含这些选项，可配合 `modify-vpn-connection-options` 限制 AWS 接受的提案。
- 需要强身份认证时考虑 AWS Private CA 证书：避免长期共享预共享密钥；若要加速或由 AWS 发起，要评估分片与 CGW IP 的限制。
- 严格放行 UDP 500 / 4500 给 AWS 终结点：保证 IKE 与 NAT-T 正常，同时不过度开放。

### 高可用

- 两条隧道都要配置并保持可用：AWS 会逐条做终结点更新，只配一条会在维护时断连。
- 使用多台 CGW 设备与多条 VPN 连接，且都通告相同前缀：单台设备故障或维护时流量仍可走另一连接。
- 优先使用 BGP：存活检测更好，利于故障切换。
- 设备支持非对称路由时，两条隧道用相同的 Weight、Local Preference，不要做 AS PATH prepend：这样 AWS 维护时设置的更低 MED 才能引导流量到健康隧道。
- 与 Direct Connect 搭配时，让 Direct Connect 作为主路径，VPN 作为备份：专线路由优先级更高，天然符合此模式。
- 需要多隧道并发带宽时用 TGW + ECMP（动态路由）：VGW 同一时刻只会选用一条隧道。

### 性能

- 按所选算法设置 MTU / MSS：例如 AES-GCM-16 且未启用 NAT-T 时 MTU 1446、MSS 1406，启用 NAT-T 时 MTU 1438、MSS 1398；AES-CBC 配 SHA2-512 且启用 NAT-T 时 MTU 1406、MSS 1366（完整表见官方页面）。这样可避免分片。
- 在加密之前分片，并在设备支持时清除 DF 标志：AWS 侧会重组分片，从而获得更高的 PPS；因为不支持 Path MTU Discovery，不能依赖 PMTUD。
- 单隧道标准带宽上限约 1.25 Gbps、PPS 约 140,000；需要更高吞吐时用 5 Gbps 的 LBT，或用 ECMP 跨多个连接聚合。
- 公网链路抖动明显时评估 Accelerated VPN：让流量尽快进入 AWS 全球网络，但注意其限制与额外计费。

### 成本

- 按连接小时计费，不用的连接及时删除：连接在 provisioned 且可用期间就计费。
- 只在确实需要时开启 Accelerated VPN：它额外产生 Global Accelerator 小时费用和 Data Transfer Premium。
- 用 TGW 汇聚多个 VPC 时，要同时考虑 TGW attachment 小时费；单 VPC 场景 VGW 更省。
- 关注出向数据传输费用：从 AWS 到 Internet 的数据传出会按标准数据传输计费。
- 发布 VPN 日志会产生 CloudWatch 费用，按需开启。

### 运维监控

- 对 `TunnelState` 建立 CloudWatch 告警：值在 0 与 1 之间表示至少一条隧道不是 UP。
- 以 CloudWatch 指标与日志为准，而不是 VPC 控制台的状态字段：控制台可能不反映瞬时抖动。
- 开启 VPN 日志并使用以 `/aws/vendedlogs/` 为前缀的日志组名：避免 CloudWatch Logs 资源策略超过 5120 字符限制。
- 订阅 AWS Health 事件，提前获知隧道终结点替换通知并安排变更窗口。
- 修改连接 / 隧道选项前评估影响：多数修改会替换终结点并造成隧道短暂中断。
- 使用不重叠的 CIDR：多个 VPC 连到同一本地网络时，官方建议避免地址重叠。

## 常见坑与限制

| 项目 | 说明 |
| --- | --- |
| 每个连接 | 2 条隧道；每条标准最大约 1.25 Gbps、约 140,000 PPS；LBT 约 5 Gbps、约 400,000 PPS |
| MTU | 最大 MTU 1446、MSS 1406，具体随算法下降；不支持 jumbo frame，不支持 Path MTU Discovery |
| 配额（默认值，可调） | 每 Region：CGW 50、VGW 5、VPN 连接 50；每个 VGW 的连接数 10；加速连接 10 |
| 路由数量 | VGW：CGW 到 AWS 的动态路由 100，AWS 到 CGW 1,000，静态路由 100；TGW：CGW 到 AWS 1,000，AWS 到 CGW 5,000；均不可调 |
| IPv4 / IPv6 | 同一连接不能同时承载两者；不能把现有 IPv4 连接改成 IPv6；VGW 不支持 IPv6 流量 |
| 路由 | 选了 BGP 就不能再写静态路由；Concentrator 只支持 BGP；ECMP 不支持静态路由，也不支持 VGW |
| 单隧道 | 流量出向 AWS 只会选一条主隧道，VGW 上会在所有连接中选一条；必须允许非对称路由 |
| Accelerated | 只支持 TGW，不能事后开关，不能搭配 DX public VIF，需 NAT-T，IKE 须由 CGW 发起 |
| 维护 | AWS 会替换终结点，一次一条隧道，期间失去冗余 |
| 空闲断连 | 未配置 AWS 侧发起时，空闲约 10 秒后隧道可能 down |
| CGW 的 IP | 必须是静态 IP；在 NAT 之后需使用 NAT 设备 IP 并配置 IDr（AWS 侧发起时） |

## 选型与对比

### Site-to-Site VPN vs Direct Connect

| 维度 | Site-to-Site VPN | Direct Connect |
| --- | --- | --- |
| 链路 | 经公网的 IPsec 隧道 | 专用物理连接（待核实：本次未读 Direct Connect 官方页，此行为通用概念） |
| 加密 | 内置 IPsec | 默认不加密 |
| 部署速度与成本 | 快、按连接小时与流量计费 | 需要物理接入，周期更长 |
| 带宽 | 单隧道约 1.25 Gbps（LBT 5 Gbps） | 以专线规格为准 |
| 典型用法 | 快速上云、备份链路、给 DX 加密层 | 稳定低延迟的大流量主链路 |

两者可组合：DX 为主、VPN 为备；或者在 DX 上跑 private IP VPN 获得加密（官方文档提到 Private IP VPN，且不支持 IPv6 外层隧道 IP；细节待核实）。

### VGW vs Transit Gateway 终结

| 维度 | VGW | Transit Gateway |
| --- | --- | --- |
| 关联范围 | 一次只能挂一个 VPC | 可连接多个 VPC 与本地网络 |
| ECMP | 不支持 | 动态路由下支持 |
| LBT（5 Gbps） | 不支持 | 支持 |
| Accelerated VPN | 不支持 | 支持 |
| IPv6 | 不支持 IPv6 流量 | 支持，包括外层隧道 IPv6 |
| 计费 | 连接小时 | 连接小时 + TGW attachment 小时 |

### Site-to-Site VPN vs Client VPN

- Site-to-Site VPN：站点对站点，把一个网络整体连到 AWS，由 CGW 设备做 IPsec。
- Client VPN：面向单个用户终端的远程接入，按 endpoint 小时与连接小时计费（计费维度来自 Pricing 页；其余特性本次未读官方文档，待核实）。

## SAA 考点速记

1. 每个 Site-to-Site VPN 连接有两条隧道，分别在不同可用区，应同时配置以获得高可用。
2. VGW 一次只能挂一个 VPC；要让多个 VPC 共用 VPN，用 Transit Gateway。
3. 设备支持 BGP 选动态路由，不支持则选静态路由；BGP 的故障检测更好，也是推荐做法。
4. 需要超过单隧道带宽（标准约 1.25 Gbps）：在 Transit Gateway 上用 ECMP，或使用 5 Gbps 的 Large Bandwidth Tunnel；VGW 不支持 ECMP。
5. Accelerated VPN 借助 Global Accelerator 提升公网路径质量，只支持 Transit Gateway，且不能对已有连接开关。
6. 路由优先级：最长前缀匹配优先；同前缀时 Direct Connect 的 BGP 路由优于静态路由，静态路由优于 VPN 的 BGP 路由。
7. Direct Connect 加 VPN：VPN 作为备份，或用 VPN 给流量加密；CGW 必须有静态公网 IP，在 NAT 之后用 NAT 设备 IP。
8. VPN 不支持 Path MTU Discovery、不支持 jumbo frame；要监控用 CloudWatch 的 TunnelState 告警和 VPN 日志。

## 参考文档

- https://docs.aws.amazon.com/vpn/latest/s2svpn/VPC_VPN.html
- https://docs.aws.amazon.com/vpn/latest/s2svpn/VPNTunnels.html
- https://docs.aws.amazon.com/vpn/latest/s2svpn/initiate-vpn-tunnels.html
- https://docs.aws.amazon.com/vpn/latest/s2svpn/cgw-options.html
- https://docs.aws.amazon.com/vpn/latest/s2svpn/your-cgw.html
- https://docs.aws.amazon.com/vpn/latest/s2svpn/cgw-best-practice.html
- https://docs.aws.amazon.com/vpn/latest/s2svpn/VPNRoutingTypes.html
- https://docs.aws.amazon.com/vpn/latest/s2svpn/vpn-static-dynamic.html
- https://docs.aws.amazon.com/vpn/latest/s2svpn/vpn-route-priority.html
- https://docs.aws.amazon.com/vpn/latest/s2svpn/routing-vpn-tunnel-updates.html
- https://docs.aws.amazon.com/vpn/latest/s2svpn/endpoint-replacements.html
- https://docs.aws.amazon.com/vpn/latest/s2svpn/vpn-redundant-connection.html
- https://docs.aws.amazon.com/vpn/latest/s2svpn/accelerated-vpn.html
- https://docs.aws.amazon.com/vpn/latest/s2svpn/vpn-limits.html
- https://docs.aws.amazon.com/vpn/latest/s2svpn/monitoring-overview-vpn.html
- https://docs.aws.amazon.com/vpn/latest/s2svpn/monitoring-cloudwatch-vpn.html
- https://docs.aws.amazon.com/vpn/latest/s2svpn/monitoring-logs.html
- https://aws.amazon.com/vpn/pricing/
