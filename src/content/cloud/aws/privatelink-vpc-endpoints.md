---
title: 'AWS PrivateLink 与 VPC Endpoints 功能介绍与最佳实践'
description: '梳理 Gateway Endpoint、Interface Endpoint、GWLB Endpoint、Endpoint Service、Endpoint Policy 与 Private DNS 的用法、典型架构、最佳实践与 SAA 考点。'
pubDate: '2026-12-02'
draft: true
---

## 概述

**AWS PrivateLink** 让你的 VPC 以私有 IP 的方式访问其他 VPC、AWS 服务或合作伙伴 / 自建服务，就像这些服务部署在自己的 VPC 里一样。访问路径上不需要 Internet Gateway、NAT 设备、公网 IP，也不需要 Direct Connect 或 Site-to-Site VPN。因此你可以精确控制「VPC 里能到达哪些 API、服务和资源」。

要点：

- **VPC Endpoint** 是消费者（consumer）侧创建的入口；**Endpoint Service** 是提供者（provider）侧发布服务的对象。
- VPC Endpoint 有多种类型：`Interface`、`GatewayLoadBalancer`、`Resource`、`Tunnel`、`Service network`，以及特殊的 `Gateway`。
- **Gateway Endpoint 不使用 PrivateLink**，只服务于 S3 和 DynamoDB；其余类型才是 PrivateLink 技术。
- 本文聚焦 SAA 常考的 Gateway / Interface / GWLB Endpoint 和 Endpoint Service；Resource、Tunnel、Service network（VPC Lattice）只在表里点到。
- 管理方式：控制台、AWS CLI（`aws ec2 ...`）、CloudFormation、SDK、Query API。PrivateLink 的 API 属于 EC2 API。

## 核心概念

| 概念 | 说明 |
| --- | --- |
| Service provider | 服务的拥有者，可以是 AWS、AWS Partner 或其他账号；服务可托管在 EC2 或本地 |
| Service consumer | 服务的使用者，从 VPC 或本地网络访问 |
| Endpoint Service | 提供者创建，必须指定负载均衡器作为前端；默认不对任何消费者开放，需显式授权 principal |
| VPC Endpoint | 消费者创建，用来连接 Endpoint Service、资源或 service network |
| Endpoint network interface | 每个所选子网里创建一个由请求方管理（requester-managed）的 ENI，是流量入口 |
| Endpoint policy | 挂在 Endpoint 上的 IAM 资源策略，决定哪些 principal 能通过该 Endpoint 访问服务 |
| Private DNS | 让你继续使用服务原有的公网域名，却解析到 Endpoint ENI 的私有 IP |

### Gateway Endpoint 与 Interface Endpoint 的区别

| 维度 | Gateway Endpoint | Interface Endpoint |
| --- | --- | --- |
| 支持的服务 | 仅 S3、DynamoDB | 众多 AWS 服务、自建 / 合作伙伴 Endpoint Service（S3、DynamoDB 也支持） |
| 是否使用 PrivateLink | 否 | 是 |
| 实现方式 | 路由表中加一条目标为 Endpoint 的路由（目的地是服务的 prefix list） | 子网内创建 ENI，分配私有 IP，靠 DNS 解析到该 IP |
| 费用 | 官方文档：无额外费用 | 按 AZ 的小时数 + 数据处理量计费 |
| 安全组 | 不挂在 Endpoint 上；但实例的安全组出站规则需放行服务（可引用 prefix list） | 安全组挂在 Endpoint ENI 上，需放行来自客户端的流量 |
| 来自本地、跨 Region 对等 VPC、Transit Gateway 的访问 | 不支持 | 支持（S3 / DynamoDB 文档明确要求此场景用 Interface Endpoint） |
| 作用范围 | 仅创建它的 Region | 可在子网中创建，部分服务支持跨 Region Endpoint |
| Endpoint policy | 支持（Principal 必须是 `*`） | 服务支持时可用 |

