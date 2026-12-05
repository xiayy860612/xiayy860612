---
title: 'AWS Transit Gateway 功能介绍与最佳实践'
description: '梳理 AWS Transit Gateway 的 attachment、路由表关联与传播、Peering、Connect、RAM 共享、Appliance Mode 与网络分段模式，并给出最佳实践、选型对比和 SAA 考点。'
pubDate: '2026-12-02'
draft: true
---

## 概述

AWS Transit Gateway（TGW）是一个区域级（Regional）的网络中转枢纽，用来互联 VPC 和本地网络。它工作在三层，按目的 IP 把报文转发给下一跳 attachment，并会随流量弹性扩展。

它解决的是 VPC 数量增多后 Full-mesh VPC Peering 难以管理的问题。每个 VPC 只需连到 TGW，由 TGW 路由表决定谁能访问谁，形成 hub-and-spoke 结构。

和相关服务的关系：

- **VPC Peering**：点到点、不可传递，适合少量 VPC 互联（详见「选型与对比」）。
- **Site-to-Site VPN / Direct Connect**：混合云接入链路，可作为 attachment 挂到 TGW，一处接入、全部 VPC 共享。
- **AWS RAM**：把 TGW 共享给其他账号或整个 Organization。
- **Gateway Load Balancer / Network Firewall**：常配合 Appliance Mode 做集中检测。

## 核心概念

| 概念 | 说明 |
| --- | --- |
| Attachment | 接入 TGW 的资源，既是报文的源也是目的。类型包括 VPC、VPN、Direct Connect gateway、Peering、Connect、Client VPN、VPN Concentrator、Network function 等 |
| TGW 路由表 | 含动态和静态路由，按目的 IP 决定下一跳 attachment。创建 TGW 时默认带一张默认路由表，可再建多张 |
| Association（关联） | 决定「这个 attachment 的流量**出来后查哪张路由表**」。每个 attachment 只能关联一张表，一张表可关联 0 到多个 attachment |
| Propagation（传播） | 决定「这个 attachment 的路由**被写进哪些路由表**」。一个 attachment 可以向多张表传播 |
| 路由类型 | `static`（手工创建）、`propagated`（传播学到）、`system`（1:1 NAT 安装） |
| Blackhole 路由 | 在路由表中创建，匹配到的流量直接丢弃 |

association 与 propagation 的区别可以这样记：

- Association 管**入口方向**，决定来自某个 attachment 的报文使用哪张表做转发决策。
- Propagation 管**出口方向**，决定某个 attachment 的网段在哪些表里「可达」。
- 例如要让 VPC-A 只能访问共享服务 VPC：把 VPC-A 关联到表 X，只让共享服务 VPC 向表 X 传播，VPC-A 不向表 X 传播。
- 创建 TGW 时默认的关联和传播都指向默认路由表，所以什么都不改就是全互通。若同时关闭默认关联和默认传播，则不会创建默认路由表。

路由评估规则：

- 先选最具体（最长前缀）的路由。
- 同一 CIDR 下，静态路由优先级最高，其后依次是 system、prefix list 引用、VPC 传播、Direct Connect gateway 传播、Connect 传播、私网 Direct Connect 上的 VPN 传播、Site-to-Site VPN 传播。
- 静态路由与传播路由目的相同时，传播路由不会出现在表中；删除静态路由后才会出现。
- 传播路由无法做过滤（官方明确说明不能对通告的路由过滤）。

## 常用功能

### VPC attachment

