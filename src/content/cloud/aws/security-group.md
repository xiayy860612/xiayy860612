---
title: 'Amazon VPC Security Group 功能介绍与最佳实践'
description: '梳理 Amazon VPC Security Group 的核心概念、连接跟踪、规则与引用、配额、共享与治理、排障方法，并给出三层架构设计与最佳实践及 SAA 考点速记。'
pubDate: '2026-12-05'
draft: true
---

## 概述

Security Group（安全组）是 VPC 里的虚拟防火墙：它控制"允许进入、允许离开"与之关联的资源（典型是 EC2 实例的 ENI）的流量。例如把安全组关联到 EC2 实例后，它就决定该实例的入站与出站流量。

- 每个 VPC 创建时自带一个 default 安全组，也可以再创建多个自定义安全组。
- 使用安全组本身不额外收费。
- 官方把安全组定位为控制 VPC 网络访问的**首要手段**；Network ACL 作为无状态、粗粒度的补充层。

## 核心概念

| 概念 | 要点 |
| --- | --- |
| 作用层级 | 实例（ENI）级别，不是子网级别 |
| 有状态 | 允许的请求，其响应流量不受另一方向规则限制 |
| 只有允许规则 | 不能写 deny 规则；没有匹配的 allow 规则即被拒绝 |
| 新建安全组默认 | 无入站规则（不允许任何入站）；有一条允许全部出站的规则；删掉后若没有出站规则则不允许任何出站 |
| 规则组成 | 协议、端口范围（或 ICMP type/code）、来源/目标、可选描述 |
| 来源/目标类型 | 单个 IP（/32 或 /128）、CIDR（IPv4/IPv6）、Prefix List ID、安全组 ID |
| 多个安全组 | 关联到同一资源的多个安全组，其规则合并成一个规则集后统一判断 |
| 规则变更 | 对关联该安全组的所有资源自动生效；每条规则有唯一规则 ID，CLI/API 可按 ID 修改或删除 |
| 命名 | 名称在 VPC 内唯一、不区分大小写、不能以 `sg-` 开头；名称与描述最长 255 字符 |

安全组**不过滤**去往/来自以下对象的流量：Amazon DNS、DHCP、EC2 实例元数据、ECS 任务元数据端点、Windows 许可证激活、Amazon Time Sync Service、默认 VPC 路由器使用的保留 IP。需要过滤 Route 53 Resolver 的 DNS 请求，应使用 Route 53 Resolver DNS Firewall。

## 常用功能

### 1. 创建安全组与增删规则

- 做什么：定义"谁能以什么协议/端口访问资源"。
- 典型用法：每类资源（ALB、应用、数据库、堡垒机）一个安全组，规则按最小权限添加。
- 注意：规则变更自动应用到所有关联资源，但已被跟踪的连接不会立刻断开（见下节）。

```bash
# 创建安全组（命令为 EC2 CLI 标准用法）
aws ec2 create-security-group --group-name app-sg \
  --description "app tier" --vpc-id vpc-xxxxxxxx

# 添加入站规则：允许来自另一个安全组的 HTTP（对照 VPC Peering 文档中的示例）
aws ec2 authorize-security-group-ingress --group-id sg-aaaa1111 \
  --protocol tcp --port 80 --source-group sg-bbbb2222

# 删除规则
aws ec2 revoke-security-group-ingress --group-id sg-aaaa1111 \
  --protocol tcp --port 80 --source-group sg-bbbb2222
```

### 2. 连接跟踪（Connection Tracking）与有状态

- 做什么：安全组用连接跟踪记录进出实例的流量，规则按"连接状态"判断。被跟踪连接的响应按"已建立连接"处理，即使出站规则不允许也能离开，反之亦然。
- 对 TCP/UDP/ICMP 之外的协议：只跟踪 IP 地址与协议号；实例发出流量后，对端在 600 秒内回送同类流量，会被视为响应而放行。
- **未被跟踪（untracked）的流量**：当某方向规则对 TCP/UDP 放行全部来源（0.0.0.0/0 或 ::/0），且反方向有放行全部端口（0-65535）、全部地址的规则，该流量不被跟踪，响应依据规则而不是跟踪表放行。此时若删除或修改放行规则，现有连接会**立即中断**；而被跟踪的连接在规则收窄后不会被打断，直到超时。
- 自动被跟踪的连接：经由 Egress-only Internet Gateway、Global Accelerator、NAT Gateway、Network Firewall 端点、NLB、PrivateLink（接口型 VPC Endpoint）、Lambda（Hyperplane ENI）、DynamoDB Gateway Endpoint 的连接。ICMP 总是被跟踪。
- 想让规则变更立刻切断连接：使用 Network ACL（无状态，阻断规则会打断现有连接）。
- 每个实例可跟踪的连接数有上限，超限后新连接的包会被丢弃；可用 `conntrack_allowance_available` / `conntrack_allowance_exceeded` 这两个网络性能指标监控。
- 空闲跟踪超时可在 ENI 上配置（仅 Nitro 实例）：