### 其他 Endpoint 类型速览

| 类型 | 用途 |
| --- | --- |
| `GatewayLoadBalancer` | 把流量送到一组虚拟设备（防火墙、IDS 等），通过路由表指向 |
| `Resource` | 直接访问另一个 VPC / 本地的某个资源（数据库、EC2、IP、域名目标），无需负载均衡器 |
| `Tunnel` | 访问共享的网段（CIDR 列表），流量需用 GENEVE 封装 |
| `Service network` | 一个 Endpoint 访问 service network 里关联的多个服务和资源 |

## 常用功能

### 1. Gateway Endpoint：S3 / DynamoDB

- **做什么**：让私有子网无需 IGW / NAT 就能访问同 Region 的 S3 或 DynamoDB。
- **典型用法**：创建 Endpoint 时选择路由表，AWS 自动在这些路由表中加入「prefix list → Endpoint」路由；关联了这些路由表的子网里的所有实例自动走 Endpoint。
- **控制台选择**：S3 通用桶选 `com.amazonaws.<region>.s3`，目录桶（S3 Express）选 `com.amazonaws.<region>.s3express`；DynamoDB 选 `com.amazonaws.<region>.dynamodb`。
- **注意点**：
  - 路由遵循最长前缀匹配：同 Region 的服务流量优先走 Endpoint 路由，即使存在 `0.0.0.0/0 → IGW`；其他 Region 的 S3 / DynamoDB 仍走 IGW（prefix list 是 Region 级的）。
  - 同一路由表中，同一服务只能有一条 Endpoint 路由。
  - Endpoint 路由由系统管理，只能通过关联 / 取消关联路由表增删。
  - 创建或修改 Endpoint 会切换网络路径并断开已有 TCP 连接，源 IP 也从公网地址变为 VPC 私有地址，应用要能自动重连。
  - 实例的安全组出站规则要放行服务（可引用 prefix list）；NACL 不能引用 prefix list，只能写具体 CIDR。
  - 使用 Amazon DNS 时，VPC 需开启 DNS hostnames 和 DNS resolution。
  - DynamoDB Gateway Endpoint 文档注明只支持 IPv4；S3 Gateway Endpoint 可选 IPv4 / IPv6 / Dualstack 的 IP 地址类型。

### 2. Interface Endpoint（访问 AWS 服务）

- **做什么**：在你选定的每个子网里创建 ENI，用私有 IP 访问 AWS 服务的 API。
- **典型用法**：为 CloudWatch、SQS、SSM 等服务创建 Endpoint，开启 Private DNS，应用代码无需修改。
- **注意点**：
  - 每个 AZ 只能选一个子网。
  - 可以自己指定 ENI 的 IP，但子网 CIDR 的前 4 个和最后 1 个地址是保留的，不能用。
  - Endpoint ENI 的 IP 在 Endpoint 生命周期内不会变。
  - 创建时默认关联 VPC 的默认安全组，应当换成专用安全组。
  - Interface Endpoint 不响应 ping，可以用 `nc`、`nmap` 测试。
  - 共享给你的子网里不能创建、修改、删除 VPC Endpoint。
  - AWS 服务自动接受连接请求，且服务端不能通过 Endpoint 反向发起请求。

```bash
# 创建 Interface Endpoint（命令名来自官方文档，参数按需填写）
aws ec2 create-vpc-endpoint \
  --vpc-endpoint-type Interface \
  --vpc-id vpc-xxxx \
  --service-name com.amazonaws.us-east-2.monitoring \
  --subnet-ids subnet-aaaa subnet-bbbb \
  --security-group-ids sg-xxxx

# 查看 Endpoint 的 DNS 条目
aws ec2 describe-vpc-endpoints --vpc-endpoint-id vpce-xxxx --query VpcEndpoints[*].DnsEntries
```

### 3. Private DNS（消费者侧）

