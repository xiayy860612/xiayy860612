---
title: 'Amazon VPC Lattice 功能介绍与最佳实践'
description: '梳理 Amazon VPC Lattice 的核心概念、常用功能（service network、listener 规则、auth policy、跨账号共享、可观测性）、典型架构、最佳实践与选型对比。'
pubDate: '2026-12-05'
---

## 概述

Amazon VPC Lattice 是全托管的**应用层网络（application networking）**服务，用来连接、保护和监控应用的服务（service）与资源（resource）。它可用于单个 VPC，也可跨多个 VPC、多个账号。

它主要解决的问题：

- 微服务分散在不同团队、不同账号、不同 VPC 时，服务到服务的连通、发现、鉴权、监控各自实现，复杂度高。
- 官方文档称其支持**重叠 CIDR**，因此不必为了互通而先规划不冲突的地址空间。
- 把「谁能调用谁」从网络层（路由 / 安全组）上移到应用层（IAM auth policy），并统一产生日志和指标。

文档中的角色分工（官方定义的三类角色，可以重叠）：

| 角色 | 典型身份 | 职责 |
| --- | --- | --- |
| Service network owner | 网络 / 云管理员 | 创建并共享 service network，设置粗粒度访问控制，管理 VPC 关联 |
| Service owner | 开发者 | 创建 service、定义路由规则、把 service 关联到 service network，设置细粒度访问控制 |
| Resource owner | 开发者 / DBA | 为数据库等资源创建 resource configuration 并设置访问 |

## 核心概念

| 概念 | 说明 |
| --- | --- |
| Service | 可独立部署的一个服务单元，由 listener、rule、target group 组成。可跑在 EC2、ECS/EKS/Fargate 或 Lambda 上 |
| Target group | 一组承载应用的目标。类似 ELB 的 target group，但**两者不可互换** |
| Listener | 按协议 + 端口监听请求，并转发到 target group |
| Rule | listener 的路由规则，含优先级、条件、动作；每个 listener 有一条不可带条件的默认规则 |
| Service network | 服务与资源配置的**逻辑边界**；同一 service network 内、被授权的客户端与服务才能互通 |
| Service directory | 本账号拥有或通过 AWS RAM 共享给本账号的所有 Lattice service 的注册表 |
| Auth policy | 附加在 service 或 service network 上的 IAM 风格策略 |
| Resource / Resource gateway / Resource configuration | 用于共享 RDS 数据库、IP、域名目标等非 HTTP 服务资源：resource gateway 是资源所在 VPC 的入口，resource configuration 是对资源（或资源组）的逻辑描述 |

Target group 支持的目标类型（创建后不可更改）：`INSTANCE`、`IP`、`LAMBDA`、`ALB`；ECS task 通过 `IP` 类型 target group 自动注册，EKS Pod 则通过 AWS Gateway API Controller 注册。支持的协议为 HTTP、HTTPS、TCP，端口 1-65535；TCP target group 只能配合 TLS listener 使用。

两种把客户端 VPC 接入 service network 的方式：

| 方式 | 特点 |
| --- | --- |
| Service network VPC association | 一个 VPC 通过关联只能连一个 service network；可在关联上挂 Security Group；流量走 Lattice 托管前缀列表对应的地址；经 VPC Peering / Transit Gateway 过来的流量**不能**用这种方式穿过 service network |
| VPC endpoint（type = service network，PrivateLink 技术） | 一个 VPC 可连多个 service network；使用 VPC 自己的 IP；VPC Peering、Transit Gateway、Direct Connect、VPN 过来的流量可经由它访问，是本地（on-premises）访问的途径 |

## 常用功能

### 1. Service network 与关联

- 做什么：创建 service network，把 service、resource configuration、VPC（或 service network endpoint）关联进来。
- 典型用法：平台团队统一建一个 service network，各业务账号把自己的 VPC 和 service 关联进去。
- 注意点：没有 VPC 关联（或 service network endpoint）与服务关联，客户端无法访问服务；删除 VPC 关联后，该 VPC 内的客户端无法再访问网络中的服务。

