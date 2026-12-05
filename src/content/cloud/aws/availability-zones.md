---
title: 'AWS Region 与 Availability Zone 功能介绍与最佳实践'
description: '梳理 AWS Region、Availability Zone、AZ ID、Local Zone 等概念，以及 Multi-AZ 高可用设计、静态稳定性与跨 AZ 成本的常用功能和最佳实践。'
pubDate: '2026-12-02'
draft: true
---

## 概述

AWS 的基础设施按「Region → Availability Zone（AZ）」分层组织：

- **Region**：地理上独立的区域，每个 Region 在设计上与其他 Region 隔离，以获得最大的容错性与稳定性。资源默认不会跨 Region 自动复制，控制台里也只能看到当前 Region 的资源。
- **Availability Zone**：Region 内多个相互隔离的位置。官方对 AZ 的描述是「一个或多个独立的数据中心」，具备冗余的电力、网络与连接，并拥有独立的供电、制冷和物理安全。
- 官方页面写明每个 Region 至少有三个 AZ；同一 Region 内的 AZ 相隔数公里以上，但彼此都在 100 km 以内，通过高带宽、低延迟的冗余光纤互联，AZ 之间的流量是加密的。

这样的设计解决两类问题：用 **AZ** 抵御机房级故障（断电、火灾、水灾等）并保持低延迟的同步复制；用 **Region** 满足距离用户更近、合规与数据驻留、以及 Region 级灾难恢复的需求。

## 核心概念

| 概念 | 是什么 | 命名示例 | 关键点 |
| --- | --- | --- | --- |
| Region | 独立的地理区域，内含多个 AZ | `us-east-1` | 资源与服务端点按 Region 隔离；CLI/API 需指定 Regional endpoint |
| Availability Zone | Region 内的隔离位置（一个或多个数据中心） | `us-east-1a` | 名称 = Region 代码 + 字母；名称到物理 AZ 的映射因账号而异 |
| AZ ID | 物理 AZ 在所有账号中一致的标识 | `use1-az1` | 跨账号对齐 AZ 时使用（RAM、共享子网） |
| Local Zone | Region 的延伸，部署在靠近用户的地理位置 | `us-west-2-lax-1` | 有自己的互联网出口并支持 Direct Connect；使用前需先启用，再在其中建子网 |
| Wavelength Zone | 部署在运营商 5G 网络边缘的隔离区域 | `us-east-1-wl1-bos-wlz-1` | 是 Region 的逻辑延伸，由 Region 的控制面管理；并非每个 Region 都有；使用前需 opt in |
| Outposts | 部署在客户机房的 AWS 托管算力与存储 | （以 Outpost ARN 标识） | 作为所属 Region 的一部分被运营；在 Outpost 上建子网，与 Region 内实例通过私网 IP 通信 |
| Edge Location | 用于内容分发/加速的边缘站点（如 CloudFront） | - | 不是用来部署 EC2 等通用工作负载的 AZ；本文所读页面未覆盖其细节，此处仅作定位说明（待核实） |

补充：Local Zone、Wavelength Zone 的 IP 地址从「Network Border Group」分配，它是 AZ、Local Zone 或 Wavelength Zone 的一个独立集合，AWS 从其中发布 IP 地址。

## 常用功能

### 1. 查看 Region 与 AZ

做什么：列出账号可用的 Region、各 Region 的 AZ，以及名称到 AZ ID 的映射。

```bash
# 列出默认启用的 Region（官方 Regions 页面示例）
aws account list-regions --region-opt-status-contains ENABLED_BY_DEFAULT --query Regions[*].RegionName

# 列出默认启用 + 已手动启用的 Region
aws account list-regions --region-opt-status-contains ENABLED_BY_DEFAULT ENABLED --query Regions[*].RegionName

# 查看某 Region 的 AZ 及其 AZ ID（官方 RAM 页面示例）
aws ec2 describe-availability-zones --region us-west-2
```

`describe-availability-zones` 的返回字段包括 `ZoneName`、`ZoneId`、`State`、`OptInStatus`、`NetworkBorderGroup`、`ZoneType`（标准 AZ 为 `availability-zone`）。注意点：Local Zone、Wavelength Zone 需要显式查询/启用后才能使用，具体参数请对照 CLI 参考（待核实）。

### 2. AZ 名称 vs AZ ID