- **做什么**：开启后，AWS 为你创建一个隐藏的、由 AWS 管理的私有托管区，把服务的默认公网域名解析为 Endpoint ENI 的私有 IP。已有应用（包括 SDK）继续使用公网 Regional 域名，却走 PrivateLink。
- **前提**：VPC 同时开启 DNS hostnames 和 DNS resolution。
- **Endpoint 自带的 DNS 名**：Regional 名 `endpoint_id.service_id.region.vpce.amazonaws.com`，以及按 AZ 的 zonal 名。这些记录是公开可解析的，但从 VPC 外解析到的仍是私有 IP，所以没有 VPC 访问权限就用不了。
- **S3 的特殊场景**：同时建了 Gateway 和 Interface Endpoint 时，若只开普通 Private DNS，VPC 内的流量也会走 Interface Endpoint（要付费）。勾选「Enable private DNS only for inbound endpoint」后，本地网络经 Route 53 Resolver inbound endpoint 走 Interface Endpoint，VPC 内仍走免费的 Gateway Endpoint。该选项要求 VPC 里已有 S3 Gateway Endpoint，否则创建报错。
- **本地网络**：Route 53 Resolver 不能从 VPC 外直接使用，本地要通过 Resolver Endpoint / Rule 解析。

### 4. Endpoint Policy

- **做什么**：附加在 Endpoint 上的 IAM 资源策略，限制「通过这个 Endpoint 能做什么」。
- **默认策略**：Allow `*` principal、`*` action、`*` resource（完全放开）。
- **规则要点**：
  - 必须包含 `Principal` 元素；大小上限 20,480 字符（含空白）。
  - 一个 Endpoint 只能挂一份策略；更新后可能需要几分钟生效。
  - 它不会覆盖或替代 IAM 身份策略和资源策略（如 S3 bucket policy），多层策略取交集的思路来评估。
  - Gateway Endpoint 的 `Principal` 必须写 `*`，要限制主体需用 `aws:PrincipalArn` 条件键；写成 `"AWS": "account_id"` 只授予该账号的 root 用户。
  - 并非所有服务都支持 Endpoint policy，不支持的服务默认全放开；为非 AWS 服务的 Endpoint Service 创建 Endpoint 时同样是完全访问。
  - 不能对 `aws:PrincipalAccount`、`aws:SourceVpc` 这类系统生成标识的条件键使用通配符或数值运算符。
- **S3 示例思路**：只允许访问指定桶；或用 `aws:PrincipalArn` 只允许某个角色。
- **反向控制（桶侧）**：在 bucket policy 里用 `aws:sourceVpce` 或 `aws:sourceVpc` 做 Deny。注意走 Endpoint 的请求不能用 `aws:SourceIp`，应改用 `aws:VpcSourceIp`；这类 Deny 策略也会挡住控制台访问。

### 5. Gateway Load Balancer Endpoint

- **做什么**：把流量透明地送入一组网络虚拟设备（防火墙、入侵检测等）做检查，再送回。
- **典型用法**：提供者用 GWLB 创建 Endpoint Service；消费者在自己 VPC 里创建 GWLB Endpoint，并用路由表把流量指向它：
  - IGW 边缘路由表：目的地为应用子网 CIDR，目标是 GWLB Endpoint。
  - 应用子网路由表：`0.0.0.0/0`（及 `::/0`）指向 GWLB Endpoint。
  - GWLB Endpoint 所在子网路由表：检查后的出站流量送往 IGW。
- **注意点**：使用 GWLB Endpoint 作为路由目标时，目的地不能是 prefix list；GWLB Endpoint 不支持 Private DNS 名；按 AZ 的小时数和数据处理量计费。

### 6. Endpoint Service（提供者侧）