- **做什么**：把 VPC 接入 TGW。创建时每个 AZ 只能指定一个子网，TGW 会在该子网放一个网络接口。
- **典型用法**：为每个 VPC 的每个 AZ 单独划一个小子网专用于 TGW attachment，再在各业务子网路由表中把对端网段指向 TGW。
- **注意点**：
  - 没有 attachment 的 AZ 里的资源无法访问 TGW；启用 attachment 的 AZ 内，所有子网都可通过 TGW 通信，但流量只从 attachment 子网进出 TGW。
  - 不支持 CIDR 相同或重叠的 VPC 之间路由；重叠的新 VPC，其路由不会传播到路由表。
  - 不能使用仅 IPv6 的子网创建 attachment，也不能为 Local Zone 子网创建 attachment。
  - 同一个 TGW 对同一个 VPC 只能有一个 VPC attachment。
  - 不支持解析 attached VPC 之间由 Route 53 私有托管区配置的自定义 DNS 名，需要另行集中化 DNS 方案。
  - 可选的 Security group referencing：仅用于入站规则，TGW 与 attachment 两侧都要开启，不能跨 TGW Peering，也不支持 PrivateLink endpoint。

### 路由表：Association 与 Propagation

- **做什么**：通过多张路由表实现网络分段，见下文「网络分段模式」。
- **典型用法**：
  - VPC attachment 向路由表传播的是 VPC 的 CIDR。
  - VPN、VPN Concentrator、Direct Connect gateway 的 BGP 学到的路由可传播到任意路由表。
  - Connect attachment 默认就会传播路由。
  - 路由表还支持引用 prefix list 和导出到 S3。
- **注意点**：
  - VPC attachment 不会反向写 VPC 子网路由表，需手动添加指向 TGW 的路由。
  - 与 VPN/Connect 关联的路由表中的路由，会通过 BGP 通告给对端。

### Peering attachment（跨 Region 与同 Region）

- **做什么**：连接两个 TGW，同 Region 或跨 Region、同账号或跨账号均可，支持 IPv4 和 IPv6。
- **典型用法**：多 Region 的全球骨干。一方发起，对端 TGW 所有者必须接受。
- **注意点**：
  - **只支持静态路由**，要在路由表中添加指向 peering attachment 的静态路由；因此也不支持 ECMP。
  - 官方建议为互相 peer 的 TGW 使用不同的 ASN。
  - 两个 TGW 之间只能有 1 个 peering attachment。
  - 跨 Region 流量使用与 VPC Peering 相同的基础设施，在虚拟网络层以 AES-256 加密。
  - 不支持跨 Region 通过 Route 53 Resolver 解析另一侧 VPC 的主机名。
  - 跨 opt-in Region 时，接受方需已启用该 Region，且 TGW 为发送方付费模型。

### Connect attachment（SD-WAN）

- **做什么**：让 VPC 或 Direct Connect 里的第三方虚拟设备（如 SD-WAN）通过 GRE 隧道 + BGP 与 TGW 对接。
- **典型用法**：
  - 在已有 VPC 或 Direct Connect attachment（称为 transport attachment）之上创建 Connect attachment，再创建 Connect peer（GRE 隧道）。
  - 每个 Connect peer 有两个 BGP 会话，用于路由面冗余，官方强烈建议两个都配置。
  - 可用 ECMP 在多个 Connect peer 或多个 Connect attachment 间扩展带宽（要求 AS-PATH 与 ASN 一致）。
- **注意点**：
  - 只支持 BGP 动态路由，不支持静态路由；不支持 BFD 和 BGP graceful restart。
  - BGP inside CIDR 须为 `169.254.0.0/16` 内的 /29（IPv4）。
  - 使用 eBGP 时需配置 `ebgp-multihop` TTL 为 2。
  - GRE 隧道 MTU 要小于外层接口 MTU（扣除 GRE 头 4 字节与外层 IP 头 20 字节）。

### 通过 AWS RAM 共享 TGW

- **做什么**：把 TGW 共享给其他账号或 Organization，对方账号可在自己的 VPC 上创建 attachment。
- **典型用法**：在 Network Services 账号创建 TGW，用 RAM 共享给整个 Organization（需要先在 Organizations 中启用 RAM 共享）。
- **注意点**：
  - 被共享方**不能**创建、修改或删除 TGW 路由表及其关联、传播，这些只能由所有者操作。
  - 被共享方可以执行 `DescribeTransitGateways` 以及在自己 VPC 上创建、描述 attachment。
  - Site-to-Site VPN attachment 必须在 TGW 所有者账号中创建。
  - 跨账号时用 **AZ ID**（如 `use1-az1`）而不是 AZ 名称，因为名称到物理 AZ 的映射因账号而异。
  - 取消共享后，已有 attachment 仍然可用，但对方无法再 describe 该 TGW。
  - 跨账号 attachment 如果没有开启 Auto accept shared attachments，会进入 `pending-acceptance` 状态等待接受。