- AWS 会把物理 AZ 随机映射到各账号的 AZ 名称，目的是让资源不要都集中在每个 Region 的「a」区。因此你账号里的 `us-east-1a` 与别人账号里的 `us-east-1a` 可能不是同一个物理位置。
- AZ ID（如 `use1-az1`）在所有账号中都指向同一个物理位置。
- 典型用途：通过 AWS RAM 共享子网等资源时，被共享方在「AZ ID 相同」的 AZ 里看到该子网；做跨账号的网络/部署对齐、查询 One Zone 类服务支持的 AZ（EFS 文档就是用 AZ ID 列出支持 One Zone 的 AZ）时，应使用 AZ ID。
- 查看方式：RAM 控制台的 **Your AZ ID**，或 `aws ec2 describe-availability-zones`；VPC 控制台也会显示子网的 AZ ID。

### 3. 启用 opt-in Region

- 官方说明：2019 年 3 月 20 日之后推出的 Region 需要先启用才能访问，更早的 Region 默认启用。
- 启用方式：AWS Global View 控制台的 **Regions and Zones**，或 Billing and Cost Management 中的账号 Region 管理页面。
- 查看状态：

```bash
aws account get-region-opt-status --region-name af-south-1
```

注意点：账号类型决定可见的 Region，AWS GovCloud (US) 与中国区账号与普通 AWS 账号互不可见。

### 4. 子网与 AZ 的对应

- 每个子网必须完整位于一个 AZ 内，不能跨 AZ。因此「选子网」就是「选 AZ」。
- 启动 EC2 时可以指定子网，或让 EC2 代为选择。官方建议首批实例让 AWS 依据健康状况与容量选 AZ，只有在新实例必须靠近或远离已有实例时才指定 AZ。
- 子网类型取决于路由：public（直达 internet gateway）、private（需要 NAT 设备出网）、isolated（无 VPC 外路由）等。

### 5. Local Zone / Wavelength / Outposts 的启用

- Local Zone：先启用，再在其中创建子网，启动实例时选该子网。
- Wavelength Zone：先 opt in，再创建子网，并分配 carrier IP。
- Outposts：先创建 Outpost 并下单容量，装机后在 Outpost 上建子网。

## 典型架构

单 Region、三 AZ 的多层架构：

```text
                         Internet
                            |
                  +---------+---------+
                  |   Route 53 (DNS)  |
                  +---------+---------+
                            |
                  +---------+---------+
                  |  ALB (跨 3 个 AZ)  |
                  +----+-----+-----+--+
                       |     |     |
  Region ap-xxx-1      |     |     |
 +---------------------|-----|-----|---------------------+
 |  AZ-a               |  AZ-b     |  AZ-c               |
 | +-----------------+ | +-------+ | +-----------------+ |
 | | public subnet   | | | pub.  | | | public subnet   | |
 | |  NAT GW (a)     | | | NAT(b)| | |  NAT GW (c)     | |
 | +-----------------+ | +-------+ | +-----------------+ |
 | +-----------------+ | +-------+ | +-----------------+ |
 | | private subnet  | | | priv. | | | private subnet  | |
 | |  App (ASG)      | | | App   | | |  App (ASG)      | |
 | +-----------------+ | +-------+ | +-----------------+ |
 | +-----------------+ | +-------+ | +-----------------+ |
 | | db subnet       | | | db    | | | db subnet       | |
 | |  DB primary     |<->| standby| | | (可选第三副本)  | |
 | +-----------------+ | +-------+ | +-----------------+ |
 +-------------------------------------------------------+
   S3 / DynamoDB / EFS(Regional)：服务自身跨 AZ，无需自建
```

要点：每个 AZ 内有自己的 public / private / db 子网与 NAT Gateway；ASG 与 ALB 横跨所有 AZ；数据库通过 Multi-AZ 在 AZ 间做同步复制。

## 常用服务的 Multi-AZ 表现

