---
title: 'Amazon Route 53 功能介绍与最佳实践'
description: '梳理 Amazon Route 53 的托管区域、记录类型与 Alias、路由策略、健康检查与 DNS 故障转移、VPC Resolver 混合云 DNS 以及 DNSSEC，并给出最佳实践、限制与 SAA 考点。'
pubDate: '2026-12-02'
draft: true
---

## 概述

Amazon Route 53 是高可用、可扩展的 DNS 服务。官方文档把它的能力归为三类，可任意组合使用：

- **域名注册（Domain registration）**：直接在 Route 53 注册域名。
- **DNS 路由（DNS routing）**：把 example.com、acme.example.com 这样的名字解析到你的资源。
- **健康检查（Health checking）**：从外部自动探测资源是否可达，并可把流量从不健康资源引走。

此外还有几个相关能力：**Route 53 VPC Resolver**（VPC 内的递归 DNS，文档说明它以前叫 Route 53 Resolver）、**Resolver DNS Firewall**（过滤出站 DNS 查询）、**Traffic Flow**（可视化编排路由策略）、**Route 53 Profiles**（跨多个 VPC / 账号统一应用 DNS 配置）。

和其他服务的关系：Route 53 只做「名字 → 地址」这一步。真正的流量转发由 ELB、CloudFront、Global Accelerator、S3 静态网站等完成；Route 53 的 Alias 记录可以直接指向它们。

## 核心概念

| 概念 | 说明 |
| --- | --- |
| Hosted zone（托管区域） | 记录的容器，名称与域名相同。分 Public（公网路由）与 Private（VPC 内路由）两类；每个托管区域还有 tier（层级），决定可用功能 |
| Record（记录） | 描述某个名字如何被解析，由名称、类型、值、TTL、路由策略等组成 |
| Alias record | Route 53 对 DNS 的扩展，可指向特定 AWS 资源或同一托管区域内的另一条记录 |
| Routing policy | 创建记录时选择，决定 Route 53 如何响应查询 |
| Health check | 监控端点、其他健康检查或 CloudWatch 告警，并为 DNS 故障转移提供依据 |
| VPC Resolver | 每个 VPC 默认可用的递归解析器，通过 VPC+2 地址访问 |
| Resolver endpoint / rule | 用于 VPC 与本地网络之间转发 DNS 查询的入站 / 出站端点与转发规则 |
| KSK / ZSK | DNSSEC 的两类密钥，KSK 基于你拥有的 KMS 非对称 CMK，ZSK 由 Route 53 管理 |

## 常用功能

### 托管区域（Public / Private）

- **Public hosted zone**：决定互联网上如何解析域名。要让它生效，需要把域名注册商处的名称服务器改成该区域默认 NS 记录里的四个 name server。
- **子域委派**：可为子域（如 acme.example.com）单独建托管区域，再在父区域里添加 NS 记录完成委派。
- **Private hosted zone**：创建时指定一个 VPC，之后可关联更多 VPC。只有关联 VPC 内的资源、或通过入站端点接入的混合网络，才能拿到私有区域的答案；从外部查询会走公网递归解析。
- 私有区域的 NS 使用 AWS 保留的 name server，文档提示不建议修改。
- 私有区域与 VPC 的跨账号关联需要先授权（authorization），详见官方「Associating an Amazon VPC and a private hosted zone that you created with different AWS accounts」。

### 记录类型与 Alias

Route 53 支持的类型包括：A、AAAA、CAA、CNAME、DS、HTTPS、MX、NAPTR、NS、PTR、SOA、SPF、SRV、SSHFP、SVCB、TLSA、TXT。几点值得记住：

- **CNAME 不能建在 zone apex**（如 example.com），并且某名字有 CNAME 后就不能再有其他类型记录。
- **SPF 记录类型**官方不再推荐，改用 TXT 承载 SPF 内容。
- **TXT**：单个字符串最长 255 字符，更长的值需拆成多个带引号的字符串；一条记录值总长上限 4,000 字符。
- **CAA**：限制哪些 CA 可以为你的域名签发证书；子域没有 CAA 时，CA 会向上查父域。
- **MX** 的目标应是 A / AAAA 记录名，不能是 CNAME。

