---
title: 'Amazon EventBridge 在数据管道中的用法'
description: '整理 EventBridge 的 Event Bus、Rules、Pipes、Scheduler、Archive & Replay、Schema Registry 与配额，以及它在 S3 事件驱动数据管道里的位置和注意事项。'
pubDate: '2026-12-20'
draft: true
---

> 说明：本文已于 2026-12-20 对照 AWS 官方文档逐项核对（配额页、event pattern、Pipes、Archive & Replay、Scheduler、S3 与 EventBridge、重试 / DLQ、Custom Event Bus 等页面）。仍待核实的只有：① S3 → EventBridge 与 S3 直连通知在延迟、成本上的量化对比（官方无对比数据）；② Scheduler 的 DLQ 细节（本次未读到对应页面）。不写价格。

## 概述

**Amazon EventBridge** 是无服务器的事件总线：事件源把事件发到 Event Bus，按 Rule 的 event pattern 匹配后路由到一个或多个 Target。在数据分析场景里，它主要承担三件事：

- **事件路由**：S3 新对象、Glue Job 状态变化、Athena 查询完成等 AWS 服务事件，路由到 Step Functions、Lambda、SQS 等。
- **定时触发**：用 Scheduler 按 cron / rate 启动批处理流程。
- **点对点集成**：用 Pipes 把 SQS、Kinesis、DynamoDB Streams、MSK 等源接到目标，中间可过滤和加工。

它不是数据通道：事件是**小消息**，不适合承载大批量数据本身，数据仍然放 S3 / Kinesis，事件里只带指针（bucket、key）。

## 核心组件

| 组件 | 作用 | 要点 |
| --- | --- | --- |
| Event Bus | 接收并路由事件 | default（每账号每 Region 自带，接收 AWS 服务事件）、custom（应用自定义）、partner（SaaS 合作伙伴事件源）。官方现把 Custom Event Bus 分为两套：Classic（用 Rule + Target 路由）和新的 Custom Event Bus（EventsV2，用 subscriber 订阅，保留事件、支持 FIFO 与发布时去重，每个 subscriber 一个 Target）。本文 Rule / Target 的说明针对 default 与 Classic bus |
| Rule | 按 event pattern 匹配事件并送到 Target | pattern 运算符：精确匹配、prefix、suffix、equals-ignore-case（可与 prefix / suffix 组合）、anything-but（可组合 prefix、suffix、equals-ignore-case、wildcard）、numeric、exists、null / 空串、cidr、wildcard、`$or`。wildcard 及 anything-but 的 prefix / suffix / ignore-case / wildcard 变体仅 event bus 支持，Pipes 不支持 |
| Target | 事件的接收方 | 每条 Rule 最多 5 个 Target（不可调）；可配 Input Transformer 改写 payload |
| Pipes | source → filter → enrichment → target 的点对点管道 | source 含 SQS、Kinesis、DynamoDB Streams、MSK、Amazon MQ、自管 / 第三方 Apache Kafka；enrichment 可用 Lambda、Step Functions（仅 Express 工作流）、API Gateway、API destination；若 source 有序，顺序会一直保持到 target |
| Scheduler | 独立的调度服务 | 支持 cron、rate、one-time（at）；可指定 IANA 时区（自动处理夏令时）、flexible time window、可设重试次数与失败触发最长保留时间；至少一次投递；未设 flexible window 时触发精度为 60 秒；DLQ 细节待核实 |
| Archive & Replay | 归档事件并按时间范围回放 | 按 pattern 归档，保留天数可设（默认永久保留）；每个 archive 只对应一个源 bus，只能回放回该源 bus，可限定回放到指定 Rule；回放事件带 `replay-name` 字段，不会被再次归档 |
| Schema Registry | 事件 schema 的注册与发现 | 支持 discovery 与自定义 / 上传 schema，格式为 OpenAPI 3 和 JSONSchema Draft4，可下载多语言代码绑定 |
| API destinations | 向外部 HTTPS 端点投递事件 | 需配合 Connection（Basic / API key / OAuth）；请求超时 5 秒，不支持 mTLS；除 CONNECT、TRACE 外的 HTTP 方法均可 |

