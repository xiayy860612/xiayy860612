---
title: 'Amazon Athena 功能介绍与最佳实践'
description: '梳理 Amazon Athena 的引擎与概念、Workgroup、分区与 Partition Projection、性能与成本优化、CTAS / INSERT / UNLOAD、联邦查询、Spark、容量预留、安全治理、配额，以及与 Redshift / EMR / Glue 的选型和常见坑。'
pubDate: '2026-12-20'
draft: true
---

> 说明：本文于 2026-12-20 对照官方文档逐页核对（docs.aws.amazon.com/athena 用户指南、AWS General Reference 的 Athena quotas、aws.amazon.com/athena/pricing、What's New）。不写价格，只列计费维度。仍待核实：Athena engine version 3 对应的 Trino / Presto 具体版本号（官方页面未给出）；联邦查询各 connector 的 passthrough 函数签名（只核对了通用语法）；Lake Formation 与 Athena 的细节限制（只核对了概览页）；Athena Spark 的 Workgroup 级 DPU 上限与空闲超时；DuckDB 引擎的正式 GA 时间（目前为 preview）。「与其他服务对比」一节是选型建议，不是官方原文。
>
> BI 系列相关文章：总览见 [data-analytics-overview](/cloud/aws/bi/data-analytics-overview/)，Iceberg / MERGE / OPTIMIZE / VACUUM / Parquet 调优见 [s3-parquet-iceberg](/cloud/aws/bi/s3-parquet-iceberg/)，编排见 [step-functions](/cloud/aws/bi/step-functions/)，入湖见 [kinesis](/cloud/aws/bi/kinesis/)。这些内容本文只做引用，不重复。

## 概述

Athena 是直接对 S3 中的数据用标准 SQL 做交互式查询的服务，也可以不经规划和配置直接运行 Apache Spark。官方称 Athena SQL 与 Athena 上的 Spark 都是 serverless，没有基础设施可管，按运行的查询付费，并行自动扩展。

### 引擎

| 引擎 | 说明 |
| --- | --- |
| Athena SQL（engine version 3） | 官方称 engine version 3 采用持续集成方式跟进开源 Trino 与 Presto 社区，并在 Athena 引擎内集成调优；支持 ANSI SQL。**官方页面没有给出具体的 Trino 版本号**（待核实） |
| Athena Spark | 两个 release：PySpark engine version 3（Athena 控制台内置 notebook）与 Apache Spark version 3.5（SageMaker Unified Studio notebook 或 Spark Connect 客户端） |
| Athena powered by DuckDB（preview） | 2026-12-01 发布 preview，支持 DuckDB 的 SQL 方言；官方称在大数据集上最多快 2 倍、成本最多低 50%（对比 Athena version 3），支持 Iceberg v3；preview 区域为 us-east-1、us-east-2、us-west-2、eu-west-1、ap-northeast-1 |

- 引擎版本按 Workgroup 配置。默认开启自动升级，Athena 在没有发现不兼容时替你升级；也可固定版本，旧版本下线时 Athena 仍会升级，并通过 AWS Health Dashboard 通知。
- 自动升级**不会**把 Workgroup 迁到 DuckDB，需要显式选择 DuckDB 作为 engine version。不指定引擎版本时 Athena 自动选择，在 SQL 场景下运行 engine version 3。
- 升级前用「测试 Workgroup」验证查询，官方提示新版本可能让少量查询因不兼容而失败。

### 与 S3 / Glue / Lake Formation 的关系

- **S3**：数据留在 S3，Athena 只读取（schema-on-read），不需要加载。
- **Glue Data Catalog**：Athena 用 Glue Data Catalog 存取表元数据，控制台里对应的数据源名为 `AwsDataCatalog`；用 DDL 或 Glue crawler 建表本质上都是在 Glue Data Catalog 里注册元数据。
- **Lake Formation**：对已在 Lake Formation 注册的 S3 位置或 catalog，查询时执行库、表、列级权限，详见「安全与治理」。

### 支持的数据格式与表格式

| 类别 | 官方列出的内容 |
| --- | --- |
| 文件格式 / SerDe | Amazon Ion、Avro、Parquet、ORC、CSV（LazySimple 或 OpenCSV SerDe）、TSV、自定义分隔符、JSON（Hive JSON 或 OpenX JSON）、Apache WebServer 日志与 Logstash 日志（Grok / Regex SerDe）、CloudTrail 日志 |
| 表格式 | Hive、Iceberg、Hudi、Delta Lake（见 CTAS、Result reuse 等页面的表述）；Iceberg 的限制与维护语句见 [s3-parquet-iceberg](/cloud/aws/bi/s3-parquet-iceberg/) |

## 核心概念

### 数据源、数据库、表

