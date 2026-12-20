---
title: 'Amazon Kinesis Data Streams 与 Amazon Data Firehose'
description: '梳理 Kinesis Data Streams 的容量模式、shard 限制、EFO、保留期与 Queues，Amazon Data Firehose 的 Source / Destination、缓冲、动态分区、Parquet 转换与 Iceberg 目的地，以及与 Flink、MSK、SQS、SNS 的选型对比。'
pubDate: '2026-12-20'
draft: true
---

> 说明：全文已于 2026-12-20 对照 AWS 官方文档（docs.aws.amazon.com、aws.amazon.com）逐项校对，并修正了若干与官方不一致之处。仍标「待核实」的是本次未能在官方页面找到明确表述的条目，各处附有原因。不写价格数字。这些服务更新很快，数值设计前以官方页面为准。

## 概述

| 服务 | 定位 |
| --- | --- |
| Kinesis Data Streams（KDS） | 可回放、按 shard 保序的实时数据流，多个消费方各读各的 |
| Amazon Data Firehose | 全托管的投递管道，把流数据落到 S3、Iceberg、Redshift、OpenSearch、Splunk 等，不用写 consumer，没有回放 |
| Managed Service for Apache Flink | 在流上做窗口、聚合、有状态计算 |

官方文档现称 **Amazon Data Firehose**，stream 叫 Firehose stream；原名 Kinesis Data Firehose。AWS 于 2024-02-09 发布 What's New 公告宣布改名，控制台、文档和服务页面同步更换名称，服务本身不变。Managed Flink 的前身 Kinesis Data Analytics 则是在 2023-08-30 改名（见下文）。

## Kinesis Data Streams

### 容量模式

| 模式 | 说明 |
| --- | --- |
| Provisioned | 自己指定 shard 数；用 `UpdateShardCount` 扩缩，期间读写不中断；热 shard 需手动 `SplitShard` |
| On-demand Standard | 无需容量规划，自动扩缩；可承接过去 30 天写入峰值的 2 倍 |
| On-demand Advantage | 账号级设置，对该 Region 所有 On-demand 流生效；可配置 warm throughput 预热；有账号级最低用量承诺 |

要点：

- Provisioned 的 shard 数 = `ceil(max(写入 KiB/s ÷ 1024, 读出 KiB/s ÷ 2048))`。
- On-demand Standard：15 分钟内流量超过前峰值 2 倍会被限流；单 shard 超过 500 KB/s 时 15 分钟内自动 split；新建流默认 4 MB/s 写、8 MB/s 读；默认每账号最多 50 个 On-demand 流。
- On-demand 不会识别并隔离热 partition key：单个 key 超过 1 MB/s 或 1000 records/s 仍会被限流。
- On-demand Advantage：不再有按流计费的固定费用，文档称各项单价至少比 Standard 低 60%；EFO 读取无溢价；每流最多 50 个 EFO consumer；账号承诺至少 25 MiB/s 写入和 25 MiB/s 读取，不足按差额补收；开启后至少 24 小时才能关闭。
- 每个流 24 小时内最多在 Provisioned 与 On-demand 之间切换 2 次，切换不中断业务。
- Streaming tables、S3 delivery 与 Queues 只支持 On-demand 流。

### Shard 与 record 限制

| 项 | 数值 |
| --- | --- |
| 每 shard 写入 | 1 MB/s 且 1000 records/s |
| 每 shard 读取 | 2 MB/s（Provisioned 另有 2,000 records/s 的读取上限），最多 5 次 `GetRecords`/s；单次返回 10 MB 后，5 秒内再调用会报错 |
| `GetRecords` 单次 | 最多 10 MB 或 10,000 records |
| `PutRecords` 单次 | 最多 500 条，请求总大小 10 MiB |
| 单条 record | data payload（base64 编码前）最大 10 MiB；官方称 Kinesis 为偶发的 1 到 10 MiB 大 record 设计，靠 burst 容量处理 |
| Partition key | 不超过 256 字符的 Unicode 字符串，用 MD5 映射到 shard 的 hash key 范围 |
| Provisioned 默认 shard 配额 | us-east-1、us-west-2、eu-west-1 为 20,000，其他 Region 为 1,000 或 6,000 |
| On-demand 最高吞吐 | us-east-1、us-west-2、eu-west-1 为 10 GB/s 写、20 GB/s 读；其他 Region 为 200 MB/s 写、400 MB/s 读，可工单提升 |

