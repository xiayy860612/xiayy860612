---
title: 'OWASP 渗透测试调研'
description: 'OWASP Top 10:2025、WSTG、API Security Top 10、ASVS、MASTG 与练习靶场（Juice Shop / WebGoat）的整理，以及它们在授权渗透测试中的分工。'
pubDate: '2026-12-09'
---

> 调研日期：2026-12-09。内容来自 OWASP 官方站点，标注「未核实」的条目是官方页面没读到、需要再确认的部分。本文只讨论**获得授权**的安全测试。

## 1. OWASP 各项目的分工

| 项目 | 回答的问题 | 用在渗透测试的哪一步 |
| --- | --- | --- |
| Top 10 / API Top 10 | 最常见、最重要的风险是什么 | 风险分类、报告归类 |
| WSTG（Web Security Testing Guide） | 具体怎么测 | 测试用例清单、方法参考 |
| ASVS（Application Security Verification Standard） | 应该满足哪些安全要求 | 验收基线、测试范围划定 |
| MASVS / MASTG | 移动应用的标准与测试指南 | 移动端测试 |
| ZAP | 用什么工具扫 / 代理 | DAST、手工测试辅助 |
| Juice Shop / WebGoat | 在哪里合法练习 | 培训、工具验证 |

Top 10 是**意识文档**，不是测试清单；真正按项执行测试要看 WSTG。

## 2. OWASP Top 10:2025

官方站点已迁到 `top10.owasp.org/2025`。排序与名称：

| 编号 | 名称 | 相对 2021 |
| --- | --- | --- |
| A01 | Broken Access Control | 仍为第 1，SSRF 并入此类 |
| A02 | Security Misconfiguration | 第 5 → 第 2 |
| A03 | Software Supply Chain Failures | **新**，由 Vulnerable and Outdated Components（原 A06）扩展而来，覆盖依赖、构建系统、分发基础设施 |
| A04 | Cryptographic Failures | 第 2 → 第 4 |
| A05 | Injection | 第 3 → 第 5（含 XSS 到 SQL Injection） |
| A06 | Insecure Design | 第 4 → 第 6 |
| A07 | Authentication Failures | 仍为第 7，由 Identification and Authentication Failures 改名 |
| A08 | Software or Data Integrity Failures | 仍为第 8，聚焦比供应链更底层的信任边界与完整性校验 |
| A09 | Security Logging and Alerting Failures | 仍为第 9，强调「只有日志没有告警价值很低」 |
| A10 | Mishandling of Exceptional Conditions | **新**，包含错误处理不当、逻辑错误、fail open 等 |

方法上是「数据 + 社区问卷」：分析 280 万+ 应用、589 个 CWE，其中 248 个 CWE 归入这 10 类；A03 与 A10 是问卷选出的。各类 CWE 数量（官方页面给出的）：A01 40、A02 16、A03 5、A04 32、A05 38、A07 36、A10 24。

官方页面没有给出正式发布日期（页脚只有 © 2021-2025），不同媒体报道有出入，未核实。

### 各类别要点与代表性 CWE

CWE 名称取自 OWASP 各类别页面的列表，没有逐个到 MITRE 核对；防御要点是对官方页面的概括。