**Alias 记录**可指向的目标包括 CloudFront、ELB（ALB / CLB / NLB）、API Gateway、S3 静态网站、Global Accelerator、Elastic Beanstalk、VPC 接口端点、App Runner、OpenSearch 域名、AppSync 域名，以及同一托管区域内同类型的另一条记录。要点：

- 指向 AWS 资源时不能自定义 TTL，使用资源的默认 TTL；指向同区域另一条记录时沿用目标记录的 TTL。
- Route 53 会自动跟踪目标资源 IP 的变化。
- 对 AWS 资源的 Alias 查询不收费。
- 只有查询的名称与类型（如 A / AAAA）匹配 Alias 记录时才会应答。

### 路由策略

创建记录时选择路由策略。下表依据官方「Choosing a routing policy」页面归纳：

| 策略 | 做什么 | 典型场景 |
| --- | --- | --- |
| Simple | 单一资源的常规解析 | 一个 Web 服务器对应一个域名 |
| Weighted | 按你指定的比例把流量分给多个资源 | 灰度发布、A/B 测试 |
| Latency | 路由到延迟最优的 AWS Region | 多 Region 部署、就近访问 |
| Failover | 主备（active-passive）故障转移 | 主站不可用时切到备站 |
| Geolocation | 按用户所在位置路由 | 内容本地化、合规限制访问区域 |
| Geoproximity | 按资源位置路由，并可偏移（bias）流量 | 在不同地理位置之间有意识地调配流量 |
| IP-based | 按请求来源 IP（CIDR）路由 | 已知 ISP / 企业网段的定向路由 |
| Multivalue answer | 随机返回最多 8 条健康记录 | 简易的 DNS 层多实例分发 |
| AZ-affinity | 优先路由到与查询同一 AZ / Zone Group / Region 的资源，并自动回退到更宽的范围 | 降低跨 AZ 流量与延迟 |

补充：

- 官方说明上述策略（除 IP-based 外，该页未标注）均可在私有托管区域创建记录。
- 同名同类型记录的数量上限：Geolocation、Latency、Multivalue、Weighted、IP-based 为 100 条，Geoproximity 为 30 条。
- Route 53 通过 EDNS0 估算用户位置，详见官方 EDNS0 一节。
- 路由策略可以嵌套成「记录树」，例如 Latency Alias 指向每个 Region 内的 Weighted 记录，也可以用 Traffic Flow 可视化编排。

### 健康检查与 DNS 故障转移

健康检查可以监控：

1. **公网端点**（IP 或域名，支持 HTTP / HTTPS / TCP，HTTP(S) 可做字符串匹配）。
2. **私有端点**：通过你在 VPC 中创建的 health check source 探测，不需要暴露到公网。
3. **其他健康检查（calculated）**：一个父检查最多监控 255 个子检查，可设置「至少多少个健康才算健康」。
4. **CloudWatch 告警**：监控的是告警背后的数据流而不是告警状态；仅支持标准分辨率指标，不支持 metric math、M-out-of-N 告警与跨账号告警。
5. **ARC 路由控制**：通过 Application Recovery Controller 的开关式 routing control 切换流量。

判定机制（来自官方文档）：

- 全球多个位置的 health checker 探测，间隔可选 10 秒或 30 秒，另有 failure threshold（连续失败次数）。
- 超过 18% 的 checker 认为健康，则整体判为健康；该值文档注明将来可能变化。
- HTTP / HTTPS：4 秒内建立 TCP 连接，且连接后 2 秒内返回 2xx 或 3xx。TCP 检查：10 秒内建立连接。字符串匹配：字符串必须完整出现在响应体前 5,120 字节内。
- HTTPS 检查**不校验证书**，证书过期不会导致检查失败。
- 新建的健康检查在数据不足时默认视为健康。

故障转移：

- **Active-passive**：Failover 记录（Primary / Secondary），主记录关联健康检查，不健康时返回备记录。
- **Active-active**：用 Weighted / Latency 等多条记录并关联健康检查，仅向健康资源返回应答。
- Alias 记录可启用 **Evaluate Target Health**，直接利用 ELB 等目标的健康状态而无需另建健康检查。
- 私有托管区域内也可配置故障转移，官方有专门章节「Configuring failover in a private hosted zone」，具体做法待核实。

