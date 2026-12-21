# HGAME 2023 week2 new_fast_note——house of botcake（tcache dup 过 double free 检查）

- 题型: pwn
- 题目: new_fast_note（HGAME 2023 Week2 Pwn，菜单堆题 libc-2.31）
- 识别信号: add/delete/show 标准菜单、chunk 0x90 大小可反复分配、glibc 2.31（tcache 带 key 双重 free 检测）、目标是 __free_hook 仍可用的最后一批版本
- 核心技术链: 7 个 0x80 填满 tcache → 8 号进 unsorted bin（show 泄 libc）→ free 7 unlink 合并 8（8 从 tcache 摘出）→ add 腾一个 tcache 位再 free 8（同块同时入 tcache + unsorted，绕过 key 检测）→ 大块 add 覆盖 8 的 next 域指向 __free_hook（改 tcache 链）→ 连续两次 0x80 add 分别拿 /bin/sh 块与 __free_hook → 写 system → free('/bin/sh 块')
- 失败原因: 直接 double free 被 2.31 key 检测拦截（必须先经 unlink 让 chunk 从 tcache 摘出）、覆盖 next 时 chunk 在 unsorted 的 fd/bk 未算进偏移（payload 先 p64(0)+p64(0x91)）、tcache 位没腾出（add 一次 0x80 的目的）
- 可迁移模式: house of botcake 本质 =「unklink 合并让 chunk 离开 tcache，再 free 一次即双栖」；之后任意大小写覆盖双栖块的 next 就是 tcache poison；__free_hook = system + free("/bin/sh") 是 2.31 及以前的固定收尾
- 变体预测: 2.32+ safe-linking（next 要 >>12 异或加密）、2.34+ hook 移除（转 house of apple/cat）
- 标签: 识别信号=菜单堆+2.31+doublefree被key拦；陷阱类型=未先unlink+next偏移漏fd/bk；可迁移模式=botcake双栖+tcache poison+free_hook收尾；变体预测=safe-linking/无hook版
- 结果: SOLVED（人工复盘学习，来源 xz.aliyun.com/news/15164）
- flag: （remote 已关；exp 对本地 libc-2.31 可复现）

## 关键序列（exp 精要）

步骤: ①add(0..6,0x80)+add(7)+add(8)+add(9,0x20) 防合并
步骤: ②free 0..6 填 tcache；free(8) 入 unsorted → show(8) 泄 libc（main_arena 偏移）
步骤: ③free(7)：unlink 8，7+8 合并进 unsorted；add(10,0x80) 腾一个 tcache 位
步骤: ④再 free(8)：8 同时在 tcache 与 unsorted（无 key 检测命中）
步骤: ⑤add(11,0xa0, b'a'*0x80+p64(0)+p64(0x91)+p64(__free_hook))：借 unsorted 部分把 tcache 里 8 的 next 改成 __free_hook
步骤: ⑥add(12,0x80,'/bin/sh') → add(13,0x80,p64(system)) → delete(12) 拿 shell

## 一得

botcake 的精髓是「先用 unlink 把 chunk 从 tcache 名单里合法摘除，再 free 它不触发 key 检查」——所有 2.31 双 free 绕过题都是这一个思路的变奏。