### Appliance Mode

- **做什么**：对 VPC attachment 开启后，TGW 在一条流的整个生命周期内，对该 attachment 始终选用同一个 AZ 的网络接口，保证流量对称。
- **典型用法**：检测 VPC 中部署有状态设备（防火墙、GWLB、Network Firewall），集中做东西向和南北向检测。
- **注意点**：
  - 只支持 VPC attachment，但流量可来自任何类型的 attachment。
  - 流量源和目的在同一 AZ 时，优先使用该 AZ 的设备；跨 AZ 时按流哈希选 AZ。
  - 要让 AZ 感知路由生效，关联到 appliance VPC attachment 的路由表需要启用路由传播，否则全部退化为流哈希选 AZ。
  - 事后再开启 Appliance Mode，已有流量可能被重新平衡到其他 AZ。

### 网络分段模式

TGW 的分段靠「多张路由表 + 不同的关联与传播」实现：

| 模式 | 做法 |
| --- | --- |
| 全互通（Flat） | 全部 attachment 关联并传播到默认路由表（默认行为） |
| 隔离 + 共享服务 | 业务 VPC 关联到「业务表」，业务表只含共享服务 VPC 的传播路由；共享服务 VPC 关联到「共享表」，所有业务 VPC 向共享表传播。业务 VPC 之间互不可达 |
| 按环境分段 | Prod 与 Dev 各一张路由表，各自只传播本环境和本地网络的路由 |
| 集中检测 | 业务 VPC 关联的路由表里放 `0.0.0.0/0` 静态路由指向检测 VPC attachment（开启 Appliance Mode） |

> 上表为基于关联与传播机制的常见设计归纳，具体 route table 步骤请对照官方 scenarios 文档。

## 典型架构

### 多 VPC 互联（含本地）

```text
        VPC-A (10.1.0.0/16)    VPC-B (10.2.0.0/16)    VPC-C (10.3.0.0/16)
              |                       |                      |
         [VPC attach]            [VPC attach]           [VPC attach]
              \                       |                      /
               \                      |                     /
                +-----------[ Transit Gateway ]------------+
                              (默认路由表：A/B/C 传播)
                                  |            |
                           [VPN attach]   [DX gateway attach]
                                  |            |
                            Customer GW     Direct Connect
                                  \            /
                                   本地数据中心 (BGP)
```

### 共享服务 / 出口集中（检测 VPC + Appliance Mode）

```text
  Prod VPC ──┐                                   ┌── Egress/Inspection VPC
  Dev  VPC ──┼── [spoke 路由表]                  │   (Appliance Mode 开启)
  ...      ──┘   0.0.0.0/0 -> 检测 VPC attach    │   防火墙 / GWLB / NAT GW
                         |                       │         |
                   [ Transit Gateway ] ──────────┘      Internet Gateway
                         |
                  [共享/检测 路由表]
                   业务 VPC CIDR -> 各业务 VPC (传播)

  Shared Services VPC (DNS/AD/监控) 关联到 shared 表，各 spoke 向其传播
```

### 多 Region

```text
   Region-1 TGW  <==== Peering attachment (静态路由) ====>  Region-2 TGW
   (VPC / VPN)                                               (VPC / VPN)
```

## 最佳实践

### 安全

- 用多张 TGW 路由表做分段（环境、业务线隔离），而不是全部放默认表，以减小横向移动的范围。
- 对不允许互通的网段创建 blackhole 路由，明确丢弃流量。
- 共享 TGW 时由网络账号统一持有路由表，被共享账号只能建 attachment，避免他人修改路由。
- 需要集中检测时，把检测设备放入开启 Appliance Mode 的 VPC，防止有状态设备看到非对称流量。
- 为 TGW attachment 使用独立子网，并让该子网 NACL 保持全开，在业务子网上再按需加 NACL（官方建议）。