```bash
# 创建 service network（开启 IAM 鉴权）
aws vpc-lattice create-service-network --name my-network --auth-type AWS_IAM

# 把 VPC 关联到 service network，并挂 Security Group
aws vpc-lattice create-service-network-vpc-association \
    --service-network-identifier sn-0123456789abcdef0 \
    --vpc-identifier vpc-1a2b3c4d \
    --security-group-ids sg-7c2270198example

# 更新关联上的 Security Group（会覆盖原有列表，且不能清空）
aws vpc-lattice update-service-network-vpc-association \
    --service-network-vpc-association-identifier snva-0123456789abcdef0 \
    --security-group-ids sg-7c2270198example sg-903004f88example
```

service 与 service network 的关联使用 `create-service-network-service-association`，具体参数见 CLI reference（待核实具体参数写法）。

### 2. Service、Listener 与 Rule

- 做什么：service 通过 listener + rule 把请求路由到 target group。
- 规则要点：
  - 动作支持 `forward`（可带多个 target group 与权重）和 `fixed-response`（直接返回自定义状态码，如 404）。
  - 条件支持 path（前缀 / 精确）、header（前缀 / 精确 / contains）、method（精确，区分大小写）；均不支持通配符。
  - 优先级 1-100，数值小者先评估，默认规则最后评估；规则优先级不可重复。
  - 控制台只能配 path 条件，header / method 条件需用 CLI 或 SDK（`create-rule`）。
- 协议版本：target group 默认 HTTP/1.1，可选 HTTP/2、gRPC；gRPC 要求 listener 为 HTTPS，且目标类型只能是 `INSTANCE` 或 `IP`，不能用 Lambda。
- 超时：连接空闲超时默认 60 秒，可通过 `idleTimeoutSeconds` 在 60-600 秒调整（仅 CLI/API）；连接最大持续 10 分钟。
- 路由算法默认 round robin；若 target group 内所有目标都不健康，会 fail open（把流量发给所有目标）。

### 3. 服务发现与自定义域名

- 默认域名格式：`{service_name}-{service_id}.{partition_id}.vpc-lattice-svcs.{region}.on.aws`。客户端用该 DNS 名访问，经 Route 53 Resolver 导向 Lattice。
- 自定义域名：创建 service 时指定；之后可用 Route 53 的 alias 记录（官方推荐，可用于 zone apex）或 CNAME 映射到 Lattice 生成的域名。
- 注意点：
  - 一个 service 只能有一个自定义域名，创建后不可修改；
  - 同一 service network 内自定义域名必须唯一；
  - HTTPS 必须自带 ACM 证书（无默认证书兜底），否则 HTTPS 连接失败；
  - TCP listener 必须指定自定义域名，TLS 终止在应用自己做。

```bash
aws vpc-lattice create-service --name parking \
    --custom-domain-name parking.example.com \
    --certificate-arn arn:aws:acm:us-east-1:123456789012:certificate/12345678-1234-1234-1234-123456789012
```

### 4. 访问控制：auth policy

- 做什么：auth policy 是 IAM 策略文档，可挂在 service network 和 service 两个层级，每个对象最多一份。
- 开启方式：对象的 `--auth-type` 设为 `AWS_IAM`，再用 `put-auth-policy` 写入策略；`NONE` 表示不做 IAM 鉴权。开启 IAM 后若不配策略，所有请求都会被拒绝。
- 请求必须使用 SigV4 签名（匿名调用者只有在策略允许时才可访问）。
- 评估逻辑：调用方身份的 IAM 策略、service network 的 auth policy、service 的 auth policy 都需要显式 Allow；任何显式 Deny 优先。
- Action 前缀为 `vpc-lattice-svcs`（如 `vpc-lattice-svcs:Invoke`）；常用条件键包括 `vpc-lattice-svcs:SourceVpc`、`vpc-lattice-svcs:RequestMethod`、`vpc-lattice-svcs:RequestPath`，以及全局键 `aws:PrincipalOrgID`、`aws:PrincipalTag/*`、`aws:ResourceTag/*`。
- 注意点：策略 JSON 不能含换行或空行；变更可能需要几分钟生效；service network 的 auth policy **不适用于** resource configuration；移除策略前需先把 auth type 改为 `NONE`。

