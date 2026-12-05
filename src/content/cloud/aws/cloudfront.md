---
title: 'Amazon CloudFront 功能介绍与最佳实践'
description: '梳理 Amazon CloudFront 的核心概念、常用功能（OAC、缓存策略、失效、边缘函数、签名访问、WAF、Origin Shield 等）、典型架构、最佳实践、常见坑与 SAA 考点。'
pubDate: '2026-12-02'
draft: true
---

## 概述

Amazon CloudFront 是 AWS 的内容分发网络（CDN）服务：用户请求会被路由到延迟最低的边缘站点（edge location / POP），命中缓存则直接返回，未命中则经 AWS 骨干网回源（origin）获取内容并缓存。它既能加速静态内容（html、css、js、图片），也能加速动态内容。

它解决的问题：

- 降低用户访问延迟、提高传输速率（走 AWS 骨干网，减少经过的公网跳数）。
- 减轻源站压力（缓存命中不回源），提升可用性。
- 在边缘做安全防护与逻辑定制（HTTPS、WAF、签名访问、边缘函数）。

与相关服务的关系：

| 服务 | 关系 |
| --- | --- |
| S3 / ALB / API Gateway / EC2 / 自有服务器 | 常见源站（origin） |
| ACM | 为自定义域名提供 HTTPS 证书 |
| AWS WAF / Shield | 挂在 distribution 上做 L7 防护与 DDoS 防护 |
| Lambda@Edge / CloudFront Functions | 在边缘执行自定义代码 |
| Route 53 | 把自定义域名解析（Alias）到 distribution |

计费概览：CloudFront 对「从边缘节点传出的数据」和「HTTP/HTTPS 请求数」计费，价格随使用类型、地理区域与所选功能而不同；使用 S3、ELB、API Gateway 等 AWS 源站时，源站到 CloudFront 的回源流量免费，只对 CloudFront 到用户的出站流量计费。

## 核心概念

| 概念 | 说明 |
| --- | --- |
| Distribution | 配置单元：声明从哪些 origin 取内容、如何缓存/记录日志。创建后会分配 `xxxx.cloudfront.net` 域名，也可绑定自定义域名（alternate domain name）。配置会下发到所有边缘站点（下发的是配置而不是内容） |
| Standard vs Multi-tenant distribution | Standard 适合单个网站/应用各自独立配置，多数人从它开始；multi-tenant（CloudFront SaaS Manager）面向 SaaS 厂商，集中管理大量相似配置 |
| Edge location / Regional edge cache | 边缘站点离用户最近；区域边缘缓存是中间缓存层，聚合附近区域的回源请求 |
| Origin | 内容的权威来源：S3 桶、HTTP 服务器（EC2、ELB、自建，统称 custom origin）、MediaPackage 等 |
| Origin group | 一个主 origin + 一个备 origin，用于故障转移 |
| Cache behavior | 按路径模式（path pattern）匹配请求，决定转发到哪个 origin、缓存策略、协议策略、函数关联等 |
| Cache key | 缓存对象的唯一标识；包含的 header / cookie / query string 越少，命中率越高 |
| Cache policy | 定义 cache key 内容与 TTL（Min / Default / Max），并可开启压缩对象缓存 |
| Origin request policy | 决定回源时额外转发哪些 header / cookie / query string（不影响 cache key） |
| TTL | 对象在边缘缓存多久；不使用 cache policy 时默认 24 小时 |
| Invalidation | 在过期前主动从边缘缓存移除对象 |

## 常用功能

### 1. 源站与访问控制：OAC 保护 S3

- 做什么：让 S3 桶保持私有，只允许指定的 CloudFront distribution 读取，用户不能绕过 CloudFront 直接访问 S3。
- 典型用法：创建 OAC（Origin Access Control），签名行为选「始终签名（always）」；在桶策略中允许服务主体 `cloudfront.amazonaws.com`，并用条件 `AWS:SourceArn` 限定为特定 distribution。
- 注意点：
  - OAC 相比旧的 OAI，支持所有 Region 的 S3 桶（含 2022 年 12 月后上线的 opt-in Region）、支持 SSE-KMS、支持向 S3 发送 PUT / DELETE 等动态请求。
  - 源站是 S3 静态网站 endpoint 时，必须按 custom origin 配置，无法使用 OAC（或 OAI）。
  - 使用 OAC 时，S3 Object Ownership 需设为 Bucket owner enforced（新桶默认值）；确需 ACL 可用 Bucket owner preferred。
  - 对象用 SSE-KMS 加密时，还要在 KMS key policy 中授权该 distribution 使用密钥。
  - 只有选择「始终签名」时，CloudFront 与 S3 之间才一定走 HTTPS。

