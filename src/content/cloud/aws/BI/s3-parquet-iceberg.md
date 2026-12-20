---
title: 'S3 数据湖：Parquet 与 Apache Iceberg（含 S3 Tables）'
description: '整理 S3 作为数据湖的布局与限制、Parquet 列式存储要点、Iceberg 在 AWS 上的支持（Athena、Glue 自动 compaction、S3 Tables），以及 Parquet+Hive 分区与 Iceberg 的对比和踩坑。'
pubDate: '2026-12-20'
draft: true
---

> 说明：2026-12-20 已对照 AWS 官方文档校对（S3 性能与 S3 Select、Athena Iceberg / Delta / Hudi 与 MERGE / OPTIMIZE / VACUUM、Glue compaction 与 optimizer、S3 Tables、Iceberg V3、Redshift / Glue / EMR 的 Iceberg 支持、Parquet 文件大小与压缩）。仍待核实：S3 Tables 的确切 GA 日期、SageMaker Lakehouse 的集成细节、Glue Spark 对 `UPDATE` 的支持（官方页面表述与 Spark 扩展说明不一致）、AWS 官方对 Parquet 文件大小的统一数值（官方文档只给出「大于 100 MB」等分散建议）。不写价格。

## S3 作为数据湖

| 主题 | 要点 |
| --- | --- |
| 请求速率 | 每个 partitioned prefix 至少 3,500 次 PUT/COPY/POST/DELETE 和 11,000 次 GET/HEAD 每秒；流量上涨时 S3 自动扩展但不是瞬时的，期间可能出现 503 Slow Down。使用 SSE-KMS 时还受 KMS 配额限制 |
| 目录布局 | Hive 风格，如 `s3://bucket/table/dt=2026-01-01/region=xx/part-0.parquet`；分区过多会增加 Glue 元数据开销并产生小文件 |
| S3 Select | 官方页面注明**不再对新客户开放**，现有客户可继续用。新项目用 Athena 代替 |
| 小文件 | S3 listing 和 GET 次数增加，查询规划变慢，还可能触发 S3 throttling；治理手段是 compaction（Athena CTAS / INSERT、Glue、Iceberg OPTIMIZE） |
| 事件通知 | 可发到 SQS、SNS、Lambda、EventBridge（见 EventBridge 一篇） |
| 存储类与 Lifecycle | 按前缀做 transition 与 expiration；注意 Athena 无法跳过 Glacier 层的 Iceberg / Delta / Hudi 对象：对 Iceberg 和 Delta 表把 `read_restored_glacier_objects` 设为 `false` 会报 `Unsupported table property key`，Hudi 表不报错但同样不会跳过 |
| 治理 | Glue Data Catalog + Lake Formation，权限可到表、列、行、cell 级 |

## Parquet

本节已对照 Athena 与 Prescriptive Guidance 文档核对。

- **列式存储**：只读需要的列；文件元数据带 min/max 统计，用于跳过数据块（predicate pushdown）；按列压缩，压缩率高。数据按过滤列排序可让 min/max 更有效。
- **Row group**：Athena 文档称 Parquet row group 默认 128 MB（ORC stripe 默认 64 MB），不建议调到默认值以下。
- **压缩**：Athena 文档称 gzip 压缩率好、兼容面广，zstd 在速度与压缩率之间平衡较好。Prescriptive Guidance 称 Iceberg 1.4.0 起新建表的 Parquet 默认压缩为 ZSTD，压缩率明显优于 Snappy、接近 GZIP，建议保留默认；Athena 的 Parquet SerDe 页面仍写 SNAPPY。
- **引擎**：Athena 文档明确 Parquet / ORC 支持 predicate pushdown 与文件切分并行读取。Redshift（Spectrum 与 Serverless / RG 数据湖引擎）、EMR / Spark 同样读取 Parquet，但本文未逐页核对其下推细节。
- **文件大小**：Prescriptive Guidance 的 Iceberg 指南建议 Parquet / ORC 文件保持在 100 MB 以上；Iceberg 默认 `write.target-file-size-bytes` 为 512 MB，小表（几 GB）可降到 128 MB，超大表可提到 1024 MB 以上。Athena 文档强调小文件（尤其列式格式）会拖慢查询，但未给统一数值。Glue Iceberg compaction 的默认 target 是 512 MB；S3 Tables 托管 compaction 目标最大 512 MB（`targetFileSizeMB`）。
- **转换方式**：Firehose record format conversion（JSON 转 Parquet / ORC，见 Kinesis 一篇）、Glue ETL、Athena CTAS（`format='PARQUET'`）。Athena 文档列出的转换方式是 CTAS 与 Glue。

