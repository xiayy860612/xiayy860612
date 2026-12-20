---
title: 'AWS Step Functions 在数据管道中的用法'
description: '整理 Step Functions 的 Standard 与 Express 工作流、Distributed Map、服务集成模式、错误处理、JSONata，以及与 Glue Workflows、MWAA 的对比和典型数据管道。'
pubDate: '2026-12-20'
draft: true
---

> 说明：本文已于 2026-12-20 对照 AWS 官方文档（Step Functions Developer Guide、Athena、Glue、Lambda、MWAA 用户指南）逐项核对。仍待核实的只有：Athena `OPTIMIZE`/`VACUUM` 的完整语法与限制（只核对了示例，未逐条核对限制）、Glue Workflows 与 MWAA 的计费与适用场景对比（官方文档未给出对比结论，属经验判断）。不写价格。

## 概述

**AWS Step Functions** 是无服务器的工作流编排服务，用 Amazon States Language（ASL）描述状态机，可视化设计用 Workflow Studio。在数据分析里，它负责把「事件触发 → 校验 → ETL → 查询 → 通知」这些步骤串起来，并提供重试、错误分支、并行和等待。

## Standard 与 Express

以下内容已对照官方「Choosing workflow type」与「Service quotas」页面核实。工作流类型创建后不可更改。

| 维度 | Standard | Express |
| --- | --- | --- |
| 最长执行时间 | 1 年 | 5 分钟（控制台同步调用 `StartSyncExecution` 60 秒超时，用 SDK/CLI 可到 5 分钟） |
| 执行语义 | 工作流 exactly-once | 异步：at-least-once；同步：at-most-once |
| 计费维度 | state transition 数 | 执行次数 + 总时长 + 内存消耗 |
| 执行历史 | 关闭后保留 90 天（可通过工单缩短到 30 天），单次执行最多 25,000 个事件；控制台和 API 可查 | Step Functions 不保存，需开启 CloudWatch Logs；历史条目数不限 |
| 服务集成模式 | 支持 Request Response、`.sync`、`.waitForTaskToken` | 仅支持 Request Response，不支持 `.sync` 与 `.waitForTaskToken` |
| Distributed Map / Activity | 支持 | 不支持 |
| 典型场景 | 长流程、人工审批、批处理编排、非幂等操作（如启动 EMR 集群） | 高频短流程、流数据处理、IoT，适合幂等操作 |

数据管道的**主编排**通常用 Standard；高频、短时、可重放的小处理再考虑 Express。

## 状态类型

Task、Choice、Parallel、Map、Pass、Wait、Succeed、Fail（共 8 种，其中除 Task 外的 7 种在 Workflow Studio 里称 Flow 状态）。

## Map 与 Distributed Map

Distributed Map 用于大规模并行处理，例如处理 S3 里成千上万个对象：

- 仅 **Standard** 父工作流支持；每个迭代是一个独立的**子工作流执行**，历史与父工作流分离。
- 子工作流类型可选 STANDARD 或 EXPRESS（`ExecutionType`）。
- 适用于：数据集超过 256 KiB、事件历史超过 25,000 条，或并发需求超过 40。
- `MaxConcurrency` 不指定或为 0 时，默认并行 10,000 个子执行。
- `MaxConcurrency` 的单个 Map Run 上限为 10,000 个并行子执行（硬配额）；每个账号每个区域最多 1,000 个未完成的 Map Run。
- `ItemReader` 的 `ReaderConfig.InputType` 取值：`CSV`、`JSON`、`JSONL`、`PARQUET`、`MANIFEST`；也可直接用前一状态的 JSON 数组，或用 `s3:listObjectsV2` 列对象。**支持 Parquet**（行组最大 256 MB、footer 最大 5 MB，不支持 `VersionId`）。
- `ManifestType` 可选 `ATHENA_DATA`（Athena `UNLOAD` 生成的 manifest，数据格式 CSV/JSONL/Parquet）或 `S3_INVENTORY`（仅 CSV 格式的 S3 Inventory，且不能再指定 `InputType`）。
- `Transformation: LOAD_AND_FLATTEN`（2025-09 新增）：配合 `listObjectsV2`，直接读取对象内容而不是对象元数据，免去嵌套 Distributed Map。
- 压缩：输入文件支持外部 GZIP、ZSTD 压缩；Parquet 内部支持 GZIP、ZSTD、Snappy。单个 S3 文件最大 10 GB；S3 桶必须与状态机在同一账号、同一区域；`MaxItems` 上限 1 亿。
- `ItemBatcher` 分批；`ResultWriter` 把结果写回 S3。
- `ToleratedFailurePercentage` / `ToleratedFailureCount` 控制容错（默认 0，即任一子执行失败或超时，Map Run 即失败；两者都设时超过任一即失败），超限报 `States.ExceedToleratedFailureThreshold`。
- Map Run 是独立资源，有自己的 ARN 和 CloudWatch 指标。