```bash
# 创建 OAC（先用 skeleton 生成输入文件，SigningBehavior 设为 always）
aws cloudfront create-origin-access-control --generate-cli-skeleton yaml-input > origin-access-control.yaml
aws cloudfront create-origin-access-control --cli-input-yaml file://origin-access-control.yaml
```

### 2. 缓存控制：Cache Policy / Origin Request Policy / TTL

- 做什么：决定「什么请求算同一个缓存对象」以及「缓存多久」。
- 典型用法：
  - 静态资源用托管策略 CachingOptimized（cache key 只含归一化的 `Accept-Encoding`，Min TTL 1 秒、Default 24 小时、Max 365 天，开启压缩缓存）。
  - 动态/不可缓存请求用 CachingDisabled（TTL 全为 0，cache key 不含任何 header/cookie/query）。
  - 源站自己通过 `Cache-Control` 控制时用 UseOriginCacheControlHeaders（若内容随 query string 变化则用 `-QueryStrings` 变体）。
  - 需要回源时带上某些 header 但不想拆分缓存，用 Origin request policy 转发，而不是加进 cache key。
- 注意点：
  - 源站返回 `Cache-Control: max-age` 时，CloudFront 缓存时长取 `max-age` 与 Max TTL 中较小者（Min TTL > 0 时还要与 Min TTL 比较）；若有 `s-maxage` 则边缘以 `s-maxage` 为准，浏览器仍看 `max-age`。
  - Min TTL > 0 时，即使源站带 `no-cache` / `no-store` / `private`，CloudFront 也会至少缓存 Min TTL 的时长。
  - 同时配置 `max-age` 与 `Expires` 时只认 `max-age`；viewer 请求里的 `Cache-Control` / `Pragma` 无法强制回源。
  - 支持 `stale-while-revalidate` 与 `stale-if-error`，可在源站故障或后台刷新期间继续返回过期内容，上限为指令值与 Max TTL 的较小者。
  - 缓存策略对 gRPC 请求不生效（gRPC 流量不可缓存）。

### 3. 内容更新：Invalidation 与版本化文件名

- 做什么：让已缓存的旧对象提前失效。
- 典型用法：按路径（如 `/images/logo.jpg`，或带 `*` 通配符的 `/images/*`）提交失效请求；官方更推荐经常更新的文件优先使用「版本化文件名」（如 `app.v2.js` / 带 hash 的文件名）。
- 注意点：
  - 每月前 1,000 个失效路径免费，跨同一账号下所有 distribution 合计；超出按路径计费。带通配符的路径只算 1 个。
  - 版本化的好处：用户浏览器或企业代理上的旧缓存也不会影响；访问日志里能区分版本；便于回滚；不产生失效费用。
  - 文档还提供基于 cache tag 的失效方式，计入同一免费额度（细节请查阅 Invalidation 章节）。

```bash
aws cloudfront create-invalidation --distribution-id <DIST_ID> --paths "/index.html" "/static/*"
```

### 4. 边缘计算：CloudFront Functions 与 Lambda@Edge

| 维度 | CloudFront Functions | Lambda@Edge |
| --- | --- | --- |
| 语言 | JavaScript（ECMAScript 5.1 兼容） | Node.js、Python |
| 触发点 | Viewer request / Viewer response | Viewer request / response + Origin request / response |
| 规模 | 每秒可达百万级请求 | 每 Region 最高 10,000 请求/秒 |
| 时长 | 亚毫秒 | 最长 30 秒 |
| 内存 | 2 MB | viewer 触发 128 MB；origin 触发最高 10 GB |
| 代码包上限 | 10 KB | 50 MB |
| 网络访问 | 每次调用可调用 1 次同 distribution 配置的 origin | 可访问任意目的地 |
| 文件系统 / 请求 body | 不可 | 可 |
| 地理与设备信息 | 可 | viewer 触发不可，origin 触发可 |
| KeyValueStore | 支持（仅 JS runtime 2.0） | 不支持 |