| 编号 | 要点 | 代表性 CWE | 主要防御 |
| --- | --- | --- | --- |
| A01 | 用户能越过预期权限行事，页面称被测应用 100% 存在某种形式 | CWE-200、CWE-201、CWE-918（SSRF）、CWE-352（CSRF）、CWE-284、CWE-862 | 默认拒绝；访问控制在可信的服务端代码里统一实现；校验记录归属；API 限速；登出时使服务端 session 失效，JWT 保持短有效期 |
| A02 | 系统、应用或云服务配置不安全：缺少加固、默认账号、详细报错、安全头未设置 | CWE-16、CWE-611（XXE）、CWE-260、CWE-489、CWE-614、CWE-1004 | 自动化可重复的加固流程，各环境配置一致但凭据不同；最小化平台；把配置审查纳入补丁管理；用身份联合或短期凭据代替静态密钥 |
| A03 | 构建、分发、更新软件的过程被第三方代码、工具或依赖攻破；在社区问卷中排第 1（50% 受访者） | CWE-1104、CWE-1329、CWE-1395、CWE-1357、CWE-447（页面内部写法不一致，另有 CWE-477 的写法） | 维护含传递依赖的 SBOM；持续监控 CVE / NVD / OSV；只用可信、最好带签名的来源；CI/CD 变更管控并做职责分离；分批 / 金丝雀发布 |
| A04 | 数据在传输或存储中未被保护：弱或缺失的加密、密钥泄露、弱随机数、不安全的口令存储 | CWE-327、CWE-331、CWE-1241、CWE-338、CWE-319、CWE-916 | 数据分类；静态数据加密；传输只用 TLS 1.2+ 与前向保密、启用 HSTS；口令用 Argon2 / scrypt / PBKDF2 等慢哈希；密钥不进源码 |
| A05 | 不可信输入被送入解释器（数据库、shell、浏览器）当作命令执行；XSS 与 SQL Injection 最常见，被测应用 100% 存在 | CWE-79、CWE-89、CWE-78、CWE-77、CWE-94、CWE-20 | 优先用参数化查询 / ORM 这类避开解释器的 API（存储过程仍可能被注入）；服务端正向校验；表名列名不接受用户输入；CI 里跑 SAST / DAST / IAST 并 fuzz |
| A06 | 设计和架构层面的缺陷，包括未定义不允许的状态变化这类业务逻辑缺口；实现再完美也补不了缺失的控制 | CWE-256、CWE-269、CWE-434、CWE-501、CWE-522、CWE-799 | 安全开发生命周期；安全设计模式库；对认证、访问控制、业务逻辑做威胁建模；用例与滥用用例都写测试；分层与多租户隔离 |
| A07 | 系统把无效或错误的身份当成合法：弱 / 默认口令、无防暴力破解、无 MFA、恢复流程薄弱、会话过期不当 | CWE-259、CWE-287、CWE-384、CWE-798、CWE-297、CWE-307 | 尽量启用 MFA；不带默认凭据，对照常见 / 泄露口令表，口令策略参考 NIST 800-63b；限制失败登录且不造成 DoS；登录后换新随机 session ID；校验 JWT 的 aud、iss |
| A08 | 未验证完整性就信任代码或数据：来自不可信 CDN 的脚本、流水线拉取未验证产物、无签名校验的自动更新、不安全反序列化 | CWE-345、CWE-353、CWE-494、CWE-502、CWE-829、CWE-915 | 数字签名；只从可信仓库取依赖，高风险系统考虑内部镜像；代码与配置变更评审；对来自不可信客户端的序列化数据先校验完整性 |
| A09 | 事件没记录、日志被篡改或没人看、告警缺失或太吵、没有处置手册；难测试、CVE 少，但对取证和响应影响很大 | CWE-117、CWE-221、CWE-223、CWE-532、CWE-778 | 记录每个安全控制的成功与失败；日志正确编码、审计记录有完整性保护（如 append-only）；设计告警用例与 SOC 手册；事件响应计划（如 NIST 800-61r2）；可用 honeytoken |
| A10 | 对异常情况的预防、检测、响应失败：错误处理不当、逻辑错误、fail open；可能导致崩溃、绕过、状态损坏 | CWE-209、CWE-234、CWE-274、CWE-476、CWE-636、CWE-703 | 在出错处捕获并处理，全局异常处理器兜底，统一集中的错误处理方式；多步操作出错时整体回滚并 fail closed；限速、配额防资源耗尽；记录并告警异常情况 |

对渗透测试的意义：A01 / A05 / A07 有大量可手工验证的用例；A03 / A08 更多靠依赖清单与流水线审查；A09 / A10 往往要结合代码与运行时行为，纯黑盒很难判断。

## 3. WSTG：测试方法的主体

### 3.1 结构

官方站点已迁到 `wstg.owasp.org`。`latest` 目前是按章节编号组织的：

- 5 Information Gathering
- 6 Configuration and Deployment Management
- 7 Identity Management
- 8 Authentication
- 9 Authorization（含 OAuth 子章节）
- 10 Session Management
- 11 Injection
- 12 Error Handling
- 13 Weak Cryptography
- 14 Business Logic
- 15 Client-side
- 16 API Testing
- 17 WebAssembly Testing
- 18 Reporting
- 附录 A–G（G 为渗透测试方法论参考）

注意版本差异：