- **做什么**：把你的服务（通常在 NLB 后面）发布给其他 VPC / 账号。
- **典型流程**：
  1. 创建 NLB（或 GWLB）作为前端，目标注册你的服务实例。
  2. 创建 Endpoint Service 并关联该负载均衡器。
  3. 在 Allow principals 里添加允许的 principal（账号 root、角色、用户 ARN，或 `*`）。
  4. 设置是否需要人工接受（Acceptance required）。
  5. 把 service name 告诉消费者；消费者创建 Interface Endpoint 发起连接请求。
- **接受 / 拒绝**：状态可能是 `PendingAcceptance`、`Pending`、`Available`、`Rejected`、`Expired`、`Failed` 等。提供者可通过控制台或 CLI 操作：

```bash
aws ec2 modify-vpc-endpoint-service-permissions --service-id vpce-svc-xxxx \
  --add-allowed-principals arn:aws:iam::111122223333:root
aws ec2 accept-vpc-endpoint-connections --service-id vpce-svc-xxxx --vpc-endpoint-ids vpce-xxxx
aws ec2 reject-vpc-endpoint-connections --service-id vpce-svc-xxxx --vpc-endpoint-ids vpce-xxxx
```

- **注意点**：
  - 如果允许所有人（`*`）且自动接受所有请求，你的负载均衡器等同于公开，即使它没有公网 IP。
  - 移除权限不影响已经被接受的现有连接。
  - 要解除负载均衡器的关联，必须先没有 Endpoint 连接；至少保留一个负载均衡器。
  - 给 NLB 新启用一个 AZ 后，还需要在 Endpoint Service 上启用该 AZ，并等几分钟。
  - 想让 IPv6 消费者接入，NLB 必须是 dualstack，后端目标不必支持 IPv6。

### 7. 提供者的 Private DNS 名

- **做什么**：提供者可给 Endpoint Service 关联一个私有 DNS 名（如服务原有公网域名），消费者开启 Private DNS 后无需改应用。
- **机制**：消费者建 Endpoint 时，AWS 在其 VPC 关联一个私有托管区，里面一条 CNAME 把该域名映射到 Endpoint 的 Regional DNS 名。
- **前提**：必须先通过域名所有权验证，即在公网 DNS 添加官方给出的 TXT 记录（`Name` / `Value` 可用 `describe-vpc-endpoint-service-configurations` 查询），状态变为 verified 后才可用。
- **限制**：一个 Endpoint Service 只能有一个私有 DNS 名；域名需小写，可用通配符；GWLB Endpoint 不支持私有 DNS 名；验证状态变化后新连接请求会被拒，已有连接不受影响。
- 也可用 Route 53 做 split-horizon DNS：同一域名在消费者 VPC 内解析到 Endpoint 私有 IP，其他地方仍解析公网。

### 8. 跨 Region 访问

提供者可在一个 Region 托管服务并让它在一组受支持的 Region 可用，消费者创建 Endpoint 时选择 service Region。文档建议尽量使用同 Region 访问（延迟和成本更低），提供者高可用至少用两个 AZ；PrivateLink 管理 AZ 间的故障转移，但不管理跨 Region 故障转移。

## 典型架构

### 私有子网访问 S3（Gateway Endpoint）

```text
VPC (us-east-1)
+--------------------------------------------------+
|  Private Subnet                                  |
|  +-----------+                                   |
|  |  EC2/ECS  |                                   |
|  +-----+-----+                                   |
|        | 目的地: S3 prefix list (pl-xxxx)        |
|        v                                         |
|  Route Table:                                    |
|    10.0.0.0/16   -> local                        |
|    pl-xxxx (S3)  -> vpce-xxxx  (Gateway Endpoint)|
+--------+-----------------------------------------+
         | 走 AWS 网络，无需 IGW / NAT
         v
   Amazon S3 (同 Region)   <-- bucket policy: aws:sourceVpce 限制来源
```

### 跨 VPC / 跨账号暴露服务（Endpoint Service）

