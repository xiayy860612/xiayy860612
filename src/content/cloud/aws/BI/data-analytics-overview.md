---
title: 'AWS 数据分析服务总览与选型'
description: '按「摄取、存储、目录与治理、处理、服务、消费」分层梳理 Glue、Athena、Redshift、EMR、Lake Formation、OpenSearch、QuickSight、MSK、DMS、Zero-ETL、SageMaker Lakehouse 等服务，并给出查询引擎选型表。'
pubDate: '2026-12-20'
draft: true
---

> 说明：本文是 BI 系列的总览，Kinesis / Firehose、EventBridge、Step Functions、S3 + Parquet + Iceberg 各有单独文章。2026-12-20 已对照官方文档（docs.aws.amazon.com 各服务指南、aws.amazon.com 产品与定价页）逐项核对，并据此更正。仍待核实（官方页面未直接给出或本次未逐页查到，见各处标注）：Zero-ETL 中由 Glue 承担的集成的计费细节；Quick 嵌入分析与 Capacity 的计费方式，以及直接查询 Athena / Redshift、自然语言查询、行级安全的官方原文；Glue Python shell 与 Glue Streaming 的数据源和计费；EMR on EKS 除 Spark 外的框架；Athena 的 Trino 版本；Firehose、Glue Streaming 读 MSK；DMS Serverless 与 Kinesis 目标；SageMaker Catalog 与 DataZone 的构建关系。另有重要变化：Glue for Ray 已关闭新客户，Lake Formation governed tables 已弃用，AWS Data Exchange 已宣布终止支持。不写价格数字，只列计费维度。

## 分层参考架构

| 层 | 作用 | 典型服务 |
| --- | --- | --- |
| Ingest 摄取 | 把数据送进来 | Kinesis Data Streams、Firehose、MSK、DMS、Zero-ETL、Glue ETL、AppFlow（SaaS 到 S3 / Redshift 的托管传输） |
| Store 存储 | 持久化 | S3（Parquet / Iceberg，S3 Tables）、Redshift managed storage |
| Catalog / Govern 目录与治理 | 元数据、权限、质量 | Glue Data Catalog、Lake Formation、Glue Data Quality、Schema Registry、DataZone / SageMaker Catalog |
| Process 处理 | 转换与计算 | Glue、EMR、Athena Spark、Redshift SQL、Amazon Managed Service for Apache Flink |
| Serve 服务 | 面向查询 | Redshift、Athena、OpenSearch、DynamoDB 等应用库 |
| Consume 消费 | 面向人 | AWS Quick（含 Quick Sight，前身 QuickSight）、SageMaker Unified Studio、第三方 BI（JDBC / ODBC）、Data Exchange（已宣布终止支持，见下） |
| Orchestrate 编排（横切） | 把步骤串起来 | EventBridge、Step Functions，另有 MWAA、Glue Workflows |

```text
源 → [Kinesis / MSK / DMS / Zero-ETL] → S3 (Parquet / Iceberg) ─┬→ Athena
                                              │                 ├→ Redshift (Spectrum)
                          Glue Catalog + Lake Formation          ├→ EMR
                                              │                 └→ OpenSearch
                                         Glue / Flink 处理 → QuickSight
```

## 各服务要点

### AWS Glue