```bash
aws vpc-lattice update-service-network --service-network-identifier sn-0123456789abcdef0 --auth-type AWS_IAM
aws vpc-lattice put-auth-policy --resource-identifier sn-0123456789abcdef0 --policy file://policy.json
```

策略示例：只允许同一 AWS Organization 内已认证的主体调用。

```json
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":"*","Action":"vpc-lattice-svcs:Invoke","Resource":"*","Condition":{"StringEquals":{"aws:PrincipalOrgID":["o-123456example"]}}}]}
```

### 5. 与 Security Group 配合

- VPC association（或 service network endpoint）上可挂 Security Group，控制哪些客户端能访问 service network；每个关联最多 5 个。
- 目标侧 SG：入站需放行来自 Lattice 的流量（含健康检查）。因为流量来自 Lattice，**不能用客户端 SG 作为来源**，应引用 Lattice 托管前缀列表 `com.amazonaws.{region}.vpc-lattice`（IPv6 为 `com.amazonaws.{region}.ipv6.vpc-lattice`）。
- 客户端侧 SG：若自定义了出站规则，需放行到该前缀列表的 listener 端口。

### 6. 跨账号共享（AWS RAM）

- 可共享三类实体：service network、service、resource configuration；可共享给任意 AWS 账号、OU 或整个 Organization，不能共享给单个 IAM 用户/角色；不能再次共享别人共享给你的实体。
- 消费方可以把自己的 VPC 关联到共享的 service network，或把自己的 service 关联进去，也可创建 service network endpoint；只能删除自己创建的关联，而 service network owner 可解除任何关联。
- 停止共享后，已有关联保留，但不允许新建关联。
- 跨账号操作会在 CloudTrail 中记录 `...BySharee` / `...ByOwner` 事件。

### 7. 流量管理

- 加权路由：`forward` 动作里指定多个 target group，权重 0-999，按比例分流，可用于蓝绿 / 金丝雀发布。
- 基于 path / header / method 的路由，配合 `fixed-response` 兜底返回 404 等。
- 目标是 ALB 时，一个内部 ALB 最多可作为两个 Lattice service 的目标（分别用两个 target group）。
- AZ 亲和：Lattice 优先返回与客户端同 AZ 的地址，该 AZ 不可用时才返回其他 AZ；Lattice 不收取跨 AZ 数据传输费。

### 8. 可观测性

- Access logs：默认关闭，可挂在 service network、service 或 resource configuration 上；目的地为 CloudWatch Logs、S3、Amazon Data Firehose；使用 `create-access-log-subscription` 启用，属于 vended logs，会产生日志费用。
- 日志字段包括 `callerPrincipal`、`authDeniedReason`（`Service` / `Network` / `Identity`）、`sourceVpcId`、`targetGroupArn`、`requestId`、`failureReason` 等，排查 403 时 `authDeniedReason` 可直接指出是哪一层拒绝。
- 请求追踪：Lattice 自动生成 `x-amzn-requestid`，传给目标、返回客户端并写入日志；客户端也可自行设置（超过 512 字节会被截断）。
- CloudWatch 指标位于 `AWS/VpcLattice` 命名空间，保留 15 个月。Service 维度指标如 `TotalRequestCount`、`RequestTime`、`HTTPCode_5XX_Count`、`HTTPCode_VpcLattice_403_Count` 等；target group 维度（`TargetGroup`、`AvailabilityZone`）有连接数、字节数、TLS 错误数等。
- 指标默认发布到 service owner 账号；service network owner 不会收到 VPC 资源相关的指标。