### 高可用

- 每个 VPC attachment 启用多个 AZ，每个 AZ 一个子网；官方建议启用多个 AZ 以保证可用性。
- TGW 本身按设计就是高可用的，同一 Region 不需要为 HA 再建多个 TGW；容灾则在每个 Region 使用一个 TGW。
- 使用 BGP 的 Site-to-Site VPN，设备支持多路径时启用；对 Direct Connect gateway 和 BGP VPN 启用路由传播。
- Connect peer 的两个 BGP 会话都要配置，以免 AWS 维护期间短暂断连。

### 性能

- 用 ECMP 聚合多条 VPN 隧道（VPN 须为动态路由）以获得更高带宽。
- 超出单 Connect peer 带宽时，横向增加 Connect peer 或 Connect attachment，并用 ECMP 分摊（保证 AS-PATH 一致）。
- 注意 MTU：TGW 在 VPC、Direct Connect、Connect、Peering 之间支持 8500 字节，VPN 为 1500 字节；从 VPC Peering 迁移时两侧要同时调整，避免大包被丢。
- 单个 VPC attachment 每个 AZ 的带宽上限见配额一节，需要更高请联系 SA 或 TAM。

### 成本

- 计费维度：每个 attachment 按小时计费，加上经过 TGW 处理的数据量（按 GB）。具体价格以官方 Pricing 页为准。
- 默认数据处理费记在源 attachment 所属账号，可用 Flexible cost allocation 自定义分摊。
- Connect attachment 不额外收数据处理费（只收底层 VPC 或 Direct Connect 费用）；Peering 方向的数据处理按页面规则计算，具体以 Pricing 页为准。
- 少量 VPC 且无需传递路由、也不需要集中检测时，评估 VPC Peering 是否更省（它没有 attachment 小时费与数据处理费，待与定价页对照核实）。
- 少建路由表和不必要的 attachment；官方建议限制路由表数量，除非设计确实需要。

### 运维监控

- 为每个 TGW 使用独立 ASN，多 TGW 场景尤其重要。
- 用 Service Quotas 跟踪 attachment、路由表、路由数，必要时提前申请提升。
- 路由表可导出到 S3 做审计与排查。
- 用 AWS Network Manager 做全局拓扑与监控（配额页有其全局网络相关限额）。
- 用 Tag 标记 attachment，配合 Flexible cost allocation 做成本归属。

## 常见坑与限制

| 坑 | 说明 |
| --- | --- |
| CIDR 重叠 | 重叠 VPC 无法路由，新 attachment 的路由不会传播 |
| 只配了 TGW 路由表 | VPC 子网路由表还要手动加指向 TGW 的路由 |
| attachment 所在 AZ | 没有 attachment 的 AZ 的资源访问不到 TGW |
| Peering 是静态路由 | 不能传播，也不支持 ECMP |
| 路由无法过滤 | 传播路由不能做过滤，要靠分表和静态路由、blackhole 控制 |
| Connect 无静态路由 | 只能 BGP，且不支持 BFD 和 graceful restart |
| 私有托管区 DNS | 不会跨 attached VPC 自动解析 |
| 共享账号权限 | 被共享方不能改路由表，也不能创建 VPN attachment |
| MTU 不一致 | 从 VPC Peering 迁移时可能导致大包丢失 |
| ECMP 限制 | 不支持跨不同 attachment 类型的 ECMP，也不支持不同 ASN 间 ECMP |

主要默认配额（均来自官方 Quotas 页，Region 级）：

| 项目 | 默认值 |
| --- | --- |
| 每账号 TGW 数 | 5 |
| 每个 TGW 的 attachment 数 | 5,000（可调） |
| 每个 TGW 的路由表数 | 20（可调） |
| 每个 TGW 全部路由表的路由总数 | 10,000 |
| 每个 TGW 的 peering attachment 数 | 50（可调） |
| 每个 Connect attachment 的 Connect peer 数 | 4 |
| 每个 VPC attachment 每 AZ 带宽 | 最高 100 Gbps 每方向 |
| 每个 Connect peer 带宽 | 最高 5 Gbps（每个 Connect attachment 最高 20 Gbps） |

