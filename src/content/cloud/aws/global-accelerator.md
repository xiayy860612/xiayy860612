---
title: 'AWS Global Accelerator 功能介绍与最佳实践'
description: '梳理 AWS Global Accelerator 的 Anycast 静态 IP、Standard 与 Custom Routing 加速器、Listener/Endpoint Group、Traffic Dial 与权重、健康检查故障转移、客户端 IP 保留，以及最佳实践、选型对比与 SAA 考点。'
pubDate: '2026-12-02'
draft: true
---

## 概述

AWS Global Accelerator（下文简称 GA）是一个**全局服务**，通过创建 accelerator，让用户流量就近进入 AWS 边缘网络，再经 AWS 全球骨干网转发到后端 Region 中的 endpoint，从而改善性能与可用性。

- **固定入口**：每个 accelerator 默认分配 2 个静态 IPv4 地址（Anycast，从 AWS 边缘网络发布）；dual-stack 则共 4 个（2 个 IPv4 + 2 个 IPv6）。IPv4 也可以 BYOIP 使用自己的地址段。
- **就近接入、骨干网传输**：GA 在边缘节点终止客户端 TCP 连接，并几乎同时向 endpoint 建立新的 TCP 连接，减少公网跳数，降低延迟、提升吞吐。
- **健康感知**：Standard accelerator 持续监测 endpoint 健康，新连接只会被导向健康的 endpoint。
- **不依赖 DNS 缓存**：入口是固定 IP，切换后端不需要客户端或 DNS 改动。

和相关服务的关系：后端可以是 ALB / NLB / EC2 / Elastic IP；与 CloudFront、Route 53、S3 Transfer Acceleration 的区别见「选型与对比」。

## 核心概念

| 概念 | 说明 |
| --- | --- |
| Accelerator | GA 的顶层资源，分 Standard 和 Custom Routing 两种类型，拥有静态 IP |
| 静态 IP（Anycast） | 固定入口地址；accelerator 存在期间一直保留（即使被 disable），**删除后即丢失** |
| Listener | 按端口和协议（TCP / UDP）处理入站连接，可选 client affinity；关联一个或多个 endpoint group |
| Endpoint Group | 与某个 AWS Region 一一对应，承载该 Region 的 endpoint，带 traffic dial 和健康检查设置 |
| Endpoint | Standard：ALB、NLB、EC2 实例、Elastic IP；Custom Routing：VPC 子网 |
| Traffic Dial | 作用于 endpoint group，控制其接收「已被导向它」的流量百分比，默认 100 |
| Endpoint Weight | 作用于 group 内单个 endpoint，范围 0～255，默认 128 |

两种 accelerator 的差异：

| 维度 | Standard | Custom Routing |
| --- | --- | --- |
| 路由依据 | 就近（geo-proximity）、健康、权重、traffic dial | 由你的应用逻辑通过「静态 IP + 端口」指定目标 EC2 实例和端口 |
| Endpoint 类型 | ALB / NLB / EC2 / EIP | 仅 VPC 子网（流量到子网内的私有 IP） |
| 健康检查与故障转移 | 有 | 无（目的地由你指定） |
| 客户端 IP | 部分 endpoint 类型可选保留 | 始终保留 |
| IP 类型 | IPv4 或 dual-stack | 仅 IPv4 |
| 典型场景 | 多 Region 应用、蓝绿、A/B | VoIP 媒体服务器、实时游戏会话分配 |

## 常用功能

### 1. Anycast 静态 IP 与 BYOIP

- **做什么**：提供 2 个全球固定入口 IP，从离用户最近的边缘节点接入。
- **典型用法**：给客户做 IP 白名单；在 Region 间迁移或扩容时保持入口不变；用自有域名 CNAME/Alias 指向 accelerator。
- **注意点**：删除 accelerator 会丢失 IP，建议用 IAM（含标签权限 ABAC）限制删除权限；BYOIP 仅 IPv4（具体限制以官方文档为准）。

### 2. Standard 加速器与 Endpoint