```bash
aws cloudwatch list-metrics --namespace AWS/VpcLattice
```

## 典型架构

多 VPC / 多账号通过 service network 互访（含 AWS RAM 共享与本地接入）：

```text
 账号 A（平台/网络账号）                 账号 B（订单业务）            账号 C（支付业务）
 ┌───────────────────────┐            ┌─────────────────┐          ┌─────────────────┐
 │  Service Network      │◄─RAM 共享──│ VPC-B           │          │ VPC-C           │
 │  auth policy: IAM     │            │  client (SigV4) │          │  ┌───────────┐  │
 │                       │            │       │         │          │  │ Service   │  │
 │  VPC association ◄────┼────────────┤  association    │          │  │ payment   │  │
 │  (SG 控制客户端)       │            └───────┼─────────┘          │  │ listener  │  │
 │                       │                    │ DNS -> Lattice     │  │ rule/TG   │  │
 │  service association ◄┼────────────────────┼────────────────────┤  └─────┬─────┘  │
 └──────────┬────────────┘                    ▼                    │   EC2/ECS/Lambda│
            │                       ┌──────────────────┐           └─────────────────┘
            │                       │  VPC Lattice     │──► service auth policy ─► targets
            │                       │  (同 AZ 亲和)     │
            │                       └──────────────────┘
            │ service network endpoint (PrivateLink)
            ▼
   VPC-D（也可连其他 service network）◄── Direct Connect / VPN / TGW / Peering ◄── 本地网络
```

要点：账号 A 拥有 service network 并通过 RAM 共享；B 把 VPC 关联进去、C 把 service 关联进去；请求经过 service network 与 service 两层 auth policy 后到达目标。

## 最佳实践

**安全**

- 两层 auth policy 分工：service network 层放粗粒度护栏（如 `aws:PrincipalOrgID`），service 层放细粒度规则（路径 / 方法 / 角色）；因为两层与调用方 IAM 策略都要显式 Allow，任一层都能收紧。
- 对外暴露的 service 使用 `AWS_IAM` 而非 `NONE`，并要求 SigV4 签名；因为 `NONE` 下网络内任何客户端都能访问。
- 在 VPC association 上挂 Security Group，目标 SG 只放行 Lattice 托管前缀列表；因为这样目标只接受 Lattice 来的流量。
- 用 `aws:PrincipalTag`、`aws:ResourceTag` 做策略条件；因为不必硬编码账号 ID 或服务 ARN。
- 注意 service network 的 auth policy 不覆盖 resource configuration；数据库类资源需通过 resource gateway SG 等其他手段保护。

**高可用**

- target group 配健康检查，并让目标分布在多个 AZ；因为 Lattice 优先 AZ 亲和，目标过于集中会让某个 AZ 承压。
- 做好目标数、健康检查与 fail-open 行为的预期：全部不健康时流量仍会发给所有目标，需靠告警而不是依赖自动摘除。
- 蓝绿 / 金丝雀发布使用加权 target group，并保留回滚权重；因为改权重即可秒级切流。

**性能**

- 提前评估单 service 单 AZ 的带宽（默认 10 Gbps）与请求速率（默认 10,000 RPS）上限，必要时联系 SA / TAM 提升。
- 长连接场景注意连接最长 10 分钟及空闲超时；客户端要有重连逻辑，必要时调大 `idleTimeoutSeconds`。
- gRPC / HTTP/2 通过 target group 的 protocol version 配置；因为默认是 HTTP/1.1。

**成本**

