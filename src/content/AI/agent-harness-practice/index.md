---
title: 'Agent Harness 实践'
description: '一张架构图和一棵章节树：从整体到局部理解 Agent Harness。'
pubDate: '2026-12-29'
---

**Agent Harness** 是包在大模型外面的一套系统，相当于给模型写的微型操作系统：**模型负责“想”，系统负责“控”。**

> 内容整理自极客时间专栏《从 0 开始构建 Agent Harness》（作者 Tony Bai，第 02–22 讲）的学习笔记，示例以 Python 教学实现 `py-tiny-claw` 为参照。

## 总览

### 一眼看懂

```puml
@startuml
skinparam backgroundColor white
left to right direction
actor "用户" as U
rectangle "Agent Harness（控）" {
  rectangle "组织上下文" as C
  rectangle "驱动循环" as L
}
rectangle "env（本机 / 容器 / 远程）" {
  rectangle "执行工具" as T
  database "工作区" as W
}
cloud "大模型（想）" as M
U --> C : 指令
C --> L
L <--> M : 推理
L --> T : 工具调用
T --> L : 观察结果
T <--> W : 读写
@enduml
```

### 完整架构

![Agent Harness 最佳实践架构](./architecture.png)

### 章节导航

章节按**重要性**排列：前面的缺了就不能用，后面的决定好不好用。