- 选 CloudFront Functions：cache key 归一化、header 增删改、URL 重定向/重写、JWT 等令牌的轻量校验。
- 选 Lambda@Edge：需要毫秒级以上耗时、可调 CPU/内存、依赖第三方库或 AWS SDK、多次网络调用、读写请求 body 或访问文件系统。
- 注意点：Lambda@Edge 函数发布在单个 Region，关联 distribution 后自动复制到全球；启用 Origin Shield 后，origin 侧触发器会在 Origin Shield 所在 Region 运行；与 origin group 配合时，单个 viewer 请求可能触发两次函数。

### 5. 私有内容：签名 URL 与签名 Cookie

- 做什么：只让授权用户在有效期内访问内容。
- 典型用法：
  - 签名 URL：限制单个文件（如安装包下载），或客户端不支持 Cookie 时使用。
  - 签名 Cookie：授权访问多个文件（如整个 HLS 视频、订阅者专区），且不想改动现有 URL。
  - 签名者推荐使用 trusted key groups（官方推荐优于 trusted signers）。
  - 建议同时用 OAC（S3）或自定义 header 等方式限制只能经 CloudFront 访问，防止绕过。
- 注意点：同一对象同时使用时签名 URL 优先于签名 Cookie；未签名 URL 中如已含 `Expires`、`Policy`、`Signature`、`Key-Pair-Id`、`Hash-Algorithm` 等查询参数，则无法使用签名 URL/Cookie（会被当作签名 URL 处理）。

### 6. HTTPS 与自定义域名

- 做什么：加密 viewer 到 CloudFront、CloudFront 到 origin 两段链路，并绑定自有域名。
- 典型用法：
  - Viewer protocol policy 选 Redirect HTTP to HTTPS（GET/HEAD 返回 301；POST 等方法在 HTTP/1.1 及以上返回 307）或 HTTPS only（HTTP 请求返回 403）。
  - 自定义域名需要证书：推荐 ACM 公有证书，也可导入第三方 CA 证书。
  - 回源也用 HTTPS（custom origin 的 origin protocol policy；S3 用 OAC 且「始终签名」）。
- 注意点：
  - 给 CloudFront 用的 ACM 证书必须在 us-east-1 申请或导入；若 origin 是 ELB，回源证书可在任意 Region。
  - 证书 SAN 必须精确匹配或以同级通配符覆盖 alternate domain name。
  - origin 证书域名需与 Origin Domain Name 匹配，否则返回 502。
  - 第三方导入证书需自行监控到期，建议到期前至少 24 小时续期/重新导入；ACM 证书由 ACM 自动续期。
  - Redirect 场景下 HTTP 与 HTTPS 两次请求都会计费。
  - 官方还支持 viewer mTLS（双向认证）。

### 7. 地理限制（Geo restriction）

- 做什么：按国家维度对整个 distribution 设置允许列表或拒绝列表，命中限制返回 403。
- 注意点：基于第三方 IP 库判断位置，无法判断位置时会放行；按整个 distribution 生效，无法只限制部分路径。需要更细粒度（城市、邮编、经纬度）或只限制部分文件时，用第三方 geolocation 服务，并配合签名 URL 与 OAC。

### 8. 安全防护：AWS WAF 与 Shield

- 做什么：在边缘拦截恶意请求。
- 典型用法：创建 distribution 时或在 Security 面板中使用 one-click protection，自动创建并关联 web ACL（含基于 Amazon 威胁情报的恶意 IP 拦截、OWASP Top 10 常见漏洞防护等推荐规则）；也可关联自建 web ACL；支持配置速率限制（rate limiting）。
- 注意点：需启用 WAF 才能在 CloudFront Security dashboard 看到安全指标；AWS WAF 插入的 header 可被 CloudFront Functions 与 Lambda@Edge 使用。AWS Shield 的版本与覆盖范围本文未核实（待核实）。