- 层级：Data source（也叫 catalog）> Database（也叫 schema）> Table。
- 表只保存元数据：S3 位置、列名与类型。联邦数据源的命名术语可能不同，见「联邦查询」。

### Workgroup

| 能力 | 官方说明 |
| --- | --- |
| 隔离工作负载 | 例如一个给定时调度任务，一个给分析师即席查询 |
| 访问控制 | Workgroup 是 IAM 资源，可用资源级策略控制谁能在其中运行查询；每个 Workgroup 有自己的查询历史和 saved queries |
| 强制配置 | 可强制整个 Workgroup 统一的设置：结果位置、expected bucket owner、加密、写入结果桶的对象控制（override client-side settings） |
| 数据量控制 | per-query 限额：10 MB 到 7 EB，超限则取消查询，动作不可改；per-workgroup 限额：按小时或天聚合，超限发 SNS 通知，可再触发 Lambda 或禁用 Workgroup，不会自动取消查询 |
| 成本分摊 | 在 Billing and Cost Management 控制台用 cost allocation tags 标记 Workgroup；每个 Workgroup 最多 50 个 tag |
| 监控 | 可把查询指标发布到 CloudWatch，也有 usage metrics；查询状态变化可通过 EventBridge 接收 |
| 引擎版本 | 按 Workgroup 选择 |
| 容量 | 可把 Workgroup 加入容量预留 |

- 每个账号有一个不可删除的 primary workgroup，没建 Workgroup 时查询都在其中运行。
- 每个 Region 每账号最多 1000 个 Workgroup，每个 Workgroup 最多 1000 个 prepared statements。
- Workgroup 可以被禁用，禁用期间不能运行查询。
- 控制台查询编辑器每个 Workgroup 最多开 10 个标签页。

### 查询结果与输出位置

- 每个查询的结果和结果元数据都会保存。结果位置有两种：自己的 S3 桶，或 **managed query results**。
- 自己的桶：你负责存储、权限、生命周期。取消或失败的查询可能已写入部分结果，Athena 不会删除，需要自己清理；官方建议在桶上配置生命周期策略终止未完成的 multipart upload。
- managed query results：无需提供桶，免额外费用，结果保留 24 小时后自动删除；默认用 AWS owned key 加密，也可选 customer managed key；不支持 Query result reuse；控制台不能下载超过 200 MB 的结果文件，大结果用 `UNLOAD`。
- 注意：有 S3 `GetObject` 权限的主体，即使被拒绝了 Athena `GetQueryResults`，仍能从 S3 取到结果。
- 控制台里的查询历史只保留 45 天，需要更久要自己保存（官方有专门页面）。

### Query result reuse

| 项目 | 官方说明 |
| --- | --- |
| 作用 | 重跑相同查询时可复用最近结果，减少扫描量并加速 |
| 范围 | 仅在同一 Workgroup 内；按查询逐个启用 |
| 有效期 | 不指定时默认 60 分钟；最大可指定相当于 7 天，单位可为分钟、小时、天 |
| 匹配条件 | 查询串匹配、库与 catalog 名匹配、结果未过期、结果配置一致、对涉及的表和结果文件有权限；小于 100 KB 的查询串忽略注释与空白，`INNER JOIN` 与 `JOIN` 视为等价 |
| 不支持 | 非 `SELECT` / `EXECUTE` 语句；联邦 catalog 与外部 Hive metastore；有行 / 列权限或细粒度访问控制的表；S3 位置已在 Lake Formation 注册为数据位置的表；涉及多个 catalog 或超过 20 张表的查询；managed query results；`rand()` 等不确定函数（有 `ORDER BY` 的 `LIMIT` 可缓存） |
| 风险 | 数据源变化在有效期内不会被检测，可能返回过期结果；覆盖客户端结果配置会关闭该功能 |
| 驱动版本 | JDBC 至少 2.0.34.1000，ODBC 至少 1.1.19.1002 |

## 分区

### Hive 分区

- 用 `PARTITIONED BY` 建表。目录用 `key=value` 形式（Hive 风格）时，用 `MSCK REPAIR TABLE` 加载；非 Hive 风格（如 `2021/01/26/`）用 `ALTER TABLE ... ADD PARTITION` 逐个添加。

```sql
CREATE EXTERNAL TABLE users (first string, last string, username string)
PARTITIONED BY (id string)
STORED AS parquet
LOCATION 's3://amzn-s3-demo-bucket'
```