## Apache Iceberg on AWS

Iceberg 是开放表格式：在数据文件之上用元数据文件和 manifest 记录快照、文件级统计、schema 与分区。AWS 的 EMR、Glue、Athena、Redshift 原生支持；DuckDB、PyIceberg 等第三方客户端可通过 Iceberg REST Catalog API 读写同一份表。

### Parquet + Hive 分区 与 Iceberg

| 维度 | Parquet + Hive 分区 | Iceberg |
| --- | --- | --- |
| 元数据 | Glue 存分区列表，靠 S3 listing 发现文件 | 元数据文件与 manifest 记录文件级统计，不依赖 listing |
| ACID / 并发 | 无，只能覆盖分区 | 乐观并发 + 快照隔离 |
| 行级 UPDATE / DELETE / MERGE | 不支持，要重写分区 | 支持 |
| Schema 演进 | 受限，靠列名或位置 | 按列 ID 演进，更安全 |
| 分区演进 | 要重写数据 | 支持，并有 hidden partitioning |
| Time travel / 回滚 | 无 | 有（snapshots） |
| 小文件治理 | 手工 CTAS / ETL | OPTIMIZE、Glue 自动 compaction、S3 Tables 自动 |
| 复杂度与引擎支持 | 最简单，所有引擎通吃 | 需要维护，各引擎版本有差异 |

### Athena 对 Iceberg 的支持（已核实）

- 支持读、time travel、写、DDL。
- 支持 Apache Iceberg 1.4.2，只创建和操作 v2 表；**engine version 3 不支持 v3**（Prescriptive Guidance 的 V3 兼容表同样标 Athena 为 No）。2026-12-01 发布 preview 的 Athena powered by DuckDB 引擎官方称支持 Iceberg v3，但它不支持 `OPTIMIZE`、`VACUUM`、联邦查询和已注册 Lake Formation 的表，详见 [athena](/cloud/aws/bi/athena/)。下文关于 Athena 的限制，除特别注明外均指 engine version 3。
- 文件格式 Parquet / ORC / Avro（Athena engine version 3）。
- `UPDATE` / `MERGE INTO` / `DELETE FROM` 始终用 merge-on-read（position delete），即使表属性设成 copy-on-write 也会被忽略但不报错。
- catalog 只支持 Glue，并发控制只支持 Glue 乐观锁；用其他 lock 实现有丢数据风险。
- 时间戳只支持毫秒精度。
- 不支持嵌套字段分区，不支持 `ALTER TABLE SET LOCATION`。
- 已注册到 Lake Formation 的表不支持 DDL；Lake Formation 不能管理 `VACUUM`、`MERGE`、`UPDATE`、`OPTIMIZE` 的权限。
- `MERGE INTO`、`VACUUM` 仅支持 Iceberg 表（Athena engine version 3），`OPTIMIZE` 仅支持 Iceberg 表。最小语法（均来自官方页面）：

```sql
-- MERGE：WHEN 子句按顺序，只执行第一个匹配的；目标行匹配多个源行会报错
MERGE INTO target_table AS t
USING source_table AS s
ON t.id = s.id
WHEN MATCHED THEN UPDATE SET col = s.col
WHEN NOT MATCHED THEN INSERT (id, col) VALUES (s.id, s.col);

-- OPTIMIZE：合并小文件和 delete files，WHERE 只能用分区列
OPTIMIZE iceberg_table REWRITE DATA USING BIN_PACK
  WHERE category = 'c1';

-- VACUUM：过期 snapshot 并删除孤儿文件
ALTER TABLE iceberg_table SET TBLPROPERTIES ('vacuum_max_snapshot_age_seconds'='259200');
VACUUM iceberg_table;
```

- `VACUUM` 默认保留 5 天内快照（`vacuum_max_snapshot_age_seconds` = 432000），至少保留 1 个快照（`vacuum_min_snapshots_to_keep`），保留最多 100 个旧 metadata 文件（`vacuum_max_metadata_files_to_keep`）；需要 `s3:DeleteObject`，否则查询成功但文件不会删除；Iceberg 数据必须在桶内的某个文件夹下而不是桶根。过期后无法再 time travel 到已过期快照。
- `OPTIMIZE` 按扫描数据量计费，表属性控制被选文件的大小与合并后大小。