### 9. 高可用：Origin group 故障转移

- 做什么：主 origin 不可用或返回指定状态码时，自动切到备 origin。
- 典型用法：创建包含主、备两个 origin 的 origin group，选择触发故障转移的状态码（可选 400、403、404、416、429、500、502、503、504 的任意组合），再让 cache behavior 使用该 origin group。
- 注意点：
  - 仅对 GET、HEAD、OPTIONS 请求故障转移，POST/PUT 等不会；且 `OPTIONS` 需在 cache behavior 的缓存方法中启用。
  - 所有请求始终先发往主 origin，不会因上次失败而固定走备。
  - 默认连接超时 10 秒（可设 1-10）、连接尝试 3 次（可设 1-3）、origin 响应超时 30 秒（可设 1-120）；要更快切换，缩短超时或减少尝试次数。
  - 可结合 custom error page。

### 10. Origin Shield

- 做什么：在区域边缘缓存与源站之间再加一层缓存，合并回源请求，进一步提升命中率、降低源站负载。
- 典型用法：用户地理分布广、源站有即时打包（just-in-time packaging）/ 图片即时处理、带宽受限的本地源站、多 CDN 并存。
- 注意点：
  - Origin Shield 是 origin 的属性，需选择延迟最低的 Region（若源站所在 Region 支持，则选同一 Region）。
  - 额外收费，按经过 Origin Shield 的请求计费；动态请求（PUT/POST/PATCH/DELETE，以及 TTL 小于 3600 秒或禁用缓存的 GET/HEAD）总是多一层。
  - 低可缓存性、很少被访问的内容或代理到源站的动态内容不太适合。
  - 日志中 `x-edge-detailed-result-type` 为 `OriginShieldHit` 表示命中 Origin Shield。
  - 不支持 gRPC 请求。

### 11. Price class（价格等级）

- 做什么：限制使用哪些区域的边缘站点，以换取更低成本，代价是部分地区用户延迟可能上升。
- 注意点：提供 Price Class All / 200 / 100 三档（API 值 `PriceClass_All` / `PriceClass_200` / `PriceClass_100`）；各档包含的具体区域本文未能在官方页面核实（待核实），请以官方定价页为准。

## 典型架构

```text
静态网站（S3 + OAC + 自定义域名）

 用户 ──HTTPS──> Route 53 (Alias) ──> CloudFront (WAF, ACM 证书 us-east-1)
                                        │  命中缓存直接返回
                                        │  未命中（OAC 签名，SigV4）
                                        ▼
                                   S3 桶（私有，桶策略仅允许该 distribution）

动态应用（多 origin + 故障转移）

 用户 ──> CloudFront ──┬─ /static/*  ──> S3（OAC，CachingOptimized）
          (WAF)        ├─ /api/*     ──> ALB / API Gateway（CachingDisabled + Origin request policy）
                       └─ /*         ──> Origin group：主 ALB(Region A) ──故障──> 备 ALB(Region B)

 边缘函数：Viewer request（CloudFront Functions：URL 重写 / JWT 校验）
           Origin request（Lambda@Edge：调用外部服务 / 读 body）
```

## 最佳实践

### 安全

- S3 源站使用 OAC 并保持桶私有：避免用户绕过 CloudFront，且支持 SSE-KMS 与全部 Region；旧 OAI 请按官方迁移步骤切换（先让桶策略同时允许 OAI 与 OAC，部署完成后再移除 OAI 语句）。
- OAC 签名行为保持「始终签名」：保证 CloudFront 到 S3 一定走 HTTPS 且每个请求都带签名。
- 桶策略用 `AWS:SourceArn` 条件限定具体 distribution：避免同账号或其他账号的 distribution 借用该服务主体访问桶。
- viewer protocol policy 设为 Redirect 或 HTTPS only，回源也用 HTTPS：端到端加密；如果刚从 HTTP 改为 HTTPS 回源，建议对相关对象做失效。
- 敏感内容使用签名 URL/Cookie（优先 trusted key groups）：控制访问者与有效期。
- 为 distribution 启用 AWS WAF（one-click protection 或自建 web ACL）并配置速率限制：在边缘拦截常见漏洞利用与滥用流量。
- 自定义 origin（如 ALB）要限制只接受来自 CloudFront 的流量（如自定义 header 校验等，具体实现方式本文未核实，待核实）。
- 导入的第三方证书至少在到期前 24 小时续期；优先使用 ACM 公有证书：由 ACM 自动续期，避免过期事故。

