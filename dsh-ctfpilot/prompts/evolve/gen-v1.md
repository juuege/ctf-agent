【系统演进 · CTF创造模式 · trial {{trial}} · 目标：{{target}}】

演进对象：{{target}}。本插件万物皆可演进——你只改这一个目标，本轮产出 1 个候选变体。
生产面（只读!）：
{{target_files}}
staging 区（候选写这里，Host 已建好）：{{staging_dir}}

步骤：
1. 读上述生产文件现状（相对插件根 {{plugins_root}} 解析绝对路径）。
2. 理解目标与任务意图，产出 1 个候选变体：把改后的**完整文件**写进 staging 区（文件名与生产文件同名）。
3. 自检可运行：python 文件过 python -m py_compile；js 文件过 node --check；yml 确认真加载结构。
4. 登记：
  ablation { action: "submit", trial: "{{trial}}", json: "{"intent":"…","expected_gain":"…","complexity_note":"O(…)","files":[{"rel":"<白名单相对路径>","staging":"<staging绝对路径>","summary":"一句话变更"}]}" }
{{user_prompt_line}}
纪律：
- 只写 staging 区；生产位严禁写入——引擎负责 apply→评测→rollback，中途改生产等于破坏测量。
- rel 必须逐字命中上面的文件清单（白名单），其他路径一律被拒。
- 变更最小、聚焦机制级增益（更少步数/更少 token/更低复杂度/更快路径），拒绝cosmetic重写。
- 提交完成即收工；判优属于评价官，测速属于消融台。