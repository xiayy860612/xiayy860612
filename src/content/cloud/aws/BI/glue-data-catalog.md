---
title: 'AWS Glue Data Catalog 专题：对象、Crawler、分区、表优化、联邦与治理'
description: '梳理 AWS Glue Data Catalog 的核心对象、元数据填充方式与 Crawler 的坑、分区索引与 Partition Projection、Iceberg 表优化器、Iceberg REST endpoint 与联邦 catalog、Lake Formation 权限与跨账户共享、元数据加密、配额，以及与 Schema Registry、Hive metastore 的区别和常见坑。'
pubDate: '2026-12-20'
draft: true
---

> 说明：本文于 2026-12-20 对照官方文档逐页核对（docs.aws.amazon.com 的 Glue 开发者指南、AWS General Reference 的 Glue quotas、Lake Formation 开发者指南、aws.amazon.com/glue/pricing）。不写价格，只列计费维度。「与其他 catalog 对比」一节是选型建议，不是官方原文。
>
> 仍待核实（官方页面未取到或本次只看到搜索标题）：
>
> - Crawler 的最小调度间隔，以及 table threshold（最大建表数）的默认值与上限；
> - compaction 的 `minInputFiles`、delete file threshold 默认值（官方页面只列出参数名）；
> - Glue Iceberg REST endpoint 未列出的 Iceberg REST 操作是否一律不支持（官方只给了支持清单）；
> - Hive metastore 联邦的版本要求（只在搜索摘要中看到「Hive 3 及以上」，原页面未列出）；
> - Redshift 联邦 catalog 的限制清单来自较旧的 Lake Formation 页面，当前行为以控制台为准；
> - SageMaker Lakehouse 与 Data Catalog 的命名与边界（Glue 文档的措辞本次未逐页核对）；
> - table version 的自动清理策略（只查到每表 100,000 个版本的配额与 `SkipArchive` 参数）；
> - Catalog API 的请求速率配额（General Reference 的 Glue 配额表里没有看到）。
>
> BI 系列相关文章：总览见 [data-analytics-overview](/cloud/aws/bi/data-analytics-overview/)，Athena 的 Workgroup、Partition Projection、联邦查询见 [athena](/cloud/aws/bi/athena/)，Iceberg、compaction、S3 Tables 见 [s3-parquet-iceberg](/cloud/aws/bi/s3-parquet-iceberg/)，入湖见 [kinesis](/cloud/aws/bi/kinesis/)。这些内容本文只做引用，不重复；本文只补 Catalog 自身的视角。

## 概述

Glue Data Catalog 是 AWS 分析服务共用的元数据中心：记录数据的位置、schema 和运行时指标，Athena、EMR、Redshift Spectrum、Lake Formation、SageMaker 都从这里读表定义。官方现在还把它描述为可以带上业务上下文（glossary、语义搜索）、数据血缘、系统表的「元数据枢纽」，但对多数数据湖用户而言，核心仍是「Hive 兼容的表元数据 + 权限入口」。

- **每账户每区域一个**：官方称每个 AWS 账户在每个 Region 拥有一个默认 catalog，catalog ID 就是账户 ID，不能删除也不能修改。所谓「多 catalog」是在这个默认 catalog 之下再挂联邦 catalog 或子 catalog（见「联邦与多 catalog」）。
- **与 Hive metastore 的关系**：Data Catalog 可以替代 Hive metastore 给 Spark、Hive、Trino 类引擎用，也可以反过来把外部 Hive metastore 联邦进来（见后文）。官方文档提供了从 Hive metastore 迁移元数据的 GitHub 示例工具。Hive ACID、部分 DDL 与统计信息的行为是否与自管 metastore 完全一致，官方没有给对照表，迁移前要自己做兼容测试。
- **Data Catalog 不存数据**：它只存元数据，数据留在 S3 或外部源。删掉表不会删 S3 数据，反之删了 S3 数据，Catalog 里的分区条目仍在（见「常见坑」）。
- **谁在用它**：Athena 的 `AwsDataCatalog` 数据源就是它（见 [athena](/cloud/aws/bi/athena/)）；Lake Formation 的权限也是挂在 Catalog 对象上。

## 核心对象

| 对象 | 说明 | 要点 |
| --- | --- | --- |
| Catalog | 元数据的顶层容器；默认 catalog 的 ID 是账户 ID | 资源策略挂在 catalog 上；联邦、S3 Tables 会形成多级 catalog |
| Database | 表的逻辑分组，对应 Athena 的 schema | 每 catalog 默认配额 10,000 |
| Table | 表定义：列、存储描述符（位置、SerDe）、分区键、表属性 | 每库默认 200,000 张；表属性是 Athena 的 Partition Projection、Iceberg 元数据指针等的载体 |
| Partition | 表的一个分区值组合及其位置 | 每表默认 10,000,000，每账户 20,000,000 |
| Table version | 表每次更新前存档的历史版本 | 每表默认 100,000；`UpdateTable` 默认存档，传 `SkipArchive=true` 则不存档 |
| Connection | 保存凭证、URI、VPC 信息的 Catalog 对象，供 crawler、job、联邦 catalog 使用 | 每账户默认 1,000 |
| User-defined function | Hive 风格的 UDF 元数据 | 每库、每账户默认 100 |

- 表的 schema 以 Catalog 为准，不是以文件为准。读取时文件 schema 与表定义不一致，不同引擎的容忍度不同（例如 Parquet 按列名还是按位置），这类问题 Catalog 本身不会替你检查。
- Iceberg、Delta、Hudi 表在 Catalog 里也是普通 Table，用表属性指向各自的元数据位置；是否可被某引擎读写看引擎（对 Athena 的支持范围见 [s3-parquet-iceberg](/cloud/aws/bi/s3-parquet-iceberg/)）。
- 官方 Table 结构里还有 view 定义、`FederatedTable` 等类型，用于 Data Catalog views 与联邦场景。