```text
 Provider 账号 / VPC                     Consumer 账号 / VPC
+-----------------------------+        +-----------------------------+
| 服务实例 (多 AZ)            |        |  应用 (私有子网)            |
|   ^                         |        |    |                        |
|   |                         |        |    v  (Private DNS / DNS)   |
| NLB (多 AZ)                 |        |  Endpoint ENI (每 AZ 一个)  |
|   ^                         |        |  + 安全组 + Endpoint policy |
|   |                         |        |    |                        |
| Endpoint Service            | <------+----+  连接请求              |
|  - Allow principals         |  PrivateLink                         |
|  - Acceptance required      |  (流量不经公网)                      |
+-----------------------------+        +-----------------------------+
   提供者接受 / 拒绝连接请求；消费者通过 service name 发起连接
```

### 流量检查（GWLB Endpoint）

```text
Internet --> IGW --(边缘路由)--> GWLB Endpoint --> GWLB --> 安全设备群
                                      ^                        |
                                      +------- 检查后返回 -----+
                                      |
                                      v
                                 应用子网 (0.0.0.0/0 -> GWLB Endpoint)
```

## 最佳实践

### 安全

- **给 Endpoint 配专用安全组，只放行需要的客户端和端口**：Interface Endpoint 默认会挂 VPC 默认安全组，范围往往过宽。
- **用 Endpoint policy 收窄访问范围**：默认策略是完全放开，应限定到需要的桶、表、角色或账号。
- **S3 / DynamoDB 资源侧叠加 `aws:sourceVpce` / `aws:sourceVpc` 条件**：形成「只能经指定 Endpoint 访问」的数据边界；注意这会阻断控制台访问。
- **Endpoint Service 只授权可信 principal，并开启人工接受**：避免 `*` 加自动接受造成事实上的公开。
- **在服务依赖 S3 的场景里放行必要的桶**：例如 AWS 服务需要下载代理、写日志到特定桶，Endpoint policy 要允许 `s3:GetObject` 等必要动作。

### 高可用

- **Interface Endpoint 至少配置两个 AZ，并让客户端资源分布在这些 AZ**：官方对生产环境的建议；单 AZ 受损时其他 AZ 的资源会失去访问。
- **开启 Private DNS，并使用服务的 Regional 域名**：这样 AWS 会在健康的 ENI 间轮询解析。
- **提供者的 NLB 至少启用两个 AZ，各 AZ 部署后端实例**：跨 AZ 负载均衡只是替代方案，且该 AZ 故障时消费者会失去访问，还有 EC2 数据传输费用。
- **跨 Region 访问不做自动 Region 级故障转移**：需要时在多个 Region 各部署服务并自行规划切换。

### 性能

- **需要保持流量在同 AZ 时使用 zonal DNS 名或 ENI IP**：减少跨 AZ 路径。
- **了解带宽与 MTU**：每个 VPC Endpoint 默认每 AZ 最高 10 Gbps，自动扩展到 100 Gbps；MTU 为 8500 字节，更大的包会被丢弃；不支持 PMTUD。
- **同 Region 访问优先**：跨 Region 的延迟和成本都更高。

### 成本

- **S3 / DynamoDB 优先用 Gateway Endpoint**：官方文档说明无额外费用，还能省掉 NAT 的数据处理。
- **同时需要本地访问时，用「只对 inbound Resolver endpoint 启用 Private DNS」**：只为 Gateway Endpoint 无法承载的流量付 Interface Endpoint 费用。
- **只在需要的 AZ 创建 Interface Endpoint，并清理不用的 Endpoint**：计费按每个 AZ 每小时。
- **避免不必要的跨 AZ / 跨 Region 路径**：额外产生数据传输成本。

### 运维监控