### 高可用

- 关键站点配置 origin group 主备故障转移：主 origin 异常时自动切换，注意只对 GET/HEAD/OPTIONS 生效。
- 在源站响应中加 `stale-if-error`：源站出现 5xx 或不可达时继续提供缓存内容（受 Max TTL 限制）。
- 为需要快速切换的场景（如流媒体）缩短连接超时和尝试次数：缩短故障转移等待时间。
- 配置自定义错误页面并设置错误缓存时长：给用户友好体验，同时避免错误响应频繁回源。

### 性能

- 尽量缩小 cache key（只放源站真正需要区分内容的 header/cookie/query）：提升缓存命中率。
- 需要回源携带但不影响缓存的信息，放到 Origin request policy：避免缓存被拆分。
- 静态资源使用长 TTL + 版本化文件名：既能长期缓存，又能即时发布新版本。
- 开启压缩对象缓存（如 CachingOptimized 默认行为）：分别缓存 Gzip/Brotli 版本，减少传输量。
- 源站有分布广泛的流量、即时打包或带宽受限时启用 Origin Shield，并选择离源站延迟最低的 Region：合并回源请求。
- 使用 `stale-while-revalidate`：边缘立即返回，后台异步刷新，降低延迟。

### 成本

- 更新静态资源优先用版本化文件名而不是 invalidation：避免超出每月 1,000 个免费失效路径后的计费。
- 需要失效大量对象时用通配符路径：一个通配符路径只算 1 个路径。
- 根据用户分布选择合适的 price class：在成本与覆盖范围之间权衡（具体区域待核实）。
- 仅对确有收益的 origin 启用 Origin Shield：它按请求额外收费，低可缓存性内容收益有限。
- 使用 AWS 源站（S3/ELB/API Gateway）：源站到 CloudFront 的回源流量免费。
- 评估官方提供的订阅式（flat-rate）计划与 pay-as-you-go 两种计费方式：按流量模式选择（具体套餐内容请查阅定价页）。

### 运维监控

- 开启 standard logs（标准访问日志，免费）；需要近实时分析时用 real-time logs（额外收费）：排查 403/5xx、观察缓存命中情况（如 `x-edge-detailed-result-type`）。
- 基础设施即代码（CloudFormation / CLI）管理 distribution、OAC、Origin Shield：可审计、可复现。
- 修改 distribution 后等待状态变为 Deployed 再验证：配置需要下发到所有边缘站点。
- 删除带 OAC 的 distribution 时，先删 distribution 再删 S3 桶（或在 origin 域名中包含 Region）：避免残留问题。

## 常见坑与限制

- Min TTL 大于 0 会覆盖源站的 `no-cache` / `no-store` / `private`：个性化内容可能被缓存，需谨慎设置；可用 `Cache-Control: stale-if-error=0` 避免源站不可达时返回旧对象。
- 把 S3 静态网站 endpoint 当 S3 origin 用：它是 custom origin，不能用 OAC/OAI。
- ACM 证书建在了别的 Region：给 CloudFront 用必须是 us-east-1。
- 证书 SAN 与 alternate domain name 不匹配，或 origin 证书域名与 Origin Domain Name 不匹配（后者返回 502）。
- viewer 请求里的 `Cache-Control`/`Pragma` 不能强制回源，要刷新只能 invalidation 或等待过期。
- 签名 URL/Cookie 与未签名 URL 查询参数冲突（`Expires`、`Policy`、`Signature` 等）。
- Geo restriction 精度为国家级、整个 distribution 级；无法定位时放行；标准日志中无法区分地理拒绝与其他原因的 403。
- Origin group 仅对 GET/HEAD/OPTIONS 故障转移；POST 等不转移。
- Origin Shield 不支持 gRPC；gRPC 流量也不可缓存。
- OAI 不支持 SSE-KMS、部分新 Region 与 POST 等动态请求。
- Lambda@Edge 的 viewer 触发器内存上限仅 128 MB、无地理信息；CloudFront Functions 代码包仅 10 KB、无法访问 body。
- 与 origin group 一起使用时 Lambda@Edge 可能被触发两次。