## 填充元数据的方式

| 方式 | 适合 | 注意 |
| --- | --- | --- |
| Crawler | 数据源多、schema 不规范、不想手写 DDL | 官方称是最常见的方式，但坑也最多，见下 |
| 手动 / API / CLI / 控制台 | 不能被 crawl 的源；对 schema 有严格控制 | 完全自己维护，没有自动发现 |
| Athena DDL | S3 上的数据，团队主要用 SQL | `CREATE EXTERNAL TABLE ... LOCATION`、`PARTITIONED BY` 直接写入 Catalog，不需要 crawler；官方列为填充 Catalog 的方式之一 |
| ETL 作业写回 | 作业本身就是产出者 | 用 `enableUpdateCatalog` 建表、加分区、改 schema，限制较多，见下 |
| Lake Formation | 要同时管权限的数据湖 | Lake Formation 与 Glue 共用同一个 Catalog；在 Lake Formation 控制台建的库表就在 Glue 里 |
| 外部 catalog 同步 | 已有 Databricks Unity Catalog / Snowflake Horizon | 以 asset 形式导入，用于发现与语义搜索，见「联邦与多 catalog」 |
| Hive metastore 迁移 / 联邦 | 已有 Hive metastore | 迁移用官方 GitHub 示例；联邦见后文 |

### ETL 作业写回 Catalog 的限制

- 需要显式传 `enableUpdateCatalog=True`；`updateBehavior` 默认 `UPDATE_IN_DATABASE`（会覆盖表 schema 并加新分区），设为 `LOG` 则只加分区、不改 schema。
- 只支持 S3 目标；格式只支持 json、csv、avro、parquet。
- Parquet 要使用 Glue 优化的 Parquet writer：已存在的表需先把表属性 `useGlueParquetWriter` 设为 true，或用 `getSink()` 新建表。
- 非分区表不支持 schema 更新；`partitionKeys` 必须与 Catalog 里表的分区键相同且顺序一致；不支持嵌套 schema（例如 struct 里的 array）的更新；不支持 governed tables。

### Crawler

Crawler 用你指定的 IAM role 读数据、推断 schema、把表和分区写入 Catalog。支持的数据源包括 S3、DynamoDB、Delta Lake 4.0、Iceberg 1.10、Hudi 0.14、JDBC（Redshift、Snowflake、Aurora、MariaDB、SQL Server、MySQL、Oracle、PostgreSQL）、MongoDB 与 DocumentDB。官方明确写了：**Crawler 不支持数据流**。

**Classifier**

- 先跑自定义 classifier（按你指定的顺序），再跑内置 classifier。某个 classifier 返回 `certainty=1.0` 就采用其结果；都不是 1.0 则取置信度最高的；全为 0 则分类为 `UNKNOWN`。
- 内置覆盖 Avro、ORC、Parquet、JSON、BSON、XML、Ion、若干日志格式、CSV、以及 JDBC 与 DynamoDB。压缩格式支持 ZIP（仅单文件归档）、BZIP、GZIP、LZ4、Snappy。
- 自定义 classifier 类型有 grok、XML、JSON path、CSV。**修改 classifier 后，已经爬过的数据不会被重新分类**，要新建 crawler 才能重分类。

**内置 CSV classifier 的坑**

- 至少两列、两行数据才会被认为是 CSV；表头靠启发式判断，判断不出来就叫 `col1`、`col2`……
- 如果所有列都是 STRING，第一行与数据行无法区分，就不会被当作表头。
- 默认建出来的表用 `LazySimpleSerDe`；数据里有带引号的字符串时，要手工把 SerDe 改成 `OpenCSVSerDe`，把推断类型改成 STRING，并把 crawler 的 schema change policy 设为 `LOG`、分区输出设为 `InheritFromTable`，否则下次 crawl 又改回去。

**表是怎么划分的**

- 默认情况下，crawler 同时考虑数据兼容性（格式、压缩、路径结构）与 schema 相似度。同一路径下 schema 差异大的文件会被拆成多张表，官方示例里 `year=2017` 与 `year=2018` 下的 JSON 因 schema 不同被拆成两张表。
- 想合并成一张表：开「Create a single schema for each S3 path」（`TableGroupingPolicy: CombineCompatibleSchemas`），此时仍要求数据兼容，但忽略 schema 相似度。
- 想强制表的位置：设置 **Table level**（从桶根开始数，顶层文件夹为 1）。不设置时，crawler 会尝试合并，可能出现你以为 `month=Jan` 应该是一张表、却因为同级 `month=Mar` 被合并而变成分区的情况。
- 另有 table threshold（限制 crawler 最多建多少张表，防止误爬时建出海量表），默认值待核实。

**Schema change policy 与分区**

- 默认 crawler 会把表 schema 更新成与数据源一致。你手工改过的列名、类型会被覆盖。
- 想保护现有 schema：只加新列（`AddOrUpdateBehavior: MergeNewColumns`）；或完全不动（`UpdateBehavior=LOG`）；再配合「分区继承表 schema」（`Partitions: InheritFromTable`）让分区的 schema 跟表走。
- 对 Hive 风格 `key=value` 路径，crawler 用 key 作为分区列名，否则使用 `partition_0`、`partition_1`。想改默认名：必须先删掉该表上的分区索引，改完再重建。
- Crawler 默认为 S3 与 Delta Lake 数据源创建分区索引。

