// Exact frontend/src module sets, reviewed per key. A new caller needs its own review.
export const allowedSharedKeys = {
  // 顶栏入口与已解绑、待删除的旧弹层（#350）指同一件事：许愿台上有几项待拍板
  // 许愿台左栏的行与右栏的卡显示同一张卡的「已拒绝」状态
  'deck.statusDeclined': ['components/CardDeckList.jsx', 'components/CardDeckStage.jsx'],
  'deck.statusRead': ['components/CardDeckList.jsx', 'components/CardDeckStage.jsx'],
  // 设置页记忆面板与知识库共享相同的表单字段、审核动作与状态。
  'memory.readOnly': ['components/DocsMemoriesView.jsx', 'components/MemorySettings.jsx'],
  'common.archive': ['components/DocsMemoriesView.jsx', 'components/MemorySettings.jsx'],
  'knowledge.active': ['components/DocsMemoriesView.jsx', 'components/MemorySettings.jsx'],
  'knowledge.approve': ['components/DocsMemoriesView.jsx', 'components/MemorySettings.jsx'],
  'knowledge.category': ['components/DocsMemoriesView.jsx', 'components/MemorySettings.jsx'],
  'knowledge.content': ['components/DocsMemoriesView.jsx', 'components/MemorySettings.jsx'],
  'knowledge.memorySaved': ['components/DocsMemoriesView.jsx', 'components/MemorySettings.jsx'],
  'knowledge.pending': ['components/DocsMemoriesView.jsx', 'components/MemorySettings.jsx'],
  'knowledge.reject': ['components/DocsMemoriesView.jsx', 'components/MemorySettings.jsx'],
  'knowledge.rejected': ['components/DocsMemoriesView.jsx', 'components/MemorySettings.jsx'],
  // 审批策略选项与详情均为按需询问
  'agents.askAsNeeded': ['components/AgentsView.jsx', 'lib/agent-avatar.js'],
  // 审批策略选项与摘要均为自动放行
  'agents.autoApprove': ['components/AgentsView.jsx', 'lib/agent-avatar.js'],
  // 输入限制和记忆统计都使用字符数单位
  'agents.characters': ['components/AgentsView.jsx', 'components/DocsMemoriesView.jsx'],
  // 两套面包屑导航的当前位置无障碍名称
  'agents.currentLocation': ['components/AgentsView.jsx', 'components/SettingsView.jsx'],
  // 配置与元数据均标识自定义端点
  'agents.customEndpoint': ['components/AgentsView.jsx', 'lib/agent-avatar.js', 'lib/api.js'],
  // 同一引擎名称后的默认模型占位
  'agents.defaultModel': ['components/AgentsView.jsx', 'lib/command-palette.js', 'lib/model-picker.js'],
  // 系统角色 builder 与其默认岗位
  'agents.developer': ['components/AgentsView.jsx', 'lib/agent-avatar.js'],
  // 模型备选线路按相同编号展示
  'agents.fallback': ['components/AgentsView.jsx', 'lib/model-picker.js'],
  // 沙箱权限选项及其摘要
  'agents.fullAccess': ['components/AgentsView.jsx', 'lib/agent-avatar.js'],
  // 任务指派和角色选择都指独立审查人员
  'agents.independentReviewer': ['components/AgentsView.jsx', 'components/CreateTodoModal.jsx', 'lib/agent-avatar.js'],
  // 团队分区和总管对话均指主导协作的 Agent
  'agents.lead': ['components/AgentsView.jsx', 'components/WorkbenchView.jsx'],
  // 消息和团队共用总管角色短标签
  'agents.leadShort': ['components/AgentsView.jsx', 'components/ChatStream.jsx', 'components/WorkbenchView.jsx'],
  // 入口与编辑器均为新建 Agent
  'agents.newAgent': ['components/AgentsView.jsx', 'components/Sidebar.jsx'],
  // 审查沙箱的只读权限名
  'agents.readOnlyReview': ['components/AgentsView.jsx', 'lib/agent-avatar.js'],
  // 配置表单与对话框均标识推理深度
  'agents.reasoningEffort': ['components/AgentsView.jsx', 'components/WorkbenchView.jsx'],
  // 各页重新获取数据的刷新按钮
  'agents.refresh': ['components/AgentsView.jsx', 'components/DocsMemoriesView.jsx', 'components/MemorySettings.jsx', 'components/ModelCombobox.jsx', 'components/ProjectModal.jsx', 'components/QuotaView.jsx', 'components/RepoBrowser.jsx', 'components/SchedulesView.jsx', 'components/SettingsView.jsx'],
  // 系统角色 specialist 与其默认岗位
  'agents.specialist': ['components/AgentsView.jsx', 'lib/agent-avatar.js'],
  // 总管默认岗位与种子岗位一致
  'agents.workspaceLead': ['components/AgentsView.jsx', 'lib/agent-avatar.js', 'lib/i18n/kernel.js'],
  // 沙箱可写权限的选项与摘要
  'agents.workspaceWrite': ['components/AgentsView.jsx', 'lib/agent-avatar.js'],
  // 两处解释同一种无 Git 文件夹工作区限制
  'app.folderWorkspaceWithoutGitWorktreesBranches': ['App.jsx', 'components/TodoDetailDrawer.jsx'],
  // 手机根页的页头与聊天详情头，开合的是同一个导航抽屉（#372）
  'app.closeNavigation': ['App.jsx', 'components/MobilePageHead.jsx'],
  'app.openNavigation': ['App.jsx', 'components/MobilePageHead.jsx'],
  // 快捷键入口与弹窗标题对应
  'app.keyboardShortcuts': ['App.jsx', 'components/ShortcutsDialog.jsx'],
  // 同一新建总管话题动作
  'app.newLeadTopic': ['App.jsx', 'components/WorkbenchView.jsx', 'lib/command-palette.js'],
  // 目录刷新成功提示与模型数一致
  'app.refreshedLocalEnginesAndModelsModels': ['App.jsx', 'components/HarnessMatrix.jsx'],
  // 两种配色切换入口共用成功提示
  'app.switchedPaletteTo': ['App.jsx', 'components/SettingsView.jsx'],
  // 缺少话题标题时的单项占位
  'app.untitledTopic': ['App.jsx', 'components/MobileHome.jsx', 'lib/command-palette.js', 'lib/topic-scope.js'],
  // 缺少任务标题时的单项占位
  // 桌面顶栏与手机「更多」里是同一组动作：搜索、退出、切换主题（#423）
  'app.searchWorkspace': ['App.jsx', 'components/MobileMoreSheet.jsx'],
  'app.signOut2': ['App.jsx', 'components/MobileMoreSheet.jsx'],
  'app.useDarkTheme': ['App.jsx', 'components/MobileMoreSheet.jsx'],
  'app.useLightTheme': ['App.jsx', 'components/MobileMoreSheet.jsx'],
  // 顶栏许愿台按钮、手机话题角标与「更多」里的许愿台显示同一个待拍板数（#423）
  'approvalInbox.decisionsNeeded': ['App.jsx', 'components/MobileMoreSheet.jsx'],
  'approvalInbox.pending': ['App.jsx', 'components/MobileMoreSheet.jsx'],
  // 岗位快选与内置主程岗位为同一职能
  'avatar.fullStackDeveloper': ['lib/agent-avatar.js', 'lib/i18n/kernel.js'],
  // 岗位快选与内置审查岗位为同一职能
  'avatar.independentCodeReview': ['lib/agent-avatar.js', 'lib/i18n/kernel.js'],
  // 卡片与详情均标识需要人工批准
  'board.approvalRequired': ['components/KanbanBoard.jsx', 'components/TodoDetailDrawer.jsx'],
  // 待答复在看板和待办收件箱均是状态
  // 按钮、命令和弹窗均指创建一张任务卡
  'board.newCard': ['components/CreateTodoModal.jsx', 'components/KanbanBoard.jsx', 'components/MobileMoreSheet.jsx', 'components/Sidebar.jsx', 'components/WorkbenchView.jsx', 'lib/command-palette.js'],
  // 看板范围、手机看板页头与手机话题筛选的「全部项目」（#423）
  'board.scope.all': ['App.jsx', 'components/MobileHome.jsx', 'components/WorkbenchView.jsx'],
  // 没有归属项目时的空值，包括统计维度
  'board.noProject': ['components/KanbanBoard.jsx', 'components/Sidebar.jsx', 'components/TokenUsageDashboard.jsx'],
  // 任务和对话使用同一推理等级格式
  'board.reasoning': ['components/KanbanBoard.jsx', 'components/WorkbenchView.jsx'],
  // 仅标识审查结果或审查版本，人员另用 Reviewer
  'board.review': ['components/KanbanBoard.jsx', 'components/TodoDetailDrawer.jsx'],
  // 均为执行审查所选的模型
  'board.reviewModel': ['components/KanbanBoard.jsx', 'components/TodoDetailDrawer.jsx'],
  // 看板范围切换与看板空态均限定到本项目（#309 起侧栏话题筛选改用 sidebar.scopeProject 短标签）
  'board.scope.project': ['components/KanbanBoard.jsx', 'components/WorkbenchView.jsx'],
  // 筛选器和导出字段同为任务阶段
  'board.stage': ['components/KanbanBoard.jsx', 'lib/markdown-export.js'],
  // 任务、调度与导出均是类型字段
  'board.type': ['components/KanbanBoard.jsx', 'components/SchedulesView.jsx', 'lib/markdown-export.js'],
  // 网页标题、登录及工作台共享产品名
  'brand.name': ['App.jsx', 'components/LoginView.jsx', 'components/OnboardingModal.jsx', 'lib/brand.js', 'lib/i18n/index.js', 'lib/theme.js'],
  // 启动、登录及工作台使用同一品牌标语
  'brand.slogan': ['App.jsx', 'components/LoginView.jsx', 'components/WorkbenchView.jsx', 'lib/brand.js', 'lib/i18n/index.js'],
  // 详情和导出均指负责实现的人员
  'card.developer': ['components/TodoDetailDrawer.jsx', 'lib/markdown-export.js'],
  // 摘要缺失占位一致
  'card.noSummary': ['components/TodoDetailDrawer.jsx', 'lib/markdown-export.js'],
  // 上下文百分比的右括号与百分号
  'card.percentEnd': ['components/TodoDetailDrawer.jsx', 'components/WorkbenchView.jsx'],
  // 上下文百分比的左括号与百分号
  'card.percentStart': ['components/TodoDetailDrawer.jsx', 'components/WorkbenchView.jsx'],
  // 详情与导出均标识审查人员，不标识审查结果
  'card.reviewerRole': ['components/TodoDetailDrawer.jsx', 'lib/markdown-export.js'],
  // 上下文告警共用手动压缩建议
  'card.sendCompactOrCompressManuallySwitch': ['components/TodoDetailDrawer.jsx', 'components/WorkbenchView.jsx'],
  // 任务与对话错误中的处置建议标题
  'card.suggestedAction': ['components/TodoDetailDrawer.jsx', 'components/WorkbenchView.jsx'],
  // 上下文百分比后的阈值标注
  'card.threshold3': ['components/TodoDetailDrawer.jsx', 'components/WorkbenchView.jsx'],
  // 计数与输入限制统一使用字符单位缩写
  'chat.chars': ['components/ChatStream.jsx', 'components/DiagnosticsView.jsx', 'components/DocsMemoriesView.jsx', 'components/RunLogPanel.jsx', 'components/SettingsView.jsx', 'components/WorkbenchView.jsx'],
  // 两处都复制一条消息
  'chat.copyMessage': ['components/ChatStream.jsx', 'components/WorkbenchView.jsx'],
  // 工具记录与卡片明细均一次展开全部内容
  'chat.expandAll': ['components/ChatStream.jsx', 'components/TodoDetailDrawer.jsx'],
  // 对话流与执行日志都标识思考过程
  'chat.reasoning': ['components/ChatStream.jsx', 'components/RunLogPanel.jsx'],
  // 操作按钮所在表格列标题
  'common.actions': ['components/HarnessMatrix.jsx', 'components/SchedulesView.jsx'],
  // 均是取消范围、时间或状态限制的全量选项
  'common.all': ['components/DocsMemoriesView.jsx', 'components/KanbanBoard.jsx', 'components/Sidebar.jsx', 'lib/quota-view.js'],
  // 归档列表、筛选与徽标均是归档状态
  'common.archived': ['components/DocsMemoriesView.jsx', 'components/MemorySettings.jsx', 'components/Sidebar.jsx', 'components/WorkbenchView.jsx'],
  // 附件分组、草稿与输入框均指附件集合
  'common.attachments': ['components/WorkbenchView.jsx', 'lib/attachments.js', 'lib/composer-draft.js'],
  // #75: 两个上传入口（工作台输入框、知识库文档）共用同一大小上限与同一可执行文件拒绝口径
  'common.attachmentBlocked': ['components/DocsMemoriesView.jsx', 'components/WorkbenchView.jsx'],
  'common.attachmentTooLarge': ['components/DocsMemoriesView.jsx', 'components/WorkbenchView.jsx'],
  // 引擎已可用的状态与计数
  'common.available': ['components/HarnessMatrix.jsx', 'components/SettingsView.jsx', 'lib/harness-matrix.js'],
  // 取消尚未提交的操作
  'common.cancel': ['components/AgentsView.jsx', 'components/ConfirmDialog.jsx', 'components/CreateTodoModal.jsx', 'components/DirectoryPickerModal.jsx', 'components/DocsMemoriesView.jsx', 'components/MemorySettings.jsx', 'components/ProjectModal.jsx', 'components/QuotaView.jsx', 'components/SchedulesView.jsx'],
  // 调度对象和导出标题均指单张任务卡
  'common.card': ['lib/markdown-export.js', 'lib/schedule-view.js'],
  // 看板和知识库都清除当前筛选条件
  'common.clearFilters': ['components/DocsMemoriesView.jsx', 'components/KanbanBoard.jsx'],
  // 仅用于关闭弹窗或浮层，排除开关状态及关闭任务
  'common.close': ['components/CommandPalette.jsx', 'components/ConfirmDialog.jsx', 'components/CreateTodoModal.jsx', 'components/DirectoryPickerModal.jsx', 'components/DocsMemoriesView.jsx', 'components/MobileMoreSheet.jsx', 'components/ModelPicker.jsx', 'components/ProjectModal.jsx', 'components/QuotaView.jsx', 'components/WorkbenchView.jsx'],
  // 折叠详情、编辑区或展开文字的动作
  'common.collapse': ['components/ChatStream.jsx', 'components/RunLogPanel.jsx', 'components/SettingsView.jsx', 'components/WorkbenchView.jsx'],
  // 删除操作的最终确认标题或按钮
  'common.confirmDelete': ['components/AgentsView.jsx', 'components/ConfirmDialog.jsx', 'components/DocsMemoriesView.jsx', 'components/QuotaView.jsx'],
  // 复制成功状态
  'common.copied': ['components/ChatStream.jsx', 'components/FilePreviewDrawer.jsx', 'components/RichContent.jsx', 'components/RunLogPanel.jsx'],
  // 复制当前内容的动作
  'common.copy': ['components/DocsMemoriesView.jsx', 'components/FilePreviewDrawer.jsx', 'components/RichContent.jsx', 'components/RunLogPanel.jsx', 'components/SettingsView.jsx', 'components/TodoDetailDrawer.jsx'],
  // 触发删除操作，确认步骤另有标签
  'common.delete': ['components/DocsMemoriesView.jsx', 'components/QuotaView.jsx', 'components/SchedulesView.jsx'],
  // 说明性字段或列标题
  'common.description': ['components/DiagnosticsView.jsx', 'components/HarnessMatrix.jsx', 'components/SchedulesView.jsx', 'components/SettingsView.jsx'],
  // 在主标签后追加相同的分隔符和补充信息
  'common.detail': ['components/KanbanBoard.jsx', 'components/ModelPicker.jsx', 'components/OnboardingModal.jsx'],
  // 任务执行成功后的完成状态
  'common.done': ['components/ChatStream.jsx', 'components/RunLogPanel.jsx', 'lib/schedule-view.js'],
  // 进入已有对象的编辑表单
  'common.edit': ['components/DocsMemoriesView.jsx', 'components/MemorySettings.jsx', 'components/QuotaView.jsx', 'components/SchedulesView.jsx'],
  // 工具、任务或调度执行失败状态
  'common.failed': ['components/ChatStream.jsx', 'components/KanbanBoard.jsx', 'components/RunLogPanel.jsx', 'lib/schedule-view.js'],
  // 全局记忆的范围名
  'common.global': ['components/DocsMemoriesView.jsx', 'lib/kb-governance.js', 'lib/knowledge-view.js'],
  // 独立标签与值由间隔点分隔，不承担语法拼接
  'common.labelValue': ['components/HarnessMatrix.jsx', 'components/KanbanBoard.jsx', 'components/SettingsView.jsx', 'components/WorkbenchView.jsx', 'lib/schedule-view.js'],
  // 分页列表追加加载动作
  'common.loadMore': ['components/KanbanBoard.jsx', 'components/ProjectModal.jsx'],
  // 内容尚在加载的状态
  'common.loading': ['components/DocRefCard.jsx', 'components/DocsMemoriesView.jsx', 'components/MemorySettings.jsx', 'components/TodoDetailDrawer.jsx'],
  // 门禁或诊断检查通过
  'common.passed': ['components/DiagnosticsView.jsx', 'components/KanbanBoard.jsx'],
  // 项目维度、范围或单个项目的占位，集合计数另列
  'common.project': ['components/DiagnosticsView.jsx', 'components/DocsMemoriesView.jsx', 'lib/kb-governance.js', 'lib/knowledge-view.js', 'lib/quota-view.js', 'lib/settings-view.js'],
  // 新建卡片与文档编辑均选择归属项目
  'common.projectOwner': ['components/CreateTodoModal.jsx', 'components/DocsMemoriesView.jsx'],
  // 从归档中恢复内容的动作
  'common.restore': ['components/DocsMemoriesView.jsx', 'components/MemorySettings.jsx', 'components/Sidebar.jsx'],
  // 执行中的实时状态
  'common.running': ['components/ChatStream.jsx', 'components/KanbanBoard.jsx', 'components/RunLogPanel.jsx', 'components/Sidebar.jsx', 'components/TodoDetailDrawer.jsx'],
  // 提交表单的保存动作
  'common.save': ['components/AgentsView.jsx', 'components/MemorySettings.jsx', 'components/QuotaView.jsx', 'components/SettingsView.jsx'],
  // 提交后等待保存的进行态
  'common.saving': ['components/AgentsView.jsx', 'components/ProjectModal.jsx', 'components/QuotaView.jsx', 'components/SettingsView.jsx'],
  // 表格或清单状态字段
  'common.status': ['components/DiagnosticsView.jsx', 'components/SchedulesView.jsx', 'components/WorkbenchView.jsx'],
  // 调度和提醒都指单个话题
  'common.topic': ['lib/notifications.js', 'lib/schedule-view.js'],
  // 引擎尚未接受检测的状态
  'common.unchecked': ['components/HarnessMatrix.jsx', 'lib/harness-matrix.js'],
  // 数据尚不可知时的占位符
  'common.unknown': ['App.jsx', 'components/MemorySettings.jsx', 'components/WorkbenchView.jsx', 'lib/api.js', 'lib/context-ring.js'],
  // 缺失 Agent 名称的单项占位
  'common.unnamedAgent': ['components/AgentsView.jsx', 'lib/board-view.js'],
  // 仅表示模型上下文窗口，额度周期已独立
  'common.window': ['components/AgentsView.jsx', 'components/WorkbenchView.jsx'],
  // 标签后以括号包裹单项补充说明
  'common.withDetail': ['components/DocsMemoriesView.jsx', 'lib/context-ring.js', 'lib/kb-governance.js', 'lib/quota-view.js'],
  // 确认操作尚在处理的忙碌状态
  'confirmDialog.working': ['components/ConfirmDialog.jsx', 'components/SettingsView.jsx'],
  // 文档集合、总量或数据表名称，单篇另用 Document
  'diagnostics.documents': ['components/DiagnosticsView.jsx', 'components/DocsMemoriesView.jsx', 'lib/storage-view.js'],
  // 记录列表的条目计数单位，排除区间与回复统计
  'diagnostics.entries': ['components/DocsMemoriesView.jsx', 'components/SchedulesView.jsx'],
  // 前置总量标记，量词由计量对象单独提供
  'diagnostics.total2': ['components/DiagnosticsView.jsx', 'components/TodoDetailDrawer.jsx', 'components/WorkbenchView.jsx'],
  // 复制失败时建议手动选择文本
  'docRefCard.copyFailedSelectTheTextAnd': ['components/DocRefCard.jsx', 'components/DocsMemoriesView.jsx', 'components/RichContent.jsx', 'components/RunLogPanel.jsx'],
  // 不支持下载时建议改用复制
  'docRefCard.downloadsAreUnavailableUseCopyInstead': ['components/DocRefCard.jsx', 'components/TodoDetailDrawer.jsx'],
  // 文档更新时刻的前缀
  'docRefCard.updated': ['components/DocRefCard.jsx', 'components/DocsMemoriesView.jsx'],
  // 标识当前选中项
  'guide.current': ['components/OnboardingModal.jsx', 'lib/command-palette.js'],
  // 同一仓库默认分支字段
  'guide.defaultBranch': ['components/OnboardingModal.jsx', 'components/SettingsView.jsx'],
  // 引擎名所属的配置或统计维度
  'guide.engine': ['components/OnboardingModal.jsx', 'components/WorkbenchView.jsx', 'lib/quota-view.js'],
  // 添加本地 Git 仓库时的路径字段
  'guide.localGitRepositoryPath': ['components/OnboardingModal.jsx', 'components/ProjectModal.jsx'],
  // 同一测试门禁命令字段
  'guide.testCommand': ['components/OnboardingModal.jsx', 'components/ProjectModal.jsx', 'components/SettingsView.jsx'],
  // 引擎或环境检测进行中的提示
  'harnessMatrix.checking': ['components/HarnessMatrix.jsx', 'components/OnboardingModal.jsx', 'components/SettingsView.jsx', 'components/WorkbenchView.jsx'],
  // 命令复制成功提示
  'harnessMatrix.commandCopied': ['components/HarnessMatrix.jsx', 'components/SettingsView.jsx'],
  // 复制安装或登录命令的动作
  'harnessMatrix.copyCommand': ['components/HarnessMatrix.jsx', 'components/SettingsView.jsx'],
  // 复制命令失败后的手动选择提示
  'harnessMatrix.copyFailedSelectTextManually': ['components/HarnessMatrix.jsx', 'components/SettingsView.jsx'],
  // 通过 npx 检测引擎的动作
  'harnessMatrix.testViaNpx': ['components/HarnessMatrix.jsx', 'components/SettingsView.jsx'],
  // 记忆分类与其筛选项同为架构决策
  'knowledge.architecture': ['components/DocsMemoriesView.jsx', 'lib/knowledge-view.js'],
  // 记忆分类与其筛选项同为编码约定
  'knowledge.codingConventions': ['components/DocsMemoriesView.jsx', 'lib/knowledge-view.js'],
  // 单篇文档的类型和缺省标题，保留文档名
  'knowledge.document': ['components/DocRefCard.jsx', 'components/DocsMemoriesView.jsx', 'lib/doc-ref.js'],
  // 记忆分类与其筛选项同为通用规范
  'knowledge.guidelines': ['components/DocsMemoriesView.jsx', 'lib/knowledge-view.js'],
  // 空附件禁止上传的提示
  'knowledge.isEmpty': ['components/DocsMemoriesView.jsx', 'components/WorkbenchView.jsx'],
  // 记忆分类与其筛选项同为经验复盘
  'knowledge.lessonsLearned': ['components/DocsMemoriesView.jsx', 'lib/knowledge-view.js'],
  // 记忆列表与记忆数据表均为集合
  'knowledge.memories2': ['components/DocsMemoriesView.jsx', 'lib/storage-view.js'],
  // 正在执行本地扫描的状态
  'knowledge.scanning': ['components/DocsMemoriesView.jsx', 'components/HarnessMatrix.jsx', 'components/SettingsView.jsx'],
  // 任务、文档或记忆的标题字段
  'knowledge.title': ['components/DocsMemoriesView.jsx', 'components/MemorySettings.jsx', 'components/WorkbenchView.jsx'],
  // 撤销上一次操作或本次修改
  'knowledge.undo': ['components/DocsMemoriesView.jsx', 'components/SettingsView.jsx'],
  // 分段选择与所在设置行使用同一双语标题
  'locale.label': ['components/LanguageSwitch.jsx', 'components/SettingsView.jsx'],
  // 登录及账号设置的用户名字段
  'login.username': ['components/LoginView.jsx', 'components/SettingsView.jsx'],
  // 渲染图像加载失败的错误
  'messageAttachments.cannotLoadImage': ['components/MessageAttachments.jsx', 'components/RichContent.jsx'],
  // 文件内容读取中的提示
  'messageAttachments.reading': ['components/MessageAttachments.jsx', 'components/SettingsView.jsx'],
  // 仅在所选模型没有档位数据时显示
  'models.effortUnreported': ['components/AgentsView.jsx', 'components/WorkbenchView.jsx'],
  // 模型选择弹窗与命令入口均为切换模型
  'models.changeModel': ['components/ModelPicker.jsx', 'lib/command-palette.js'],
  // Esc 关闭弹层的操作提示
  'models.closeEsc': ['components/ModelPicker.jsx', 'components/WorkbenchView.jsx'],
  // 模型来源和筛选器中的引擎默认值
  'models.engineDefault': ['components/ModelCombobox.jsx', 'lib/model-providers.js'],
  // 任务或对话选择引擎默认模型
  'models.engineDefaultModel': ['components/ModelPicker.jsx', 'components/TodoDetailDrawer.jsx'],
  // 主导航与团队页标题对应
  'nav.agents': ['App.jsx', 'components/AgentsView.jsx'],
  // 主导航与知识库页标题对应
  'nav.knowledge': ['App.jsx', 'components/DocsMemoriesView.jsx'],
  // 底栏「更多」与它打开的面板标题；两处带角标的无障碍名称同一写法（#423）
  'mobile.more': ['App.jsx', 'components/MobileMoreSheet.jsx'],
  'mobile.tabWithBadge': ['components/MobileMoreSheet.jsx', 'components/MobileTabBar.jsx'],
  // 导航、设置入口和额度页标题对应
  'nav.quota': ['App.jsx', 'components/QuotaView.jsx', 'components/SettingsView.jsx'],
  // 顶栏和额度条使用相同短名
  'nav.quotaShort': ['App.jsx', 'components/QuotaStrip.jsx'],
  // 主导航与调度页标题对应
  'nav.schedules': ['App.jsx', 'components/SchedulesView.jsx'],
  // 导航、设置页和面包屑标题对应
  'nav.settings': ['App.jsx', 'components/SettingsView.jsx', 'lib/settings-view.js'],
  // 构建阶段实时状态
  'phase.building': ['App.jsx', 'components/TodoDetailDrawer.jsx', 'lib/api.js', 'lib/todo-delete.js'],
  // 阶段与引导步骤均已完成
  'phase.completed': ['components/OnboardingModal.jsx', 'lib/api.js'],
  // 待用户确认的阶段或审查状态
  'phase.confirm': ['components/KanbanBoard.jsx', 'lib/api.js'],
  // 任务合入进行态
  'phase.merging': ['lib/api.js', 'lib/todo-delete.js'],
  // 等待执行的队列状态
  'phase.queued': ['lib/api.js', 'lib/todo-delete.js'],
  // 审查进行态
  'phase.reviewing': ['App.jsx', 'components/TodoDetailDrawer.jsx', 'lib/api.js', 'lib/todo-delete.js'],
  // 任务或引导步骤尚待执行
  'phase.todo': ['components/OnboardingModal.jsx', 'lib/api.js'],
  // 复制文件路径的动作
  'preview.copyPath2': ['components/FilePreviewDrawer.jsx', 'components/RichContent.jsx'],
  // 下载当前文件的动作
  'preview.download': ['components/FilePreviewDrawer.jsx', 'components/MessageAttachments.jsx', 'components/RichContent.jsx'],
  // 下载未处理原始文件的动作
  'preview.downloadOriginal': ['components/FilePreviewDrawer.jsx', 'components/MessageAttachments.jsx'],
  // 空文件预览占位
  'preview.emptyFile': ['components/FilePreviewDrawer.jsx', 'components/MessageAttachments.jsx'],
  // 路径复制成功提示
  'preview.pathCopied': ['components/FilePreviewDrawer.jsx', 'components/RichContent.jsx'],
  // 打开文件预览的动作
  'preview.preview': ['components/FilePreviewDrawer.jsx', 'components/MessageAttachments.jsx'],
  // 对失败操作发起重试
  'preview.retry': ['components/FilePreviewDrawer.jsx', 'components/MessageAttachments.jsx', 'components/RichContent.jsx', 'components/SchedulesView.jsx'],
  // 登录过期时均提示刷新重登
  'preview.sessionExpiredReloadToSignIn': ['components/FilePreviewDrawer.jsx', 'components/RichContent.jsx'],
  // 空工作区添加首个项目入口
  'project.addFirst': ['components/OnboardingModal.jsx', 'components/Sidebar.jsx'],
  // 选择本地目录的浏览动作
  'project.browse': ['components/ProjectModal.jsx', 'components/SettingsView.jsx'],
  // 相同的新建项目入口和弹窗
  'project.create': ['App.jsx', 'components/ProjectModal.jsx', 'components/SettingsView.jsx', 'components/Sidebar.jsx', 'lib/command-palette.js'],
  // 用户可编辑的显示名称字段
  'project.displayName': ['components/ProjectModal.jsx', 'components/QuotaView.jsx', 'components/SettingsView.jsx'],
  // 侧栏操作和项目编辑弹窗对应
  'project.editProject': ['components/ProjectModal.jsx', 'components/Sidebar.jsx'],
  // 同一非 Git 工作区类型名称
  'project.folderWorkspace': ['App.jsx', 'components/ProjectModal.jsx', 'components/TodoDetailDrawer.jsx'],
  // 闭合补充说明括号
  'punctuation.close': ['components/AgentsView.jsx', 'components/DiagnosticsView.jsx', 'components/DocsMemoriesView.jsx', 'components/MessageAttachments.jsx', 'components/QuotaView.jsx'],
  // 句内并列分隔符
  'punctuation.comma': ['lib/quota-view.js', 'lib/settings-view.js', 'lib/todo-delete.js'],
  // 列表项分隔符
  'punctuation.list': ['components/DocsMemoriesView.jsx', 'components/QuotaView.jsx', 'components/SettingsView.jsx', 'components/TodoDetailDrawer.jsx', 'lib/composer-draft.js', 'lib/settings-view.js', 'lib/todo-delete.js', 'lib/workbench-ui.js'],
  // 括号包裹额外说明
  'punctuation.parentheses': ['components/AgentsView.jsx', 'components/SettingsView.jsx', 'lib/markdown-export.js'],
  // 逗号连接的可选补充说明
  'punctuation.suffix': ['components/Sidebar.jsx', 'components/TodoDetailDrawer.jsx'],
  // 二次点击确认删除的提示
  'quota.clickAgainToDelete': ['components/QuotaView.jsx', 'components/Sidebar.jsx'],
  // 额度不足导致暂停的当前状态
  'quota.paused': ['components/QuotaView.jsx', 'lib/quota-pause.js'],
  // 正在读取本地或额度数据
  'quota.reading': ['components/QuotaView.jsx', 'components/SettingsView.jsx'],
  // 额度页与额度条均为无名称的配额周期
  'quota.window': ['lib/quota-strip.js', 'lib/quota-view.js'],
  // 额度验证异常的统一描述
  'quotaStrip.credentialOrQuotaCheckFailed': ['lib/quota-strip.js', 'lib/quota-view.js'],
  // 窗口名称与剩余百分比模板
  'quotaStrip.left': ['lib/quota-strip.js', 'lib/quota-view.js'],
  // 前往同一个额度与用量页面
  'quotaStrip.openQuotaUsage': ['components/QuotaStrip.jsx', 'components/SettingsView.jsx'],
  // 供应商未报告用量时的说明
  'quotaStrip.usageUnavailableFromProvider': ['lib/quota-strip.js', 'lib/quota-view.js'],
  // 文件差异复制成功提示含文件路径
  'repo.copiedDiffFor': ['components/RepoBrowser.jsx', 'components/TodoDetailDrawer.jsx'],
  // 复制本文件差异的动作
  'repo.copyFileDiff': ['components/RepoBrowser.jsx', 'components/TodoDetailDrawer.jsx'],
  // 原关联任务卡已被删除的状态
  'schedule.cardDeleted': ['lib/schedule-view.js', 'lib/todo-delete.js'],
  // 设置项和命令选项均指主题配色
  'settings.colorPalette': ['components/SettingsView.jsx', 'lib/command-palette.js'],
  // 暗色主题选项
  'settings.dark': ['components/SettingsView.jsx', 'lib/command-palette.js'],
  // 未指定引擎时的默认引擎名称
  'settings.defaultEngine': ['components/SettingsView.jsx', 'lib/agent-avatar.js'],
  // 亮色主题选项
  'settings.light': ['components/SettingsView.jsx', 'lib/command-palette.js'],
  // 超时配置与停滞告警都使用分钟
  'settings.min': ['components/SettingsView.jsx', 'components/TodoDetailDrawer.jsx'],
  // 引擎未安装的状态
  'settings.notInstalled': ['components/SettingsView.jsx', 'lib/harness-matrix.js'],
  // 同一项目集合的总数带括号
  'settings.projects': ['components/SettingsView.jsx', 'components/Sidebar.jsx'],
  // 没有选中项目时的范围提示
  'sidebar.noProjectSelected': ['components/Sidebar.jsx', 'components/WorkbenchView.jsx'],
  // 归属项目缺失时的状态或分组
  'sidebar.unassigned': ['components/MobileHome.jsx', 'components/Sidebar.jsx', 'components/TokenUsageDashboard.jsx', 'lib/topic-scope.js'],
  // 删除指定话题的操作入口
  'topic.delete': ['App.jsx', 'components/Sidebar.jsx'],
  // 手机话题首页与侧栏是同一份话题列表：标题、计数、分页、空态、行内状态逐项相同（#372）
  'sidebar.activeCards': ['components/MobileHome.jsx', 'components/Sidebar.jsx'],
  'sidebar.leadSessionRunning': ['components/MobileHome.jsx', 'components/Sidebar.jsx'],
  'sidebar.leadTopics': ['components/MobileHome.jsx', 'components/Sidebar.jsx'],
  'sidebar.loadMore': ['components/MobileHome.jsx', 'components/Sidebar.jsx'],
  'sidebar.newTopic': ['App.jsx', 'components/MobileMoreSheet.jsx', 'components/Sidebar.jsx'],
  'sidebar.noTopics': ['components/MobileHome.jsx', 'components/Sidebar.jsx'],
  'sidebar.pending': ['components/MobileHome.jsx', 'components/Sidebar.jsx'],
  'sidebar.pinned2': ['components/MobileHome.jsx', 'components/Sidebar.jsx'],
  'topicUnread.unreadReply': ['components/MobileHome.jsx', 'components/Sidebar.jsx'],
  // 顶栏与手机页头的同一个实时流状态点（#372）
  'stream.status': ['App.jsx', 'components/MobilePageHead.jsx'],
  // 引擎不支持上下文压缩的提示
  'workbench.engineDoesNotSupportCompaction': ['components/WorkbenchView.jsx', 'lib/context-ring.js'],
  // 对话滚动到底部的动作
  'workbench.jumpToBottom': ['components/WorkbenchView.jsx', 'lib/chat-scroll.js'],
  // 任务最后更新时间字段
  'workbench.updated': ['components/WorkbenchView.jsx', 'lib/markdown-export.js'],
  // 模型上下文窗口大小未知
  'workbench.windowUnknown': ['components/WorkbenchView.jsx', 'lib/context-ring.js'],
}