| 超时项 | 最小 | 最大 | 默认 |
| --- | --- | --- | --- |
| TCP established | 60 秒 | 432000 秒 | Nitro v6 实例类型（P6e-GB200 除外）为 350 秒，其他为 432000 秒 |
| UDP | 30 秒 | 60 秒 | 30 秒 |
| UDP stream | 60 秒 | 180 秒 | 180 秒 |

- 注意：长连接（连接池、持久 HTTP）在较短默认超时的实例上应调整 TCP established 超时，并让 TCP keepalive 间隔小于 5 分钟。

### 3. 引用安全组（Security Group Referencing）

- 做什么：把另一个安全组 ID 作为规则的来源/目标，匹配的是**关联了该安全组的资源的私有 IP**；被引用安全组里的规则不会被复制进来。
- 典型用法：应用层只放行来自 ALB 安全组的流量，数据库只放行来自应用层安全组的流量。资源扩缩容时无需维护 IP。
- 计入规则数：引用安全组的规则只算 1 条，与被引用安全组大小无关。
- 引用范围：
  - 入站规则：同一 VPC、有 VPC Peering 的 VPC、有 Transit Gateway 的 VPC 之间可引用。
  - 出站规则：同一 VPC 或有 VPC Peering 的 VPC（官方规则页未列 Transit Gateway）。
  - 对端 VPC Peering 必须是 `active` 状态；跨账户（同 Region）写成 `账号ID/sg-xxxx`；跨 Region 的 Peering 不能引用，应使用对端 VPC 的 CIDR。
- 限制：流量被路由经过中间设备（middlebox）时，引用对方安全组并不能放行，需要引用对方私有 IP 或其子网 CIDR。
- Stale 规则：被引用的安全组被删除、或 Peering 被删除，规则变为 stale，不会自动清理，需手动删除。

```bash
# 查看自己的安全组是否被对端 VPC 的安全组引用
aws ec2 describe-security-group-references --group-id sg-bbbb2222

# 列出 VPC 内的 stale 规则
aws ec2 describe-stale-security-groups --vpc-id vpc-aaaaaaaa
```

### 4. Prefix List

- 做什么：把一批 CIDR 放进 Managed Prefix List，在规则中以 `pl-xxxx` 引用，便于统一维护。
- 注意：引用客户管理的前缀列表时，规则数按该列表的**最大条目数**计算（如最大 20 则占 20 条）；引用 AWS 托管前缀列表按其 weight 计算。官方配额页：每 Region 前缀列表默认 100 个，每个前缀列表最大条目默认 1,000，每种资源类型对前缀列表的引用默认 10,000。

### 5. 多安全组关联与合并

- 一个资源可关联多个安全组，规则合并为一个集合后判断，没有"优先级"与"拒绝覆盖"。
- 典型用法：通用安全组（如运维、监控入口）+ 角色专属安全组叠加。
- 注意：每个网络接口可关联的安全组数有配额，见"配额"。

### 6. 默认安全组

- 每个 VPC 都有名为 `default` 的安全组，不能删除（报 `Client.CannotDelete`），但可以修改规则。
- 默认入站：允许来自该安全组自身成员的所有流量；默认出站：允许所有 IPv4 出站，VPC 有 IPv6 CIDR 时再加一条允许所有 IPv6 出站。
- 若创建资源时未指定安全组，会自动关联 default 安全组。官方建议为具体资源创建专用安全组，而不是依赖 default。

### 7. 在各类资源上的用法

| 资源 | 用法要点 |
| --- | --- |
| EC2 | 关联在实例的 ENI 上；不指定则使用 VPC 的 default 安全组 |
| ELB（ALB/NLB） | ALB 安全组放行监听端口来源；目标只允许来自 LB 安全组的流量（官方 VPC 文档的三层示例）。ALB/NLB 支持共享安全组 |
| RDS | 规则的来源可以是 IP 范围或另一个 VPC 安全组；以应用层安全组作为来源即可放行所有应用实例。出站规则通常不适用于数据库实例，只在其作为客户端时有效（如 Oracle 出站 database link）。CLI：`aws rds modify-db-instance --db-instance-identifier <name> --vpc-security-group-ids <sg-id>` |
| Lambda（VPC） | 通过 `--vpc-config` 指定子网与安全组，Lambda 在其中创建 Hyperplane ENI；同一子网+安全组组合可被多个函数复用 ENI。连接到公有子网并不会让函数获得公网访问 |
| 接口型 VPC Endpoint | 为 endpoint 的 ENI 关联安全组（默认关联 VPC 的 default 安全组），需放行来自 VPC 内资源的 HTTPS（443）等预期流量 |