**Incremental crawl 与 S3 event crawl**

- Incremental crawl（只爬新子目录）：首次是全量，之后只发现新分区。**不会发现对已有分区的修改或删除**；开启后强制 update 与 delete 行为为 `LOG`；不兼容的新对象不会入库，只写 CloudWatch Logs；不能再改 S3 目标。官方建议数据源 schema 稳定时使用，需要一次性大改 schema 时临时切回全量。
- S3 event crawl：通过 S3 事件 + SQS 找变化，不用列整个目标。每次 crawl 最多消费 100,000 条消息；只支持单个目标；不支持私有 VPC 里的 SQS；不支持 S3 sampling；不支持 `s3://%` 这种「全部」通配；Data Catalog 目标要求所有表指向同一个桶，且不能是 Delta symlink 表。用 `DeletePartition` 删了分区后，必须同时删除该分区下的 S3 对象，并配置「所有对象删除事件」，否则下次 crawl 会把分区又建回来。
- 修改影响 crawl 的属性后，crawler 会回到 list 模式（日志里可见 "Crawl is not running in S3 event mode"）。

**其他 crawler 注意项**

- **Iceberg crawler 必须是该 Catalog 表的唯一写入者**。官方明确说不要与表优化器、Spark 或其他直接提交到同一张表的引擎并用，否则 crawler 更新表会失败。
- 对 Hudi：Merge-on-Read 表会生成 `_ro` 与 `_rt` 两张表；毫秒时间戳列会被识别为 `bigint`。
- 对 Snowflake JDBC crawl：用 crawler 建出的 Snowflake 表目前不支持 ETL；外部表的分区信息不会填充。
- 加密的 Data Catalog 下用 crawler：必须一直保持加密设置，移除后再运行已处理过加密 catalog 的 crawler 会报错，官方建议新建 crawler 而不是改旧的。
- 爬 Delta Lake 需要 S3 位置的读写权限；爬 KMS 加密的 S3 数据，角色需要解密权限。
- Crawler 计费按 DPU 小时；总览里的建议见 [data-analytics-overview](/cloud/aws/bi/data-analytics-overview/)：大表上显式定义分区往往比反复 crawl 更稳。

## 分区

### 分区元数据的两个问题

分区多了之后有两件事会慢：**GetPartitions 取全量元数据再过滤**，以及**S3 listing**。解决分区元数据查询慢的手段有两类：Glue 分区索引（元数据仍在 Catalog 里），以及 Athena 的 Partition Projection（元数据不入 Catalog，见 [athena](/cloud/aws/bi/athena/) 的「Partition projection」一节）。

### 分区索引（Partition Index）

- 没有索引时，`GetPartitions` 会加载表的全部分区再按表达式过滤；有索引则尽量只取子集。
- 索引是表的分区键的某个有序子集，可以是任意排列；每张表最多 3 个索引。
- 支持类型：String（string、char、varchar）、数值（int、bigint、long、tinyint、smallint）、Date（`yyyy-MM-dd`）。
- 支持的运算符：`=`、`>`、`>=`、`<`、`<=`、`between`，且只支持 `AND`；包含 `LIKE`、`IN`、`OR`、`NOT` 的子表达式不参与索引过滤，只在取回的分区上再过滤。
- **表达式里必须包含索引的第一个键**，否则整个索引不会被使用（会退回加载全部分区）。
- 索引是尽力而为的优化：遇到不支持的运算符或没有匹配索引，会退回全量加载。
- 索引项按分区数计入元数据对象存储计费：`m` 个索引、`n` 个分区产生 `m*n` 个索引项（官方定价页把分区索引算作元数据对象，不是单独计费项）。
- 建索引可能失败（状态 `FAILED`）：表里有加密的分区、分区值与键类型不符、缺少分区值、值里含 `\u0000`、`\u0001`、`\u0002`。每张表保留最近 10 个失败的索引记录。
- 建索引之后：新增分区会校验索引键的类型，不合法的值会让建分区失败；不能再改已索引键的名称，也不能改已注册索引的键的类型与顺序。
- 引擎集成：Redshift Spectrum、EMR、Glue ETL 的 Spark DataFrame 在索引 `ACTIVE` 后可直接受益；**Athena 需要给表加属性 `partition_filtering.enabled=true`**；Glue ETL 的 DynamicFrame 需要在 `additional_options` 里用 `catalogPartitionPredicate`。

### Glue ETL 里的两种谓词

- `push_down_predicate`：Spark SQL 语法，**先列出 Catalog 里所有分区，再过滤，再去 S3 list 文件**。分区很多时列分区本身就慢。
- `catalogPartitionPredicate`：走分区索引的服务端过滤，语法是 JSQL 解析器的，与前者不同。两者可同时用。

### 选哪个

| 场景 | 建议 |
| --- | --- |
| 分区数量适中，布局不规则 | 常规分区 + crawler 或 `ADD PARTITION` |
| 分区数量巨大，谓词是等值或范围，多引擎共用 | 分区索引（引擎共用是它相对 Projection 的优势） |
| 分区规律可预知（日期、整数序列），且只用 Athena | Partition Projection（只对 Athena 生效，细节见 [athena](/cloud/aws/bi/athena/)） |

## Iceberg 与表优化器

Iceberg 本身的行为、Athena 的 `OPTIMIZE` / `VACUUM`、S3 Tables 的自动维护，见 [s3-parquet-iceberg](/cloud/aws/bi/s3-parquet-iceberg/)，这里只补 Catalog 侧的表优化器视角。