- **v4.2（stable）** 把主动测试分成 12 类，用 `WSTG-INFO-02` 这种编号（类别四字母 + 序号），报告里引用 ID 的话通常用这套。
- **latest** 新增了 API Testing、WebAssembly Testing、Human-AI Collaborative Testing 等内容，且读到的页面里没有使用 `WSTG-XXXX-NN` 形式的 ID（未核实各子页面是否仍有）。
- 站点页面声明内容「may frequently change」，写报告时要标注引用的版本。

### 3.2 Testing Framework（第 3 章）

latest 的框架不是线性阶段，而是 6 类活动，官方强调「不是按顺序打勾的清单」：

1. Requirements and Policy Review（参考 ASVS、Cheat Sheet Series）
2. Design, Architecture, and Threat Modeling
3. Code-Level Review and Analysis（SAST、secret scanning、SCA）
4. Dynamic and Penetration Testing（DAST、手工渗透、配置审查）
5. Continuous Integration Pipeline Testing
6. Continuous and Crowd-Sourced Testing（持续监控、周期复测、bug bounty）

渗透测试只是其中第 4 类。

### 3.3 与渗透测试方法论的关系

WSTG 附录 G 列出的方法论参考：NIST SP 800-115、OSSTMM、PCI DSS Requirement 11.3、MITRE ATT&CK（对抗模拟）、OWASP 自己的 MASTG / Firmware / AI Testing Guide。PTF 被标为不再维护。官方定位是：Framework 说明「何时测、用什么技术」，附录 G 说明「怎么组织」。**WSTG 没有映射到 PTES 阶段**；PTES 本身这次没有读到，未核实。

NIST SP 800-115 的流程（据附录 G 概括）：评审技术 → 目标识别与分析（主动 / 被动侦察）→ 漏洞验证 → 计划与执行 → 测试后报告。

## 4. OWASP API Security Top 10:2023

官方站点：`api-security.owasp.org`。

| 编号 | 名称 | 要点 |
| --- | --- | --- |
| API1 | Broken Object Level Authorization | 凡接收对象 ID 的接口，每次访问都要做对象级授权 |
| API2 | Broken Authentication | 认证缺陷导致令牌或身份被接管 |
| API3 | Broken Object Property Level Authorization | 合并了 2019 的 Excessive Data Exposure 与 Mass Assignment |
| API4 | Unrestricted Resource Consumption | 无限制消耗带宽、CPU、内存、付费第三方资源 |
| API5 | Broken Function Level Authorization | 管理功能与普通功能边界不清 |
| API6 | Unrestricted Access to Sensitive Business Flows | 业务流程被自动化滥用，不一定有代码漏洞 |
| API7 | Server Side Request Forgery | 服务端获取未校验的用户提供 URI |
| API8 | Security Misconfiguration | 复杂配置被设置得不安全 |
| API9 | Improper Inventory Management | 未文档化 / 过期的主机、端点、API 版本 |
| API10 | Unsafe Consumption of APIs | 过度信任第三方 API 返回的数据 |

和 Web Top 10 的区别：API 的风险重心在**授权**（API1、API3、API5），这类问题扫描器很难发现，主要靠手工测试，测试时通常需要至少两个不同权限的账号做对比。

## 5. ASVS 与 MASVS / MASTG

- **ASVS**：当前稳定版 5.0.0（2025-05-30 发布），上一个稳定版 4.0.3。定位是「设计、开发、测试现代 Web 应用与服务的安全要求框架」，需求编号形式 `<章>.<节>.<条>`，例如 1.2.5 对应 OS command injection，第 1 章是 Encoding and Sanitization。官方页面说它可作为测试技术安全控制的依据。5.0 共约 350 条需求、17 章（章名取自 GitHub 仓库 `5.0/en` 的文件名，显示标题可能略有差异）：

  V1 Encoding and Sanitization、V2 Validation and Business Logic、V3 Web Frontend Security、V4 API and Web Service、V5 File Handling、V6 Authentication、V7 Session Management、V8 Authorization、V9 Self-contained Tokens、V10 OAuth and OIDC、V11 Cryptography、V12 Secure Communication、V13 Configuration、V14 Data Protection、V15 Secure Coding and Architecture、V16 Security Logging and Error Handling、V17 WebRTC。

  三个级别按优先级划分，由组织按风险选择（初创公司可能目标 L1，银行可能需要 L3）：

  | 级别 | 定位 | 占比 |
  | --- | --- | --- |
  | L1 | 最低要求，第一层防御；文档称其不一定能被无内部访问权限的外部测试者（黑盒）测出来，但更容易验证 | 约 20% |
  | L2 | 大多数应用应当达到的级别，满足 L1 + L2 | 约 50%（累计约 70%） |
  | L3 | 最高保证，多为纵深防御或难实现的控制 | 约 30% |

  每条需求都要能得出 pass / fail；每章第一节的文档类需求与实现类需求分开验证。ASVS 自己不规定测试方法，方法归 WSTG；引用需求建议带版本，如 `v5.0.0-1.2.5`。第 0x04 章 Assessment and Certification 的评估方法没有读到，未核实。