```bash
# Lambda 挂到 VPC 并指定安全组（命令来自 Lambda 官方文档）
aws lambda update-function-configuration --function-name my-function \
  --vpc-config SubnetIds=subnet-xxxx,subnet-yyyy,SecurityGroupIds=sg-xxxx
```

### 8. 安全组共享与跨 VPC 关联

- 共享（AWS Organizations + AWS RAM）：同一 Organization、同一 Region；共享者必须同时拥有 VPC 和安全组；default 安全组、默认 VPC 里的安全组不能共享；参与者可在共享 VPC 创建自己的安全组但不能再共享。共享后参与者在共享子网启动资源时可使用该安全组，所有者更新规则会作用到参与者资源。
- 取消共享：已关联的 ENI 仍会收到规则更新；参与者不能再新建关联；所有者要等参与者全部解除关联后才能删除该安全组。
- 配额影响：参与者在同一 ENI 上同时用自有与共享安全组时，"每 ENI 安全组数"取所有者与参与者配额的较小值。
- 另有 Security Group VPC Association 功能，可把安全组关联到同 Region 的其他 VPC（详细限制本文未读到，待核实）。

### 9. 治理：AWS Firewall Manager 与 AWS Config

- Firewall Manager 安全组策略三种用途：把 common 安全组下发到指定账号与资源、审计规则以发现并修复不合规规则、审计使用情况以清理未使用/冗余的安全组。
  - 建议：策略范围排除 Firewall Manager 管理员账号；审计策略先关闭自动修复，确认影响后再开启；与外部工具管理同一批安全组时用标签排除，避免互相修复形成循环；短时间内（如 15 分钟）不要反复关联/解除同一安全组，否则可能漏事件。
  - 限制：不支持通过 AWS RAM 共享的安全组；不支持 RDS 创建的 ENI、Fargate 服务类型创建的 ENI、NLB 的 ENI；对 EC2 ENI 的变更感知可能延迟，通常数小时，最长约 6 小时。
- AWS Config 托管规则 `VPC_SG_OPEN_ONLY_TO_AUTHORIZED_PORTS`（vpc-sg-open-only-to-authorized-ports）：检查对 0.0.0.0/0 或 ::/0 开放的入站 TCP/UDP 是否只在授权端口，参数 `authorizedTcpPorts`、`authorizedUdpPorts` 用逗号分隔，可写区间如 `443,1020-1025`；触发方式为配置变更与周期性。
- 官方 VPC 安全最佳实践还提到：用 AWS Security Hub CSPM 检查非预期的网络可达性，用 Network Access Analyzer 识别非预期访问。

### 10. 排障：Reachability Analyzer 与 VPC Flow Logs

- Reachability Analyzer：对源与目标做配置分析，可达时给出逐跳路径，不可达时指出阻断组件（安全组、NACL、路由表、负载均衡器等）；按每次分析计费。适合"改完配置后验证连通意图"。CLI 具体命令请对照其 CLI 入门文档（本文未读，待核实）。
- VPC Flow Logs：记录进出网络接口的 IP 流量，可发布到 CloudWatch Logs、S3、Amazon Data Firehose；可用于诊断过严的安全组规则、观察到达实例的流量与方向；采集在流量路径之外，不影响吞吐与延迟；会产生 vended logs 的写入与存储费用。
- 排障思路：先用 Reachability Analyzer 定位是否 SG/NACL/路由问题，再用 Flow Logs 看实际流量是否到达。

## 典型架构

三层架构：每层一个安全组，下一层以上一层的安全组 ID 作为来源，不依赖 IP。

```text
Internet
   |  HTTP/HTTPS (0.0.0.0/0)
   v
+---------------------------+
| ALB            [sg-alb]   |  入站: TCP 80/443 from 0.0.0.0/0
+---------------------------+
   |  TCP 8080 (应用端口)
   v
+---------------------------+
| App 层(EC2/ECS) [sg-app]  |  入站: TCP 8080 from sg-alb
+---------------------------+
   |  TCP 3306 (数据库端口)
   v
+---------------------------+
| DB 层(RDS)      [sg-db]   |  入站: TCP 3306 from sg-app
+---------------------------+

运维入口(可选): sg-bastion 仅允许公司出口 CIDR 的 22 端口
  -> sg-app / sg-db 增加入站: TCP 22 from sg-bastion
```