### 保留期

默认 24 小时，最长 8760 小时（365 天）。默认保留期不额外收费；价格页把超出 24 小时到 7 天的部分算作扩展保留（Advantage 模式下扩展保留可到 1 年），超过 7 天到 365 天的部分算 long-term retention，单独计费。

### Consumer 与 Enhanced Fan-Out（EFO）

| 方式 | 说明 |
| --- | --- |
| 共享吞吐（`GetRecords`） | 同一 shard 的 consumer 共用 2 MB/s |
| EFO | 每个注册 consumer 在每个 shard 上独占 2 MB/s，通过 `SubscribeToShard` 以 HTTP/2 推送，连接最长保持 5 分钟；每流最多 20 个注册 consumer（On-demand Advantage 为 50），Queues 也计入上限 |
| KCL | 用 DynamoDB 存 lease 与 checkpoint；KCL 3.x 默认每个应用建 3 张表（lease、worker metrics、coordinator state），KCL 3.5 起可用 single table format 合并进 lease 表；resharding 后先处理完父 shard，保持同一 partition key 的顺序 |
| Firehose | 可直接以 KDS 为源；KPL 聚合的 record 会被自动 de-aggregate |
| Lambda、Managed Flink | 均可作为 consumer（官方 consumer 文档列出 Lambda、Managed Service for Apache Flink、Firehose、KCL、SDK） |

延迟：官方对比表称共享吞吐 consumer 平均约 200 ms（单 consumer），5 个 consumer 时升到约 1000 ms；EFO 通常平均约 70 ms，与 consumer 数量无关。

### 顺序与热 shard

- 顺序只在**单个 shard 内**保证；每个 shard 同一时刻只由一个 consumer 实例读取。
- 热 shard：设计高基数的 partition key；Provisioned 可手动 split；On-demand 只能均匀 split，对单个超大 key 无效。
- 超限返回 `ProvisionedThroughputExceededException`，客户端需重试并退避。
- KPL 聚合可把多条用户 record 合并成一条 KDS record，提高吞吐利用率；Firehose（以 KDS 为源时）和 KCL 会 de-aggregate（KCL 在 lease 表里用 `checkpointSubSequenceNumber` 记录聚合 record 内的位置）。

### 资源策略与加密

- **Resource-based policy**：可挂在 stream、registered consumer 和 queue 上，用于跨账号访问。限制：不支持通配符 `*`，不支持 AWS Service principal、federated principal 与 canonical user ID，策略最大 20 KB；共享 EFO 需在 stream 与 consumer 两个 ARN 上各挂一份；若流用 AWS managed KMS key 加密，要共享访问必须换成 CMK；KPL 不支持指定 stream ARN，跨账号写入需用 SDK。
- **加密**：服务端加密用 AWS KMS，会产生 KMS 费用；生产者和消费者都需要 KMS key 权限；同一流在滚动 24 小时内最多成功应用新 KMS key 25 次。传输加密：官方安全最佳实践页称 KDS 的静态与传输中数据都可加密；Data delivery 与目的地之间的通信官方明确为 TLS 1.2 及以上；Firehose 官方称全部传输中数据使用 TLS。KDS 核心 API 的最低 TLS 版本在本次检索到的官方页面中没有明确写出（待核实）。

### 新能力：Queues 与 Data delivery

| 能力 | 说明 |
| --- | --- |
| Queues | 仅 On-demand 流；按记录跟踪投递状态，consumer ack 确认，未 ack 的记录重新投递；`MaxReceiveCount` 1 到 1,000，超出后进入 dead-letter 状态；适合无状态、逐条处理，consumer 不用管理 shard、lease 与 checkpoint |
| Data delivery | 仅 On-demand 流（2026-08 发布）；KDS 可不经 consumer 直接投递到 Apache Iceberg streaming tables（落在 S3 Tables，转成 Parquet，内置 compaction 与快照清理，需在 AWS Glue Schema Registry 注册 schema，每次 delivery 新建一张表，不能投递到已有表）或通用 S3 桶（原样写入，不做转换）；源流、目标与 Schema Registry 须同账号同 Region（S3 投递的目标桶可跨账号）；源流若用 AWS managed key 加密则不能创建 delivery，须改用 CMK |