- 计费随 service 数量、请求数、数据量增长；把小服务合并或按 path 路由到同一 service，可以减少按 service 计的小时费用（需权衡团队边界）。
- 仅在需要时开启 access logs，并为 S3 / CloudWatch 设置保留与分层策略；因为 vended logs 会产生日志费。
- Lattice 不收跨 AZ 数据传输费，可利用这一点替代自建跨 AZ 代理。

**运维监控**

- 为 `HTTPCode_5XX_Count`、`HTTPCode_VpcLattice_403_Count`、`RequestTime` 的 p99 等建立 CloudWatch 告警。
- 排查 403 时先看 access log 的 `authDeniedReason` 和 `failureReason`。
- 用 `x-amzn-requestid` 串联客户端、目标与日志。
- 用 CloudFormation / Gateway API Controller 管理资源，避免控制台手工配置漂移；注意 auth policy 变更有几分钟延迟。
- 跨账号操作审计看 CloudTrail 的 `...BySharee` 事件。

## 常见坑与限制

- 一个 VPC 通过 association 只能连一个 service network；要连多个需改用 service network endpoint。
- 经 VPC Peering / Transit Gateway 来的流量，不能走 service network VPC association 穿过，必须使用 service network endpoint。
- Target group 目标类型创建后不可改；`IP` 类型目标必须在该 VPC 的子网内，不能注册 VPC endpoint 或公网可路由 IP；需要 VPC 外的 IP 时，用 `ALB` 类型并把 IP 注册到 ALB。
- 引用到 service listener 的 target group 必须与 service 在同一账号。
- Lambda target group 只能注册一个函数。
- 自定义域名创建后不可修改，一个 service 仅一个；HTTPS 无默认证书。
- 使用 listener 规则时无通配符；控制台只能配 path 条件。
- 有 6 个 AZ ID 不支持 Lattice：`use1-az3`、`usw1-az2`、`apne1-az3`、`euw1-az4`、`cac1-az3`、`ilc1-az2`，部署子网前需确认 AZ ID。
- Windows / macOS 客户端使用 VPC association 时需为托管前缀列表加静态路由；官方建议改用 service network endpoint 避免静态路由。
- 不能删光 VPC association 上的所有 Security Group；需要时只能删除 association 再重建。

官方文档中的主要配额（均为默认值，Region 级，除注明外可通过 Service Quotas 申请调整）：

| 项目 | 默认值 | 可调整 |
| --- | --- | --- |
| Service network / Region | 50 | 是 |
| Service / Region | 2,000 | 是 |
| Target group / Region | 500 | 是 |
| VPC association / service network | 500 | 是 |
| Service association / service network | 500 | 是 |
| Service network endpoint / service network | 200 | 是 |
| Listener / service | 2 | 是 |
| Rule / listener | 10 | 是 |
| Target group / service | 10 | 是 |
| Target / target group | 1,000 | 是 |
| Security group / association | 5 | 否 |
| Auth policy 大小 | 10 KB | 否 |
| 每个 service 每 AZ 带宽 | 10 Gbps | 联系 SA/TAM |
| 每个 service 每 AZ 请求速率（HTTP） | 10,000 RPS | 联系 SA/TAM |
| 连接最长时间（service） | 10 分钟 | 否 |

## 选型与对比

计费维度（不含价格）：按 service 的已预配时长（小时）、经 service 处理的数据量（GB）、HTTP/HTTPS 请求数、TLS passthrough 的 TCP 连接数；VPC 资源按 service network 中资源的小时数及数据量计费；VPC 关联与 service network endpoint 无额外费用，resource endpoint 的费用见 PrivateLink 定价页。