- 分区位置必须用 `s3://`，`s3a://` 会让 `MSCK REPAIR TABLE` 失败；S3 路径需小写，驼峰路径不会被 `MSCK REPAIR TABLE` 加入；不同表的数据要放在不同目录层级，否则 `MSCK REPAIR TABLE` 会把子目录分区混入上层表。
- Glue Data Catalog 下，Athena 支持查询 1000 万分区的表，但**单次扫描最多读取 100 万个分区**；分区很多时可用 Glue partition index。
- 官方建议分区键类型用 `STRING`，这样分区过滤才能下推到 Glue。
- 官方不建议用 `MSCK REPAIR TABLE` 做日常分区维护：耗时长、只加不删。推荐 Glue API、`ALTER TABLE ADD PARTITION`、Glue crawler，或 partition projection。
- 删除 S3 数据后，也要同步删除 Glue 里的分区条目，否则空分区仍会被 list。

### Partition projection

由 Athena 根据你在表属性里配置的规则在内存里计算分区值与位置，而不是调用 Glue `GetPartitions`。启用后 Athena 会**忽略** Glue 或 Hive metastore 里为该表注册的分区元数据。

| 类型 | 必填属性 | 可选属性 / 要点 |
| --- | --- | --- |
| `enum` | `projection.<col>.type`、`projection.<col>.values`（逗号分隔） | 官方建议 enum 控制在几十个以内（受 Glue 表元数据约 1 MB gzip 限制） |
| `integer` | `type`、`range`（如 `0,10`，含端点） | `interval`（默认 1）、`digits`（补前导零）；取值范围限于 Java signed long |
| `date` | `type`、`range`（可用 `NOW`、`NOW-3YEARS`、`NOW+1MONTH`）、`format`（Java DateTimeFormatter） | `interval`、`interval.unit`（YEARS 到 MILLIS）；日期在 UTC 下于查询时生成；仅精度为天或月时 interval 才可省略 |
| `injected` | `type` | 仅支持 string 列；查询必须为每个 injected 列提供 WHERE 过滤；`IN` 列表最多 1000 个值 |

- 开启方式：表属性 `projection.enabled = true`；自定义 S3 路径用 `storage.location.template`，必须为每个分区列放占位符、以 `/` 结尾。

```sql
TBLPROPERTIES (
  'projection.enabled'='true',
  'projection.month.type'='date',
  'projection.month.format'='yyyy-MM',
  'projection.month.interval'='1',
  'projection.month.interval.unit'='MONTHS',
  'projection.month.range'='2015-01,NOW'
)
```

- 适用：高度分区导致查询慢、每天或每小时新增时间分区、数据在 Glue 里难以建模。
- 限制：只在经 Athena 查询时生效，Redshift Spectrum、Athena for Spark、EMR 仍用常规分区元数据；`SHOW PARTITIONS` 不列出仅被投影的分区；视图的表属性不作为 projection 配置，需配在被引用的表上；超出范围的值不报错而是返回 0 行；稀疏表（超过一半分区为空）建议改用常规分区；查询里没有分区键谓词时，范围内所有值都会被 list，官方举例 100 万个取值就需要至少 100 万次 S3 list。

### 对比

| 项目 | Hive 分区（MSCK / ADD PARTITION） | Glue partition index | Partition projection |
| --- | --- | --- | --- |
| 分区元数据 | 存在 Glue Data Catalog | 存在 Glue，另建索引加速查找 | 不存储，规则在表属性 |
| 新分区 | 需要手工或周期性加载 | 同左 | 自动，不需要加载 |
| 适合 | 分区数量适中、布局不规则 | 分区数很多且谓词为等值或比较 | 分区规律可预知的大量分区 |
| 注意 | 不要靠 MSCK 做日常维护 | 官方称支持等值与 `>`、`>=`、`<` 并配合 `AND` | 仅 Athena 生效；稀疏表可能更慢 |

## 性能与成本优化

官方的 Optimize Athena performance 页面按「服务、查询、数据」三类组织，要点如下（Parquet / Iceberg 层面的细节见 [s3-parquet-iceberg](/cloud/aws/bi/s3-parquet-iceberg/)）。