## 选型与对比

| 对比项 | 说明 |
| --- | --- |
| CloudFront vs Global Accelerator | CloudFront 是缓存型 CDN，适合可缓存的 HTTP(S) 内容和边缘定制；Global Accelerator 提供固定 Anycast IP 并加速到应用端点的流量（含非 HTTP 协议、不缓存）。两者细节本文只依据常识整理，对应官方页面未在本次阅读范围内（待核实） |
| CloudFront vs S3 Transfer Acceleration | CloudFront 面向「从边缘分发/缓存内容」；S3 Transfer Acceleration 面向加速到 S3 桶的上传/下载传输，不做内容缓存（同上，待核实） |
| OAC vs OAI | OAC 为推荐方案：支持所有 Region、SSE-KMS、PUT/DELETE 动态请求，基于服务主体 + `AWS:SourceArn`；OAI 为旧方案，不支持这些场景，官方建议迁移 |
| 签名 URL vs 签名 Cookie | 单个文件或客户端不支持 Cookie 用 URL；多个文件或不想改 URL 用 Cookie |
| 签名 URL vs S3 预签名 URL | CloudFront 签名 URL 由 CloudFront 校验、可配合缓存与 WAF，用 trusted key groups 签发；S3 预签名 URL 直接访问 S3、不经 CDN 缓存（对比为推断，S3 侧细节待核实） |
| CloudFront Functions vs Lambda@Edge | 轻量/超低延迟/高并发选前者；复杂逻辑、第三方库、多次网络调用、读 body 选后者 |
| Invalidation vs 版本化文件名 | 经常更新的资源优先版本化；紧急下线个别对象才用失效 |
| CloudFront geo restriction vs 第三方 geolocation | 国家级、全站用前者；城市/邮编、部分文件用后者 + 签名 URL |

## SAA 考点速记

- 让 S3 内容只能通过 CloudFront 访问：用 OAC（旧题可能出现 OAI），桶策略授权 `cloudfront.amazonaws.com` 并限定 distribution。
- CloudFront 使用的 ACM 证书必须在 us-east-1。
- 控制缓存时长：Min / Default / Max TTL 与源站 `Cache-Control` 共同决定；默认 TTL 为 24 小时。
- 立刻更新缓存：invalidation（每月前 1,000 个路径免费）；更便宜、更稳妥的做法是版本化文件名。
- 付费用户访问多个文件（如整套视频）用签名 Cookie；单文件下载用签名 URL。
- 按国家限制访问用 CloudFront geo restriction（返回 403）；更细粒度要用第三方 geolocation。
- 源站高可用：origin group 主备故障转移，仅 GET/HEAD/OPTIONS。
- 边缘逻辑：简单且海量请求用 CloudFront Functions（viewer 触发），需要 origin 触发或复杂逻辑用 Lambda@Edge。
- 防 Web 攻击用 AWS WAF 挂在 distribution 上；回源流量到 AWS 源站免费，主要成本是出站流量和请求数。

## 参考文档

- https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/Introduction.html
- https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-s3.html
- https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/controlling-the-cache-key.html
- https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/using-managed-cache-policies.html
- https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/Expiration.html
- https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/Invalidation.html
- https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/PayingForInvalidation.html
- https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/edge-functions.html
- https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/edge-functions-choosing.html
- https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/PrivateContent.html
- https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-choosing-signed-urls-cookies.html
- https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/georestrictions.html
- https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/using-https.html
- https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/using-https-viewers-to-cloudfront.html
- https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cnames-and-https-requirements.html
- https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/origin-shield.html
- https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/distribution-web-awswaf.html
- https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/high_availability_origin_failover.html
- https://aws.amazon.com/cloudfront/pricing/