**三种优化器**：compaction、snapshot retention、orphan file deletion。官方称现在也能优化 Iceberg v3 表，compaction 支持 binpack、sort、Z-order。三者都可以在表级单独开关，也可以在 catalog 级用 `UpdateCatalog` API 或 Lake Formation 控制台设一次，作用于新建与被更新的 Iceberg 表。

| 优化器 | 默认状态 | 官方已核实的参数 / 默认 |
| --- | --- | --- |
| Compaction | 新表默认关闭 | 仅 Parquet；表或任一分区文件数超过 100 且每个文件小于 target 的 75% 才触发；target 由 `write.target-file-size-bytes` 决定，默认 512 MB；`minInputFiles`、delete file threshold 默认值待核实 |
| Snapshot retention | 新表默认关闭 | `snapshotRetentionPeriodInDays` 默认 5；`numberOfSnapshotsToRetain` 默认 1；`cleanExpiredFiles` 默认 true；可设两次运行间隔（小时）；控制台默认设置优先使用表上的 Iceberg 属性 `history.expire.*`，没有时才用上述默认 |
| Orphan file deletion | 需显式创建 | `orphanFileRetentionPeriodInDays` 默认 3（最小 1 天）；默认约每天运行一次（控制台默认间隔 24 小时）；可用 `location` 缩小扫描范围 |

**成本与权限**

- 优化器以你指定的 IAM role 运行（需要 `iam:PassRole`、信任策略给 `glue.amazonaws.com`）。对 Lake Formation 登记的数据，role 需要 `lakeformation:GetDataAccess`，没有 `IAMAllowedPrincipals` 权限时还要有表上的 `ALTER`、`DESCRIBE`、`INSERT`、`DELETE`。orphan file deletion 不需要 `glue:UpdateTable` 与 `s3:PutObject`。
- KMS：只支持桶级加密（SSE-S3、SSE-KMS）。S3 访问可以走 Glue 网络 connection，以满足 VPC 限制。
- 计费维度：compaction 按 DPU 小时；统计信息生成按 DPU 小时；物化视图刷新按 DPU 小时。

**限制与坑（官方文档明确写出的）**

- **共享同一 S3 位置的多张表不能都开 snapshot retention / orphan file deletion**：一张表的优化器可能删掉另一张表还在引用的文件。每张开了优化器的表必须有独立、互不嵌套的 S3 location，包括不同库里的表。
- **S3 Lifecycle 的 expiration 规则不要覆盖 Iceberg 表路径**，否则会删掉仍被活动快照引用的 manifest 和数据文件。
- **流式写入的延迟提交**：orphan 保留期要大于「文件创建到提交成功」的最长时间（含重试），否则文件可能被判成孤儿删掉，之后提交又把它加回元数据，导致查询和优化器报错。
- 两个清理类优化器每次最多删 100 万个文件，超出的文件会留成孤儿。
- 快照保留要「最少快照数」与「保留天数」两个条件同时满足才保留；branch 与 tag 的保留策略优先于优化器配置；过期后不能再 time travel 到这些快照。
- compaction 连续失败 4 次会被自动暂停，需要手动重新启用。
- compaction 不支持跨账号表、跨 Region 表、资源链接、S3 Express One Zone 表；Z-order 不支持 Decimal 与 TimestampWithoutZone；sort 与 Z-order 只能用在 Iceberg 原始类型列上。
- 已知问题：官方称部分没有自己优化器配置的表，可能没有正确继承 catalog 级「已关闭」状态，需要用控制台和优化器日志确认实际开启情况。
- **Catalog 开了元数据加密后，catalog 级优化器配置不会被表继承**，只能逐表配置；要用 catalog 级继承就得关闭元数据加密。
- 出现 `OversizedAllocationException` 时，官方建议调小 `read.parquet.vectorization.batch-size`（默认 5000），仍不行再关闭向量化读取。
- 开了 Iceberg crawler 的表，不要再让优化器写它（见 crawler 一节）。

### 列统计信息

- 支持 Parquet、ORC、JSON、Ion、CSV、XML 格式的表，生成 min、max、null 数、distinct 数、平均长度、true 的出现次数。Athena 与 Redshift 用它做执行计划。
- 三种方式：catalog 级自动、定时、按需。底层是后台 Spark 作业，按 DPU 小时计费。
- 限制：不支持 Lake Formation cell 级访问控制的表、Delta Lake 与 Hudi、联邦库（Hive metastore、Redshift datashare）、嵌套列、数组与 struct、别的账号共享给你的表；每张表同时只能运行一个统计任务；采样可以提速但可能不准；Iceberg v3 的 VARIANT、UNKNOWN、Geography、Geometry 列会被跳过；统计任务的角色在 Lake Formation 下需要对表有完整访问权限；Catalog 不保存统计信息的历史版本；每账户并发统计任务默认 50。

## Iceberg REST endpoint 与联邦、多 catalog

### Glue Iceberg REST endpoint