- **用 IaC（CloudFormation）管理 Endpoint、Endpoint Service 及权限**：配置可复现、可审计。
- **提供者开启事件通知**：连接请求被接受 / 拒绝等事件可通知，便于审批流程。
- **用 CloudTrail 审计**：DynamoDB 经 Gateway Endpoint 的请求日志会包含 Endpoint ID 和 VPC 私有 IP。
- **关注配额**：见下文；调用量大时注意 EC2 API 在账号和组织两个层面的限流（`RequestLimitExceeded`）。
- **变更 Endpoint 选在业务低峰**：创建或修改 Gateway Endpoint 会断开已有连接。

## 常见坑与限制

| 现象 | 原因 / 说明 |
| --- | --- |
| 本地、VPN、Direct Connect、Transit Gateway、其他 Region 的对等 VPC 无法经 Gateway Endpoint 访问 S3 / DynamoDB | Gateway Endpoint 不能延伸出 VPC；这些场景用 Interface Endpoint |
| Gateway Endpoint 访问不了其他 Region 的 S3 | Endpoint 只在创建它的 Region 有效，prefix list 是 Region 级 |
| 子网用了 Endpoint 但没生效 | 子网所用路由表没有关联到该 Endpoint，则仍走公网服务端点 |
| 已有连接中断 | 创建 / 修改 Gateway Endpoint 会切路由并断开 TCP 连接 |
| 用了 `aws:SourceIp` 条件却失效 | 经 VPC Endpoint 的请求不适用，应用 `aws:VpcSourceIp` 或 `aws:sourceVpce` |
| bucket policy 的 Deny 让控制台也访问不了 | 示例策略明确提示会阻断控制台访问 |
| 开了 Private DNS 却不生效 | 检查 VPC 是否同时开启 DNS hostnames 与 DNS resolution；使用自建 DNS 时需确保解析正确 |
| 无法 ping Interface Endpoint | Endpoint 不响应 ICMP ping |
| Gateway Endpoint 删不掉 | 文档：启用了 private DNS 时不能删除 |
| 在共享子网里建不了 Endpoint | 共享子网内不能创建 / 管理 VPC Endpoint |
| GWLB Endpoint 路由配置失败 | 目的地不能用 prefix list；GWLB Endpoint 不支持 Private DNS 名 |
| 跨 Region 访问受限 | 部分 AZ 不支持，NLB 若自定义了 TCP idle timeout 也不支持，且不支持 UDP 分片 |
| 大包丢失 | MTU 8500，不支持 PMTUD，Endpoint 对所有包做 MSS clamping |

**默认配额（来自官方 quotas 页，可调整性按页面）**：

| 项目 | 默认值 | 可调整 |
| --- | --- | --- |
| 每 VPC 的 Interface + GWLB Endpoint 总数 | 50 | 是 |
| 每 Region 的 Gateway Endpoint 数 | 20（每 VPC 上限 255） | 是 |
| 每 VPC 的 Resource Endpoint | 200 | 是 |
| 每 VPC 的 Service network Endpoint | 50 | 是 |
| 每份 Endpoint policy 字符数 | 20,480 | 否 |

## 选型与对比

### Gateway Endpoint vs Interface Endpoint vs NAT Gateway（访问 S3 / DynamoDB 等）

| 维度 | Gateway Endpoint | Interface Endpoint | NAT Gateway |
| --- | --- | --- | --- |
| 适用目标 | 仅 S3、DynamoDB | 多种 AWS 服务和 Endpoint Service | 通用的公网出口（经 IGW） |
| 路径 | 路由表 → Endpoint | DNS → 私有 ENI | 路由表 → NAT → IGW |
| 是否需要 IGW / NAT | 否 | 否 | 需要（并要放在公有子网） |
| 本地 / TGW / 跨 Region 对等访问 | 不支持 | 支持 | 不适用（出站互联网方案） |
| 费用 | 无额外费用（官方文档） | 小时费 + 数据处理 | 本文未核实，见 VPC 定价页（待核实） |
| 访问控制 | Endpoint policy、路由表、SG / NACL 放行 | Endpoint policy、SG | SG / NACL |

### PrivateLink vs VPC Peering vs Transit Gateway