### Event Bus + Rule 与 Pipes 的区别

| 维度 | Event Bus + Rule | Pipes |
| --- | --- | --- |
| 模式 | 一对多（fan-out） | 一对一 |
| 典型源 | AWS 服务事件、自定义应用事件 | 队列 / 流（SQS、Kinesis、DynamoDB Streams、MSK） |
| 加工 | Input Transformer | filter + enrichment + Input Transformer |
| 适用 | 解耦、路由、广播 | 把队列 / 流消费并投递到目标，少写胶水代码 |

## 配额（已核实，来自官方配额页）

| 项 | 数值 | 备注 |
| --- | --- | --- |
| Targets per rule | 5 | 不可调；仍是当前值（官方配额页 Classic 部分与 event bus 概述页均写 5）。EventsV2 bus 不用 Rule，每个 subscriber 对应 1 个 Target，所以该限制不适用 |
| Rules per bus | 默认 300（af-south-1、eu-south-1 为 100） | 可调 |
| Event pattern 大小 | 2,048 字符 | 可调 |
| 含 wildcard 的 Rule | 每 bus 30 条 | 不可调 |
| Event buses | Classic 默认 100 / Region；EventsV2 默认 5 | 均可调；官方把 Custom Event Bus 分成 Classic 与 EventsV2 两套配额 |
| EventsV2 单 bus 吞吐 | 500,000 events/s | 不可调 |
| PutEvents 吞吐（Classic） | 按 Region 区分，us-east-1 为 10,000/s | 可调；其他未列出的 Region 为 400/s |
| Pipes per account | 1,000 | |
| 并发 pipe executions | 1,000；us-east-1、us-west-2、eu-west-1 为 3,000 | |
| Schema Registry | registries 10；schemas 每 registry 100；versions 每 schema 100；discoverers 10；discovered schemas 200 | 均可调 |
| API destinations | 默认 3,000 个；connections 3,000；每个 API destination 调用速率默认 300/s | 均可调 |
| Archive & Replay | 每账号每 Region 最多 10 个并发 replay；replay 记录 90 天后删除 | |
| Scheduler | schedules 默认 10,000,000 / Region；schedule groups 500；CreateSchedule 5,000 TPS（主要 Region，其余 250）；invocations 1,000 TPS（主要 Region，其余 500）；Input 上限 256 KB；单个 schedule 读写 10 TPS | 前述配额均可调，Input 上限与单 schedule 速率不可调；one-time schedule 执行完仍占配额，建议用 ActionAfterCompletion 自动删除 |

配额会变，设计前以官方配额页为准。

## 可靠性与重试

- **投递语义**：default / Classic bus 到 Target 是至少一次（at-least-once），可能重复，**不保证顺序**，Target 必须幂等（依据官方 AWS Decision Guide 与 Troubleshooting 页；该决策指南页较旧，但与现行说明不冲突）。新的 Custom Event Bus 可为 subscriber 选 `FIFO`，在同一 event group 内按发布顺序投递，并可在发布时 5 分钟内去重；这不适用于 default / Classic bus。
- **重试**：Classic / default bus 上 Rule 的 Target 默认重试最长 24 小时、最多 185 次（指数退避加抖动），每个 Target 可调低；重试耗尽且未配 DLQ 则事件被丢弃。新 Custom Event Bus 上，由 subscriber 的 `RetryPolicy` 控制：`MaxRetryAttempts` 取值 0–185（默认 5），`MaxEventAgeInSeconds` 取值 60–86,400（默认 300）。
- **DLQ**：配置在 Target 级别，只支持标准 SQS 队列（不支持 FIFO），且必须与 Rule 在同一 Region；耗尽重试后事件进 DLQ，用于排查和重放。权限不足、资源不存在等不可重试错误会不经重试直接进 DLQ。
- **跨账号 / 跨 Region**：用 resource policy 授权，或把另一个 bus 设为 Target；Global endpoints 用于故障转移。

## 在数据管道里的位置