### Route 53 VPC Resolver（混合云 DNS）

- VPC Resolver 默认存在于所有 VPC，通过 VPC+2 地址应答：EC2 本地域名、私有托管区域记录，以及对公网域名的递归解析。
- **Inbound endpoint**：让本地网络（或另一个 VPC）把 DNS 查询发进 VPC，在本地 DNS 里配置条件转发指向入站端点即可。
- **Outbound endpoint** + **Forwarding rule**：每条规则对应一个域名，把 VPC 内的查询转发给本地 DNS；规则关联到 VPC，并可跨账号共享。出站端点的 IP 取自 VPC 内的私有地址，需通过 Direct Connect、VPN 或 NAT 网关连接到目标网络。
- 转发目标 IP 由 Resolver 随机选择，目标不可达会拉长解析时间，应确保所有目标 IP 均可从端点到达。
- 另有 **Delegation rule**（委派规则）、**DNS Firewall**（基于域名列表过滤出站查询）、**Query logging**（解析日志，可输出到 CloudWatch、S3 或 Kinesis Data Firehose）。
- 官方说明 Resolver 端点的查询量上限与 ENI 数量相关：每个端点 IP 最多约 10,000 UDP QPS，若峰值超过某个网卡容量的 50% 建议增加网卡。

### DNSSEC 签名

- 仅支持**公有托管区域**；私有区域不能启用签名。VPC 内如需 DNSSEC 校验，使用 Resolver 的 DNSSEC validation。
- 启用时 Route 53 基于你的 KMS CMK 创建 **KSK**；CMK 必须位于 **us-east-1**，是 **ECC_NIST_P256** 的非对称密钥，仅用于签名与验证。KSK 的管理（含轮换）由你负责，ZSK 由 Route 53 管理。
- 启用后记录 TTL 被限制为最长一周。
- 需要在父区域（注册商或父托管区域）添加 **DS 记录**以建立信任链；若父区域所在 DNS 提供商不支持 DS 查询，子区域会无法解析。
- 不支持多 DNS 供应商并存的配置。
- 官方强烈建议为 `DNSSECInternalFailure` 与 `DNSSECKeySigningKeysNeedingAction` 配置 CloudWatch 告警。
- 每个托管区域最多 2 个 KSK。

### 域名注册

Route 53 可注册域名，按 TLD 年费计费；账户域名数默认配额见「常见坑与限制」。

## 典型架构

**1. 多 Region 就近 + 故障转移**

```text
            用户 ──DNS 查询──▶ Route 53 (example.com, Latency Alias + 健康检查)
                                   │
                  ┌────────────────┴────────────────┐
                  ▼                                 ▼
         ALB (us-east-1)                    ALB (ap-northeast-1)
         Evaluate Target Health             Evaluate Target Health
                  │                                 │
           应用 / 数据库                      应用 / 数据库
   (某 Region 不健康 → 解析自动只返回另一个 Region)
```

**2. 混合云 DNS（本地 + VPC）**

```text
 VPC (EC2)                                      本地数据中心
 ┌────────────┐   查询 internal.example.com    ┌──────────────┐
 │ EC2        │──▶ VPC+2 (VPC Resolver)        │ 本地 DNS     │
 │            │      │ 转发规则命中              │              │
 └────────────┘      ▼                          │              │
              Outbound Endpoint ──DX / VPN────▶ │              │
                                                │              │
 本地客户端 查询 dev.example.com                 │              │
 本地 DNS ──DX / VPN──▶ Inbound Endpoint ──▶ VPC Resolver ──▶ 私有托管区域
```

## 最佳实践

### 安全

- **用 IAM 最小权限拆分职责**：例如区域所有者管理 KSK 与签名，另一人只改普通记录，避免误操作影响签名配置（文档有示例策略）。
- **为公有托管区域启用 DNSSEC 并监控**：防止响应被篡改；同时配置官方推荐的两个 CloudWatch 告警，避免因 DNSSEC 错误导致域名不可用。
- **用 CAA 记录限制可签发证书的 CA**：降低错误签发风险。
- **用 Resolver DNS Firewall 过滤出站查询**：阻断到已知恶意域名的解析。
- **私有端点用 health check source 探测**：不必为了健康检查把内部资源暴露到公网。