官方文档把 consumer 分为两类：stream consumer 直接读 shard，适合有状态处理；queue consumer 通过 Queue 读取，适合无状态处理。

### 计费维度（不含数字）

- Provisioned：shard-hour、PUT payload units（25 KB 计一个单位）、扩展保留、long-term retention 存储与取回、EFO（consumer-shard hour + 每 GB 读取）。
- On-demand Standard：每 GB 写入与读取、每流小时费、扩展与长期保留、EFO 每 GB、Queues 每 GB。
- On-demand Advantage：每 GB 写入与读取、扩展保留、Queues 每 GB，没有每流小时费，有账号级最低用量。

## Amazon Data Firehose

### Source 与 Destination

| 类别 | 内容 |
| --- | --- |
| Source | Direct PUT（SDK、Kinesis agent、CloudWatch Logs、CloudWatch Events、AWS IoT）、Kinesis Data Streams、Amazon MSK（MSK Serverless 作为源不支持 Iceberg 目的地） |
| 常用 Destination | S3、Redshift、OpenSearch Service / Serverless、Splunk、Apache Iceberg Tables、HTTP endpoint |
| 第三方 | Datadog、Dynatrace、LogicMonitor、MongoDB、New Relic、Coralogix、Elastic、Honeycomb、Logz.io、Sumo Logic、Splunk Observability Cloud 等 |
| Snowflake | 已进入停服流程：2027-01-14 起不再对新客户开放，现有客户可用到 2027-12-15 |

- 单条 record 最大 1,000 KiB；`PutRecordBatch` 最多 500 条或 4 MiB。
- Redshift 目的地：先写到 S3，再由 Firehose 发 `COPY` 加载到 Redshift 预置集群或 Serverless workgroup；配额页注明只支持公网可访问的 Redshift 集群。

### Buffering hints

size 单位 MB，括号内为默认值；interval 单位秒。

| 目的地 | size | interval |
| --- | --- | --- |
| S3、Iceberg、Redshift | 1-128（5） | 0-900（300） |
| OpenSearch、OpenSearch Serverless | 1-100（5） | 0-900（300） |
| Splunk | 1-5（5） | 0-60（60） |
| HTTP endpoint | 1-64（5） | 0-900（60） |

上表来自开发指南的 buffering hints 表；HTTP endpoint 的 API 参考页（`HttpEndpointBufferingHints`）写的 interval 默认值是 300 秒，与开发指南的 60 秒不一致，以实际控制台或 API 返回为准。第三方目的地（Datadog、Dynatrace 等）各有各的范围，见官方表。

- size 与 interval 必须同时设置，先到先发。
- interval 设为 0 表示零缓冲，几秒内投递，只适用于应用类目的地，不适用于 S3 备份与动态分区。
- S3 目的地 interval 小于 60 秒时用 multipart upload，S3 PUT 费用会上升。
- 投递落后时 Firehose 动态增大 buffer；开启动态分区后端到端延迟可能达到配置 buffer 时间的约 1.5 倍。

### 动态分区

- 仅用于 S3 目的地；分区键取自 record 内字段，常用 inline parsing（JQ）或 Lambda。
- 默认每个 Firehose stream 500 个 active partition，可工单提到 2,500；超出的 record 写到 S3 错误前缀（`activePartitionExceeded`）。
- 每个 active partition 最大 1 GB/s。

### 格式转换（JSON → Parquet / ORC）

需要三个要素：

1. 反序列化器：OpenX JSON SerDe（默认推荐）或 Apache Hive JSON SerDe。
2. 在 AWS Glue Data Catalog 里定义的 schema。
3. 序列化器：Parquet 或 ORC。