| 手段 | 官方要点 |
| --- | --- |
| 列式格式 | Parquet / ORC 只读需要的列、可压缩、文件元数据可跳过数据；Parquet row group 默认 128 MB、ORC stripe 默认 64 MB，不建议调到默认值以下；数据按过滤列排序可让 min / max 元数据发挥作用 |
| 压缩 | 按压缩前扫描字节计费，压缩既快又省；gzip 压缩率好、兼容面广，zstd 在性能与压缩率间平衡；压缩的文本文件通常不可切分并行读，注意文件数与大小的平衡 |
| 分区设计 | 为最常见的查询设计分区，别为罕见查询优化；分区键过多会产生大量小文件；对所有分区键写等值谓词最快；可用 `EXPLAIN` 事先查看会扫描哪些分区 |
| 分桶 | 适合高基数键的单值查找；查询经常按多个值搜索时收益变小 |
| 避免小文件 | 小文件让 list 与请求开销变大；一个分区内超过 1000 个文件需要多次 list；分区内保持扁平，不要再嵌套目录 |
| 写入前合并 | 官方建议在写入前就合并小文件：调整写入方缓冲更久、用 Glue ETL 合并、减少分区键 |
| 只选需要的列 | 避免最外层 `SELECT *`，减少内存与跨节点传输；列数过多还可能触发关系描述符过大的错误 |
| 近似函数 | `approx_distinct` 比 `COUNT(DISTINCT)` 更省内存更快；`numeric_histogram` 代替 `histogram` |
| Join 与窗口 | 等值 join 把大表放左边、小表放右边（右表是 build 端，需放进内存）；缩小窗口函数范围，或用 `max_by` / `arbitrary` 代替 `row_number`；Top N 用 `ORDER BY ... LIMIT` |
| 其他写法 | 前缀匹配用 `'substr%'` 而不是 `'%substr%'`；不需要去重时用 `UNION ALL`；`GROUP BY` 里不放冗余列 |
| 大结果集 | 官方称结果达到数万行以上时用 `UNLOAD`：普通查询的结果是单个未压缩 CSV 且无法并行写出 |
| 物化 | 反复使用的 join 或聚合用 CTAS 或 Glue ETL 物化成新表 |
| 结果复用 | 同一查询短时间内重复运行（如多人打开同一看板）时开启 result reuse |

- **S3 throttling**：官方称 S3 对单个 index partition 支持最多 5,500 请求每秒；文件数很多，或多个并发查询读同一数据集时可能超限，报错 `SlowDown: Please reduce your request rate`。处理：先判断是单个查询还是多个查询并发造成；并发造成就错开执行或在应用里排队重试；单查询造成就合并文件、减少扫描文件数。
- **跨服务配额**：查询会调用 Glue、S3、IAM、KMS，联邦查询还调用 Lambda，这些服务的配额也会让查询失败。
- **out of resource**：`Query exhausted resources at this scale factor`，常见于 join、窗口函数、distinct 与聚合；Athena 是横向扩展而非纵向扩展，同一查询重跑有时成功。
- 官方定价页称压缩、分区、转列式可让每个查询成本最多下降 90%（官方措辞，实际因数据而异）。
- 转换格式的方式：CTAS 或 Glue ETL（见下一节）。

## CTAS / INSERT INTO / UNLOAD

### CTAS

- CTAS 在配额上算作 DML。结果数据写到 S3，可用 `external_location` 指定位置，不指定则用默认结果位置。
- `format` 可选 `ORC`、`PARQUET`、`AVRO`、`JSON`、`TEXTFILE`；`write_compression` 适用于 PARQUET、ORC、TEXTFILE、JSON。官方示例称 Parquet 默认压缩为 GZIP，ORC 默认为 ZLIB，TEXTFILE 与 JSON 默认为 GZIP。
- 分区列必须放在 `SELECT` 列表的最后。

```sql
CREATE TABLE new_table
WITH (
  format = 'PARQUET',
  write_compression = 'SNAPPY',
  partitioned_by = ARRAY['key1'])
AS SELECT name1, address1, key1
FROM old_table;
```

- 也可用 `table_type = 'ICEBERG'` 创建 Iceberg 表（见 [s3-parquet-iceberg](/cloud/aws/bi/s3-parquet-iceberg/)）。
- **100 分区限制**：单个 CTAS 最多 100 个分区，`INSERT INTO` 向目标表一次最多加 100 个分区；分桶与分区组合最多 100 个（5 个桶则最多 20 个分区）。超限会报 `HIVE_TOO_MANY_OPEN_PARTITIONS: Exceeded limit of 100 open writers for partitions/buckets`。绕过方法：先 CTAS 建 100 个分区以内，再用多条 `INSERT INTO ... WHERE` 各加不超过 100 个分区，各条条件不要重叠，否则分区里会有重复数据。
- 失败后 Athena 不会清理孤儿数据，CTAS、`INSERT INTO`、`UNLOAD` 都是如此。

### UNLOAD

```sql
UNLOAD (SELECT name1, address1, comment1, key1 FROM table1)
TO 's3://amzn-s3-demo-bucket/partitioned/'
WITH (format = 'PARQUET', compression = 'ZSTD', partitioned_by = ARRAY['key1'])
```

| 项目 | 官方说明 |
| --- | --- |
| 用途 | 把 `SELECT` 结果写成 Parquet / ORC / Avro / JSON / TEXTFILE，不需要创建表 |
| 目标位置 | 非分区写入时目标必须为空，不会覆盖；写入分区时可重复运行 |
| 压缩 | ORC 默认 zlib，Parquet 默认 gzip；JSON 与 TEXTFILE 用 gzip；ZSTD 可用 `compression_level` |
| 限制 | 最多 100 个分区；多文件并行写，文件之间无全局排序；用 DML 配额；每个 UNLOAD 会在结果位置生成元数据文件和数据 manifest |
| 加密 | 输出按 S3 的加密配置加密，可通过 `EncryptionConfiguration` API 设置 |