要点：

- ALB 入站对公网开放，应用层与数据库层都不对 0.0.0.0/0 开放。
- 应用层和数据库层通过"引用安全组"放行，扩缩容不用改规则。
- 官方示例中的 Web/数据库放在不同子网，并为 ALB、Web、DB 分别建安全组，与上图一致。
- 端口号（8080、3306）是示例，按实际应用设置。

## 最佳实践

### 安全

- 只授权特定 IAM 主体创建和修改安全组：防止规则被随意放开。
- 每类职责一个安全组，数量尽量少：减少误配风险（官方建议）。
- SSH(22)/RDP(3389) 只放行指定 IP 段，不要 0.0.0.0/0 或 ::/0：避免全网可探测。
- 不开大范围端口，每个端口限制到需要的来源/目标：缩小攻击面。
- 优先引用安全组而不是 IP：规则随资源自动跟随，减少遗漏。
- 不依赖 default 安全组承载业务：它默认允许成员间全部互通。
- 需要收紧出站时删除"全部出站"规则，改为明确的出站白名单：降低数据外传与横向移动风险。
- 增加 NACL 作为子网级纵深防御（拒绝特定流量、防止实例漏配安全组）。
- 用 Config 规则 / Firewall Manager 审计对 0.0.0.0/0 开放的端口：持续发现漂移。

### 高可用

- 安全组是区域内 VPC 级资源，规则不绑定 AZ：多 AZ 部署同一套安全组即可，无需按 AZ 复制规则。
- 对 ELB 后端，连接跟踪超限时扩容实例数量或规格（官方建议）：避免新连接被丢弃。
- 变更前先在测试环境验证，并用 Reachability Analyzer 验证连通意图：避免误改造成中断。

### 性能

- 避免非对称路由，或把过滤交给 NACL：非对称路由下被跟踪的流量会降低实例峰值性能。
- 必须使用连接跟踪时，将空闲超时设到合适的最短值：减少连接跟踪表耗尽。
- 长连接应用配置 TCP keepalive（小于 5 分钟）并按需调高 TCP established 超时：避免被误判空闲。
- 引用大前缀列表前先算好规则占用：避免超过每安全组规则配额。

### 成本

- 安全组本身免费：不要为省钱合并职责不同的安全组，而应通过命名与标签管理。
- Flow Logs 会产生 vended logs 费用：按需选择范围（VPC/子网/ENI）并给目标资源打成本分配标签。
- 用 Firewall Manager 使用情况审计清理未使用安全组：减少配额占用与管理负担。

### 运维监控

- 给规则写描述（最长 255 字符）并统一命名与打标签：便于审计与回溯。
- 开启 VPC Flow Logs 并与 GuardDuty、Athena 等配合分析：发现拒绝流量与异常访问。
- 监控 `conntrack_allowance_exceeded` 指标：及时发现连接跟踪丢包。
- 定期清理 stale 规则（`describe-stale-security-groups`）：避免规则失效后遗留。
- 用 IaC（CloudFormation/Terraform）管理安全组：变更可审查、可回滚。

## 常见坑与限制

- 没有 deny：想"封掉某个 IP"只能靠 NACL，不能靠安全组。
- 规则变更不会立刻切断被跟踪的连接，已建立的会话会持续到超时；只有未被跟踪的流量会立即受影响。
- 放行 0.0.0.0/0 双向全部流量会让该流被判定为未跟踪，规则变更会立即断连，行为与窄规则不同。
- 安全组无法拦截 Route 53 Resolver（VPC+2）DNS、元数据、DHCP、Time Sync 等流量。
- 规则数不等于条数：引用前缀列表按其最大条目/weight 计入。
- 跨 Region 的 VPC Peering 无法引用对端安全组，只能用 CIDR；Transit Gateway 仅入站规则可引用（据官方规则页）。
- 经过中间设备的路径，引用安全组不生效，要引用私有 IP 或子网 CIDR。
- 被引用的安全组删除后，规则变 stale 且不会自动清理。
- 新建安全组没有入站规则，所以新建后"连不上"是正常现象。
- 接口型 Endpoint 默认挂 default 安全组，需要主动换成放行 443 的专用安全组。
- Firewall Manager 对 RDS、Fargate、NLB 的 ENI 有支持限制。
- 官方 RDS 文档写"一个安全组最多 20 条规则"，与 VPC 配额页的 60 不一致（待核实，建议以 Service Quotas 实际值为准）。