### Glue Data Catalog 自动 compaction（已核实）

- 只支持 Parquet 格式的表。
- 触发条件：表或任一分区的文件数超过 100，且每个文件小于 target 的 75%。
- target 由 `write.target-file-size-bytes` 决定，默认 512 MB。
- 运行时不影响并发查询。
- 失败：compaction 连续失败 4 次会自动暂停 optimizer，需在控制台或 API 重新启用。
- 不支持跨账号、跨 Region 表，不支持资源链接，不支持 S3 Express One Zone 的 Iceberg 表；加密仅支持 SSE-S3 与 SSE-KMS。
- 策略：Binpack、sort、Z-order（官方写明用于 Iceberg v3 表；Z-order 不支持 Decimal 与 TimestampWithoutZone）。
- 另有 snapshot retention 与 orphan file deletion 两种 optimizer：
  - snapshot retention 需同时满足最少保留快照数（`numberOfSnapshotsToRetain`）与保留天数（`snapshotRetentionPeriodInDays`）才保留；`cleanExpiredFiles` 为 true 时同时删除不再被引用的文件。
  - orphan file deletion 的保留期为 `orphanFileRetentionPeriodInDays`，应大于流式写入从建文件到提交成功的最长延迟，否则可能误删。
  - 两者每次运行最多删 1,000,000 个文件；每张启用 optimizer 的表须有独立的 S3 location；S3 Lifecycle expiration 不要覆盖表路径。
  - 默认值（据 Glue 官方 optimizer 文档，详见 [glue-data-catalog](/cloud/aws/bi/glue-data-catalog/)）：`snapshotRetentionPeriodInDays` 为 5，`numberOfSnapshotsToRetain` 为 1，`cleanExpiredFiles` 为 true；`orphanFileRetentionPeriodInDays` 为 3（最小 1 天）。

### Amazon S3 Tables（已核实，除标注项）

- 新的 bucket 类型 **table bucket**，表是其子资源，格式为 Iceberg。
- 官方文档称 table bucket 的 TPS 与查询吞吐高于自管理的 general purpose bucket；Prescriptive Guidance 写的是最高 10 倍 TPS。
- 自动维护：compaction、snapshot management、unreferenced file removal，可按表或按桶配置。
- 当前支持 Iceberg V3：deletion vectors、row lineage、默认列值，以及 variant、geometry、geography、unknown、纳秒精度时间戳类型。variant 类型仅在部分 Region 可用。V3 数据类型只支持 Parquet。
- 可通过 S3 控制台创建 table bucket 时勾选 Enable integration，集成到 Glue Data Catalog（会创建 `s3tablescatalog` 联邦 catalog），之后 Athena、Redshift、Quick、EMR、Firehose、Glue ETL、SageMaker Unified Studio 可使用。官方称仅部分 Region 默认走 IAM 权限，其余 Region 还需要 Lake Formation。表名与列名必须全小写，否则 Glue / Lake Formation 不识别。
- 访问方式有三种：Glue Data Catalog 集成（官方推荐）；Glue Iceberg REST endpoint（推荐给 Spark、PyIceberg 等第三方 Iceberg 客户端）；S3 Tables Iceberg REST endpoint 直连（直连场景推荐，亦可用 S3 Tables Catalog for Apache Iceberg 客户端库）。
- 权限走独立的 `s3tables` IAM namespace；Block Public Access 始终开启且不能关闭。
- 发布时间：官方 What's New 公告路径为 2024 年 12 月（Announcing Amazon S3 Tables），具体日期未在取到的页面中看到，待核实。SageMaker Lakehouse 与 S3 Tables 的集成细节：S3 Tables 文档只提到 SageMaker Unified Studio，未提 Lakehouse 命名，待核实。
- Athena engine version 3 不支持 V3，V3 表不能被它读取（官方 V3 兼容表）；DuckDB 引擎（preview）支持 V3，见 [athena](/cloud/aws/bi/athena/)。

### 与 Delta、Hudi 的简评

Athena 侧的支持范围已核实（见下表）；「生态定位」一列来自通用认知，AWS 文档未直接对比，仍待核实。