- Step Functions 的 `ManifestType: ATHENA_DATA` 正好读取 UNLOAD 生成的 manifest，见 [step-functions](/cloud/aws/bi/step-functions/)。

## 联邦查询

- 用 **data source connector** 查询非 S3 的数据源，就地查询或抽取到 S3。执行时 Athena 调用 connector 决定读哪些数据、管理并行并下推过滤谓词，connector 也可按提交查询的用户限制数据访问。
- 两类 connector：
  - **Glue Data Catalog federated connectors**：通过 Glue connection 连接，可经 Lake Formation 做细粒度治理。官方称 2026-04-21 起部分新建的 connector 会自动注册成 Glue Data Catalog，且不使用你账号里的 Lambda。
  - **Athena data catalog federated connectors**：Athena 专属，不能注册为 Glue 联邦 catalog，需要你账号里的 Lambda 函数；用 Athena Query Federation SDK 写的自定义 connector 属于此类。
- 官方列出的 connector 示例：DynamoDB、DocumentDB、OpenSearch、Redshift、CloudWatch Logs、CloudWatch Metrics、Timestream、MSK、Neptune、MySQL、PostgreSQL、Oracle、SQL Server、Snowflake、Google BigQuery、Teradata、SAP HANA、Redis OSS、Kafka、Workday Live Data Query 等。是否支持「不用 Lambda」因数据源而异，查官方的 connector type 支持表。
- 使用：部署 connector（Lambda）并配置，或注册成 Glue catalog，然后以 catalog 名限定表名查询。部分 connector 需要先建好 VPC 与安全组。
- 限制：
  - 不支持写操作（如 `INSERT INTO`），报 `This operation is currently not supported for external catalogs`。
  - 不支持带引号的 delimited identifiers。
  - 视图可建，存在 Glue 里，而不是底层数据源。
  - 用 Secrets Manager 需要配置 Secrets Manager 的 VPC endpoint。
  - JDBC 驱动连接串要带 `MetadataRetrievalMethod=ProxyAPI`。
  - 不支持谓词下推的 connector，大数据集上可能超时。
  - 第三方开发的 connector 不由 AWS 测试和支持。
  - 官方弃用了通用的 AthenaJdbcConnector，应改用 MySQL、Redshift、PostgreSQL 等专用 connector。
- **Federated passthrough**：把整条查询用数据源自身的语言下推执行，用表函数：

```sql
SELECT * FROM TABLE(catalog.system.query(query => 'SELECT * FROM customer LIMIT 10'))
```

  - 只支持读（`SELECT`）；不支持 Lake Formation 细粒度权限；已注册为 Glue Data Catalog 的数据源不支持 passthrough；查询串必须用单引号。
  - 可通过 Lambda 环境变量 `enable_query_passthrough=false` 关闭。
- 费用维度：按扫描量计费（用容量预留时不按扫描量），另加你账号里 Lambda 的调用费用。

## Athena for Apache Spark

| 项目 | 说明 |
| --- | --- |
| 方式 | PySpark engine version 3：控制台内置 Jupyter 兼容 notebook 与 Athena Spark API；Apache Spark version 3.5：SageMaker Unified Studio notebook 或 Spark Connect 客户端 |
| 扩展 | 自动判断所需计算与内存，在你设置的最大值内动态伸缩 |
| 计量 | DPU（1 DPU = 4 vCPU + 16 GB 内存，Spark 配额页的表述），计费按 DPU 小时 |
| 与 SQL 的区别 | 需要建 Spark 配置的 Workgroup；Spark Workgroup 可用 notebook 编辑器，不能用 Athena 查询编辑器；Athena SQL 创建的视图不能被 Athena for Spark 查询（跨引擎视图不兼容）；Spark Workgroup 不能加入容量预留 |

- PySpark engine version 3 的限制：不支持 Lake Formation、不支持使用 partition projection 的表、不支持 MLlib 与 `pyspark.ml`、不支持 `pip install`、每个 notebook 只允许一个活动 session；仅 9 个 Region 可用。
- Apache Spark 3.5：不支持 Athena 控制台 notebook 与 notebook API，Calculation API（`StartCalculationExecution` 等）不支持；不能把 PySpark engine version 3 的 Workgroup 升级到 3.5；官方列出 15 个可用 Region。
- 配额：PySpark version 3 的 Apache Spark DPU concurrency 为 160（不可调），单 session 内为 60（不可调）；Apache Spark 3.5 的 On-demand DPUs 为 4。官方注明 Athena 会根据用量自动提升配额。