- 地址形如 `https://glue.<region>.amazonaws.com/iceberg`，让 Spark、PyIceberg 等第三方 Iceberg 客户端把 Data Catalog 当作 REST catalog 使用。支持 Iceberg 表规范 v1 与 v2（默认 v2；v1 需在调用里显式指定），可访问 S3 与 S3 Tables 里的 Iceberg 表。
- 官方列出的支持操作：`GetConfig`、`ListNamespaces`、`CreateNamespace`、`LoadNamespaceMetadata`、`UpdateNamespaceProperties`、`DeleteNamespace`、`ListTables`、`CreateTable`、`LoadTable`、`TableExists`、`UpdateTable`、`DeleteTable`。清单之外的操作是否都不支持，待核实。
- 认证：默认 SigV4；外部集成方可用 OAuth 2.0 bearer token（经 AWS Sign-In 换取，Glue 校验后对每个请求执行 Lake Formation 权限，`LoadTable` 下发的 S3 凭证受假定的 IAM role 与 Lake Formation 授权约束）。
- 前缀规则固定为 `/catalogs/{catalog}`：默认 catalog 用 `:`，指定账户用账户 ID，嵌套 catalog 用 `catalog1/catalog2` 形式。通过引擎使用时，把 catalog ID 放在 `warehouse`（REST）或 `glue.id`（Glue 扩展）参数里。
- **Glue 只支持单级 namespace**。要访问多级 catalog 下的库，需要把客户端连到更上一级的 catalog，用 `catalog.namespace.table` 三段式引用。
- 兼容性提醒：Redshift 联邦出来的 RMS 表只能走 REST catalog 的扩展 endpoint 访问；Hive 表不能被连到 Glue Iceberg REST catalog 的第三方引擎访问（见 Redshift 联邦限制）。

### S3 Tables catalog

- 通过 S3 控制台开启集成后，Glue 会在账户与 Region 内创建联邦 catalog `s3tablescatalog`，同账户下是四级结构：`s3tablescatalog/<table-bucket>/<namespace>/<table>`；每个 table bucket 是子 catalog，namespace 对应 Glue 库，表对应 Glue 表。跨账户时要手工挂载单个 table bucket，变成三级。
- 访问控制二选一：纯 IAM（需要同时有 S3 Tables 与 Catalog 的 IAM 权限），或 Lake Formation（IAM 访问 Catalog + Lake Formation 授权；登记 role 并开启凭证下发后，主体不再需要 S3 Tables IAM 权限，也能给第三方引擎下发凭证）。两种模式之间可迁移。
- 其余维护能力、命名限制（全小写）、与 Athena 的配合，见 [s3-parquet-iceberg](/cloud/aws/bi/s3-parquet-iceberg/)。

### Redshift 联邦 catalog

可以把 Redshift 数仓的数据纳入 Data Catalog 作为联邦 catalog，用 Lake Formation 统一授权。官方（Lake Formation 页面，较旧，以控制台为准）列出的限制要点：

- 联邦 catalog 层面不支持跨账户共享，只能共享其中的库和表，且要求 cross account version 设置为 4 或更高。
- 只支持创建顶层 catalog；DDL（含用 Athena 对 RMS 表做 DDL）、物化视图、时间旅行、Iceberg 表的 tag 与 branch 操作不支持。
- Athena 不支持多 catalog 体验，一次只能连一个 catalog。
- 多级 catalog 下不支持数据湖表：S3 上的数据湖表必须放在默认 catalog 里。
- 源集群上的行级安全与动态数据脱敏不会被执行，改由 Lake Formation 权限控制；多 catalog 场景不支持数据加密。
- 发布到 Data Catalog 之后不能再往该命名空间添加新数据（官方措辞：publish 后不能再加）。

### Hive metastore 联邦

- 实现方式：部署官方的 SAM 应用 `GlueDataCatalogFederation-HiveMetastore`，它在 API Gateway 后面用 Lambda 去访问 Hive metastore（需要放进 metastore 所在的 VPC，参数包括 URI、Lambda 内存与超时）。之后每个要用的 Hive 库都要在 Data Catalog 里建一个对应的联邦库。
- 联邦库**只读**：不能授予写数据权限（insert、delete）与元数据权限（alter、drop、create）。可用 Athena、Redshift 查询。
- 版本要求待核实。

### 外部 catalog 同步（Unity Catalog、Horizon）

- 官方支持把 Databricks Unity Catalog 与 Snowflake Horizon Catalog 的元数据以 asset 形式同步进来，用于语义搜索与添加业务上下文，不需要自建流水线。
- 流程：建 `DATABRICKS` 或 `SNOWFLAKE` 类型的 connection（凭证放 Secrets Manager）、在 Lake Formation 注册为联邦、建顶层联邦 catalog、加 `SyncConfiguration`，由 Glue 自动创建并锁定一个托管 crawler 按 `RefreshIntervalMinutes` 同步。
- 凭证下发有两种模式：AWS vended（Lake Formation 假定 role 下发）与 source vended（仅限第一方引擎）。
- 计费：官方定价页称第三方 catalog 的 asset 按 crawler 费率计；AWS 服务 asset 有免费额度。

### SageMaker Lakehouse 视角

总览里已有说明（见 [data-analytics-overview](/cloud/aws/bi/data-analytics-overview/) 的 SageMaker 一节）：Lakehouse 的 Iceberg 兼容对外访问来自 Glue Data Catalog 的 Iceberg REST endpoint，元数据与 API 请求按 Glue Data Catalog 费率计费。本次没有逐页核对 Glue 文档里 Lakehouse 命名的最新措辞，待核实。实用的理解是：**你在 Glue 里建的库表、联邦 catalog，就是 Lakehouse 里的对象**，不需要另一套元数据。

## 安全与治理

### 两层授权

- **IAM（身份策略）**：Glue 对所有操作支持身份策略；Catalog 对象的 ARN 分 catalog、database、table、userDefinedFunction 等。
- **Data Catalog 资源策略**：只能用于 Data Catalog 资源，不能挂到 job、trigger、crawler、classifier 等；**每个 catalog 只允许一份策略，最大 10 KB**。常用于跨账户访问。
- **Lake Formation**：在 IAM 之上再加一层。官方原话要点：请求必须同时通过 IAM 与 Lake Formation 的检查；IAM 管 Lake Formation 与 Glue API，Lake Formation 权限管 Catalog 资源、S3 位置与底层数据；Lake Formation 权限只在授予它的 Region 生效。
- Catalog API 返回的元数据会被 Lake Formation 过滤：例如角色只有一张表的权限，`GetTables` 就只返回这一张。