| 维度 | PrivateLink | VPC Peering | Transit Gateway |
| --- | --- | --- | --- |
| 暴露粒度 | 单个服务 / 资源（消费者通过 Endpoint 发起） | 整个网络段互通（待核实） | 多 VPC / 本地的网络中枢（待核实） |
| 方向 | 消费者发起，服务端不能反向发起 | 双向（待核实） | 双向（待核实） |
| CIDR 重叠 | 官方概念页强调以私有 IP 访问，不要求网络互通；是否允许重叠本文未核实（待核实） | 需要考虑（待核实） | 需要考虑（待核实） |
| 典型场景 | SaaS / 共享服务发布、跨账号访问单个服务 | 少量 VPC 全面互通 | 大量 VPC 与本地的星型互联 |

> 选型口诀：只想把「一个服务」安全地给别人用，选 PrivateLink；要网络整体互通，才考虑 Peering / Transit Gateway。对比表里标「待核实」的内容来自通用知识，本次未在 PrivateLink 文档中核实。

## SAA 考点速记

1. 私有子网要访问 S3 / DynamoDB 且不想走 NAT / 公网：用 **Gateway Endpoint**，官方文档说明无额外费用。
2. Gateway Endpoint 通过**路由表**（prefix list → Endpoint）生效，只有关联了的路由表对应子网才走它；Interface Endpoint 靠 **ENI + DNS**。
3. Gateway Endpoint 不能被本地网络（VPN / Direct Connect）、Transit Gateway、跨 Region 对等 VPC 使用；这些场景改用 **Interface Endpoint**（会产生费用）。
4. Interface Endpoint 按**每 AZ 每小时 + 每 GB 处理量**计费，生产环境至少配两个 AZ 并开启 **Private DNS**。
5. 限制 S3 只能从指定 VPC / Endpoint 访问：bucket policy 用 `aws:sourceVpce` 或 `aws:sourceVpc` 做 Deny；Endpoint policy 限制「通过该 Endpoint 能访问什么」，默认是全开放。
6. 把自己的服务发布给其他账号 / VPC，不暴露整个网络：**Endpoint Service（PrivateLink）+ NLB**，通过允许 principal 和接受 / 拒绝连接请求控制访问。
7. 把流量透明地引入第三方防火墙 / 检测设备：**Gateway Load Balancer + GWLB Endpoint**，通过路由表指向 Endpoint。
8. 经 Endpoint 的请求在 S3 侧看到的是 VPC 私有 IP，策略条件应使用 `aws:VpcSourceIp`，不是 `aws:SourceIp`。

## 参考文档

- https://docs.aws.amazon.com/vpc/latest/privatelink/what-is-privatelink.html
- https://docs.aws.amazon.com/vpc/latest/privatelink/concepts.html
- https://docs.aws.amazon.com/vpc/latest/privatelink/gateway-endpoints.html
- https://docs.aws.amazon.com/vpc/latest/privatelink/vpc-endpoints-s3.html
- https://docs.aws.amazon.com/vpc/latest/privatelink/vpc-endpoints-ddb.html
- https://docs.aws.amazon.com/vpc/latest/privatelink/vpce-interface.html
- https://docs.aws.amazon.com/vpc/latest/privatelink/privatelink-access-aws-services.html
- https://docs.aws.amazon.com/vpc/latest/privatelink/vpc-endpoints-access.html
- https://docs.aws.amazon.com/vpc/latest/privatelink/vpce-gateway-load-balancer.html
- https://docs.aws.amazon.com/vpc/latest/privatelink/privatelink-share-your-services.html
- https://docs.aws.amazon.com/vpc/latest/privatelink/configure-endpoint-service.html
- https://docs.aws.amazon.com/vpc/latest/privatelink/manage-dns-names.html
- https://docs.aws.amazon.com/vpc/latest/privatelink/vpc-limits-endpoints.html
- https://aws.amazon.com/privatelink/pricing/