## 服务集成

| 类型 | 说明 |
| --- | --- |
| Optimized integrations | 针对常用服务定制，官方建议优先使用，如 Lambda、Glue、Glue DataBrew、Batch、ECS/Fargate、EKS、SNS、SQS、EventBridge、DynamoDB、SageMaker AI、Bedrock、Step Functions；**Athena、EMR、EMR on EKS、EMR Serverless 也是优化集成** |
| AWS SDK integrations | 像 AWS SDK 一样调用 400+ 服务、19,000+ API 操作（旧文常见的「200+ 服务、9000+ API」已过时）；仅支持 Request Response 与 `.waitForTaskToken`，不支持 `.sync` |
| HTTP Task | 调用 HTTPS API（公网 SaaS 或 VPC 内私有 API），单次调用时长上限 60 秒 |

### 集成模式

| 模式 | 写法 | 行为 | 适用 |
| --- | --- | --- | --- |
| Request Response | 默认 | 调用后立刻进入下一状态 | 触发即走 |
| Run a Job | `.sync` | 等待作业完成（仅 Standard，仅部分优化集成支持） | Glue、Batch、ECS、EMR、Athena 等 |
| Wait for Callback | `.waitForTaskToken` | 暂停，等外部回调 token（仅 Standard） | 人工审批、外部系统 |

数据管道相关集成支持的模式：Athena、Glue、EMR、EMR Serverless 支持 Request Response 与 `.sync`，不支持 `.waitForTaskToken`；Lambda 支持 Request Response 与 `.waitForTaskToken`，不支持 `.sync`。Athena 的 `.sync` 仅 `StartQueryExecution` 支持，`StopQueryExecution`、`GetQueryExecution`、`GetQueryResults` 只有 Request Response。

## 错误处理

- 只有 Task、Parallel、Map 状态支持 `Retry` 与 `Catch`；Catch 不能捕获顶层执行失败。
- **Retry**：`ErrorEquals`（必填）、`IntervalSeconds`（默认 1）、`MaxAttempts`（默认 3，0 表示不重试）、`BackoffRate`（默认 2.0）、`MaxDelaySeconds`、`JitterStrategy`（`FULL` 或 `NONE`，默认 `NONE`）。重试按状态转换计费。
- **Catch**：`ErrorEquals`（必填）、`Next`（必填）、`ResultPath`（仅 JSONPath）。先 Retry，重试耗尽或未定义才轮到 Catch。例如失败后发 SNS 告警或写失败表。
- 内置错误名（均以 `States.` 开头）：`States.ALL`、`States.DataLimitExceeded`、`States.ExceedToleratedFailureThreshold`、`States.HeartbeatTimeout`、`States.Http.Socket`、`States.ItemReaderFailed`、`States.Permissions`、`States.ResultWriterFailed`、`States.Runtime`、`States.TaskFailed`、`States.Timeout`；JSONata 表达式求值失败报 `States.QueryEvaluationError`。
- `States.ALL` 必须单独出现且放在最后，但**捕获不到** `States.DataLimitExceeded` 和 `States.Runtime`（前者需显式写入 `ErrorEquals`，后者不可重试）。`States.TaskFailed` 匹配除 `States.Timeout` 以外的任意已知错误。
- Lambda 建议显式处理 `Lambda.ServiceException`、`Lambda.SdkClientException` 等瞬时错误。

## JSONata 与 JSONPath