| 组件 | 与 AZ 的关系 | 要点 |
| --- | --- | --- |
| VPC 子网 | 一个子网只属于一个 AZ | 在不同 AZ 各建子网；容量要大到在故障期间也够用 |
| EC2 Auto Scaling | 指定多个 AZ 的子网后，实例分布到多个 AZ | 在 AZ 受损时可在其他 AZ 替换实例 |
| ELB | 启用某个 AZ 才会在该 AZ 创建节点 | ALB 要求至少启用两个 AZ；已注册但未启用 AZ 的目标收不到流量 |
| ELB 跨区负载均衡 | 开启后每个节点向所有已启用 AZ 的目标分发 | ALB 在负载均衡器层面始终开启，目标组层面可关闭；NLB 与 GWLB 默认关闭；CLB 经 API/CLI 创建默认关闭，控制台创建默认勾选 |
| RDS Multi-AZ | 提供备用副本做故障转移 | Multi-AZ DB instance 部署有一个不处理读流量的备用；Multi-AZ DB cluster 部署有两个备用且可处理读流量 |
| NAT Gateway | 传统 NAT Gateway 建在某个子网（因此属于某个 AZ） | 建议每个 AZ 一个，各 AZ 的路由表指向本 AZ 的 NAT；也存在可自动多 AZ 扩展的 Regional NAT gateway（详见官方页面，待核实具体行为） |
| EBS | 默认数据存放在单个 AZ；卷与实例必须在同一 AZ | 官方页面还提到可创建在两个 AZ 间同步复制的 multi-AZ 卷（细节待核实）；否则需自行用快照等方式跨 AZ |
| EFS | Regional 文件系统数据冗余存放在多个 AZ；One Zone 只在单个 AZ | One Zone 对 AZ 丢失不具备韧性 |
| S3 | S3 Standard 等多数存储类在至少三个 AZ 冗余存放；One Zone-IA 只存放在单个 AZ | Standard 系列设计上可承受整个 AZ 丢失 |

## 静态稳定性与故障隔离边界

- **故障隔离边界**：AWS 用 AZ、Region、控制面与数据面等边界限制故障影响范围，并据此构建「zonal / Regional / global」服务。应用应清楚自己依赖的每个服务属于哪一类。
- **静态稳定性（static stability）**：系统在依赖受损时仍能继续工作，因为事先已做好准备，不需要在故障发生时再启动或重新配置资源。
- **控制面与数据面**：控制面负责变更（如启动实例、分配网卡、写入安全组规则），数据面负责让已运行的资源持续工作（转发包、读写 EBS）。数据面更简单，可用性目标更高。恢复路径上尽量只依赖数据面，不依赖控制面。
- **AZ 级的做法**
  - 主动-主动：无状态集群用 Auto Scaling 横跨至少三个 AZ，并预留足够余量，让剩下的 AZ 能承担全部负载。Builders' Library 的例子是三个 AZ 超配 50%，即每个 AZ 约运行在压测容量的 66%。
  - 主动-备用：在另一个 AZ 保持温备节点（如 RDS），故障时提升备用节点，而不是临时再创建新资源。
- **Zonal 设计的取舍**：区域型服务逐层互相调用时，避开受损 AZ 的概率会逐层下降；zonal 设计让流量留在单个 AZ 内。这也是 NAT Gateway 设计为 zonal 资源的原因之一。代价是复杂度更高，例如要管理多个 NAT Gateway 与路由表。

## 最佳实践

### 安全与合规
- 选择 Region 前先与业务/合规确认数据驻留要求，因为资源不会自动跨 Region 复制，数据是否出境完全由你的配置决定。
- 对不需要使用的 opt-in Region 保持禁用，减少攻击面与审计范围。
- 工作负载优先放在 private 子网，需要出网时用 NAT 设备；官方在子网安全章节中明确推荐此做法。
- 多 Region 时按需决定密钥策略：Region 内数据用 Region 级密钥，跨 Region 复制的数据可考虑 KMS multi-Region keys。

### 高可用
- 生产工作负载至少部署在一个 Region 的两个及以上 AZ，这是 Well-Architected 对「部署到多个位置」的明确建议，单 AZ 生产被列为反模式。
- 计算（EC2、Fargate、VPC 内的 Lambda）都要横跨多个 AZ，并用 Auto Scaling / ECS / EKS 在其他 AZ 自动替换。
- 前面放 ALB 或 NLB，并在每个启用的 AZ 内都注册目标，这样 AZ 受损时流量能转移到健康 AZ；若关闭跨区负载均衡，应配合 ARC zonal shift。
- 数据层按服务特性启用 Multi-AZ：RDS、Redshift、ElastiCache 需要显式开启；S3、EFS（Regional）、Aurora、DynamoDB、SQS、Kinesis Data Streams 默认多 AZ。
- 对高持久性数据避免使用 One Zone 类配置。
- 每个 AZ 部署一个 NAT Gateway，并让该 AZ 的私有路由指向它，这样一个 AZ 故障不会连带影响其他 AZ 的出网。
- 按静态稳定性预留容量，使故障时无需新建资源即可承接负载。
- 只有业务要求超过单 Region 能给出的可用性时才做多 Region，并确保每个 Region 都能独立运行；跨 Region 依赖会削弱可靠性。