### 默认权限陷阱：IAMAllowedPrincipals

- 默认情况下，新建库表会被授予虚拟组 `IAMAllowedPrincipals` 全部权限，凡是通过 IAM 与 Glue 资源策略能访问的主体都会被放行，**Lake Formation 的细粒度权限看似配置了却没有生效**。要强制 Lake Formation，必须撤销该组在库表上的权限，并修改账户与 Region 级、库级的默认设置。
- Athena 一侧的表现见 [athena](/cloud/aws/bi/athena/)：已在 Lake Formation 登记的位置才执行细粒度权限。

### Hybrid access mode

- 让同一批 Catalog 对象走两条授权路径：被选中的主体（opt-in）需要同时有 Lake Formation 与 IAM 权限；其他主体继续只靠 IAM。用于渐进迁移，不中断现有工作负载。
- 登记 S3 位置时可选 hybrid；默认只强制 `CREATE_TABLE`、`CREATE_PARTITION`、`UPDATE_TABLE` 权限。
- 限制：只有数据湖管理员或只读管理员能使用，只有数据湖管理员能 opt in 主体；跨账户授予并 opt in 库下所有表时，也要对库本身 opt in；通过服务关联角色登记的位置不能编辑参数；官方不建议把已经在 Lake Formation 登记的位置改成 hybrid。
- hybrid 登记的位置在 `CreateTable`、`CreateDatabase`、改位置的 `UpdateTable` 等调用里仍被视作已登记，用户需要 data location 权限。
- 统计任务可在 hybrid 模式的权限下生成统计信息。

### 跨账户共享

- 通过 Lake Formation 授权，底层用 AWS RAM 共享。同一 Organization 内立即可用；不在同一 Organization 需要对方管理员接受 RAM 邀请。
- 两种授权方式：LF-tag（官方推荐，可授权给 Organization 与 OU，需要 cross-account version 3 及以上）与命名资源。命名资源方式消耗 RAM 配额：改用 Organization 或 OU 作为授权对象算一次授权，用「All tables」通配也算一次。
- **Athena 与 Redshift Spectrum 要查共享表，必须先建资源链接（resource link）**，库与表都是；技巧是建一个占位库，对 `ALLIAMPrincipals` 授 `CREATE_TABLE`。
- 限制：别人共享给你的资源，你只能再授权给自己账户内的用户，不能再给别的账户、Organization 或 `IAMAllowedPrincipals`；不能向外部账户授予 `DROP` 或 `Super`；列级控制只支持包含不支持排除，且 Glue ETL 作业不支持列级控制；删库表前先撤销跨账户权限，否则要去 RAM 里清理孤立的 resource share。
- 与表优化器的交集：compaction 不支持跨账户表，但可以在 Catalog 所在账户运行、S3 桶在另一账户（角色需要桶的访问权限）。

### 元数据加密

- 开启后，**新建**的对象会被加密；关闭后新建对象不加密，已加密对象保持加密。官方列出被加密的类型：数据库、表、分区、table version、列统计、UDF、Catalog views、catalog assets。
- 可用 AWS 托管密钥（`aws/glue`）或对称的客户管理密钥（不支持非对称）。语义搜索与业务上下文需要客户管理密钥；用 `aws/glue` 则这两项功能不可用。
- 客户管理密钥下可以「把 KMS 操作委托给一个 IAM role」。不委托时，调用主体需要对该密钥有 `kms:DescribeKey`、`Decrypt`、`Encrypt`、`GenerateDataKey`、`CreateGrant`。官方警告：开启委托后，不能再访问之前用 AWS 托管密钥加密的 Catalog 资源。
- **密钥必须一直可用**：删除或禁用密钥后，用它加密的 Catalog 对象无法解密；官方说有些场景下刻意利用这一点来阻断访问。
- 加密上下文是 `glue_catalog_id=<账户 ID>`，会出现在 CloudTrail 中。
- 连接密码的加密是另一个开关，是对所有 connection 的全局设置；开启后创建或更新 connection 的主体需要 `kms:Encrypt`。
- Athena 一侧补充的权限要求见 [athena](/cloud/aws/bi/athena/) 的「安全与治理」。
- 加密与表优化器、crawler 的交互见前面各节。

## 与 Schema Registry 的区别

| 维度 | Data Catalog 表 | Schema Registry |
| --- | --- | --- |
| 管什么 | 静态数据集的表定义，供查询引擎读 | 流数据（Kafka、MSK、Kinesis Data Streams、Managed Flink、Lambda）的消息 schema 契约 |
| 对象 | Database、Table、Partition | Registry、Schema、Schema version |
| 格式 | 按 SerDe / 表格式 | Avro（1.11.4）、JSON Schema（Draft-04、06、07）、Protobuf（proto2、proto3，不支持 extensions 与 groups） |
| 演进规则 | 靠 crawler 或手工；无强制兼容检查 | 8 种兼容模式（NONE、DISABLED、BACKWARD 系、FORWARD 系、FULL 系），注册新版本时强制检查 |
| 配额 | 见下节 | 每 Region 100 个 registry、10,000 个 schema version、每版本 10 个元数据键值对、schema 载荷 170 KB |
| 计费 | 按对象存储与请求 | 官方称 serverless 且免费 |