| 层次 | 章节 | 回答的问题 | 架构图位置 |
|---|---|---|---|
| 能跑起来 | [1 主循环](#1-主循环) | 循环怎么转、怎么停 | ③ |
| 能跑起来 | [2 工具执行层](#2-工具执行层) | 怎样安全地动手 | ⑤ |
| 能跑起来 | [3 模型适配层](#3-模型适配层) | 怎样换模型 | ④ |
| 跑得久 | [4 上下文工程](#4-上下文工程) | 模型这一轮能看到什么 | ② |
| 跑得久 | [5 工作区](#5-工作区) | 记忆和配置放哪 | ⑥ |
| 敢上线 | [6 安全纵深](#6-安全纵深) | 谁能做什么 | 横切 |
| 改得好 | [7 可观测性](#7-可观测性) | 花了多少、错在哪 | 横切 |
| 改得好 | [8 科学评测](#8-科学评测) | 改好了还是改坏了 | 横切 |
| 接得进 | [9 接入层](#9-接入层) | 指令从哪来，结果给谁看 | ① |

进入共享或生产环境前，安全纵深必须到位。模型变强后，用评测数据决定哪些脚手架可以拆掉。

## 1 主循环

**引擎无状态，循环里没有业务分支。**

**Main Loop** 采用 **ReAct**（Reason + Act）范式：推理（Thought）→ 行动（Action，即 Tool Calling）→ 观察（Observation）。跑一圈叫一个 **Turn**。

### 一个 Turn

```puml
@startuml
skinparam backgroundColor white
start
repeat
  :1 组装上下文;
  if (开启慢思考？) then (是)
    :2 不带工具推理;
  endif
  :3 带工具推理;
  if (有工具调用？) then (否)
    :汇报并结束;
    stop
  endif
  :4 并行执行工具;
  :5 错误自愈;
  :6 决策点干预;
repeat while (下一轮)
@enduml
```

不设固定最大步数，靠压缩、自愈、提醒维持稳定；生产环境仍要补 Token 或轮数硬上限。

### 慢思考：Two-Stage ReAct

有工具在场时，模型倾向直接动手。**Two-Stage ReAct** 把一个 Turn 拆成 **Thinking**（先把工具拿走）和 **Action**（恢复工具）两个阶段。

```puml
@startuml
skinparam backgroundColor white
participant "引擎" as E
participant "模型" as M
E -> M : 上下文（无工具）
M --> E : 纯文本规划
note over E : 规划写入 Session
E -> M : 上下文 + 工具
M --> E : 按规划发起工具调用
@enduml
```

代价是多一次调用，错误规划会带偏后续（自证陷阱），所以做成开关，按任务难度分配算力（**Adaptive Reasoning**，自适应推理）。

### 并行执行：Fork-Join

模型一次返回多个调用（**Parallel Tool Calling**）时，引擎用 **Fork-Join** 执行。

```puml
@startuml
skinparam backgroundColor white
start
fork
  :调用 A;
fork again
  :调用 B;
fork again
  :调用 C;
end fork
:按调用顺序合并结果;
stop
@enduml
```

- 并发有上限（示例 5）
- 更稳的策略是“只读并发、涉写串行”（示例未实现）

### 错误自愈：Error Recovery

```puml
@startuml
skinparam backgroundColor white
left to right direction
rectangle "工具失败" as A
rectangle "匹配\n工具名 + 报错特征" as B
rectangle "原始报错\n+ 下一步建议" as C
A --> B
B --> C
@enduml
```

| 症状 | 建议 |
|---|---|
| `old_text` 找不到 | 重读文件再编辑 |
| 命中多处 | 多带几行上下文 |
| 路径不存在 | 先 `ls` / `find` |
| 命令超时 | 转后台运行 |
| 被安全策略拒绝 | 不要绕过 |

生产实现应按领域错误码分派，而不是匹配报错文案。

### 决策点干预：System Reminders

要防两种现象：**Doom Loop**（死循环）和 **Exploration Spiral**（探索螺旋）。由于近因偏差（**Lost in the Middle**），System Prompt 里的规则压不住眼前的报错，所以提醒要放在**下一次推理之前、最新一条 User 消息**里。

```puml
@startuml
skinparam backgroundColor white
start
:检查本轮调用;
if (同一调用失败 3 次\n且期间无成功？) then (是)
  :提醒：换策略或求助;
elseif (连续 10 次只读？) then (是)
  :提醒：停止探索，动手;
else (否)
endif
stop
@enduml
```

示例只把 `read_file` 算作只读；提醒是软约束，不能替代硬熔断。

### 子智能体委派：Subagent

**Delegation**：把探索任务交给上下文独立的 Subagent。

```puml
@startuml
skinparam backgroundColor white
participant "主 Agent" as P
participant "子智能体\n全新上下文" as S
P -> S : spawn_subagent(任务)
loop 最多 10 轮，只读工具
  S -> S : 搜索、阅读
end
S --> P : 只返回浓缩总结
@enduml
```

本质是上下文隔离，同时收窄权限：

- 只有 `read_file` 和只读 `bash`，不能写、改，也不能再派生子智能体
- 轮数用完时让它交阶段性结论
- 只读守卫是尽力而为；只读也可能把敏感内容带出去

## 2 工具执行层

**底线由系统守，失败都吸收。**

### Registry 流水线

**Tool Registry** 负责挂载、描述和分发工具；**Middleware / Hook** 在不改工具源码的前提下插入控制。

```puml
@startuml
skinparam backgroundColor white
start
:路由：按工具名查找;
if (工具存在？) then (否)
  :错误结果;
  stop
endif
:拦截中间件 allow / ask / deny;
if (放行？) then (否)
  :带原因的错误结果;
  stop
endif
:环绕中间件：计时 / 审计;
:执行并兜底;
:返回结果;
stop
@enduml
```

| 中间件 | 时机 | 自身出错时 |
|---|---|---|
| 拦截 | 执行前 | 按拒绝处理 |
| 环绕（洋葱模型） | 包住执行 | 忽略，工具照常且只执行一次 |

### 执行环境 env

**env 决定在哪执行、能做什么；[工作区](#5-工作区)是其中被操作的文件。** env 可以是本机、容器或远程沙箱。

```puml
@startuml
skinparam backgroundColor white
left to right direction
rectangle "模型" as M
rectangle "Harness\n路由 · 权限 · 审批 · 记账" as H
rectangle "env（本机 / 容器 / 远程）\n依赖 · 网络 · 隔离" {
  rectangle "bash · 文件工具" as T
  database "工作区" as W
}
M <--> H : 工具调用 / 结果
H --> T : 委托执行
T <--> W
@enduml
```

| 关系 | 要点 |
|---|---|
| 工具与 env | 工具不属于 env，而是在 env 上执行；换 env 时工具定义不变 |
| Agent 与 env | 相互独立、多对多，创建会话时组合 |
| 执行位置 | 文件和命令类工具在 env 内；委派子智能体在 harness 内；带密钥的调用不进 env |
| 安全 | 拦截放在 harness，隔离放在 env |

示例项目 `py-tiny-claw` 没有单独的 env 抽象，工具直接在本机执行。

### 极简工具集

工具越多，Schema 越占上下文、越容易选错，这就是 **Context Bloat**（上下文膨胀）。

```puml
@startmindmap
skinparam backgroundColor white
* 工具
** read_file
*** 8000 字符截断
** write_file
*** 限定工作区
** edit_file
*** 匹配必须唯一
** bash
*** 30 秒超时
*** 输出截断
** spawn_subagent
*** 只读 + 轮数上限
@endmindmap
```

`bash` 决定能力上限，专用工具决定稳定性下限。

注意：路径边界只约束文件工具，`bash` 只是在工作区启动，隔离要靠沙箱。

### edit_file 多级匹配

模型常丢缩进，容错要做在工具里：

```puml
@startuml
skinparam backgroundColor white
start
if (L1 精确匹配有命中？) then (否)
  if (L2 归一换行符有命中？) then (否)
    if (L3 去首尾空白有命中？) then (否)
      :L4 逐行去缩进匹配;
    endif
  endif
endif
if (命中数 = 1？) then (是)
  :替换，保持原换行风格;
else (否)
  :报错，让模型补充上下文;
endif
stop
@enduml
```

**任何一级命中多处都不替换。**

## 3 模型适配层

**厂商差异止于这一层。**

### 结构

**Provider** 是模型适配接口。适配器和横向能力都实现它，用**装饰器模式**一层层套起来，引擎无感知：

```puml
@startuml
skinparam backgroundColor white
left to right direction
rectangle "引擎" as A
rectangle "轮数预算\n（评测时）" as B
rectangle "Cost Tracker" as C
rectangle "OpenAI 兼容适配器\n或 Mock Provider" as D
A --> B : LLMProvider
B --> C : LLMProvider
C --> D : LLMProvider
@enduml
```

### 统一协议

```puml
@startuml
skinparam backgroundColor white
class Message {
  role
  content
  tool_calls
  tool_call_id
  usage
}
class ToolCall {
  id
  name
  arguments : 原始 JSON
}
class ToolResult {
  tool_call_id
  output
  is_error
}
class ToolDefinition {
  name
  description
  input_schema
}
Message o-- ToolCall
ToolCall <.. ToolResult
@enduml
```

### 适配器

```puml
@startuml
skinparam backgroundColor white
left to right direction
rectangle "内部结构" as A
rectangle "适配器" as B
cloud "厂商 API" as C
A --> B : 出站翻译
B --> C
C --> B
B --> A : 入站翻译
@enduml
```

三个常见坑：

- 没有工具时不能带 `tools` 字段（慢思考依赖这一点）
- 部分兼容端点要求 `content: ""` 不能省略
- 历史里的工具调用必须原样回放

## 4 上下文工程

**在有限的窗口里，让模型看到恰好需要的东西。先防溢出，再谈记忆。**

### 全景

```puml
@startuml
skinparam backgroundColor white
left to right direction
database "工作区文件" as W
database "Session\n完整历史" as S
rectangle "Prompt Composer" as P
rectangle "Working Memory" as M
rectangle "Compactor" as C
rectangle "本轮上下文" as X
W --> P
S --> M : 截取最近一段
P --> C
M --> C
C --> X
@enduml
```

### Prompt Composer

System Prompt 是每次运行时“编译”出来的，避免把一切塞进一个字符串的**面条提示词**（Spaghetti Prompt）：

```puml
@startuml
skinparam backgroundColor white
rectangle "内核纪律（代码）" as A
rectangle "Plan Mode 规范（按开关）" as B
rectangle "AGENTS.md：项目是什么样" as C
rectangle "Skills：这类任务怎么做" as D
A -down-> B
B -down-> C
C -down-> D
@enduml
```

**Agent Skills** 应**渐进式暴露**（Progressive Disclosure）：先给名字和适用场景，需要时再读正文（示例项目暂为全量加载，即 Eager Loading）。

### Session 与 Working Memory

```puml
@startuml
skinparam backgroundColor white
start
:从后往前取消息
（示例最多 20 条，可加字符预算）;
if (开头是孤儿工具结果？) then (是)
  :丢弃;
  note right
    调用已被截掉，
    原样发送会 400
  end note
endif
if (全部被丢完？) then (是)
  :改为向前扩展到发起调用处;
endif
:得到工作记忆;
stop
@enduml
```

续传要落盘：中断时补一条“结果未知”的观察结果，用原子写入，存档不入版本库。

### Compactor 阶梯降级

即 **Context Compaction** 的 **Staged Degradation**：远期做 **Masking**（掩码），近期做 **Head-Tail Truncation**（掐头去尾）。

超过水位线（示例 60000 字符）才触发，**只改临时副本，不改历史**。

```puml
@startuml
skinparam backgroundColor white
rectangle "System Prompt\n原样保留" as A #D5E8D4
rectangle "远期历史\n工具结果整条掩码\n推理折叠、超长参数掩码" as B #F8CECC
rectangle "最近 6 条\n超长结果保留首尾各 500 字符" as C #FFF2CC
A -down-> B
B -down-> C
@enduml
```

不能整条删除：模型看到“有调用、没结果”会反复重试。

### 状态外部化（Plan Mode）

```puml
@startuml
skinparam backgroundColor white
start
if (PLAN.md / TODO.md 存在？) then (否)
  :创建计划与清单;
else (是)
  :读取，从未完成项继续
  （绝不覆盖）;
endif
repeat
  :执行一步;
  :立即打勾;
repeat while (还有未完成项？)
stop
@enduml
```

这就是**状态外部化**（Externalized State）。收益：人可见可改、崩溃可续传、省上下文。小任务不开。

## 5 工作区

**状态和知识放在人能看、能改的文件里。**

### 目录树

```puml
@startmindmap
skinparam backgroundColor white
* 工作区
** 业务代码 / 日志
** AGENTS.md
** PLAN.md / TODO.md
** .claw/
*** skills/
*** permissions.toml
*** sessions/
*** traces/
@endmindmap
```

### 谁写、怎么管

| 内容 | 谁写 | 版本控制 | 注意 |
|---|---|---|---|
| `AGENTS.md`、`skills/` | 人 | 纳入 | 改完下次运行即生效 |
| `permissions.toml` | 人 | 纳入 | 生产环境对 Agent 只读 |
| `PLAN.md`、`TODO.md` | Agent，人可纠偏 | 按需 | 见[状态外部化](#状态外部化plan-mode) |
| `sessions/`、`traces/` | Harness | 忽略 | 可能含敏感信息，定期清理 |

## 6 安全纵深

**安全不能依赖模型的理智。**

### 防线分层

```puml
@startuml
skinparam backgroundColor white
rectangle "环境：沙箱 / 最小权限账号（真正兜底）" {
  rectangle "权限判定" {
    rectangle "人工审批" {
      rectangle "工具内兜底：超时、截断、路径" as T
    }
  }
}
@enduml
```

### 按环境定信任级别

| 环境 | 默认态度 |
|---|---|
| 本地开发 | 沙箱 + **YOLO**（默认全权信任），Git 回滚 |
| 共享环境 | 高危审批，毁灭性操作禁止 |
| 生产运维 | 只放行只读，其余审批 |

### allow / ask / deny

判定挂在[工具执行层](#registry-流水线)的拦截中间件上，规则本身是：

- 自上而下匹配，用户规则优先，首个命中生效
- deny 直接拦截；ask 进入人工审批；allow 执行
- 没命中规则：默认放行；生产档位只放行只读
- 配置热更新，写坏时保留上一份可用规则
- 黑名单挡不住 `sed -i`、重定向等写法，生产用白名单
- 放行规则的正则要首尾锚定

### Human-in-the-loop

人在回路：高危操作**挂起**等人决定，再**唤醒**继续。

```puml
@startuml
skinparam backgroundColor white
participant "引擎" as E
participant "审批中枢" as A
participant "审批人" as H
E -> A : 请求审批
note over E : 线程挂起
A -> H : 工具 + 参数 + 原因
alt 批准
  H -> A : approve
  A -> E : 执行
else 拒绝或超时
  H -> A : reject
  A -> E : 理由作为错误返回
end
@enduml
```

要点：超时即拒绝、限定审批人、审批发回触发任务的会话、多实例需外部存储。

## 7 可观测性

**外挂采集（装饰器 / AOP 思想），主循环不写计费代码。**

### 采集点

```puml
@startuml
skinparam backgroundColor white
left to right direction
rectangle "Cost Tracker\n包住 Provider" as A
rectangle "环绕中间件\n包住工具" as B
rectangle "Span 埋点" as C
database "用量账本" as L
database "Trace 文件" as T
A --> L
B --> L
C --> T
@enduml
```

### 用量账本

回答：钱花在哪？慢在模型还是工具？

- 按会话隔离记账
- 未知单价标“未计入”，估算值要标明
- 失败的调用也记耗时
- 上下文逐轮累加，输入 Token 累计近似平方增长

### 链路追踪：Tracing

一次运行是一棵 **Span** 树：**Root Span**（整次任务）→ Turn → 推理 / 工具。标准参照 **OpenTelemetry**。

```puml
@startmindmap
skinparam backgroundColor white
* Agent.Run
** Turn-1
*** LLM.Action
*** Tool.Execute bash
*** Tool.Execute spawn_subagent
**** Subagent.Run
***** Sub-Turn-1
** Turn-2
*** LLM.Action
@endmindmap
```

| 做法 | 目的 |
|---|---|
| 上下文变量传递当前 Span，线程池复制上下文 | 并行工具挂在同一轮 |
| 记录参数、输出预览、拦截原因 | 定位哪一步出错 |
| 成功失败都落盘 | 失败最需要回放 |
| 导出失败只记日志 | 观测不连累任务 |

可导出 OTLP 到 Jaeger 看时间线。文件可能含敏感信息。

## 8 科学评测

**只看现场，不听自述。**

这套 **Benchmark** 借鉴 **SWE-bench** 的基于测试的评估；核心信号是 **Fail-to-Pass**（原本失败的测试变为通过），且不引入回归。

### 一道题的流水线

```puml
@startuml
skinparam backgroundColor white
start
:新建沙箱;
:搭靶机;
:Agent 执行任务
（有轮数预算）;
:运行判卷脚本;
if (退出码 0？) then (是)
  :通过，清理沙箱;
else (否)
  :失败，保留现场与 Trace;
endif
stop
@enduml
```

判卷要防作弊：测试通过之外，还要确认测试没被改动或跳过。

### 指标

```puml
@startmindmap
skinparam backgroundColor white
* 指标
** 结果
*** 成功率
*** 一发入魂率
** 过程
*** 工具失败次数
*** 恢复成本
** 开销
*** 费用
*** 轮数与耗时
@endmindmap
```

一发入魂：通过且全程无工具失败。恢复成本：首次失败后多花的轮数、Token、时间。

### 闭环

```puml
@startuml
skinparam backgroundColor white
left to right direction
rectangle "运行" as A
rectangle "账本与 Trace" as B
rectangle "过程指标" as C
rectangle "基线对比" as D
rectangle "改提示词\n阈值、工具" as E
A --> B
B --> C
C --> D
D --> E
E --> A
@enduml
```

```bash
py-tiny-claw-bench --trials 3 --save base.json
```

```bash
py-tiny-claw-bench --trials 3 --baseline base.json
```

- 同一题多次试跑
- 成功率下降才算回归；变贵、轮数变多只告警
- 沙箱不是容器隔离，不跑不可信的评测集

## 9 接入层

**引擎不关心自己跑在哪。**

### 结构

```puml
@startuml
skinparam backgroundColor white
rectangle "CLI" as C
rectangle "飞书 AgentOps" as F
rectangle "Benchmark" as B
rectangle "引擎" as E
interface "Reporter" as R
C --> E : 写入 Session
F --> E
B --> E
E --> R : 广播事件
R --> [终端]
R --> [聊天窗口]
@enduml
```

| 入口 | 特点 |
|---|---|
| CLI | 本地默认不审批；会话可落盘续传 |
| 飞书 | 常驻服务；同一工作区串行 |
| Benchmark | 每题独立沙箱，脚本判卷 |

**Reporter 反转**（I/O 解耦）：引擎只发四类事件：**慢思考、工具调用、工具结果、对外消息**。

- 人看缩略版，模型看完整结果
- 工具并行执行，Reporter 必须线程安全
- “汇报给谁”跟着任务走，不用全局变量

入口只做装配（**依赖注入**）：解析参数、实例化组件、按层级注入、启动。默认行为要安全：要执行真实任务却没配模型密钥时直接报错，不让假模型写项目文件。

### 聊天接入：ChatOps / AgentOps

```puml
@startuml
skinparam backgroundColor white
start
:收到群消息;
if (是审批口令？) then (是)
  :立即处理，绕过队列;
  stop
endif
if (@机器人或 /agent？) then (否)
  :忽略;
  stop
endif
:进入串行队列，回执“已排队”;
:独立线程运行 Agent;
stop
@enduml
```

审批口令如果也排队，任务在等口令、口令在等任务结束，就死锁了。