- **是什么**：无服务器数据集成。
- **能力**：Data Catalog（Hive 兼容元数据，Athena、EMR、Redshift Spectrum 共用，支持 Iceberg 表优化）；Crawlers 自动推断 schema 与分区；ETL jobs（Spark，Glue Studio 可视化；官方文档称引擎为 Spark 或 Ray，Python shell 与 Streaming 的具体数据源本次未逐项核实，待核实）；Glue Data Quality（DQDL 规则，基于 DeeQu，可作用于 Data Catalog 表与 ETL 作业，支持 ML 异常检测）；Schema Registry（Avro / JSON Schema / Protobuf，与 Kafka、MSK、Kinesis Data Streams、Managed Flink、Lambda 集成，官方称 Serverless 且免费）；另有 Zero-ETL 集成（见下）。
- **Ray 已关闭新客户**：AWS Glue for Ray 自 2026-04-30 起不再对新客户开放，老客户可继续使用但不再增加新功能，官方建议迁移到 EKS 上的 Ray（KubeRay）。官方“服务维护”清单中的 Glue 条目只有 Ray jobs。
- **适用**：批量 ETL、元数据中心。
- **坑**：Spark 有冷启动；crawler 对大表慢（官方提供 incremental crawl 与 S3 event crawl 来提速；“显式定义分区”为经验建议）；DPU 配额。
- **计费维度**：ETL / Crawler / Data Quality 按 DPU·时（Streaming 计费方式待核实）；Catalog 按元数据对象存储（分区索引、table version、列统计也算）与请求数，列统计生成、compaction 等 optimizer 另按 DPU·时（详见 [glue-data-catalog](/cloud/aws/bi/glue-data-catalog/)）；Schema Registry 不收费。

### Amazon Athena

- **是什么**：对 S3 的无服务器交互式 SQL，另可运行 Apache Spark（notebook 或 Spark API）；2026-12-01 起还有 preview 阶段的 DuckDB 引擎。SQL 引擎（engine version 3）对应的 Trino 版本，官方页面没有给出（待核实）。完整介绍见 [athena](/cloud/aws/bi/athena/)。
- **能力**：Workgroups（成本控制、结果位置、引擎版本隔离）；Partition projection（不查 Catalog 直接推算分区，适合高基数分区）；CTAS / INSERT INTO（转 Parquet / ORC、分桶）；Federated query（Lambda connector 查 RDS、DynamoDB、Redshift 等）；Apache Spark；Iceberg 读写与时间旅行。
- **适用**：即席查询、日志分析。
- **坑**：按扫描量计费，务必列式 + 分区；并发与 DML 配额；联邦查询性能受 Lambda 限制。
- **预留容量**：官方文档现称 capacity reservations（容量预留），按 DPU 计量（1 DPU 约 4 vCPU / 16 GB，每个预留最少 4 DPU）并分配给 Workgroup；不支持配置为 Spark 的 Workgroup。旧称 Provisioned Capacity 仅在个别文档与邮件地址中残留。
- **计费维度**：扫描数据量（或容量预留的 DPU）、Spark 按 DPU·时、联邦查询的 Lambda 费用。

### Amazon Redshift

- **是什么**：云数仓（MPP 列存）。
- **能力**：Provisioned（RA3 与较新的 RG 实例类型，托管存储）与 Serverless（RPU 自动伸缩）；Spectrum 查 S3；Zero-ETL（支持源见下节，近实时）；Streaming ingestion（Kinesis Data Streams / MSK 直接进 materialized view，数据不经 S3 中转，无需 Firehose；官方文档还提到 Confluent Cloud 等外部 Kafka）；Data sharing（跨集群、账户、Region 零拷贝共享）；Iceberg：可查询 Glue Data Catalog 中的 Iceberg 表（支持 v1 / v2 / v3），支持 Iceberg 表上的多语句事务与时间旅行，也可 INSERT INTO / CTAS 导入本地表（不支持 COPY）。
- **适用**：高并发 BI、复杂 join、稳定负载的数仓。
- **坑**：Provisioned 需容量规划；Serverless 有最小 RPU 基线与自动暂停后的冷启动；RA3 集群经 Spectrum 查数据湖时按扫描量另计，而 RG 集群与 Serverless 用自身算力查数据湖，官方称无单独的数据湖查询费用。
- **计费维度**：Provisioned 按节点·时；Serverless 按 RPU·秒；托管存储 GB；RA3 上的 Spectrum 扫描量；Concurrency Scaling。

### Amazon EMR

- **是什么**：托管 Hadoop / Spark / Hive / Presto / Flink / HBase 等。
- **形态**：on EC2（最灵活，可用 Spot）；on EKS（Spark 跑在已有 K8s 集群）；Serverless（免管集群，可配置 pre-initialized capacity 预热 worker 以减少启动时间；官方文档只列出 Apache Spark 与 Apache Hive 两种运行时）。EMR on EKS 官方描述聚焦 Spark，是否支持其他框架本次未核实（待核实）。
- **适用**：大规模 Spark、开源生态、需要精细调优或自定义库。
- **坑**：EC2 集群运维成本高。
- **计费维度**：EC2 实例 + EMR 附加费；EKS 同理；Serverless 按 vCPU·时 / GB·时 / 存储。