### 高可用

- **为多资源场景配置健康检查与故障转移**：避免用户被解析到已故障的端点。
- **Alias 目标优先启用 Evaluate Target Health**：直接复用 ELB 等的健康状态，配置更简单。
- **出站 / 入站端点跨多个 AZ 配置多个 IP**：避免单 AZ 故障中断混合 DNS（端点 IP 数量上限见限制章节）。
- **用 calculated health check 表达「至少 N 个健康」**：避免单实例抖动触发告警或切换。
- **关键 Region 级切换考虑 ARC routing control**：用显式开关代替依赖探测结果。

### 性能

- **多 Region 应用用 Latency 路由，必要时叠加 Weighted / Failover**：就近访问，同时保留灰度与容灾能力。
- **需要降低跨 AZ 流量时考虑 AZ-affinity**：优先命中同 AZ 资源。
- **转发规则目标 IP 保证全部可达**：不可达目标会拉长解析时间。
- **按 CloudWatch 指标监控端点 QPS，超过单网卡容量 50% 时扩容网卡**：避免丢查询。

### 成本

- **指向 AWS 资源优先用 Alias 而非 CNAME**：Alias 对 AWS 资源的查询免费，CNAME 指向 Route 53 内记录时一次查询按两次计费。
- **控制托管区域数量和单区域记录数**：超过 10,000 条记录需要额外收费。
- **跨多个 VPC 用 Route 53 Profiles 或 Resolver 规则共享**：而不是在每个 VPC 重复配置。
- **清理不再使用的健康检查、Resolver 端点与查询日志配置**：这些都按小时或按量计费。

计费维度（不含价格）：托管区域（标准 / 高级）、超出 10,000 的记录、按查询类型计费的公有区域查询（标准、Latency、Geolocation / Geoproximity、IP-based、AZ-affinity）、Traffic Flow 策略记录、基础与可选健康检查（含私有端点）、Resolver 端点（按 ENI 小时）与经端点的递归查询、Resolver 查询日志、DNS Firewall、Route 53 Profiles、域名注册（按 TLD 年费）、DNSSEC（KMS 密钥与签名使用）。

### 运维监控

- **为健康检查创建 CloudWatch 告警**：状态变化时及时通知。
- **打开 Resolver 查询日志**：排查解析问题并满足审计。
- **API 调用做指数退避重试**：官方对 Route 53 API 按账号限流，超限返回 `Throttling`。
- **用 IaC 管理记录并批量提交变更**：单个 `ChangeResourceRecordSets` 请求有元素数与字符数上限（见下）。

## 常见坑与限制

- **CNAME 不能用于 zone apex**，且与同名的其他记录互斥；apex 用 Alias。
- **Alias 到同区域 CNAME 类型记录的 apex 场景不支持**：Alias 必须与目标记录类型相同。
- **HTTPS 健康检查不校验证书**，别指望它发现证书过期。
- **健康检查字符串匹配只看响应体前 5,120 字节**。
- **私有区域只在关联 VPC / 入站端点内可解析**，外部查询会走公网。
- **启用 DNSSEC 后 TTL 上限为一周**，且 KMS 密钥必须在 us-east-1、ECC_NIST_P256。
- **父区域 DNS 提供商不支持 DS 查询会导致子区域不可解析**。
- **账户级限额**（均以 DNSLimitations 页面为准，部分可申请提升）：
  - 托管区域初始 500 个；域名新账户默认 20 个。
  - 每个托管区域 10,000 条记录；每个私有托管区域可关联 300 个 VPC，超过建议改用 Profiles。
  - 健康检查 200 个活跃检查 / 账户。
  - Resolver：每 Region 每账户 4 个端点、每端点 6 个 IP、每 Region 1,000 条规则。
  - 查看 / 申请 Route 53 配额需切换到 us-east-1。
- **API 限制**：单个 `ChangeResourceRecordSets` 请求最多 1,000 个 `ResourceRecord` 元素（UPSERT 计两次）、`Value` 总字符数最多 32,000；同一托管区域在上一请求未完成时会返回 `PriorRequestNotComplete`。
- **VPC Resolver API** 每账户每 Region 每秒 5 个请求。
- 私有端点健康检查源对子网数量有固定要求（通常 3 个 AZ 中各 1 个子网，具体因 Region 而异，见官方限制页）。