- **MAS（Mobile Application Security）**：由 MASVS（标准）、MASWE（弱点集合）、MASTG（测试指南，含完整测试用例）组成，官方站点 `mas.owasp.org`。页面里能看到 `MASVS-STORAGE`、`MASTG-TEST-0001` 这类 ID，当前版本号没读到，未核实。

实践上的搭配：用 ASVS 划定「测什么、到什么深度」，用 WSTG / MASTG 提供「怎么测」，用 Top 10 做报告里的风险归类。

## 6. 工具与练习环境

- **ZAP**：OWASP 项目发展而来的开源 DAST 工具，官网 `zaproxy.org`，现在标注为独立开源项目（ZAP By Checkmarx）。提供 Quick Start、自动化文档与 add-on 市场。下载页显示当前正式版为 2.17.1（发布日期页面未给出），另有每周构建。WSTG 把它归在 DAST 一类（爬取 + fuzz）。
- **Juice Shop**：Node.js + Express + Angular 写成的故意带漏洞的应用，覆盖整个 OWASP Top Ten，带 score board，用于培训、演示、CTF，也可作为安全工具（含 DevSecOps 流水线）的测试对象。OWASP 页面显示最新版本 v20.2.0，MIT 许可（未对照 GitHub 核实）。
- **WebGoat**：面向 Java 应用的教学靶场，GitHub 最新发布为 v2026.5（年份由 tag 推断）。官方警告：
  - 运行期间本机会非常容易受攻击，建议断开互联网；默认绑定 localhost。
  - 仅供教育用途，未经授权尝试这些技术很可能被发现；永远不要在没有许可的情况下寻找漏洞。

练习建议：本地用 Docker 起 Juice Shop / WebGoat，只监听 localhost，在上面验证 ZAP、手工测试流程和报告模板。

## 7. 授权与规则（Rules of Engagement）

官方 WSTG 页面里**没有**读到专门的 RoE 章节，只有 WebGoat 的授权警告和 PCI DSS 条目里提到的 scope validation。实际项目里至少要书面确认：

- 授权方与被测资产清单（域名、IP、环境、账号），明确哪些在范围外
- 测试窗口、允许的手法（是否允许 DoS、社工、物理、第三方服务）
- 数据处理方式（测试数据、发现的敏感数据如何留存与销毁）
- 应急联系人与停止条件
- 报告格式与漏洞命名方式（WSTG 第 18 章有 Reporting Structure 与 Vulnerability Naming Schemes）

## 8. 建议的学习与落地路径

1. 先通读第 2 节的类别表，建立词汇表，再按需读各类别官方详情页。
2. 在 Juice Shop 上按 WSTG 章节顺序走一遍：Information Gathering → Configuration → Authentication / Authorization → Session → Injection → Business Logic → Client-side。
3. 单独做一轮 API 测试：多账号对比验证 API1 / API3 / API5。
4. 用 ASVS 的需求当检查表，把发现映射回需求编号，再映射到 Top 10 类别写进报告。
5. 把 ZAP 放进 CI 做基线扫描，手工测试集中在扫描器测不到的授权与业务逻辑。

## 参考

- [OWASP Top 10:2025](https://top10.owasp.org/2025)
- [OWASP Web Security Testing Guide（latest）](https://wstg.owasp.org/latest/)
- [WSTG 附录 G：Penetration Testing Methodologies](https://wstg.owasp.org/latest/19-Appendix/G-Penetration_Testing_Methodologies)
- [OWASP API Security Top 10:2023](https://api-security.owasp.org/editions/2023/en/0x11-t10)
- [OWASP ASVS](https://asvs.owasp.org/)
- [OWASP MAS](https://mas.owasp.org/)
- [ZAP](https://www.zaproxy.org/)
- [OWASP Juice Shop](https://owasp.org/www-project-juice-shop/)
- [OWASP WebGoat](https://owasp.org/www-project-webgoat/)