### AWS Lake Formation

- **是什么**：数据湖集中治理，建在 Glue Data Catalog 上。
- **能力**：库、表、列、行、cell 级权限；LF-tags（基于标签的 ABAC）；跨账户共享；hybrid access mode（IAM 与 Lake Formation 权限并存，逐步迁移）；在 Athena、EMR、Redshift Spectrum、Glue ETL 等引擎（官方列表中还有 Quick）中强制执行列、行、cell 级权限；可在 Data Catalog 中建立联邦 catalog（Redshift、S3 Tables 及外部数据源）。**Governed tables 已弃用**：2024-12-31 起不能再创建事务、写入或经 Athena 查询，Governed Table API 自 2025-02-17 起失败；官方建议用 Athena 迁到 Iceberg（Hive、Iceberg、Hudi、Delta 表不受影响）。注意 Lake Formation 定价页仍保留 governed tables 的计费条目，属历史遗留，以弃用公告为准。
- **适用**：多账户、多引擎的统一细粒度授权。
- **坑**：与 IAM / S3 权限并存时需切换到 Lake Formation 模式（hybrid mode 迁移）；各引擎对行 / 列过滤的支持程度不同；Iceberg 与 Lake Formation 的限制见 S3 + Iceberg 一篇。
- **计费**：官方定价页称创建权限以及集成服务使用权限“不收费”，只计底层服务。

### Amazon OpenSearch Service / Serverless

- **是什么**：搜索、日志与观测分析、向量检索。
- **能力**：Domain（托管集群，UltraWarm / 冷存储分层）；Serverless（collection：search / time series / vector search 三类，创建后不可更改类型；索引与搜索的 OCU 分开配置，自动伸缩）；OpenSearch Ingestion（托管 Data Prepper）；向量检索（RAG）；Direct query 零 ETL 原地查询 CloudWatch Logs、S3、Security Lake、Amazon Managed Service for Prometheus（S3 需自行在 Glue Data Catalog 建表，用 SQL / PPL 查询）。
- **适用**：全文检索、日志分析、向量检索。
- **坑**：Serverless 有最小 OCU 基线；Domain 需分片与容量规划。
- **计费维度**：Domain 按实例·时 + EBS；Serverless 按 OCU·时（索引与搜索分别）；存储 GB；OSI 的 OCU。

### AWS Quick（原 Amazon QuickSight / Quick Suite）

- **命名关系（官方文档原话大意）**：AWS Quick 由 Amazon QuickSight 演进而来；QuickSight 作为 “AWS Quick Sight” 继续存在，是 Quick 内的一个功能（交互式数据可视化与 BI），现有 QuickSight 的 API、SDK 与集成无需改动。Quick 的其他功能包括 Quick Flows、Quick Automate、Quick Index、Quick Research，以及 Apps in AWS Quick。AWS 博客标题为 “Quick Sight evolves to Quick”。文档产品名在 “Amazon Quick Suite” 与 “AWS Quick” 之间尚未统一（URL 路径同时有 quicksuite、quicksight、quick），写作时两者都可能见到。
- BI 能力：dashboard、SPICE 内存引擎、连接数据源建 dashboard、嵌入式分析。直接查询 Athena / Redshift、自然语言查询、行级安全本次未在官方页面逐条核对（待核实）。Lake Formation 的细粒度权限可在 Quick 中生效。
- 计费维度：组织订阅方案现为 Essentials / Professional / Enterprise，个人为 Free / Plus / Max；旧的 QuickSight Reader 按用户许可在 Quick 可用地区升级为 Essentials，BI Author 在 2027-03-31 前升级为 Enterprise；SPICE 按 GB·月为可选项。Capacity（会话）与嵌入分析的当前计费方式官方定价页未说明（待核实）。

### Amazon MSK