### 性能
- 选离主要用户近的 Region；需要个位数毫秒级延迟时考虑 Local Zone，面向 5G 设备可考虑 Wavelength，需要本地处理则考虑 Outposts。
- 同一 Region 的 AZ 之间延迟低，多数工作负载可做同步复制而不明显影响体验；需要紧邻的组件可放同一 AZ，但要权衡韧性。
- 启动首批实例时让 EC2 自己选 AZ，利用其对健康与容量的判断。
- 多 AZ 部署还能增加可用的实例库存，降低 InsufficientCapacityException 的概率。

### 成本
- 跨 AZ 流量通常会计费，设计时尽量让调用链留在同一 AZ 内（如开启 ELB 跨区会带来跨 AZ 流量，需权衡）；具体计价请查阅官方价格页（待核实）。
- NAT Gateway 每个 AZ 一个会增加固定成本，需在高可用与成本之间取舍；非生产环境可评估是否简化。
- 在多 Region 灾备中，可用 pilot light 或 warm standby 把备用 Region 的变动规模组件缩到最小。
- 选 Region 时对比服务可用性与价格，价格因 Region 而异。

### 运维监控
- 用 IaC（CloudFormation / StackSets）保证多 AZ、多 Region 配置一致，并用漂移检测发现不一致。
- 跨账号沟通 AZ 时统一使用 AZ ID，而不是 AZ 名称。
- 为 DNS 故障转移记录设置较短的 TTL（官方示例为 60 秒或更短），避免缓存拖慢恢复。
- 用 Route 53 健康检查与 ARC 做路由与 zonal shift，并定期演练 AZ 故障。
- 熟悉每个托管服务用户指南中对多 AZ 行为的说明，不要凭印象假设。

## 常见坑与限制

- **AZ 名称不是全局一致的**：同名 AZ 在不同账号可能是不同物理位置，跨账号共享资源时必须用 AZ ID。
- **子网不能跨 AZ**：想用多个 AZ，就必须建多个子网；若某 AZ 没有子网，则无法在该 AZ 启动实例。
- **EBS 卷与实例必须同 AZ**：默认单 AZ 存放，跨 AZ 需要自行迁移数据。
- **ELB 只会向已启用的 AZ 发流量**：在 AZ 里注册了目标但没启用该 AZ，目标收不到流量。
- **关闭跨区负载均衡时流量可能不均**：每个节点只在本 AZ 内分发，AZ 之间目标数量不一致时，单个目标分到的比例会不同。
- **单 AZ 的 NAT Gateway 是单点**：所有 AZ 的私有路由都指向同一个 NAT，会让 NAT 所在 AZ 的故障波及其他 AZ。
- **One Zone 类存储不抗 AZ 丢失**：EFS One Zone 与 S3 One Zone-IA 只在单个 AZ 内冗余。
- **Region 不会自动复制资源**：多 Region 需要自己复制 VPC、计算与数据，并管理一致性。
- **opt-in Region 需要先启用**：新近推出的 Region 默认不可用，启用前无法创建资源。
- **并非所有 Region/AZ 都有同样的能力**：例如 Wavelength 不是每个 Region 都有；One Zone 文件系统只在部分 AZ 可用；官方页面还提到较新账号在 `us-west-1` 只能访问两个 AZ。AZ 数量因 Region 而异（us-east-1 页面列出 6 个，多数 Region 为 3 个）。

## 选型与对比

### Multi-AZ vs Multi-Region

| 维度 | Multi-AZ | Multi-Region |
| --- | --- | --- |
| 防御范围 | 机房/AZ 级故障 | Region 级故障、地缘/合规分布 |
| 复制方式 | 多数托管服务同步复制、网络低延迟 | 通常异步复制，需指定主 Region（DynamoDB global tables 可多写） |
| 复杂度与成本 | 较低 | 高：要复制全套基础设施和数据 |
| 适用 | 绝大多数生产系统的起点 | 极高韧性要求或需要就近服务全球用户 |