- 两者可以互相发现：Schema Registry 的 asset 可以在 Data Catalog 里被发现，也有系统表。
- 表可以引用 Schema Registry 的 schema（表的 `SchemaReference`），但这是可选关系。
- Schema Registry 在 Middle East (UAE) 区域的控制台不支持。

## 配额

默认值来自 AWS General Reference 的 Glue 配额表（以 Service Quotas 控制台为准，下列均可调整，除注明外）：

| 配额 | 默认值 |
| --- | --- |
| 每账户数据库数 / 每 catalog 数据库数 | 10,000 / 10,000 |
| 每库表数 / 每账户表数 | 200,000 / 1,000,000 |
| 每表分区数 / 每账户分区数 | 10,000,000 / 20,000,000 |
| 每表 table version / 每账户 table version | 100,000 / 1,000,000 |
| 每账户 connection 数 | 1,000 |
| 每库、每账户 function 数 | 100 / 100 |
| 每账户 crawler 数 / 并发运行 crawler | 1,000 / 150 |
| 每账户并发列统计任务 | 50 |
| 每账户并发物化视图刷新任务 | 50 |
| 每账户安全配置数 | 250 |
| Schema Registry 数 / Schema version 数 | 100 / 10,000（不可调） |
| 资源策略大小 | 10 KB（每 catalog 一份） |
| 每表分区索引数 | 3 |

- Athena 单次查询最多读 100 万个分区，与此处「每表 1000 万分区」是两个不同的限制，见 [athena](/cloud/aws/bi/athena/)。
- 官方配额页里还有 Catalog 级的「global max tags」「global maximum paths」等项（用于 Lake Formation 权限相关）；具体含义本次没有逐项核实。

## 与 Hive metastore、Unity Catalog 等对比

> 本节为选型建议，不是官方原文；对 Unity Catalog、Hive metastore 的描述来自通用认知，只有 Glue 一侧与外部 catalog 的集成方式已核对。

| 维度 | Glue Data Catalog | 自管 Hive metastore | Databricks Unity Catalog |
| --- | --- | --- | --- |
| 运维 | 托管，无服务器，按对象与请求计费 | 自己运维数据库与服务 | Databricks 托管 |
| 引擎覆盖 | Athena、EMR、Redshift、Glue、Lake Formation 原生；其他引擎经 Hive client 或 Iceberg REST | Hive、Spark、Trino 等通用 | 以 Databricks 为主 |
| 权限 | IAM + 资源策略 + Lake Formation | 依赖引擎侧（如 Ranger）或自建 | 自带权限模型 |
| 开放表格式 | Iceberg 一等公民（表优化器、REST endpoint） | 取决于引擎 | Delta 为主 |
| 与 Glue 的关系 | — | 可联邦进 Glue（只读）或迁移 | 可同步为 asset，用于发现 |

- 在 AWS 上以 S3 为主、引擎混用：优先 Glue Data Catalog，不要再单独维护 Hive metastore。
- 已有大量 Hive metastore：先联邦只读验证，再决定是否迁移。联邦库不能写，也有 Lambda 与 API Gateway 链路的延迟与运维成本。
- 同时用 Databricks：外部 catalog 同步只是把元数据变成 asset 供搜索与治理，查询仍要经 connection 与凭证下发，不要把它当成「双向同步」。

## 常见坑与最佳实践

1. **每账户每区域一个默认 catalog**：多环境、多团队的隔离靠账户或库名约定，不要指望在一个账户里建多个同级 catalog；联邦与 S3 Tables 是挂在下面的子结构。
2. **Crawler 改了你的 schema**：默认会覆盖手工修改。要保护就设 `LOG` 或 `MergeNewColumns`，并让分区继承表 schema。
3. **Crawler 把一个目录拆成多张表**：schema 相似度不够时就会拆；需要合并时用 `CombineCompatibleSchemas`，需要固定表位置时设 Table level。
4. **改 classifier 不会重新分类**：已爬过的数据保持原样，要新建 crawler。
5. **CSV 带引号被错误解析**：内置 classifier 用 `LazySimpleSerDe`，要手改成 `OpenCSVSerDe`，并锁住 crawler 的 schema 更新，否则下次又被改回来。
6. **Incremental crawl 不会发现分区的修改与删除**：schema 大改时先跑一次全量。
7. **删了 S3 数据，Catalog 里分区还在**：要同步删分区；用 S3 event crawl 时，还要配置删除事件，否则分区会被重建。
8. **分区索引要用对**：表达式里必须带第一个键，不能用 `OR`、`IN`、`LIKE` 指望走索引；Athena 还要加 `partition_filtering.enabled`；改分区列名前要先删索引。
9. **分区索引按分区数倍增元数据对象**：`m` 个索引乘 `n` 个分区，别给每张表都建满 3 个。
10. **多张表共用同一 S3 前缀，又开了 snapshot retention 或 orphan file deletion**：可能互相误删文件，每表必须独立 location。
11. **S3 Lifecycle expiration 不要覆盖 Iceberg 表路径**，否则活动快照引用的文件会被删。
12. **流式写入的 orphan 保留期**要大于最长提交延迟，否则文件会被判孤儿误删。
13. **Catalog 开了元数据加密，catalog 级优化器不会被表继承**，需要逐表配置；同时优化器角色的 KMS 权限要单独配好。
14. **默认的 `IAMAllowedPrincipals` 让 Lake Formation 形同虚设**：要强制 Lake Formation 就撤销它，或者用 hybrid access mode 渐进迁移。
15. **跨账户共享后在 Athena 里看不到表**：需要资源链接；共享给你的资源不能再转授给别的账户。
16. **Iceberg crawler 与其他写入方并用会失败**：把它作为该表的唯一写入者，或干脆不用 crawler 管 Iceberg 表。
17. **Glue Iceberg REST endpoint 只支持单级 namespace**：多级 catalog 下的库要从上一级 catalog 连入，用三段式引用。
18. **联邦 Hive 库只读，联邦 Redshift catalog 没有 DDL、物化视图与时间旅行**：别把它当成可写湖仓入口。
19. **ETL 写回 Catalog 有一堆前置条件**：只支持 S3 与四种格式、Parquet 要开 Glue writer、非分区表不能改 schema、分区键顺序必须一致。
20. **密钥被删等于元数据报废**：用客户管理密钥加密 Catalog 时，禁用或删除该密钥会使已加密对象无法解密，要有密钥生命周期管控。