- **是什么**：托管 Apache Kafka，形态有 Provisioned（Standard / Express 两类 broker）、Serverless（仅部分 Region，强制 IAM 访问控制，不支持 ACL）、MSK Connect、MSK Replicator（在 MSK Provisioned 集群间复制）。
- **适用**：已有 Kafka 生态、高吞吐事件流；Redshift streaming ingestion、Managed Flink 都可读 MSK，Serverless 与 Glue Schema Registry 集成；Firehose、Glue Streaming 读 MSK 本次未逐页核对（待核实）。
- **坑**：Provisioned 需规划 broker 与分区；Serverless 有吞吐与分区上限。
- **计费维度**：broker 时、存储、吞吐（Express）；Serverless 按集群时 + 分区时 + 数据量；Connect 按 MCU·时。

### AWS DMS

- **是什么**：数据库迁移与持续复制（一次性迁移或持续同步变更），官方文档列出 DMS Fleet Advisor（资产发现）与 DMS Schema Conversion（异构 schema 转换）；DMS Serverless 与 CDC 的细节本次未单独核对（待核实）。
- **适用**：异构迁移，CDC 入湖（目标官方列出 S3、DynamoDB、Redshift 等，Kinesis 作为目标未逐页核对，待核实）。自建数据库源到 Redshift 的 Zero-ETL 也通过 DMS 配置。
- **坑**：LOB 与 DDL 变更处理；源端需开启日志；CDC 延迟取决于实例规格。
- **计费维度**：复制实例时（或 Serverless DCU）、存储、数据传输。

### Zero-ETL integrations

- 托管的「源 → 分析目标」近实时复制，无需自建管道。
- **到 Redshift 的源**（Redshift 文档）：Aurora MySQL / PostgreSQL、DynamoDB、RDS for MySQL / Oracle / PostgreSQL、Oracle Database@AWS、应用类（Salesforce、Salesforce Marketing Cloud Account Engagement、SAP、ServiceNow、Instagram ads、Meta ads、Zendesk），以及自建 MySQL、PostgreSQL、SQL Server、Oracle。
- **经 Glue 的源与目标**（Glue 文档）：源为 DynamoDB、Oracle Database@AWS、Facebook Ads、Instagram Ads、Salesforce、Salesforce Marketing Cloud Account Engagement、SAP OData、ServiceNow、Zendesk、Zoho CRM，以及自建 Oracle、SQL Server、MySQL、PostgreSQL；目标为 SageMaker Lakehouse 下的通用 S3、S3 Tables、Redshift managed storage，以及 Redshift 数据仓库。自建数据库源只能写入 Redshift 数据仓库。
- **到 OpenSearch**：CloudWatch Logs、Security Lake、S3（direct query）、DynamoDB、DocumentDB。
- 坑：源 / 目标版本与 Region 限制；schema 变更行为。
- 计费：Lakehouse 定价页明确 “不对 zero-ETL 集成额外收费”，仍计 Redshift 存储与算力、跨 AZ 传输等；Redshift 文档的定价指引同时指向 Aurora、RDS、DynamoDB、Glue 定价页，Glue 承担的集成的具体计费项待核实。

### SageMaker Lakehouse、Unified Studio 与 DataZone

- Amazon SageMaker 官方称 “next generation of Amazon SageMaker”，**SageMaker Unified Studio** 是统一的开发入口（数据、分析、AI / ML、生成式 AI）。**SageMaker Lakehouse** 是 Iceberg 兼容的开放湖仓架构，统一 S3 数据湖（含 S3 Tables）与 Redshift 数仓；Glue 文档现写作 “Lakehouse architecture of Amazon SageMaker”。Iceberg REST 对外访问来自 Glue Data Catalog 的 Iceberg REST 端点（官方 Lakehouse 产品页未直接提及，来自 Glue / Lake Formation 文档）。
- **SageMaker Catalog** 与 DataZone：Unified Studio 管理控制台与 API 仍使用 DataZone 的控制台和 HTTPS API（`console.aws.amazon.com/datazone`），DataZone 文档与服务页仍然存在，且 DataZone 控制台可从 SageMaker 管理控制台进入。官方页面未给出 “SageMaker Catalog 建立在 DataZone 之上” 的原话，该关系为推断，保留待核实。
- 权限由 Lake Formation 提供，官方定价页称细粒度权限通过 Lake Formation “无额外费用”。
- 计费：Lakehouse 官方定价页称只为使用的资源付费，元数据与 API 请求按 Glue Data Catalog 费率，开启统计收集或 Iceberg 压缩另计 Glue 费用，zero-ETL 集成不额外收费。