状态机可用 JSONata 或 JSONPath 处理数据，由顶层或单个状态的 `QueryLanguage` 字段指定（省略时默认 JSONPath，可在单个状态上逐步迁移到 JSONata）。JSONata 状态用 `{% %}` 包裹表达式（不再用 `.$` 后缀），使用 `Arguments`、`Output`、`Assign`（变量）、`Items` 等字段，输入通过 `$states.input` 读取，Choice 用 `Condition`；JSONata 实现基于 JSONata 2.0.6，不支持 `$eval`（用 `$parse`）。JSONPath 专用字段有 `InputPath`、`Parameters`、`ResultSelector`、`ResultPath`、`OutputPath`、`ItemsPath`、`MaxConcurrencyPath`、`ToleratedFailurePercentagePath` 等，在 JSONata 状态里无效。新写的状态机优先考虑 JSONata，同一个状态里不要混用两套字段。

## 与其他编排方案对比

各方案的事实描述已对照官方文档，「适用场景」栏为经验判断，官方未给出对比结论。

| 方案 | 定位 | 要点 |
| --- | --- | --- |
| Step Functions | 通用无服务器状态机 | 原生 AWS 集成，内置重试与 Catch，适合事件驱动和长流程 |
| Glue Workflows | 编排多个 Glue crawler、job 和 trigger | 官方描述只覆盖 crawler、job、trigger，起始 trigger 可为定时、手动或 EventBridge 事件；单个 workflow 内组件总数建议不超过 100；与 Glue 紧耦合，不适合跨服务 |
| MWAA（Airflow） | 托管 Apache Airflow，用 Python 写 DAG | 创建的是 Airflow 环境（scheduler 与 worker 为 Fargate 容器，带独立元数据库），生态丰富，适合已有 Airflow 资产或复杂调度依赖；环境需要自己规划与运维，计费方式待核实 |
| Lambda 自编排 | 代码里调用 | 单次函数超时上限为 1,800 秒（30 分钟），状态和重试要自己实现 |
| SQS | 消息队列 | 不是编排器，没有流程状态 |

## 典型数据管道

```text
S3 Object Created → EventBridge → Step Functions (Standard)
   ├─ Distributed Map：并行处理对象 / 分区
   ├─ glue:startJobRun.sync：ETL
   ├─ athena:startQueryExecution.sync：校验 / CTAS / MERGE
   └─ Catch：SNS 告警
        ↓
   Iceberg 表（Glue Data Catalog / S3 Tables）
```

- Athena 的 `MERGE INTO`（仅 Iceberg 表，Athena 引擎版本 3）、`OPTIMIZE ... REWRITE DATA USING BIN_PACK`（压缩）、`VACUUM`（快照过期与孤儿文件清理，保留期由表属性 `vacuum_max_snapshot_age_seconds` 控制）可作为维护步骤；完整限制待核实。
- 上游事件至少投递一次，因此用「对象 key + version」做 execution name，或在 Iceberg 里 MERGE 去重。

## 最佳实践

- 主编排用 Standard；需要处理大量对象时用 Distributed Map，并设置 `ToleratedFailurePercentage`。
- 状态机里**只传指针**（S3 key、表名、分区），不要传大 payload；任务、状态或执行的单次输入/输出上限为 256 KiB（UTF-8 字符串，Standard 与 Express 相同，硬配额），超限报 `States.DataLimitExceeded`。
- 所有 Task 加 Retry，并为已知的不可重试错误写 Catch 分支。
- 长作业用 `.sync`，让状态机等待结果而不是自己轮询。
- 用 execution name 保证幂等，避免同一事件重复启动。Standard 下，同名且仍在运行的执行会返回幂等响应；执行历史清除（90 天）后名称才可复用。Express 不自动管理幂等，同名会并发执行。

## 参考

- Distributed Map：<https://docs.aws.amazon.com/step-functions/latest/dg/state-map-distributed.html>
- 选择工作流类型：<https://docs.aws.amazon.com/step-functions/latest/dg/choosing-workflow-type.html>
- 服务集成：<https://docs.aws.amazon.com/step-functions/latest/dg/integrate-services.html>
- 错误处理：<https://docs.aws.amazon.com/step-functions/latest/dg/concepts-error-handling.html>
- 数据转换（JSONata）：<https://docs.aws.amazon.com/step-functions/latest/dg/transforming-data.html>
- ItemReader：<https://docs.aws.amazon.com/step-functions/latest/dg/input-output-itemreader.html>
- 优化集成列表：<https://docs.aws.amazon.com/step-functions/latest/dg/integrate-optimized.html>
- 服务配额：<https://docs.aws.amazon.com/step-functions/latest/dg/service-quotas.html>