- **做什么**：把 TCP/UDP 流量按就近和健康策略分发到一个或多个 Region 的 ALB / NLB / EC2 / EIP。
- **注意点**：
  - ALB / NLB 可以是 internet-facing 或 internal；仅支持 Region 内的负载均衡器，不支持 Local Zone 中的 ALB/NLB。
  - Endpoint 与 accelerator 默认须属于同一账号，跨账号需配置 cross-account attachment。
  - 终止或删除资源前，先从 endpoint group 移除。
  - 官方建议不要同时让同一 endpoint 再直接接收来自公网的流量，否则可能出现连接冲突（connection collision）。

### 3. Listener 与 Client Affinity

- **做什么**：Listener 定义端口范围与协议（TCP / UDP），每个 listener 关联一到多个 endpoint group（每个 group 对应一个 Region）。
- **Client affinity**：默认 `None`，按 5 元组做一致性哈希；设为 `Source IP` 则按源 IP + 目的 IP 的 2 元组哈希，使同一客户端 IP 的连接去往同一 endpoint。
- **注意点**：网络变化导致客户端换到另一个边缘节点、且该节点偏向另一个 Region 时，affinity 不保证。

### 4. Endpoint Group 与 Traffic Dial

- **做什么**：对 Region 级流量打折扣，百分比作用于「已经被导向该 group 的流量」，被削减的部分导向其他 Region 的 group。默认 100。
- **典型用法**：Region 升级维护时先拨到 0，完成后拨回 100；做蓝绿或性能测试时逐步调整；配合权重实现 active-active 或 active-standby。
- **注意点**：调整只影响**新连接**，已有连接不会被中断；traffic dial 不影响健康检查。

### 5. Endpoint 权重

- **做什么**：在 group 内按「自身权重 / 权重总和」分配流量，范围 0～255，默认 128；设为 0 表示不再向该 endpoint 发流量。
- **示例**：权重 1 与 255 的两个 endpoint，分别约得 1/256 与 255/256 的流量。
- **注意点**：在特定有限场景下，GA 为保障可用性会覆盖你设置的权重（例如保留客户端 IP 时为避免连接冲突）。

### 6. 健康检查与故障转移

- **做什么**：Standard accelerator 自动对 endpoint 做健康检查，新加入的 endpoint 须先通过检查才接收流量。
- **按类型区别**：
  - ALB / NLB：在 GA 中设置的健康检查选项**不生效**，应在 ELB 的 target group 上配置。ALB 被视为健康需要每个 target group 至少有一个健康目标；NLB 需要至少一个健康 AZ，并满足 `minimum_healthy_targets` 设置。
  - EC2 / EIP：在 GA 的 endpoint group 里配置端口、协议、间隔、阈值；UDP listener 的 EC2/EIP 使用 TCP 做健康检查，因此实例上必须有对应的 TCP 服务，否则会被判为不健康。
  - 健康检查流量来自 Route 53 health checker 的 IP 段，防火墙/安全组需放行。
- **故障转移**：group 内没有「健康且权重大于 0」的 endpoint 时，GA 会尝试最近的另外几个 group（官方描述为最近的 3 个 Region），此过程**忽略 traffic dial**；仍找不到时 fail open，随机发给离客户端最近 group 内的 endpoint。恢复后一般约 30 秒左右恢复常规路由，但已建立的连接不会迁移。
- **注意点**：若整个 group 都没有健康 endpoint，请求会被发往 group 内所有 endpoint。

### 7. 客户端 IP 保留

- **做什么**：开启后，endpoint 看到的是原始客户端源 IP，便于审计、基于 IP 的策略和日志分析。
- **支持范围**：Standard 下支持 ALB、EC2 实例、以及**启用了 security group 的 NLB**；**不支持**未启用 security group 的 NLB 和 Elastic IP。Custom Routing 始终保留。
- **注意点**：
  - Dual-stack accelerator 的 endpoint 必须启用客户端 IP 保留。
  - 对 NLB 建议关闭跨 AZ 负载均衡以减少连接冲突。
  - 不支持用共享子网承载开启了 IP 保留的 NLB endpoint。
  - 开启后 endpoint 的 security group 要放行真实客户端来源；细节见「Best practices for ENIs and security」页面（待核实本文未逐条读取）。

