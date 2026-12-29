【未解题成果档案 · {{archive_id}}】继续解以下 {{count}} 道原题；产物是逐题解题记录、可复用知识与 writeup。

引擎调用统一形态：{{eng_prefix}} <子命令> [参数]
题目清单（来自全库服务端筛选，不含历史 flag）：
{{challenge_list}}

{{dir_note}}逐题串行执行，完成一题并上报档案后再处理下一题：
1) 原件：优先使用清单中的原题目录；缺失时才在用户指定根目录或本对话工作区内按题名查找。禁止全盘扫描。找不到就记录 missing。
2) 续攻：先 {{eng_prefix}} recall --category "<分类>" --query "<题面信号>"，再 {{eng_prefix}} solve "<原题目录>" --mode auto --name "<题名>"。可结合真实工具继续分析；单题最多 10 分钟，禁止照搬其他题答案。
3) 证据：只有引擎或本地确定性工具真实产出的 flag 才可作为本地解出；候选不等于平台已接受，禁止编造远程提交结果。未解出如实记录 failed。
4) 知识与解题记录：已解题必须在共享知识源目录写完整题解（方法、关键命令、证据、可迁移信号、局限），目标文件 {{knowledge_dir}}<安全题名>.md，再执行：
   {{eng_prefix}} learn-writeup "<writeup真实路径>" --name "<题名>"；learn 会尝试自动重建，只有 rebuild pending 才补跑 {{eng_prefix}} rebuild-knowledge "{{knowledge_dir}}"
   然后 {{eng_prefix}} learning-status --name "<题名>" --writeup "<writeup真实路径>"；next_action=ready 才表示实战台账、文件、SQLite 经验与 cases 索引均完成。
5) 每题都必须把产物写回档案（summary 用真实简要结论；已解题必须附已落盘 writeup，否则档案会拒绝"solved"上报）：
   {{eng_prefix}} drill report --archive "{{archive_id}}" --name "<题名>" --result solved --summary "<知识与解题摘要>" --writeup "<writeup真实路径>"
   未解出：{{eng_prefix}} drill report --archive "{{archive_id}}" --name "<题名>" --result failed --summary "<已排除路线、当前阻塞与下一步>"
   原件缺失：{{eng_prefix}} drill report --archive "{{archive_id}}" --name "<题名>" --result missing --summary "<查找范围与缺失说明>"
6) 每题完成即报一行：题名 | 本地结果 | 解题记录 | 知识/writeup | 未完成事项。

全部题目处理后：
- 不再无条件全量重建；只有 learn 明确返回 rebuild pending 时才对共享知识源目录补跑，并保留原始错误。
- 调用 {{eng_prefix}} drill finish --archive "{{archive_id}}" --note "<整体成果、失败原因与后续建议>"。
- 最终输出成果表：已解出/未解出/原件缺失、新增知识数、writeup 清单、仍需人工处理的项目。
纪律：401/403 或凭据边界立即停；同一子目标连续失败 3 次就记录并换题；所有结论以真实工具输出为准。