注意：非 JSON 输入（如 CSV）要先用 Lambda 转成 JSON；转换失败的 record 写入 S3 错误桶；JSON 数组不是合法输入，多个 JSON 对象拼在一条 record 里（`{"a":1}{"b":1}`）是支持的。

### Lambda 转换

- Lambda buffer：size 0.2 到 3 MB（默认 1 MB），interval 0 到 900 秒（默认 60 秒）。
- 同步调用，请求与响应都不能超过 6 MB；Lambda 超时上限 5 分钟。
- 失败处理：因网络超时或达到 Lambda 调用上限而失败时，默认重试 3 次，仍失败则跳过该批 record 并视为处理失败；单条 record 的转换状态为 `ProcessingFailed` 同样视为失败。失败的 record 写入 S3 的 `processing-failed` 目录。
- 输出字段约定（`recordId`、`result` 等）在本次检索到的官方页面中没有展开，待核实。

### Apache Iceberg 目的地

- 表可自管在 S3，也可放在 S3 Tables；一个 stream 可路由到多张表，支持 insert、update、delete，可配合 Lake Formation 做表级与列级权限。
- 约束：
  - 只支持通过 Iceberg GlueCatalog API 创建的库表，库表名不能含 `-`。
  - Direct PUT 吞吐上限：us-east-1、us-west-2、eu-west-1 为 5 MiB/s，其他 Region 为 1 MiB/s；设置 `AppendOnly=true` 后自动扩展吞吐，只能通过 `CreateDeliveryStream` API 设置。
  - 吞吐越高，能支持的活跃分区数越少（此处吞吐指 Lambda 转换之后写入 Iceberg 的量，不是源端摄入量）：不超过 20 MB/s 约 3,000 个，20 到 40 MB/s 为 1,000 个，40 到 400 MB/s 为 100 个，400 到 750 MB/s 为 50 个，750 MB/s 到 1.5 GB/s 为 1 个。
  - 只取第一层 JSON 节点（嵌套对象需对应表里的 struct 或 map 列，官方称支持 16 层嵌套），列名与类型必须与表完全匹配，源数据多出的字段会被跳过，不匹配会写入 S3 错误桶。
  - 一条 record 只能有一个 JSON 对象；以 KDS 为源且用 KPL 聚合时，Firehose 会自动 de-aggregate。
  - 不建议多个 Firehose stream 写同一张表（乐观并发控制，提交冲突）。
  - update 是写 delete file 加 insert，会产生 S3 PUT 费用；不支持全局 delete。
  - 需要自行做 compaction 与快照清理（Glue 自动 compaction，或 Athena `OPTIMIZE`、`VACUUM`）。
  - Iceberg library 版本 1.5.2；不支持 MSK Serverless 作为源。
  - 加密 S3 Tables 的 KMS 参数要配在 S3 Tables 侧。
  - 不支持中国区、GovCloud 和几个新 Region（Taipei、Malaysia、New Zealand、Mexico Central）。

### 失败与备份

| 目的地 | 行为 |
| --- | --- |
| S3 | 持续重试；Direct PUT 最多保留 24 小时，超时数据丢失；KDS 或 MSK 源按源的保留期重试。只有 Lambda 处理失败或 Parquet 转换失败才写 S3 错误桶 |
| Redshift | retry 0 到 7200 秒，之后跳过该批，把 manifest 写到 S3 的 `errors/` |
| OpenSearch | retry 0 到 7200 秒，失败文档进入 S3 的 `AmazonOpenSearchService_failed/` |
| Splunk、HTTP | retry 超时后失败数据备份到 S3 |

- 备份 S3 的设置只在源为 Direct PUT 或 KDS 时可用；备份 S3 的 buffer 为 1 到 128 MiB、60 到 900 秒。
- 目的地投递与 S3 备份写入同时失败时，投递会实际暂停。

### 配额

- Direct PUT 单 stream：us-east-1、us-west-2、eu-west-1 为 500,000 records/s、2,000 requests/s、5 MiB/s；其他 Region 为 100,000 records/s、1,000 requests/s、1 MiB/s。
- 以 KDS 为源时，这些吞吐限制不适用，Firehose 自动伸缩。
- MSK 源默认每分区 10 MB/s 读取，单条 record 最大 10 MB；开启 Lambda 时单条最大 6 MB。