### AWS Data Exchange

第三方数据集的订阅与分发服务，数据集类型含 Files、API、Redshift、S3、Lake Formation（Preview）。**已宣布终止支持**：2026-12-15 公告，2027-01-15 起不再接收新订阅者，2028-02-28 终止支持（控制台、API、订阅全部不可用）；期间不再增加新功能，官方推荐迁移到 AWS Marketplace 的 Data as a Service（DaaS）。新项目不应再把它作为依赖。

## 查询引擎选型

| 场景 | 引擎 |
| --- | --- |
| 偶发即席查询、S3 日志 | Athena |
| 高并发 BI、复杂 join、SLA 稳定 | Redshift（稳定负载用 Provisioned，波动用 Serverless） |
| 数仓 + 数据湖联合 | Redshift + Spectrum / Iceberg |
| 大规模 Spark、自定义开源栈 | EMR（偶发作业用 Serverless，已有 K8s 用 EKS） |
| 托管 ETL，少运维 | Glue |
| 跨源联邦（RDS、DynamoDB 等） | Athena Federated Query |
| 全文检索、日志观测、向量 | OpenSearch |
| 近实时事务库分析 | Zero-ETL 到 Redshift |
| 流处理入仓 | Redshift streaming ingestion（源为 Kinesis Data Streams / MSK）或 Glue Streaming |
| 多引擎共享表且统一权限 | Iceberg + Glue Catalog + Lake Formation（SageMaker Lakehouse） |

## 编排与触发

| 需求 | 选择 |
| --- | --- |
| S3 新文件 / 服务状态变化触发 | EventBridge → Step Functions |
| 定时批处理 | EventBridge Scheduler → Step Functions |
| 多步骤带重试、并行、人工审批 | Step Functions |
| 已有 Airflow DAG | MWAA |
| 只串 Glue crawler / job | Glue Workflows |

## 参考

- AWS Quick（原 QuickSight）：<https://aws.amazon.com/quicksuite/>、<https://docs.aws.amazon.com/quicksight/latest/user/welcome.html>、定价 <https://aws.amazon.com/quicksuite/pricing/>
- Glue for Ray 终止新客户：<https://docs.aws.amazon.com/glue/latest/dg/awsglue-ray-jobs-availability-change.html>
- Lake Formation governed tables 弃用：<https://aws.amazon.com/blogs/big-data/deprecation-of-lake-formations-governed-tables-feature>；定价 <https://aws.amazon.com/lake-formation/pricing/>
- Zero-ETL：<https://docs.aws.amazon.com/redshift/latest/mgmt/zero-etl-using.html>、<https://docs.aws.amazon.com/glue/latest/dg/zero-etl-using.html>；Lakehouse 定价 <https://aws.amazon.com/sagemaker/lakehouse/pricing/>
- Data Exchange 终止支持：<https://docs.aws.amazon.com/data-exchange/latest/userguide/data-exchange-end-of-support.html>
- Athena 容量预留：<https://docs.aws.amazon.com/athena/latest/ug/capacity-management.html>
- 新一代 SageMaker：<https://aws.amazon.com/blogs/aws/streamline-the-path-from-data-to-insights-with-new-amazon-sagemaker-capabilities>
- SageMaker 数据与 AI 中心：<https://aws.amazon.com/blogs/big-data/the-next-generation-of-amazon-sagemaker-the-center-for-all-your-data-analytics-and-ai>
- 其余服务以 docs.aws.amazon.com 下对应服务指南为准：`/glue/`、`/athena/`、`/redshift/`、`/emr/`、`/lake-formation/`、`/opensearch-service/`、`/msk/`、`/dms/`、`/datazone/`