## 容量：on-demand 与 Capacity Reservations

| 项目 | On-demand（按扫描量） | Capacity Reservations（按 DPU） |
| --- | --- | --- |
| 计费维度 | 按每查询扫描字节，向上取整到 MB，每查询最低 10 MB；DDL 与失败查询不收费；取消的查询按已扫描量计费 | 按持有的 DPU 小时，最小 1 分钟；容量以 4 DPU 为增量增减；不再按扫描量计费 |
| 并发控制 | 受账号级 Active DML / DDL 配额约束 | 用 DPU 数量控制并发；预留容量上的查询不计入 DDL / DML 配额 |
| 适用 | 偶发、不可预测的查询 | 需要隔离、可预测并发或成本的负载 |

- 单个预留最少 4 DPU；1 DPU 约 4 vCPU 与 16 GB；每账号每 Region 最多 100 个预留、合计 1000 DPU（超过需联系 Athena 团队）。
- Athena 为每个 DML 查询自动分配 4 到 124 个 DPU，DDL 每个占 4 DPU。
- 一个 Workgroup 同时只能属于一个预留，一个预留最多关联 20 个 Workgroup；容量忙时查询排队，最长排队 10 小时。
- 容量申请不保证、最长可能 30 分钟；容量不可转移到其他预留、账号或 Region。
- 可与按扫描量计费在同一账号同时使用；Spark Workgroup 不支持；官方称以色列、阿联酋、巴林、新西兰 Region 暂不提供。
- 旧称 Provisioned Capacity 在配额页里仍作为 Provisioned DPU 出现。

## 安全与治理

| 主题 | 要点 |
| --- | --- |
| IAM | Workgroup 是 IAM 资源，可做资源级策略；结果位置、S3 数据、Glue 都需要对应权限 |
| Lake Formation | 对已在 Lake Formation 注册的 S3 位置或 catalog，Athena 查询时按库、表、列级权限控制（细粒度权限）；**写入不受 Lake Formation 权限约束**；未注册的数据由 IAM 与 Glue 权限决定；查询结果位置不能在 Lake Formation 注册，Lake Formation 权限不作用于查询历史（用 Workgroup 控制）。PySpark engine version 3 与 DuckDB preview 对 Lake Formation 有限制，见各自章节 |
| 静态加密 | S3 数据与查询结果支持 SSE-S3、SSE-KMS（官方推荐）、CSE-KMS；不支持 SSE-C、客户端自管密钥的客户端加密、非对称密钥；SSE-S3 与 SSE-KMS 支持跨 Region 查询，CSE-KMS 不支持 |
| 加密细节 | 读加密表时用表数据自己的加密设置；向加密表 INSERT 时用查询结果的加密配置；KMS 最低权限：读数据需 `kms:Decrypt`，写结果需 `kms:GenerateDataKey` 与 `kms:Decrypt`；对象很多时 KMS 可能限流，官方建议启用 S3 bucket keys 或提升 KMS 配额 |
| Glue 元数据加密 | 若加密了 Glue Data Catalog，访问策略需加 `kms:GenerateDataKey`、`kms:Decrypt`、`kms:Encrypt` |
| CloudTrail | 记录所有 Athena API 调用；`StartQueryExecution` 与 `CreateNamedQuery` 里 `queryString` 被置为 `***OMITTED***`，要用 `GetQueryExecution` 取真实查询串 |
| VPC endpoint | 支持 interface VPC endpoint（PrivateLink），官方建议同时配置 Glue VPC endpoint；可配 endpoint policy（如用 `aws:PrincipalOrgID` 限制）；开启 private DNS 后默认域名解析到 endpoint；Athena Spark 另有 PrivateLink 支持（What's New，2026-04） |
| 通用 | 与 PrivateLink、endpoint policy 的详细用法见 [privatelink-vpc-endpoints](/cloud/aws/privatelink-vpc-endpoints/) |

## 配额

以下来自 AWS General Reference 的 Athena quotas 页与用户指南 Service Quotas 页（默认值，调整入口为 Service Quotas 控制台）。

