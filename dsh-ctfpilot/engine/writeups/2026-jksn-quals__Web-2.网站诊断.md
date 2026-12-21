# 2026-jksn-quals Web-2.网站诊断——黑名单命令注入的绕过（%0a + %09 + 通配符）

- 题型: web
- 题目: Web-2.网站诊断（2026 第六届极客少年挑战赛 WEB，DNS 查询工具命令注入）
- 识别信号: PHP 后端执行 getent hosts <input>（外部命令拼接）、黑名单过滤 ; & | ` $ ( ) < > 以及 cat/head/tail/more/less/nl/awk/cut/flag 甚至**空格**、flag 文件名也进黑名单
- 核心技术链: %0a 换行符作命令分隔符（替代 ; | &）、%09 TAB 替代空格、通配符 f* 匹配 flag 文件名、grep "" f* 读文件内容（绕开 cat 家族）
- 失败原因: 找常规分隔符全被过滤后放弃、忘记空格也被过滤（%09 忘加）、绕过 flag 关键字时漏掉通配符思路
- 可迁移模式: 空格过滤三替身（%09 TAB、${IFS}——本例 $ 被滤则 TAB、cat 家族全禁时用 grep/rev/paste/sort 读文件）；命令分隔符全家（; | & ` $( ) 全滤时换行 %0a 是最后一个通用解）；关键字过滤用 * ? 通配符或 '' 拼接拆词
- 变体预测: 过滤 %0a（则试 %0d、&& 的 URL 编码变体）、open_basedir 限制目录、find 配 -exec 读文件
- 标签: 识别信号=getent命令拼接+超长黑名单含空格与flag；陷阱类型=分隔符全滤后放弃+空格漏替；可迁移模式=%0a+TAB+通配符+grep读文件；变体预测=%0d/find-exec
- 结果: SOLVED（人工复盘学习，来源 mengxiblog.top geekyouth-2026-qual）
- flag: flag:43a668f6c89884d2ccbf8e3426b5a25f:

## 解法

步骤: ①确认 getent hosts 的输入无转义直接拼接
步骤: ②payload: ?host=example.com%0acd%09..%0acd%09tmp%0agrep%09""%09f* ——换行分隔逐条执行：cd .. cd tmp grep "" f*
步骤: ③grep "" f* 读出 /tmp 下 f 开头文件的全部内容回显

## 一得

「空格+文件名关键字」都在黑名单里的命令注入，标准答案永远是换行符 %0a + TAB %09 + 通配符 f* 三件套——这三件只被极少题目同时封死。