官方建议先评估 Multi-AZ 是否足以满足业务目标；「本可用 Multi-AZ 却上了 Multi-Region」被列为反模式。即使不做多 Region 高可用，也可把多 Region 用于灾备。

### AZ 名称 vs AZ ID

| 维度 | AZ 名称（`us-east-1a`） | AZ ID（`use1-az1`） |
| --- | --- | --- |
| 跨账号一致性 | 不一致（随机映射） | 一致 |
| 适合场景 | 账号内部的日常引用 | RAM 共享、跨账号网络对齐、查某服务支持哪些 AZ |

### Region vs Local Zone

| 维度 | Region 内 AZ | Local Zone |
| --- | --- | --- |
| 定位 | 完整的高可用基础单元 | Region 的延伸，靠近终端用户 |
| 启用 | 默认可用（opt-in Region 除外） | 需先启用并创建子网 |
| 适合 | 通用生产工作负载 | 对延迟敏感、需要靠近特定城市用户的场景 |
| 服务范围 | 完整 | 仅部分服务（具体以 Local Zones 文档为准，待核实） |

## SAA 考点速记

1. 一个 Region 由多个（至少三个）相互隔离的 AZ 组成，AZ 之间低延迟、专用光纤互联；Region 之间相互隔离，资源不会自动跨 Region 复制。
2. 子网只能属于一个 AZ，要多 AZ 就要建多个子网；跨 AZ 高可用从「每个 AZ 一个子网」开始。
3. AZ 名称在不同账号可能映射到不同物理 AZ，要在账号间对齐就用 AZ ID（RAM 共享子网的典型场景）。
4. ALB 至少需要启用两个 AZ；ALB 跨区负载均衡默认开启，NLB/GWLB 默认关闭。
5. RDS Multi-AZ 的备用实例用于故障转移，Multi-AZ DB instance 的备用不服务读流量；读扩展用 Read Replica，不要和 Multi-AZ 混淆。
6. NAT Gateway 属于单个 AZ，每个 AZ 各建一个并配置各自的路由，才能避免单点。
7. EBS 卷在单个 AZ 且只能挂到同 AZ 的实例；S3 Standard、Regional EFS 默认跨多个 AZ，One Zone 类不抗 AZ 丢失。
8. 静态稳定性：事先预留容量、故障时不依赖控制面，三 AZ 时超配约 50% 可在一个 AZ 丢失后仍承接全部负载。

## 参考文档

- [Regions and Zones（EC2 用户指南）](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/using-regions-availability-zones.html)
- [AWS Global Infrastructure：Regions & AZs](https://aws.amazon.com/about-aws/global-infrastructure/regions_az/)
- [AWS Regions（Regions and Availability Zones User Guide）](https://docs.aws.amazon.com/global-infrastructure/latest/regions/aws-regions.html)
- [Availability Zone IDs for your AWS resources（AWS RAM）](https://docs.aws.amazon.com/ram/latest/userguide/working-with-az-ids.html)
- [Subnets for your VPC](https://docs.aws.amazon.com/vpc/latest/userguide/configure-subnets.html)
- [NAT gateways（VPC 用户指南）](https://docs.aws.amazon.com/vpc/latest/userguide/vpc-nat-gateway.html)
- [How Elastic Load Balancing works](https://docs.aws.amazon.com/elasticloadbalancing/latest/userguide/how-elastic-load-balancing-works.html)
- [Configuring and managing a Multi-AZ deployment for Amazon RDS](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/Concepts.MultiAZ.html)
- [REL10-BP01 Deploy the workload to multiple locations（Well-Architected 可靠性支柱）](https://docs.aws.amazon.com/wellarchitected/latest/reliability-pillar/rel_fault_isolation_multiaz_region_system.html)
- [AWS Fault Isolation Boundaries（白皮书，仅读到摘要与简介）](https://docs.aws.amazon.com/whitepapers/latest/aws-fault-isolation-boundaries/abstract-and-introduction.html)
- [Static stability using Availability Zones（Builders' Library）](https://builder.aws.com/content/3K9SiqiJ369TGkkGzqPM95BuYWI/static-stability-using-availability-zones)
- [Amazon EBS volumes](https://docs.aws.amazon.com/ebs/latest/userguide/ebs-volumes.html)
- [Features of Amazon EFS](https://docs.aws.amazon.com/efs/latest/ug/features.html)
- [Data protection in Amazon S3](https://docs.aws.amazon.com/AmazonS3/latest/userguide/DataDurability.html)