## 选型与对比

**Alias vs CNAME**

| 维度 | Alias | CNAME |
| --- | --- | --- |
| 目标 | 特定 AWS 资源或同区域另一条记录 | 任意 DNS 名称 |
| Zone apex | 支持（大多数场景） | 不支持 |
| 查询计费 | 对 AWS 资源免费 | 收费；指向 Route 53 内记录时按两次计 |
| TTL | 不可自定义（沿用目标） | 可自定义 |
| dig 显示 | 显示为 A / AAAA 等类型 | 显示为 CNAME |
| 匹配规则 | 名称和类型都要匹配 | 任意类型查询都会重定向 |

**路由策略如何选**

- 单一目标 → Simple；多实例简单分发 → Multivalue（最多返回 8 条健康记录）。
- 灰度 / 按比例 → Weighted。
- 多 Region 追求低延迟 → Latency。
- 主备容灾 → Failover。
- 按用户国家 / 地区做内容或合规 → Geolocation；需要按距离并可调整流量比重 → Geoproximity。
- 已知来源网段的精细路由 → IP-based。
- 同 AZ 就近 → AZ-affinity。

**Route 53 vs CloudFront / Global Accelerator（多 Region 流量调度）**

| 维度 | Route 53 | CloudFront | Global Accelerator |
| --- | --- | --- | --- |
| 工作层面 | DNS 层，返回地址后由客户端自行连接 | CDN 与反向代理，边缘缓存并回源 | 提供固定 Anycast IP，把流量经 AWS 全球网络转发到端点 |
| 故障切换 | 受 DNS 缓存 / TTL 影响 | 通过源站组（origin group）回源切换 | 在网络层按健康状态快速切换 |
| 适用 | 通用解析与基于 DNS 的调度 | 静态与动态内容加速 | TCP / UDP 应用需要固定 IP 与快速切换 |

说明：后两列的特性概括来自对 CloudFront / Global Accelerator 一般性定位的理解，本文仅核实了二者可作为 Route 53 Alias 目标这一点，细节请以各自官方文档为准（待核实）。

## SAA 考点速记

1. **zone apex 不能用 CNAME，要用 Alias**；Alias 指向 AWS 资源查询免费，且可指向 ELB / CloudFront / S3 静态网站 / API Gateway 等。
2. **Failover 路由 = active-passive**；多活用 Weighted / Latency 搭配健康检查。
3. **Latency 路由看的是延迟，Geolocation 看的是用户位置，Geoproximity 看的是资源位置并可用 bias 调整**。
4. **Multivalue answer 最多返回 8 条健康记录**，不等于负载均衡器。
5. **Private hosted zone 只对关联的 VPC 生效**；混合云需要 Resolver 入站 / 出站端点 + 转发规则，底层通过 DX / VPN 连通。
6. **健康检查可监控公网端点、其他健康检查（calculated）、CloudWatch 告警**；私有资源用私有端点健康检查或 CloudWatch 告警。
7. **DNSSEC 仅限公有托管区域，KSK 的 KMS 密钥必须在 us-east-1（ECC_NIST_P256）**，并在父区域添加 DS 记录建立信任链。
8. **Route 53 是全球服务，配额管理要切到 us-east-1**；Alias 到 ELB 开启 Evaluate Target Health 可免建独立健康检查。

## 参考文档

- https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/Welcome.html
- https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/routing-policy.html
- https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resource-record-sets-choosing-alias-non-alias.html
- https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/ResourceRecordTypes.html
- https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/hosted-zones-working-with.html
- https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/hosted-zones-private.html
- https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/dns-failover.html
- https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/dns-failover-configuring.html
- https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/health-checks-types.html
- https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/dns-failover-determining-health-of-endpoints.html
- https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resolver.html
- https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resolver-forwarding-outbound-queries.html
- https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/dns-configuring-dnssec.html
- https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/dns-configuring-dnssec-cmk-requirements.html
- https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/DNSLimitations.html
- https://aws.amazon.com/route53/pricing/