### S3 → EventBridge

在 Bucket 上开启 “Send notifications to Amazon EventBridge”，对象事件（Object Created、Object Deleted 等）进入 default bus，再用 Rule 按 bucket 和 key prefix 过滤。开启后所有事件类型都会发送，不能按类型选择；配置约需 5 分钟生效。

与 S3 直连 Lambda / SQS / SNS 的通知相比：

| 维度 | S3 直连通知 | S3 → EventBridge |
| --- | --- | --- |
| 过滤能力 | 事件类型加 key 前缀 / 后缀过滤 | 完整的 event pattern；但事件类型无法在 S3 侧选择，需在 Rule 里过滤 |
| Target 数量 | 目的地为 SNS、SQS（不支持 FIFO）、Lambda | 多个 Rule、每条 5 个 Target，可 fan-out；可借 EventBridge 投递到 SQS FIFO |
| 附加能力 | 无 | Archive & Replay、跨账号、API destination |
| 延迟与成本 | 官方：通常数秒，偶尔一分钟或更久，至少一次投递 | 官方未给出可对比的延迟 / 成本数据（待核实） |

### 典型链路

```text
S3 (Object Created) → EventBridge Rule（bucket + prefix 过滤，Input Transformer）
                    → Step Functions（Standard）
                    → Glue Job / Athena CTAS / Iceberg MERGE
```

- 事件至少投递一次，状态机要**幂等**：例如用「对象 key + version」做 execution name，或在 Iceberg 里用 MERGE 去重。
- 在 Rule 的 Target 上配 DLQ 和重试，避免突发失败丢事件。
- 定时批处理（每小时 compaction、每日汇总）用 Scheduler，不要塞进 Rule 的 cron。

## 最佳实践

- **事件里只带指针**，不带数据；大对象留在 S3。
- **Target 必须幂等**，并配置 DLQ；监控 `FailedInvocations`、DLQ 深度等指标。
- **按业务拆 Custom Bus**，default bus 只留 AWS 服务事件；用 resource policy 控制谁能 PutEvents。
- **用 Archive & Replay 做回溯**：下游逻辑修复后可回放历史事件。注意：回放只回到源 bus，不保证与原顺序一致（按事件时间以 1 分钟为间隔分批回放），建议归档后等约 10 分钟再回放，Target 需用 `replay-name` 字段识别回放事件并保持幂等。
- **pattern 写精确**：精确到 bucket + prefix + 事件类型，避免无关事件触发昂贵的下游。
- **注意 Target 上限**：每条 Rule 5 个且不可调，需要更多下游时先扇出到 SNS 或另一个 bus。

## 常见误区

| 误区 | 事实 |
| --- | --- |
| EventBridge 保证按序且仅一次 | default / Classic bus 至少一次、不保证顺序；仅新 Custom Event Bus 的 FIFO subscriber 可在 event group 内保序 |
| 可以把数据放进事件里传输 | 事件是小消息，大数据走 S3 / Kinesis |
| Rule 的 Target 不够就继续加 | 每条 Rule 最多 5 个，不可调 |
| Pipes 可以替代 Event Bus | Pipes 是点对点，没有 fan-out 路由 |

## 参考

- EventBridge 配额：<https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-quota.html>
- Event patterns：<https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-event-patterns.html>
- Pipes：<https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-pipes.html>
- Archive & Replay：<https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-archive.html>
- Scheduler 配额：<https://docs.aws.amazon.com/scheduler/latest/UserGuide/scheduler-quotas.html>
- Scheduler 调度类型：<https://docs.aws.amazon.com/scheduler/latest/UserGuide/schedule-types.html>
- 重试策略：<https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-rule-retry-policy.html>
- DLQ：<https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-rule-dlq.html>
- Custom Event Bus（EventsV2）：<https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-custom-bus.html>
- S3 事件通知：<https://docs.aws.amazon.com/AmazonS3/latest/userguide/EventNotifications.html>
- S3 与 EventBridge：<https://docs.aws.amazon.com/AmazonS3/latest/userguide/EventBridge.html>