### 8. Custom Routing 加速器

- **做什么**：按「静态 IP + 监听端口」映射到 VPC 子网内特定 EC2 实例的特定端口，由你的应用逻辑决定把谁送到哪个目的地。
- **典型用法**：实时游戏把多名玩家分配进同一个 game server 会话；VoIP 把多个通话方分配到同一台媒体服务器。
- **注意点**：不做就近路由、不做健康检查与故障转移；仅 IPv4；endpoint 仅 VPC 子网。

### 9. Flow Logs 与监控

- **做什么**：记录经过 accelerator 的流量（按 5 元组与捕获窗口聚合），发布到 S3。
- **典型用法**：排查流量为何没到 endpoint（如 security group 过严）、观察访问来源，配合 Athena / QuickSight 分析。
- **注意点**：文件约每 5 分钟写入 S3 一次（单文件最大 75 MB），通常需要约 4 小时才开始稳定交付，个别记录可能延迟至多 24 小时；GA 的 CloudWatch 指标/日志需在 US West (Oregon) 查看，CLI 加 `--region us-west-2`；使用 flow logs 会产生 CloudWatch Logs vended logs 费用。

```bash
aws globalaccelerator update-accelerator-attributes \
  --accelerator-arn <accelerator-arn> \
  --region us-west-2 \
  --flow-logs-enabled \
  --flow-logs-s3-bucket <bucket-name> \
  --flow-logs-s3-prefix <prefix>
```

## 典型架构

```text
              用户（全球）
                  |
        固定 Anycast IP x2（就近进入边缘节点）
                  |
        ===== AWS 全球骨干网 =====
                  |
           [ Accelerator ]
                  |
           [ Listener TCP 443 ]
              /           \
  [Endpoint Group]     [Endpoint Group]
   us-east-1 (dial 100)  eu-west-1 (dial 100)
        |                      |
      ALB / NLB            ALB / NLB
     (weight 128)         (weight 128)
        |                      |
   应用实例（多 AZ）      应用实例（多 AZ）

  某 Region 不健康 / dial 调为 0 -> 新连接转到其他 Region
```

```text
Custom Routing（游戏会话分配）

 玩家 --> 静态 IP:端口 --> [Custom Routing Accelerator]
                                   |
                         VPC 子网（端口映射表）
                          /        |        \
                  EC2-A:port1  EC2-A:port2  EC2-B:port1
 由应用后端先查询映射，再把玩家分配到指定「实例+端口」
```

## 最佳实践

### 安全

- 用 IAM 与标签权限（ABAC）限制谁能删除 accelerator：删除会永久丢失静态 IP，造成客户白名单失效。
- EC2/EIP endpoint 的健康检查端口只允许 Route 53 health checker 的 IP 段访问：避免因更换健康检查端口而把端口暴露给公网。
- endpoint 的 security group 不要阻断 ICMP：GA 无法在边缘阻断 ICMP，而 PMTUD 依赖 ICMP，阻断会导致部分小 MTU 网络的客户端异常。
- 开启 flow logs 审视到达 endpoint 的流量：既能排查 security group 过严，也能作为安全监控手段。

### 高可用

- 多 Region 部署并为每个 Region 配 endpoint group：某 Region 全部不健康时可自动转移到其他 Region。
- ELB 后端按 ELB 官方方式配置健康检查（target group）：GA 对 ALB/NLB 使用的是 ELB 的健康状态，GA 侧健康检查选项对其不生效。
- 健康检查要能代表应用整体健康：避免实例「端口通但业务坏」仍被判健康。
- 变更前先把 traffic dial 拨到 0 做排空：新连接不再进入该 Region，但已有连接不会被切断，需要预留自然结束时间。
- 不要把同一 endpoint 同时直接暴露在公网：避免连接冲突造成 TCP 建连延迟。
- 移除或终止资源前先从 endpoint group 摘除：避免私有 IP 被复用后流量误发到新实例。

### 性能