## 参考

- Data discovery and cataloging：<https://docs.aws.amazon.com/glue/latest/dg/catalog-and-crawler.html>
- 填充 Catalog：<https://docs.aws.amazon.com/glue/latest/dg/populate-catalog-methods.html>、<https://docs.aws.amazon.com/glue/latest/dg/populate-dc-other-services.html>
- Catalog 最佳实践：<https://docs.aws.amazon.com/glue/latest/dg/best-practice-catalog.html>
- Crawler：<https://docs.aws.amazon.com/glue/latest/dg/crawler-prereqs.html>、<https://docs.aws.amazon.com/glue/latest/dg/crawler-data-stores.html>、<https://docs.aws.amazon.com/glue/latest/dg/crawler-configuration.html>、<https://docs.aws.amazon.com/glue/latest/dg/crawler-table-level.html>、<https://docs.aws.amazon.com/glue/latest/dg/crawler-grouping-policy.html>、<https://docs.aws.amazon.com/glue/latest/dg/crawler-schema-changes-prevent.html>、<https://docs.aws.amazon.com/glue/latest/dg/incremental-crawls.html>、<https://docs.aws.amazon.com/glue/latest/dg/crawler-s3-event-notifications.html>
- Classifier：<https://docs.aws.amazon.com/glue/latest/dg/add-classifier.html>
- ETL 更新 Catalog：<https://docs.aws.amazon.com/glue/latest/dg/update-from-job.html>
- 分区：<https://docs.aws.amazon.com/glue/latest/dg/aws-glue-programming-etl-partitions.html>、<https://docs.aws.amazon.com/glue/latest/dg/partition-indexes.html>
- 表优化器：<https://docs.aws.amazon.com/glue/latest/dg/table-optimizers.html>、<https://docs.aws.amazon.com/glue/latest/dg/optimization-prerequisites.html>、<https://docs.aws.amazon.com/glue/latest/dg/catalog-level-optimizers.html>、<https://docs.aws.amazon.com/glue/latest/dg/compaction-management.html>、<https://docs.aws.amazon.com/glue/latest/dg/enable-compaction.html>、<https://docs.aws.amazon.com/glue/latest/dg/enable-snapshot-retention.html>、<https://docs.aws.amazon.com/glue/latest/dg/enable-orphan-file-deletion.html>、<https://docs.aws.amazon.com/glue/latest/dg/optimizer-notes.html>
- 列统计：<https://docs.aws.amazon.com/glue/latest/dg/column-statistics.html>、<https://docs.aws.amazon.com/glue/latest/dg/column-stats-notes.html>
- Iceberg REST endpoint：<https://docs.aws.amazon.com/glue/latest/dg/connect-glu-iceberg-rest.html>
- S3 Tables 集成：<https://docs.aws.amazon.com/glue/latest/dg/glue-federation-s3tables.html>、<https://docs.aws.amazon.com/lake-formation/latest/dg/create-s3-tables-catalog.html>
- 外部 catalog：<https://docs.aws.amazon.com/glue/latest/dg/catalog-external-catalogs.html>
- Redshift 联邦：<https://docs.aws.amazon.com/lake-formation/latest/dg/managing-namespaces-datacatalog.html>、<https://docs.aws.amazon.com/lake-formation/latest/dg/notes-ns-catalog.html>
- Hive metastore 联邦：<https://docs.aws.amazon.com/lake-formation/latest/dg/hms-setup.html>
- Connection：<https://docs.aws.amazon.com/glue/latest/dg/glue-connections.html>
- Catalog 设置与加密：<https://docs.aws.amazon.com/glue/latest/dg/console-data-catalog-settings.html>、<https://docs.aws.amazon.com/glue/latest/dg/encrypt-glue-data-catalog.html>
- IAM 与资源策略：<https://docs.aws.amazon.com/glue/latest/dg/security_iam_service-with-iam.html>
- Lake Formation：<https://docs.aws.amazon.com/lake-formation/latest/dg/metadata-permissions.html>、<https://docs.aws.amazon.com/lake-formation/latest/dg/hybrid-access-mode.html>、<https://docs.aws.amazon.com/lake-formation/latest/dg/notes-hybrid.html>、<https://docs.aws.amazon.com/lake-formation/latest/dg/cross-account-permissions.html>、<https://docs.aws.amazon.com/lake-formation/latest/dg/cross-account-notes.html>
- Schema Registry：<https://docs.aws.amazon.com/glue/latest/dg/schema-registry.html>
- Table API（`SkipArchive`、table version）：<https://docs.aws.amazon.com/glue/latest/dg/aws-glue-api-catalog-tables.html>
- 配额：<https://docs.aws.amazon.com/general/latest/gr/glue.html>；定价维度：<https://aws.amazon.com/glue/pricing/>