### 计费维度（不含数字）

按摄入量计费。Direct PUT 与 KDS 为源时，按 record 数乘以向上取整到 5 KB 的大小计算，所以**小 record 更贵**；MSK 与 Vended Logs 源不按 5 KB 取整，Iceberg 目的地也按 GB 摄入量计、不取整（Lambda 额外增加的字节同样计费）。另有格式转换、动态分区（处理量、投递对象数、JQ 解析时间）、VPC 投递、CloudWatch Logs 解压与数据传输费。

## Managed Service for Apache Flink 与 Kinesis Video Streams

- **Amazon Managed Service for Apache Flink**：托管 Flink，支持 Java、Scala、Python、SQL；托管计算资源、AZ 故障恢复、并行计算、自动扩缩、checkpoint 与 snapshot。有两种形态：常驻 Flink 应用（streaming ETL、持续运行），以及基于 Zeppelin 的 Studio notebook（交互式探索，可提升为常驻应用）。AWS 于 2023-08-30 宣布 Amazon Kinesis Data Analytics 改名为 Amazon Managed Service for Apache Flink（Studio 同步改名为 Managed Service for Apache Flink Studio），已运行的应用无需改动；官方建议 SQL 应用迁到 Managed Flink 或 Studio。可使用任意 Apache Flink sink connector，官方常用示例有 Kinesis Data Streams、Kafka 与 MSK、S3、DynamoDB、Firehose。
- **Amazon Kinesis Video Streams**：全托管服务，把设备（手机、摄像头、无人机、车载摄像头等）的实时视频流式传到云端，用于实时视频处理或批量视频分析；也可摄取音频、热成像、深度、RADAR 等非视频的时序数据。数据按保留期持久存储、静态加密，并按生产者时间戳与摄取时间戳建立时间索引；官方强调它不只是视频存储，也可在控制台或自建应用中实时观看。

## 选型对比

MSK、SQS、SNS 的定位已对照各自官方开发者指南；「何时用」一列是选型建议，不是官方原文。

| 服务 | 定位 | 何时用 |
| --- | --- | --- |
| KDS | 可回放、按 shard 保序，多 consumer，保留 24 小时到 365 天 | 实时自定义处理、多个消费方、重放历史、有状态分析 |
| Firehose | 全托管投递管道，没有重放 | 只需把流数据落到 S3、Iceberg、Redshift、OpenSearch、Splunk 等，可选轻量转换、格式转换、动态分区 |
| MSK | 全托管服务，运行开源 Apache Kafka，现有 Kafka 应用与工具无需改代码；有 Provisioned（Standard 与 Express broker）和 Serverless 两种形态 | 已有 Kafka 生态或需要 Kafka API，对吞吐、保留、分区控制要求高；Firehose 可以 MSK 为源 |
| SQS | 托管队列，消费者处理完后删除消息；默认保留 4 天，可设 60 秒到 14 天；标准队列至少一次投递，FIFO 队列支持恰好一次处理；无回放 | 解耦微服务、任务队列、逐条可靠处理 |
| SNS | pub/sub，发布到 topic 后推送给多个订阅者（SQS、Lambda、HTTP、Firehose、邮件、短信等）；不为订阅者长期存储消息，只有 FIFO topic 可开启归档并回放，保留最长 365 天 | 一条消息推送给多个订阅者 |

KDS 新增的 Queues 让一部分用法接近 SQS 风格的逐条 ack 与 DLQ；有序重放与多消费方仍是 KDS 的主场。

## 典型架构

