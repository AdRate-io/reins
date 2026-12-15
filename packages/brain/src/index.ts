/**
 * @reinsjs/brain —— 预装的"驾驭经验"（技术方案 §9）。
 *
 * 每个模块是一个 Socket（或 Socket + 工具），只依赖 @reinsjs/core 的契约，不依赖 runLoop 的实现；
 * 每个都可以单独不装、按模型族配置。宪法一：模块只让模型看见、给它能力、给它边界、给它记录，不替它决定。
 *
 * - perception/：感知（B1）。把上下文用量、整理次数、预算余量、外溢条数按档位写成 system_note 追加到时间线末尾（未折叠轮数与累计 token 只进 meta.reading）
 * - compact/：自主整理（B2）。compact 工具 + 规则提示；阈值兜底复用 core 投影链；连续整理上限 → 暂停；摘要附被折叠工具结果清单，recall 工具按 seq 逐字取回（E3c）
 * - pins/：幸存契约（B3）。宿主声明的 pin（静态 / 抽取）+ 模型 pin 工具；幸存与重注入本身在 core 投影链
 * - spill/：结果外溢（B4）。超限的工具结果全文进 BlobStore，模型看首尾预览 + blob id，用 fetch_blob 分段取回
 * - handoff/：会话交接（B5）。handoff 工具把摘要、下一步、轮末仍生效的 pin（视图里的 + 本批写下的）带进新会话；机械部分在 core 循环
 * - memory/：记忆（B6）。memory 工具（形状对齐 memory_20250818）读写宿主的 MemoryStore，路径限定 /memories，每次读写留 memory_op
 * - approval/：审批与权限（B7）。deny → ask → allow 策略管线在 beforeTool 里跑：deny 留 approval_decision 再拦，ask 转审批暂停，allow 放行；fail-closed
 * - budget/：预算（B8）。五维上限（contextTokens / totalTokens / turns / toolCalls / wallMs），触顶且模型还要继续 → pause(budget)
 * - skills/：技能（S1）。SKILL.md 菜单进系统提示，skill_read 工具翻书，正文以 tool_result 进时间线；载体是任何 MemoryStore 的只读子集
 * - halt-on-failure/：同批前一个调用失败或挂起时拦下后面的（OnSet 建议 9）。只读 ctx.batch，opt-in
 * - stop-after/：调成功名单里的工具，本轮结束即以 done 收尾（OnSet 建议 10）。只读 ctx.batch，opt-in
 * - sessions/：查自己的会话（OPT-261204-1）。session_list / session_read / session_recall（宿主给 search 时另有 session_search）读宿主 SessionSource 认可的会话，opt-in
 * - clock/：时钟（2026-12-13）。current_time 工具，模型自己看表、自己给时区（IANA），缺省只给 UTC；不注入时间、不贡献系统提示，opt-in
 * - branches/：异步分支（OPT-261203-1）。fork 把会话复制到本轮输出之前、写入任务、交宿主起分支 run；delegate 开一个只有任务消息的分支、由宿主按类（to）选 agent 跑；branch_send 追加消息；branch_stop 停下分支；branchReplyOf / branchReplyDraft 把分支最后的回复投回主会话；branchApprovalCommentsOf / approvalCommentDraft 把分支里审批人的意见同步给主会话
 * - lazy-tools/：工具懒发现（D1）。`lazy: true` 的宿主工具只以菜单进系统提示，tool_find 取回完整 schema 后才进请求工具表；已取回集合从时间线重建
 * - shared/：memory 与 skills 共用的纯函数（根目录限定的路径规范化、带行号的文件视图）；halt-on-failure 与 stop-after 共用的 batchOf、pins 与 handoff 共用的 batchEventsOf / mergeEvents；自带工具的模块共用的撞名判定 own-tools
 *
 * `@reinsjs/brain/node`（单独入口）：文件系统技能载体 fsSkillSource(dir)，brain 唯一出现 node:* 的地方。
 */
export * from "./approval/index.js"
export * from "./branches/index.js"
export * from "./budget/index.js"
export * from "./clock/index.js"
export * from "./compact/index.js"
export * from "./halt-on-failure/index.js"
export * from "./handoff/index.js"
export * from "./lazy-tools/index.js"
export * from "./memory/index.js"
export * from "./perception/index.js"
export * from "./pins/index.js"
export * from "./sessions/index.js"
export * from "./skills/index.js"
export * from "./spill/index.js"
export * from "./stop-after/index.js"