| 配额 | 默认值 | 可调 |
| --- | --- | --- |
| Active DML queries（含排队中的） | us-east-1：200；us-east-2、us-west-2、ap-northeast-1、eu-central-1、eu-west-1：150；ap-northeast-2、ap-south-1、ap-southeast-1、ap-southeast-2、eu-west-2：100；其他 Region：20 | 是 |
| Active DDL queries | 每个 Region 20 | 是 |
| DML query timeout | 30 分钟 | 是（用户指南称最高可申请到 240 分钟） |
| DDL query timeout | 600 分钟 | 否 |
| 查询串长度 | 262144 字节（UTF-8） | 否，可拆分为多条查询 |
| Workgroup 数 | 每 Region 1000 | 否 |
| 每 Workgroup prepared statements | 1000 | 官方未标明 |
| 每 Workgroup tags | 50 | 官方未标明 |
| StartQueryExecution 速率 | 主要 Region 100 次每秒，其他 Region 20 次每秒 | 是 |
| GetQueryExecution 速率 | 主要 Region 500 次每秒，其他 Region 100 次每秒 | 是 |
| Provisioned DPU（容量预留） | 每 Region 1000 | 否 |

- Active DML / DDL 配额包含运行中和排队中的查询：超出会得到 `TooManyRequestsException`。
- 配额按账号计，所有 Workgroup 共享；想要独立并发控制用容量预留，而不是拆账号。
- 超过配额的 API 调用返回 `ThrottlingException: Rate exceeded`。
- 表、库、分区数量受 Glue 配额约束，见 AWS Glue endpoints and quotas。
- 官方注明以上为默认值，实际应用值可能随账号用量变化，以 Service Quotas 控制台为准。

## 与其他服务对比

> 本节为选型建议，不是官方原文；官方 When should I use Athena 页只给出了定性描述（Athena 适合 S3 上的即席 SQL，EMR 适合自定义代码的大规模处理，Redshift 适合多源汇聚后的复杂 join 报表）。

| 维度 | Athena | Redshift | EMR | Glue |
| --- | --- | --- | --- | --- |
| 定位 | 对 S3 的即席与交互式 SQL | 数据仓库 | 托管大数据框架 | 无服务器数据集成与 Catalog |
| 数据位置 | 留在 S3 | 仓内存储，也可查 S3 | S3 / HDFS 等 | S3 及各类数据源 |
| 运维 | 无集群 | 需选 Provisioned 或 Serverless | 需管理集群或使用 Serverless | 无服务器 |
| 典型场景 | 日志分析、临时探索、BI 轻量查询 | 高并发 BI、复杂 join | 自定义 Spark / Hive / Flink 作业 | ETL、爬取元数据、Data Catalog |
| 详细对比 | 参见 [data-analytics-overview](/cloud/aws/bi/data-analytics-overview/) 的服务要点与选型表 | 同左 | 同左 | 同左 |

### 典型架构

```text
Firehose (JSON → Parquet 转换 + 动态分区) → S3 → Glue Data Catalog → Athena → QuickSight
                                                          ↑
                              Step Functions：athena:startQueryExecution.sync 编排 CTAS / 维护
```

- Firehose 入湖与格式转换见 [kinesis](/cloud/aws/bi/kinesis/)；Athena 在 Step Functions 里是优化集成，`StartQueryExecution` 支持 `.sync`，另外三个常用 API 只有 Request Response，见 [step-functions](/cloud/aws/bi/step-functions/)。
- 官方称 Athena 可与 AWS Quick 集成做可视化，也可通过 JDBC、ODBC、ADBC 驱动接 BI 工具或 SQL 客户端。

## 常见坑与最佳实践

1. 先建 Workgroup：开启结果位置强制、per-query 数据扫描上限、cost allocation tag、CloudWatch 指标；开发与生产用不同 Workgroup。
2. 别用 `SELECT *` 扫大表；用列式格式并压缩；分区谓词写等值并覆盖所有分区键。
3. 分区键用 `STRING`；别为罕见查询建过细分区；时间只在天级分区、再按时间戳排序，往往比按小时分区更划算。
4. 数据规律可预知就用 partition projection；稀疏表或要被 Redshift Spectrum、EMR 共用时慎用，因为 projection 只对 Athena 生效。
5. 不要把 `MSCK REPAIR TABLE` 当日常手段；路径用小写、`s3://` 协议，并让不同表的目录不嵌套。
6. 小文件在写入阶段解决（Firehose 缓冲、Glue 合并、CTAS / `INSERT INTO` 转换），而不是靠读时补救。
7. CTAS 或 `INSERT INTO` 超过 100 个分区要拆批，各批条件不要重叠。
8. 大结果集用 `UNLOAD`，而不是下载单个 CSV；失败的 CTAS / UNLOAD 会留下孤儿数据，要清理；结果桶配置终止未完成 multipart upload 的生命周期规则。
9. 同一看板重复查询时开启 result reuse，并接受最长 7 天的过期风险；有行列权限的表和 managed query results 下不可用。
10. 多个负载共用账号会争抢 DML 配额：监控 CloudWatch usage 指标，关键负载用容量预留隔离。
11. 联邦查询前确认 connector 是否支持谓词下推，生产里注意 Lambda 的并发与费用；联邦源只读。
12. 引擎升级前在测试 Workgroup 验证；`approx_percentile` 在 version 3 里结果与旧版不同，不要用于关键场景。
13. 加密优先 SSE-KMS，留意 KMS 对大量小对象的限流。
14. DuckDB 引擎还在 preview，且不支持联邦查询、Lake Formation 注册的表、`OPTIMIZE` / `VACUUM` 等，生产不要默认切换。