| 维度 | VPC Lattice | PrivateLink（接口端点 / 端点服务） | Transit Gateway | VPC Peering | ALB |
| --- | --- | --- | --- | --- | --- |
| 层级 | 应用层（L7 为主，也支持 TCP） | 网络层，面向单个服务 / 资源的私有连接 | 网络层，VPC / 本地互联路由中心 | 网络层，两个 VPC 点对点互联 | 应用层负载均衡 |
| 解决问题 | 多服务多 VPC 的发现、鉴权、路由、监控 | 把某个服务私有暴露给消费者 | 大规模 VPC / 本地网络路由互通 | 两个 VPC 互通 | 单服务的 L7 负载均衡 |
| CIDR 重叠 | 支持 | 支持 | 不支持（需路由不冲突） | 不支持 | 不适用 |
| 访问控制 | auth policy + SG | 端点策略 + SG | 路由表 + SG / NACL | 路由 + SG / NACL | SG + 监听规则 |
| 跨账号 | AWS RAM 共享 | 端点服务白名单 | RAM 共享 TGW | 跨账号 Peering 请求 | 经 Lattice 或网络互联 |
| 典型选择 | 微服务网格式互访、多团队多账号 | 单一服务对外提供、SaaS 暴露 | 全网络互联、混合云 | 少量 VPC 简单互联 | 单服务入口、可作 Lattice 目标 |

选型提示：

- 需要的是「服务到服务」的发现 + IAM 鉴权 + 统一监控：用 VPC Lattice；仅需把一个服务私有暴露：PrivateLink 更简单。
- 需要全量网络互通（任意端口、任意协议、含非 HTTP）：Transit Gateway / Peering。
- ALB 是负载均衡器，可作为 Lattice 的目标；两者通常组合使用而不是二选一。
- 本地网络访问 Lattice：经 service network endpoint 走 Direct Connect / VPN。
- 注意：PrivateLink 现已能直接创建 service network endpoint 与 resource endpoint，二者在这里是配合关系。

## SAA 考点速记

VPC Lattice 在 SAA 考试中涉及较少（待核实是否出现于现行考纲），了解到概念层即可，更常见的是网络选型：

- 多个 VPC / 账号的微服务要统一服务发现、IAM 鉴权与监控，且 CIDR 可能重叠：VPC Lattice（service network）。
- 只把单个服务私有暴露给其他 VPC / 账号、无需打通整个网络：PrivateLink。
- 大量 VPC 与本地网络互联、集中路由：Transit Gateway；两个 VPC 简单互通：VPC Peering（不可传递、CIDR 不可重叠）。
- Lattice 访问控制 = service network 与 service 两层 auth policy（IAM，SigV4）+ VPC association 上的 Security Group。
- 跨账号共享 Lattice 的 service / service network 使用 AWS RAM。

## 参考文档

- https://docs.aws.amazon.com/vpc-lattice/latest/ug/what-is-vpc-lattice.html
- https://docs.aws.amazon.com/vpc-lattice/latest/ug/service-networks.html
- https://docs.aws.amazon.com/vpc-lattice/latest/ug/service-network-associations.html
- https://docs.aws.amazon.com/vpc-lattice/latest/ug/services.html
- https://docs.aws.amazon.com/vpc-lattice/latest/ug/service-custom-domain-name.html
- https://docs.aws.amazon.com/vpc-lattice/latest/ug/target-groups.html
- https://docs.aws.amazon.com/vpc-lattice/latest/ug/listener-rules.html
- https://docs.aws.amazon.com/vpc-lattice/latest/ug/auth-policies.html
- https://docs.aws.amazon.com/vpc-lattice/latest/ug/security-groups.html
- https://docs.aws.amazon.com/vpc-lattice/latest/ug/sharing.html
- https://docs.aws.amazon.com/vpc-lattice/latest/ug/monitoring-access-logs.html
- https://docs.aws.amazon.com/vpc-lattice/latest/ug/monitoring-cloudwatch.html
- https://docs.aws.amazon.com/vpc-lattice/latest/ug/quotas.html
- https://docs.aws.amazon.com/vpc/latest/privatelink/what-is-privatelink.html
- https://aws.amazon.com/vpc/lattice/pricing/