### 配额（来自 Amazon VPC quotas 官方页）

| 配额 | 默认值 | 可调整 | 备注 |
| --- | --- | --- | --- |
| 每 Region 的 VPC 安全组数 | 2,500 | 是 | 超过 5,000 时建议分页调用 describe |
| 每个安全组的入站/出站规则数 | 60 | 是 | 入站与出站分别计；IPv4 与 IPv6 规则也分别计 |
| 每个网络接口的安全组数 | 5 | 是（最多 16） | 与"每组规则数"的乘积不能超过 1,000 |
| 每个 NACL 规则数 | 20 | 是（最多 40 入/40 出） | 对比参考 |

## 选型与对比

### Security Group vs Network ACL

| 维度 | Security Group | Network ACL |
| --- | --- | --- |
| 作用层级 | 实例（ENI）级 | 子网级 |
| 适用范围 | 所有关联该安全组的实例 | 所有关联子网内的实例 |
| 规则类型 | 只有 allow | allow 与 deny |
| 规则评估 | 评估全部规则后决定 | 按编号升序，匹配即停止 |
| 返回流量 | 自动允许（有状态） | 必须显式允许（无状态） |
| 能否引用其他对象 | 可引用安全组、Prefix List | 仅 CIDR |
| 典型角色 | 首要访问控制 | 次级控制、封禁特定流量、子网护栏 |

### 引用安全组 vs 引用 CIDR

| 维度 | 引用安全组 | 引用 CIDR |
| --- | --- | --- |
| 维护成本 | 低，随成员自动变化 | 高，IP 变化需改规则 |
| 规则占用 | 1 条 | 1 条 |
| 适用场景 | 同 VPC、同 Region Peering、入站可跨 TGW | 跨 Region、中间设备路径、本地网络/公网 |
| 精度 | 以私有 IP 匹配成员 | 取决于 CIDR 大小 |
| 风险 | 删除被引用组产生 stale 规则 | CIDR 过宽易放大暴露面 |

## SAA 考点速记

- 安全组是有状态的、实例（ENI）级、只有 allow 规则；NACL 是无状态的、子网级、有 allow/deny，按编号顺序评估。
- 新建安全组默认拒绝全部入站、允许全部出站；default 安全组默认允许同组成员互通，且不能删除。
- 要封禁某个恶意 IP，用 NACL deny，不能用安全组。
- 三层架构：ALB 安全组对公网开放，应用层引用 ALB 安全组，数据库引用应用层安全组。
- 多个安全组关联同一资源时规则取并集（聚合）。
- 规则变更自动应用到所有关联资源；已被跟踪的连接不会立刻中断，想立即阻断用 NACL。
- 引用对端安全组：同 Region 的 VPC Peering 可以（跨账户用 `账号ID/sg-id`），跨 Region 不行，只能用 CIDR。
- 默认配额：每 ENI 5 个安全组（最多调到 16），每组 60 条入站/出站规则；排障用 Reachability Analyzer 与 VPC Flow Logs，治理用 Config 与 Firewall Manager。

## 参考文档

- https://docs.aws.amazon.com/vpc/latest/userguide/vpc-security-groups.html
- https://docs.aws.amazon.com/vpc/latest/userguide/security-group-rules.html
- https://docs.aws.amazon.com/vpc/latest/userguide/default-security-group.html
- https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/security-group-connection-tracking.html
- https://docs.aws.amazon.com/vpc/latest/peering/vpc-peering-security-groups.html
- https://docs.aws.amazon.com/vpc/latest/userguide/infrastructure-security.html
- https://docs.aws.amazon.com/vpc/latest/userguide/amazon-vpc-limits.html
- https://docs.aws.amazon.com/vpc/latest/userguide/vpc-security-best-practices.html
- https://docs.aws.amazon.com/vpc/latest/userguide/security-group-sharing.html
- https://docs.aws.amazon.com/waf/latest/developerguide/security-group-policies.html
- https://docs.aws.amazon.com/config/latest/developerguide/vpc-sg-open-only-to-authorized-ports.html
- https://docs.aws.amazon.com/vpc/latest/reachability/what-is-reachability-analyzer.html
- https://docs.aws.amazon.com/vpc/latest/userguide/flow-logs.html
- https://docs.aws.amazon.com/vpc/latest/privatelink/vpce-interface.html
- https://docs.aws.amazon.com/lambda/latest/dg/configuration-vpc.html
- https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/Overview.RDSSecurityGroups.html