## 参考

- What is Amazon Athena：<https://docs.aws.amazon.com/athena/latest/ug/what-is.html>
- When should I use Athena：<https://docs.aws.amazon.com/athena/latest/ug/when-should-i-use-ate.html>
- Athena engine versioning / engine version 3：<https://docs.aws.amazon.com/athena/latest/ug/engine-versions-reference.html>、<https://docs.aws.amazon.com/athena/latest/ug/engine-versions-reference-0003.html>
- DuckDB workgroups / 限制：<https://docs.aws.amazon.com/athena/latest/ug/duckdb-workgroups.html>、<https://docs.aws.amazon.com/athena/latest/ug/duckdb-considerations-limitations.html>、What's New：<https://aws.amazon.com/about-aws/whats-new/2026/12/amazon-athena-now-powered-by-duckdb/>
- 数据格式与 SerDe：<https://docs.aws.amazon.com/athena/latest/ug/supported-serdes.html>
- 数据源与 catalog：<https://docs.aws.amazon.com/athena/latest/ug/understanding-tables-databases-and-the-data-catalog.html>
- Workgroup：<https://docs.aws.amazon.com/athena/latest/ug/workgroups-manage-queries-control-costs.html>、数据量控制 <https://docs.aws.amazon.com/athena/latest/ug/workgroups-setting-control-limits-cloudwatch.html>
- 查询结果 / managed query results / result reuse：<https://docs.aws.amazon.com/athena/latest/ug/querying.html>、<https://docs.aws.amazon.com/athena/latest/ug/managed-results.html>、<https://docs.aws.amazon.com/athena/latest/ug/reusing-query-results.html>
- 分区与 projection：<https://docs.aws.amazon.com/athena/latest/ug/partitions.html>、<https://docs.aws.amazon.com/athena/latest/ug/partition-projection.html>、<https://docs.aws.amazon.com/athena/latest/ug/partition-projection-setting-up.html>、<https://docs.aws.amazon.com/athena/latest/ug/partition-projection-supported-types.html>
- 性能调优：<https://docs.aws.amazon.com/athena/latest/ug/performance-tuning.html>、<https://docs.aws.amazon.com/athena/latest/ug/performance-tuning-data-optimization-techniques.html>、<https://docs.aws.amazon.com/athena/latest/ug/performance-tuning-query-optimization-techniques.html>、<https://docs.aws.amazon.com/athena/latest/ug/performance-tuning-service-level-considerations.html>、<https://docs.aws.amazon.com/athena/latest/ug/performance-tuning-s3-throttling.html>
- CTAS / INSERT INTO / UNLOAD：<https://docs.aws.amazon.com/athena/latest/ug/ctas.html>、<https://docs.aws.amazon.com/athena/latest/ug/ctas-examples.html>、<https://docs.aws.amazon.com/athena/latest/ug/ctas-insert-into.html>、<https://docs.aws.amazon.com/athena/latest/ug/unload.html>
- 联邦查询：<https://docs.aws.amazon.com/athena/latest/ug/federated-queries.html>、<https://docs.aws.amazon.com/athena/latest/ug/connectors-available.html>、<https://docs.aws.amazon.com/athena/latest/ug/federated-query-passthrough.html>
- Athena for Spark：<https://docs.aws.amazon.com/athena/latest/ug/notebooks-spark.html>、<https://docs.aws.amazon.com/athena/latest/ug/notebooks-spark-considerations-and-limitations.html>、<https://docs.aws.amazon.com/athena/latest/ug/notebooks-spark-quotas.html>
- 容量预留：<https://docs.aws.amazon.com/athena/latest/ug/capacity-management.html>；定价维度 <https://aws.amazon.com/athena/pricing/>
- 安全：<https://docs.aws.amazon.com/athena/latest/ug/security.html>、<https://docs.aws.amazon.com/athena/latest/ug/encryption.html>、<https://docs.aws.amazon.com/athena/latest/ug/security-athena-lake-formation.html>、<https://docs.aws.amazon.com/athena/latest/ug/monitor-with-cloudtrail.html>、<https://docs.aws.amazon.com/athena/latest/ug/interface-vpc-endpoint.html>
- 配额：<https://docs.aws.amazon.com/athena/latest/ug/service-limits.html>、<https://docs.aws.amazon.com/general/latest/gr/athena.html>