1. **日志 / 事件落湖**：应用日志或 IoT 数据 → Firehose（Direct PUT、KDS 或 MSK 为源）→ 可选 Lambda 转换 → Parquet 转换 + 动态分区 → S3 → Athena 查询。
2. **实时入湖到 Iceberg**：KDS 或 Firehose 直接投递到 Iceberg / S3 Tables → Athena、Spark、Trino 查询。注意上文 Iceberg 目的地的并发与 compaction 约束。
3. **实时分析**：KDS → Managed Service for Apache Flink（窗口、聚合）→ DynamoDB、S3、Kinesis、MSK、Firehose 等 sink（Flink 可用任意 Flink sink connector，官方列出的常用 sink 即这些）。
4. **多消费方扇出**：同一个 KDS，用 EFO 给不同团队各自独立的 2 MB/s，同时挂一个 Firehose 做归档。
5. **日志到 SIEM / 观测平台**：CloudWatch Logs subscription → Firehose → Splunk、Datadog、HTTP endpoint，失败数据备份到 S3。
6. **事件驱动微服务**：SNS 扇出到多个 SQS 队列，各服务独立消费（SQS 官方文档推荐的 fanout 模式，可避免订阅者离线时丢消息）；需要有序回放时再引入 KDS 或 MSK。

## 最佳实践

- partition key 选高基数字段，避免热 shard；生产者与消费者都要处理限流重试。
- 只需要落库、不需要自定义处理时，用 Firehose，不要自己写 consumer。
- 落 S3 的流数据：用 Firehose 做 Parquet 转换，并配置合理的 buffer，避免小文件；后续用 compaction 治理。
- Iceberg 目的地一张表只配一个 Firehose stream，避免提交冲突。
- record 尽量合并后再写入（KPL 聚合、批量 `PutRecords`），降低按 5 KB 向上取整的 Firehose 摄入成本。
- 所有投递链路配置失败备份与告警，下游要对重复数据幂等。

## 参考

- Data Streams 概念：<https://docs.aws.amazon.com/streams/latest/dev/key-concepts.html>
- Data Streams 限制：<https://docs.aws.amazon.com/streams/latest/dev/service-sizes-and-limits.html>
- Firehose 简介：<https://docs.aws.amazon.com/firehose/latest/dev/what-is-this-service.html>
- Firehose 配额：<https://docs.aws.amazon.com/firehose/latest/dev/limits.html>
- Firehose 缓冲：<https://docs.aws.amazon.com/firehose/latest/dev/buffering.html>
- Firehose 动态分区：<https://docs.aws.amazon.com/firehose/latest/dev/dynamic-partitioning.html>
- Firehose 格式转换：<https://docs.aws.amazon.com/firehose/latest/dev/record-format-conversion.html>
- Firehose Iceberg 目的地：<https://docs.aws.amazon.com/firehose/latest/dev/apache-iceberg-destination.html>
- Managed Service for Apache Flink：<https://docs.aws.amazon.com/managed-flink/latest/java/what-is.html>
- Firehose 改名公告（2024-02-09）：<https://aws.amazon.com/about-aws/whats-new/2024/02/amazon-data-firehose-formerly-kinesis-data-firehose>
- Managed Flink 改名公告（2023-08-30）：<https://aws.amazon.com/about-aws/whats-new/2023/08/amazon-managed-service-apache-flink>
- Kinesis Video Streams：<https://docs.aws.amazon.com/kinesisvideostreams/latest/dg/what-is-kinesis-video.html>
- Data Streams 模式选择：<https://docs.aws.amazon.com/streams/latest/dev/how-do-i-size-a-stream.html>
- Data Streams EFO：<https://docs.aws.amazon.com/streams/latest/dev/enhanced-consumers.html>
- Data Streams 资源策略与跨账号：<https://docs.aws.amazon.com/streams/latest/dev/controlling-access.html>
- Data Streams Queues 配额：<https://docs.aws.amazon.com/streams/latest/dev/queues-quotas.html>
- Data Streams streaming tables 与 S3 delivery：<https://docs.aws.amazon.com/streams/latest/dev/data-delivery.html>
- Firehose 备份与缓冲：<https://docs.aws.amazon.com/firehose/latest/dev/create-configure-backup.html>
- Firehose 失败处理：<https://docs.aws.amazon.com/firehose/latest/dev/retry.html>
- Firehose Iceberg 限制：<https://docs.aws.amazon.com/firehose/latest/dev/apache-iceberg-considerations.html>
- Amazon MSK：<https://docs.aws.amazon.com/msk/latest/developerguide/what-is-msk.html>
- Amazon SQS：<https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/welcome.html>
- Amazon SNS：<https://docs.aws.amazon.com/sns/latest/dg/welcome.html>