- 让客户端使用 accelerator 的静态 IP 或其 DNS 名：这样才能就近进入边缘并走骨干网。
- 有状态应用使用 `Source IP` client affinity：同一客户端 IP 的连接会路由到同一 endpoint。
- 保持连接上有至少 1 字节数据流动：TCP 空闲超时 340 秒、UDP 为 30 秒，且不能用 TCP keep-alive 保活。
- 对 NLB endpoint 关闭跨 AZ 负载均衡：减少连接冲突导致的建连延迟。
- 做性能测试时用 TCP/应用层探测，不要只用 ping：边缘会直接响应 ICMP echo，不转发到 endpoint。

### 成本

- 清理不用的 accelerator：固定小时费在 accelerator 存在期间持续计费，disable 也不停止，只有删除才结束。
- 评估流量方向：DT-Premium 只针对每小时的主导流量方向计费，且单价随源 Region 与目的边缘节点而变（具体数值见官方 Pricing 页）。
- 合并 listener/endpoint group 设计，避免为每个小应用单独创建 accelerator：每个 accelerator 都有独立固定费用。
- 注意叠加费用：EC2 Data Transfer Out、公网 IPv4 地址、flow logs 的 CloudWatch Logs 费用均另计。

### 运维监控

- 启用 flow logs 并配合 Athena 分析：定位可达性问题与访问来源。
- 在 us-west-2 查看 GA 的 CloudWatch 指标与日志：GA 的监控数据位于该 Region。
- 用 Service Quotas（us-east-1）提前申请可调整的配额：避免扩容时撞限额。
- 用 traffic dial + weight 做灰度：先小权重验证再放量，随时可回退。

## 常见坑与限制

- **删除 = 丢 IP**：只有 disable 才保留 IP；删除后无法找回。
- **已有连接不迁移**：traffic dial、权重调整、故障恢复都只影响新连接；已建立连接保持到空闲超时或被重置。
- **Dial 为 0 仍可能被选中**：故障转移时忽略 traffic dial，dial 为 0 的 group 仍可能被用作转移目标。
- **fail open**：没有健康 endpoint 时流量会被发往 endpoint，而不是丢弃。
- **权重可能被覆盖**：保留客户端 IP 等场景为保障可用性会覆盖权重。
- **客户端 IP 保留有前提**：NLB 需启用 security group；EIP 与无 SG 的 NLB 不支持。
- **UDP 健康检查需要 TCP 服务**：EC2/EIP + UDP listener 时，端口不一致或无 TCP 服务会被判为不健康。
- **分片**：UDP 分片会转发到 endpoint 重组；TCP 分片在边缘被丢弃。
- **Local Zone 不支持**：ALB/NLB/EC2/EIP 作为 endpoint 都限于 Region 内。
- **NLB 升级 dual-stack**：已有 IPv4 accelerator 带 NLB endpoint 时，需先移除 NLB 再升级，会造成该 NLB 一段时间中断。
- **Custom Routing 仅 IPv4**，且没有健康检查。
- **IP 方向性**：GA 的 IP 只支持客户端发起的连接，不像 EIP 可由服务端主动发起。
- **控制面 Region**：GA API 操作须在 us-west-2 执行；Service Quotas 在 us-east-1 管理。

主要配额（均来自官方 Quotas 页，默认值，是否可调整见标注）：

| 项目 | 默认值 |
| --- | --- |
| 每账号 Standard accelerator | 20（可申请提升） |
| 每账号 Custom Routing accelerator | 10（可申请提升） |
| 每 accelerator 的 Listener | 10（可申请提升） |
| 每 accelerator 的 Endpoint group（跨 listener） | 42（不可调） |
| 每 listener 的端口范围 | 10 |
| 每 endpoint group 的端口覆盖（port override） | 10（可申请提升） |
| 每 endpoint group 的 endpoint 数 | 10（NLB/EC2/EIP/子网类 group 可申请提升，混合类型与纯 ALB 不可调） |

## 选型与对比