| 格式 | Athena 支持（已核实） | 生态定位（待核实） |
| --- | --- | --- |
| Iceberg | 读、time travel、写、DDL；v2；AWS 原生支持 S3 Tables | 引擎中立，AWS 投入最大 |
| Delta | 只读（engine version 3）；不支持 time travel；支持 deletion vectors 读取；仅 Glue catalog；DDL 有限 | 以 Databricks 生态为主 |
| Hudi | 只读（0.14.0 默认，0.15.0 可选）；支持 snapshot 与 read optimized 查询，不支持 incremental；不支持 CTAS / INSERT INTO | 近实时 upsert 与 streaming |

在 AWS 上新建项目通常首选 Iceberg。

### 其他集成

Firehose 写入 Iceberg 见 Kinesis 一篇（已核实）。以下为官方文档核对结果：

- **Redshift**：可读写自管理 Iceberg（经 Glue Data Catalog）与 S3 Tables；支持 v2 与 v3（V3 限 Serverless 与 Graviton RG 实例）；`INSERT` / `UPDATE` / `DELETE` / `MERGE` 仅 merge-on-read；只写 Parquet；读不支持 equality delete；不支持 time travel，不暴露 `$snapshots` 等元数据表；不支持 `OPTIMIZE`、snapshot 过期、孤儿文件清理。RA3 实例上读走 Redshift Spectrum，只读。
- **EMR**：6.5.0 起 Spark 可直接使用 Iceberg；通过 Spark extensions 支持行级 DELETE / UPDATE / MERGE 及 compaction、snapshot 过期等 procedures。V3 需 EMR 7.12+，variant 需 8.0+。
- **Glue ETL**：Glue 3.0 起支持 Iceberg（5.1 为 Iceberg 1.10.0，5.0 为 1.7.1）；默认创建 v2 表，V3 需 Glue 5.1+，variant 需 6.0+。Glue 页面仍有「Update is not supported」的旧表述，与 Spark 扩展的行级更新说明矛盾，待核实。

## 常见坑

| 坑 | 说明与处理 |
| --- | --- |
| 并发写冲突 | Athena 只支持 Glue 乐观锁；冲突提交会失败，写入方要重试；多个 writer 写同一分区时冲突率高 |
| 元数据增长 | 每次提交都产生新的 snapshot、metadata.json 与 manifest；需定期 expire snapshots 并合并 manifest |
| 孤儿文件 | 失败写入会留下孤儿文件；Spark 用 `expire_snapshots` 与 `remove_orphan_files`，Athena 用 `VACUUM`，Glue 与 S3 Tables 有自动 optimizer；expire 后 time travel 范围会缩短 |
| Lake Formation 行 / cell 过滤 | 基表有行或 cell 过滤，或没有查看全部列的权限时，查询 `$files`、`$snapshots`、`$manifests`、`$partitions` 会报 `AccessDeniedException`，`$path` 元数据列也受同样限制；其他元数据表不受影响 |
| 版本与精度不一致 | Athena 只用 v2 与毫秒精度（手动 compaction 重写时也只保留毫秒）；V3 表 Athena 无法读取，且 v2 到 v3 升级不可逆，升级前确认所有下游引擎支持 V3 |
| S3 Select | 新项目不要依赖 |

## 选型建议

- 只追加、读多写少、引擎需要最大兼容：Parquet + Hive 分区足够，务必控制文件大小和分区数。
- 需要行级更新、CDC 入湖、schema / 分区演进或时间回溯：用 Iceberg。
- 不想自己做 compaction 与快照清理：优先 S3 Tables，或在 Glue Data Catalog 上开自动 optimizer。

## 参考

- S3 性能优化：<https://docs.aws.amazon.com/AmazonS3/latest/userguide/optimizing-performance.html>
- S3 Select：<https://docs.aws.amazon.com/AmazonS3/latest/userguide/selecting-content-from-objects.html>
- Athena 性能调优：<https://docs.aws.amazon.com/athena/latest/ug/performance-tuning.html>
- Athena Iceberg：<https://docs.aws.amazon.com/athena/latest/ug/querying-iceberg.html>
- Glue compaction：<https://docs.aws.amazon.com/glue/latest/dg/compaction-management.html>
- S3 Tables：<https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-tables.html>
- Iceberg on AWS（Prescriptive Guidance）：<https://docs.aws.amazon.com/prescriptive-guidance/latest/apache-iceberg-on-aws/introduction.html>
