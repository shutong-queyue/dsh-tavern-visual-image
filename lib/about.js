/**
 * 「关于与更新」页（3.1.0）的固定资料：更新日志、系列插件、仓库地址。
 *
 * 更新日志随包走（离线也能看）；GitHub Release 正文复制同一段，两处文字保持一致。
 * 真正的「检查更新 / 更新插件」仍由 lib/updater.js + lib/release-updater.js 负责。
 */
export const REPO = 'https://github.com/shutong-queyue/dsh-tavern-visual-image'

export const SERIES = [
  {
    id: 'dsh-tavern-visual-novel',
    name: '视觉小说',
    layer: '显示层',
    tagline: '把正文区换成视觉小说横幅：立绘、背景、地点时间条、配乐、逐句翻页。',
    repo: 'https://github.com/shutong-queyue/dsh-tavern-visual-novel',
  },
  {
    id: 'dsh-tavern-voice',
    name: '酒馆配音',
    layer: '声音层',
    tagline: '每个角色一个声音，台词逐句朗读；不装视觉小说也能单独用。',
    repo: 'https://github.com/shutong-queyue/dsh-tavern-voice',
  },
]

/** 更新说明；本地迭代历史不对外。与 CHANGELOG.md、Release 正文保持一致。 */
export const CHANGELOG = [
  {
    version: '3.1.1',
    date: '2026-12-31',
    groups: [
      {
        title: '优化',
        items: [
          '清理了安装包里从没被用到的旧代码（约 4,800 行）和一份旧打包脚本，安装包更小、更干净；功能没有变化。',
          '出错时被悄悄忽略的地方（几十处），现在会在控制台留一条记录，排查问题不用再靠猜。',
        ],
      },
      { title: '注意', items: ['本版有更新：装完托盘退出 DSH 重开，再按 Ctrl+F5 刷新界面。数据在 data/tavern-image/，更新不会动它。'] },
    ],
  },
  {
    version: '3.1.0',
    date: '2026-12-23',
    groups: [
      {
        title: '修复',
        items: [
          '和酒馆新版（3.7）自带的「配图」同时安装时，进度提示、放大看图、改提示词等界面可能不出现的问题。',
        ],
      },
      {
        title: '优化',
        items: [
          '自己的配图改用专属图片类型，不再和酒馆自带的「配图」抢着显示；以前挂好的图会自动迁移，不用重画。',
        ],
      },
      { title: '注意', items: ['本版有更新：装完托盘退出 DSH 重开，再按 Ctrl+F5 刷新界面。数据在 data/tavern-image/，更新不会动它。'] },
    ],
  },
  {
    version: '3.0.9',
    date: '2026-12-23',
    groups: [
      {
        title: '修复',
        items: [
          '和酒馆新版（3.7）自带的「本地生图」同时安装时，可能启动失败、控制台打不开的问题。',
        ],
      },
      { title: '注意', items: ['本版有更新：装完托盘退出 DSH 重开，再按 Ctrl+F5 刷新界面。数据在 data/tavern-image/，更新不会动它。'] },
    ],
  },
  {
    version: '3.0.8',
    date: '2026-12-22',
    groups: [
      {
        title: '首个公开版本 · 新增',
        items: [
          '在 DSH Tavern 自带的「本地生图」上重做：画谁按句算（可与视觉小说共享「这一句谁在台上」的名单）。',
          '每一步都能自己验证：规划模型实际收到的原文、返回的原文（可一键复制）、出图后工作流文字节点的原文。',
          'ComfyUI 工作流可视化编辑：在界面上改节点和参数（尺寸、步数、底模、LoRA 等）。',
          '槽位落点表：按「名字 → 节点 → 字段 → 没返回时写什么」逐行配；多个取图节点时可指定取哪个。',
          '本局新面孔自动建档：路人第二次出场还是同一张脸，可一键收进人物库。',
          '控制台「关于与更新」页：版本、检查更新、一键更新、同系列插件（视觉小说 / 酒馆配音）、数据位置。',
          '仓库根即插件根：可在「设置 → DSH Tavern → 插件」粘贴仓库地址安装，之后提示新版本点更新（只换代码，不动数据）。',
        ],
      },
      { title: '注意', items: ['本版有更新：装完托盘退出 DSH 重开，再按 Ctrl+F5 刷新界面。数据在 data/tavern-image/，更新不会动它。'] },
    ],
  },
]