| 维度 | Global Accelerator | CloudFront | Route 53 延迟路由 | S3 Transfer Acceleration |
| --- | --- | --- | --- | --- |
| 协议 | TCP / UDP | HTTP/HTTPS 为主，面向内容分发 | DNS 解析 | S3 上传下载 |
| 是否缓存 | 否 | 是（可缓存静态与动态内容） | 否 | 否 |
| 入口 | 固定 Anycast IP | 域名（DNS） | 域名（DNS 返回不同答案） | 加速专用 endpoint 域名 |
| 故障切换 | 基于健康检查，新连接秒级切换，不依赖 DNS 缓存 | 依赖源站配置（如 origin failover） | 受 DNS 缓存/TTL 影响 | 不适用 |
| 典型场景 | 游戏、IoT、VoIP、需静态 IP 或快速区域故障转移的 HTTP | 网站、API、静态与流媒体内容 | 按延迟将用户解析到不同 Region | 远距离向 S3 桶传输大文件 |

- **GA vs CloudFront**：官方 FAQ 的定位是 CloudFront 面向可缓存与动态内容，GA 面向基于 TCP/UDP 的各类应用，适合非 HTTP 以及需要静态 IP/快速故障转移的 HTTP 场景；两者都与 AWS Shield 集成。
- **GA vs Route 53**：FAQ 的对比对象是泛指的 DNS 方案：DNS 答案可能被客户端或解析器长时间缓存，GA 不依赖此类缓存，变更传播以秒计；固定 IP 让后端在 AZ/Region 间切换时无需改 DNS 或客户端。
- **GA vs S3 Transfer Acceleration**：本次读取的 GA FAQ 未直接对比；该 FAQ 提到 S3 Multi-Region Access Points 内部使用 GA 做路由。S3 Transfer Acceleration 的细节请参阅 S3 官方文档（待核实）。

## SAA 考点速记

1. 需要**固定静态 IP**（白名单）、全球就近接入、跨 Region 故障转移的 TCP/UDP 应用，选 Global Accelerator。
2. GA 的 Anycast 静态 IP 默认 2 个 IPv4（dual-stack 共 4 个），删除 accelerator 才会丢失。
3. 不能缓存、非 HTTP（游戏、IoT、VoIP）场景选 GA；需要缓存内容分发选 CloudFront。
4. 故障转移靠健康检查，不依赖 DNS TTL，比 Route 53 失效转移更快。
5. Traffic dial 是 endpoint group（Region）级的百分比，默认 100；weight 是 endpoint 级，范围 0～255，默认 128。
6. 蓝绿/灰度/Region 维护：调 traffic dial 和 weight，仅影响新连接。
7. Custom Routing 加速器把用户映射到 VPC 子网中指定 EC2 实例和端口，适合游戏会话/VoIP，无健康检查。
8. 保留客户端 IP：ALB、EC2、带 security group 的 NLB 支持，EIP 与无 SG 的 NLB 不支持；Custom Routing 始终保留。

## 参考文档

- https://docs.aws.amazon.com/global-accelerator/latest/dg/what-is-global-accelerator.html
- https://docs.aws.amazon.com/global-accelerator/latest/dg/introduction-how-it-works.html
- https://docs.aws.amazon.com/global-accelerator/latest/dg/about-listeners.html
- https://docs.aws.amazon.com/global-accelerator/latest/dg/about-listeners-client-affinity.html
- https://docs.aws.amazon.com/global-accelerator/latest/dg/about-endpoint-groups-traffic-dial.html
- https://docs.aws.amazon.com/global-accelerator/latest/dg/about-endpoints-endpoint-weights.html
- https://docs.aws.amazon.com/global-accelerator/latest/dg/about-endpoints-endpoint-weights.unhealthy-endpoints.html
- https://docs.aws.amazon.com/global-accelerator/latest/dg/about-endpoint-groups-health-check-options.html
- https://docs.aws.amazon.com/global-accelerator/latest/dg/about-endpoints-caveats.html
- https://docs.aws.amazon.com/global-accelerator/latest/dg/preserve-client-ip-address.html
- https://docs.aws.amazon.com/global-accelerator/latest/dg/about-custom-routing-accelerators.html
- https://docs.aws.amazon.com/global-accelerator/latest/dg/monitoring-global-accelerator.flow-logs.html
- https://docs.aws.amazon.com/global-accelerator/latest/dg/limits-global-accelerator.html
- https://aws.amazon.com/global-accelerator/faqs/
- https://aws.amazon.com/global-accelerator/pricing/