## 选型与对比

| 维度 | Transit Gateway | VPC Peering | PrivateLink |
| --- | --- | --- | --- |
| 拓扑 | hub-and-spoke，可传递路由 | 点到点，不可传递 | 服务消费者访问服务提供者的单向访问 |
| 规模 | 单 TGW 可挂大量 attachment（默认 5,000） | VPC 多时需要 full-mesh，管理复杂 | 以服务为单位暴露 |
| 路由控制 | 多路由表，支持分段、blackhole | 靠各 VPC 路由表 | 不涉及网络路由，通过 endpoint 访问 |
| 混合云 | 可挂 VPN、DX gateway、Connect | 不支持作为中转 | 可经 DX 或 VPN 访问 endpoint |
| CIDR 重叠 | 不支持 | 不支持 | 支持（访问单个服务，不依赖网段互通） |
| 计费 | attachment 小时费 + 数据处理费 | 不收 TGW 类费用（待与定价页对照核实） | 按官方 PrivateLink 定价（本文未核实） |
| 典型场景 | 多 VPC、多账号、混合云、集中检测 | 少量 VPC 的简单互联 | 向其他 VPC 或账号暴露单个服务 |

> PrivateLink 一栏中除「不依赖网段互通」外为通用概念对比，未在本次阅读的官方页面中逐项核实。

选型思路：

- 2 到 3 个 VPC 且无需传递路由：VPC Peering 更简单。
- 多 VPC、多账号、有混合云或需要分段和集中检测：Transit Gateway。
- 只需把一个服务暴露给他人且网段可能重叠：PrivateLink。

## SAA 考点速记

- TGW 是 **Regional** 资源，hub-and-spoke，可替代 full-mesh VPC Peering；跨 Region 用 **Peering attachment**。
- **Association**：一个 attachment 只能关联一张路由表；**Propagation**：可向多张表传播。要分段就建多张路由表。
- Peering attachment **只支持静态路由**，对端须接受请求。
- VPC attachment 每个 AZ 选一个子网；**没有 attachment 的 AZ 无法访问 TGW**；VPC 还需手动添加指向 TGW 的子网路由。
- **CIDR 重叠的 VPC 不能通过 TGW 互通**。
- 有状态检测设备（防火墙、GWLB）放在检测 VPC，必须开启 **Appliance Mode** 保证流量对称。
- 跨账号共享用 **AWS RAM**；被共享方不能改路由表；跨账号用 **AZ ID**。
- 多条 VPN 隧道做 **ECMP** 可叠加带宽（需动态路由 BGP）；SD-WAN 用 **Connect attachment（GRE + BGP）**。

## 参考文档

- https://docs.aws.amazon.com/vpc/latest/tgw/what-is-transit-gateway.html
- https://docs.aws.amazon.com/vpc/latest/tgw/how-transit-gateways-work.html
- https://docs.aws.amazon.com/vpc/latest/tgw/tgw-vpc-attachments.html
- https://docs.aws.amazon.com/vpc/latest/tgw/tgw-route-tables.html
- https://docs.aws.amazon.com/vpc/latest/tgw/tgw-peering.html
- https://docs.aws.amazon.com/vpc/latest/tgw/tgw-connect.html
- https://docs.aws.amazon.com/vpc/latest/tgw/transit-gateway-share.html
- https://docs.aws.amazon.com/vpc/latest/tgw/transit-gateway-quotas.html
- https://docs.aws.amazon.com/vpc/latest/tgw/tgw-best-design-practices.html
- https://aws.amazon.com/transit-gateway/pricing/
- https://docs.aws.amazon.com/whitepapers/latest/building-scalable-secure-multi-vpc-network-infrastructure/transit-gateway.html
