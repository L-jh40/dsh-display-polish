/**
 * dsh-display-polish —— DSH 0.1.5 新版显示框架内的读数插件（v0.4.0）。
 *
 * 设计约束（来自 0.1.5 槽位运行时源码）：
 *  - 注册表按 (id|key, priority) 去重，「priority 更低者渲染」；同一个 key 用 -1 即可接管。
 *  - 但每条条目的 renderSlot / renderSlotChain 只能渲染**自己 children 里声明过的槽**
 *    （slot 运行时 boundRenderSlot 会校验 entry.children[key]，否则抛 SlotOwnershipError，
 *     条目随即被 abdicate 回退到官方实现）。官方收尾条目已声明了 turnTail / assistant-actions，
 *    插件无法再声明同名 children，因此**不能**替换收尾条目本身。
 *
 * 于是本插件：
 *  1. conversation.composer.dock id='stats'（priority -1）：接管官方 StatsPills 单元格，
 *     外观逐字复刻新版 pill，内联分出「模型用时 / 工具调用用时 / 等待用户选择」，
 *     缓存命中率沿用官方计算方式（精确有理比较、部分命中绝不进位到 100），显示保留两位小数。
 *  2. conversation.chat.assistant-actions id='turn-cost'（list，纯新增）：
 *     在官方收尾操作行里渲染两枚 pill —— 「本轮用量（金额 元）」把官方用量与插件花费合并，
 *     以及「用时」。同时用 CSS 隐藏官方那两枚 pill，避免重复；
 *     官方产物链、收尾动作、反馈按钮全部保持原样（不再抢占 turnTail 链）。
 *
 * 0.2.0 踩过的坑（改动时务必保留这些兜底，别再退回旧写法）：
 *  A. primitives 的图标导出改名：Icon*16（1.5 版）→ Icon*Regular（16px）/ Icon*Medium。
 *     直接写 primitives.IconGaugeOutline16 会得到 undefined，React 在协调阶段抛
 *     「Element type is invalid」（压缩版 #130）——槽位条目随即被自己的错误边界摘掉，
 *     现象是「注册成功、连渲染函数都跑了，但整块静默消失、控制台里也看不到堆栈」。
 *     现在统一走 iconOf(...) 回退链，最后兜到自带内联 svg。
 *  B. safeRender 只挡得住「创建元素时」抛的错；子组件在渲染阶段抛的错会冒到槽位上。
 *     现在 safeRender 外面套了真正的 React 错误边界 PillBoundary，会报 error:<组件> 到宿主日志。
 *  C. 0.2.0 把官方用量 pill 和时间戳一起放进了 _actions > span._endInfo，旧规则只认
 *     _actions 的直接子元素，所以官方用量 pill 一直没被藏掉；插件 pill 的 order 也要改成
 *     「排在 _endInfo（时间块）之前」才是官方那个位置。
 *  D. 面板必须 createPortal 到 document.body：收尾操作行是 hover 才淡入的，
 *     面板挂在行里会跟着行一起变半透明（官方也是 portal + backdrop-filter）。
 *     面板底边固定贴在触发 pill 上方 PANEL_GAP，高度由 CSS 固定，工具链长度不影响高度。
 *  E. 对话栏下方那行的「模型 X」只显示到分钟（秒位会不停跳动），金额一律 4 位小数。
 *  F. 每轮「本轮用量」面板末尾追加「子工具调用」汇总：各 subTool 的次数 + 按次数分摊的金额 + 合计。
 *  C. assistant-actions 只给 { messageId }，且 useChat 在 0.2.0 查不到收尾节点是常态。
 *     轮次现在按「节点 location → data-turn-tail → 主机端 /api/balance/turns 的 messageIds 反查」取，
 *     并且组件永远先渲染那层 display:contents 的壳（否则 ref 为空，轮次永远回填不上）。
 */
window.__ModuleLoader__.load({
	id: "dsh-display-polish",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		let primitives = require("@deepseek-ai/dsh-client-ui-primitives");
		let reactDom = require("react-dom");
		const h = react.createElement;
		const Fragment = react.Fragment;
		/*
		 * 0.2.0 起 @deepseek-ai/dsh-client-ui-primitives 的图标导出改名：
		 * 旧的 Icon*16（1.5 版）→ Icon*Regular（16px）/ Icon*Medium。
		 * 直接写 primitives.IconGaugeOutline16（1.5 的名字）会拿到 undefined，React 在协调阶段抛
		 * 「Element type is invalid」——槽位条目随即被自己的错误边界摘掉，
		 * 表现就是「注册成功、渲染函数也跑了（props 有日志），但整块静默消失」。
		 * 这里按 16 → Regular → Medium 依次回退，全都没有时退到自带内联 svg，
		 * 保证「图标改名」永远不再是致命错误。
		 */
		const fallbackIcon = (props) => h("svg", {
			viewBox: "0 0 16 16",
			width: 14,
			height: 14,
			"aria-hidden": true,
			...props
		}, h("circle", {
			cx: 8,
			cy: 8,
			r: 6,
			fill: "none",
			stroke: "currentColor",
			strokeWidth: 1.2
		}));
		const iconOf = (...names) => {
			for (const name of names) {
				const value = primitives === void 0 || primitives === null ? void 0 : primitives[name];
				if (typeof value === "function" || typeof value === "object" && value !== null) return value;
			}
			return fallbackIcon;
		};
		const IconGauge = iconOf("IconGaugeOutline16", "IconGaugeOutlineRegular", "IconGaugeOutlineMedium");
		const IconClock = iconOf("IconClockOutline16", "IconClockOutlineRegular", "IconClockOutlineMedium");
		const IconDatabase = iconOf("IconDatabaseOutline16", "IconDatabaseOutlineRegular", "IconDatabaseOutlineMedium");
		/*
		 * 真正的 React 错误边界：safeRender 只能挡住「创建元素时」同步抛出的错误，
		 * 子组件在渲染/协调阶段抛的错会冒到槽位自己的边界上，整条条目被摘掉。
		 * （本轮事故就是这样：图标取到 undefined，条目静默退位，日志里一行都没有。）
		 */
		class PillBoundary extends react.Component {
			constructor(props) {
				super(props);
				this.state = { failed: false };
			}
			static getDerivedStateFromError() {
				return { failed: true };
			}
			componentDidCatch(error) {
				const label = this.props.label ?? "pill";
				report("error:" + label, String(error?.stack ?? error).slice(0, 300));
			}
			render() {
				return this.state.failed ? null : this.props.children;
			}
		}
		//#region 样式：官方 StatsPills / TurnUsagePanel / stat-dialog 同款（自有前缀）+ 两处官方覆盖
		const css = [
			".SSPv_pillsRoot{max-width:var(--dsh-chat-content-width);box-sizing:border-box;width:100%;padding:4px calc(var(--dsh-composer-side-clearance) + 16px) 0px;font-size:var(--dsh-content-font-size-secondary,13px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));justify-content:center;gap:12px;margin:0 auto;display:flex}",
			".SSPv_anchor{min-width:0;display:inline-flex}",
			".SSPv_pill{box-sizing:border-box;max-width:100%;color:var(--dsw-alias-label-tertiary);font:inherit;font-variant-numeric:tabular-nums;line-height:inherit;white-space:nowrap;background:0 0;border:none;border-radius:24px;align-items:center;gap:6px;padding:1px 8px;display:inline-flex}",
			".SSPv_pill svg{flex:none;width:14px;height:14px}",
			"button.SSPv_pill{cursor:pointer}",
			"button.SSPv_pill:hover,button.SSPv_pill[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}",
			".SSPv_pillLabel{min-width:0;overflow:hidden;display:flex;align-items:center}",
			".SSPv_pillGrow{min-width:0;overflow:hidden;text-overflow:ellipsis}",
			".SSPv_pillFixed{flex:none}",
			".SSPv_pillSep{color:var(--dsw-alias-separator-primary);margin:0 6px}",
			/*
			 * 面板：**不透明**、不做背景模糊。
			 * 官方菜单是 `--dsw-specific-menu` + `--dsw-menu-backdrop-filter: blur(40px)` 的玻璃质感，
			 * 但那个 blur 在「面板一出现」时要采样背后整块聊天区：实测同一份 111 步数据，
			 * 玻璃背景展开 83ms、不透明展开 17ms（并且窄面板 / 用时面板同样受益）。
			 * 用户也要求「不要做半透明面板」，所以这里用主题里的实色 --dsw-alias-bg-base。
			 */
			/*
			 * 面板：回到桌面端官方菜单那套「有质感」的材料 ——
			 * background 用官方菜单表面色（深色主题下是 #303136a3，压在聊天区上就是 ~#232324），
			 * 配官方 40px 背景模糊、prominent 阴影和描边；拿不到 token 时退回 #232324。
			 * 宽度压到 340：按步不再把工具塞进括号，工具另起一行，所以这么窄也不会折行。
			 */
			".SSPv_panel{z-index:1100;box-sizing:border-box;background:var(--dsw-specific-menu,#232324);-webkit-backdrop-filter:var(--dsw-menu-backdrop-filter,blur(40px) saturate(150%));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(40px) saturate(150%));width:max-content;min-width:min(260px,100vw - 24px);max-width:min(340px,100vw - 24px);max-height:min(calc(100vh - 24px),var(--SSPv-space,100vh));overflow-y:auto;overscroll-behavior:contain;box-shadow:var(--dsw-elevation-prominent,0 12px 40px #00000059);border:1px solid var(--dsw-alias-border-l2,#ffffff14);color:var(--dsw-alias-label-secondary);cursor:default;border-radius:12px;padding:14px;font-size:12px;line-height:18px;position:fixed;left:0;bottom:0;visibility:hidden}",
			/* 宽面板（每轮「本轮用量」）：固定高度，工具调用条数再多也不改变窗口高度，内部滚动。 */
			".SSPv_panelWide{min-width:min(300px,100vw - 24px);max-width:min(340px,100vw - 24px);height:min(60vh,480px)}",
			".SSPv_panelTitle{color:var(--dsw-alias-label-primary);justify-content:space-between;gap:16px;margin-bottom:8px;font-weight:500;display:flex}",
			".SSPv_panelTitleValue{font-variant-numeric:tabular-nums;white-space:nowrap}",
			".SSPv_panelTitleLabel{align-items:center;gap:6px;min-width:0;display:inline-flex}",
			".SSPv_panelTitleLabel svg{flex:none;width:14px;height:14px}",
			".SSPv_panelRule{border-top:.5px solid var(--dsw-alias-border-l2);margin-bottom:10px}",
			".SSPv_panelDetails{color:var(--dsw-alias-label-tertiary);grid-template-columns:minmax(96px,auto) minmax(0,1fr);gap:6px 16px;margin:0;display:grid}",
			".SSPv_panelDetails dt,.SSPv_panelDetails dd{min-width:0;margin:0}",
			".SSPv_panelDetails dd{color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;text-align:right}",
			".SSPv_panelDetails .SSPv_panelRoute{overflow-wrap:anywhere}",
			".SSPv_reasoning{color:var(--dsw-alias-label-tertiary);white-space:nowrap}",
			".SSPv_panelSub{margin-top:12px;border-top:.5px solid var(--dsw-alias-border-l2);padding-top:8px}",
			".SSPv_panelSubTitle{color:var(--dsw-alias-label-primary);margin-bottom:4px;font-weight:500}",
			".SSPv_panelSubLabel{color:var(--dsw-alias-label-tertiary);margin:6px 0 2px}",
			".SSPv_toolLine{font-variant-numeric:tabular-nums;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary)}",
			".SSPv_toolSub{padding-left:14px;font-variant-numeric:tabular-nums;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--dsw-alias-label-tertiary)}",
			".SSPv_subTotalLine{color:var(--dsw-alias-label-secondary);font-weight:500}",
			/*
			 * 按步明细：两列 grid —— 左列是「第N步 (金额，命中率):」，右列是工具。
			 * 两列在整个 .SSPv_steps 里共享宽度，所以所有步的冒号、工具名都对齐；
			 * 工具各自成行（block），第一个工具跟步头同一行，其余自动落到下一行且对齐到工具列。
			 * 数字用定宽 span 居中：`第`/`步` 对齐，2 位数正好填满。
			 */
			".SSPv_steps{grid-template-columns:max-content minmax(0,1fr);column-gap:0;row-gap:2px;margin-top:2px;display:grid}",
			".SSPv_stepNo{color:var(--dsw-alias-label-secondary);text-align:left;white-space:nowrap}",
			".SSPv_stepDigits{text-align:center;font-variant-numeric:tabular-nums;white-space:nowrap;display:inline-block}",
			".SSPv_stepBody{min-width:0}",
			".SSPv_stepHead{color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;white-space:nowrap}",
			".SSPv_stepToolsCol{color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;min-width:0}",
			".SSPv_stepToolLine{white-space:nowrap;overflow-wrap:anywhere}",
			/* 压缩标记：加粗、加深，和「缓存未命中」的命中率一样显眼。 */
			".SSPv_stepTag{color:var(--dsw-alias-label-primary);font-size:10px;font-weight:600;line-height:16px;white-space:nowrap}",
			/* 缓存未命中 / 压缩步的命中率：加粗 + 提到主文字色，方便一眼定位「哪几步把缓存打没了」。 */
			".SSPv_stepHitHot{color:var(--dsw-alias-label-primary);font-weight:600}",
			/* 工具名 + 次数整体不折行：过窄时在「、」之间换行，不会把「×1」掉到下一行。 */
			".SSPv_stepTool{white-space:nowrap;display:inline-block}",
			/* 弹层底部工具行：左边「原始数据」，右边语言切换，字号小、无边框，不起眼。 */
			".SSPv_footer{margin-top:10px;padding-top:8px;border-top:.5px solid var(--dsw-alias-border-l2);justify-content:space-between;align-items:center;gap:12px;display:flex}",
			".SSPv_ghostButton{color:var(--dsw-alias-label-tertiary);font:inherit;font-size:11px;cursor:pointer;background:0 0;border:0;padding:0;text-decoration:underline;text-underline-offset:2px}",
			".SSPv_ghostButton:hover{color:var(--dsw-alias-label-secondary)}",
			".SSPv_lang{color:var(--dsw-alias-label-tertiary);align-items:center;gap:2px;font-size:11px;display:inline-flex}",
			".SSPv_langButton{color:inherit;font:inherit;font-size:11px;cursor:pointer;background:0 0;border:0;border-radius:4px;padding:1px 4px}",
			".SSPv_langButton[data-active=true]{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}",
			/* 「原始数据」展开区：不是 JSON，而是整理过的按步 token 桶（未缓存 · 缓存读 · 缓存写 · 输出）。 */
			".SSPv_rawBox{color:var(--dsw-alias-label-tertiary);border:.5px solid var(--dsw-alias-border-l2);border-radius:6px;max-height:220px;margin:8px 0 0;padding:8px;overflow:auto}",
			".SSPv_ctxTotal{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;margin-top:2px}",
			/*
			 * 逐次失效：与按步明细同一种两列结构 —— 第一列 `第N步`（数字定宽居中，1 位/2 位对齐），
			 * 第二列先放 `(失效P%，额外C元)：`，下一行接着放 `原因，tokens tok`。
			 * 冒号后换行（用户要求），第二列因此自然缩进到括号下方。
			 */
			".SSPv_ctxEvents{grid-template-columns:max-content minmax(0,1fr);row-gap:3px;margin-top:4px;display:grid}",
			".SSPv_ctxStep{color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;white-space:nowrap}",
			".SSPv_ctxBody{min-width:0;font-variant-numeric:tabular-nums}",
			".SSPv_ctxEventHead{color:var(--dsw-alias-label-secondary);white-space:nowrap;padding-left:.3em}",
			".SSPv_ctxEventDetail{color:var(--dsw-alias-label-tertiary);padding-left:.3em}",
			".SSPv_ctxNote{color:var(--dsw-alias-label-tertiary);margin-top:4px;grid-column:1/-1}",
			".SSPv_root{min-width:0;display:inline-flex}",
			".SSPv_root+.SSPv_root{margin-left:-6px}",
			".SSPv_trigger{min-width:0;height:calc(28px + var(--dsh-content-font-delta,0px));color:var(--dsw-alias-label-tertiary);font-size:var(--dsh-content-font-size-secondary,13px);font-variant-numeric:tabular-nums;line-height:calc(24px + var(--dsh-content-font-delta,0px));white-space:nowrap;cursor:pointer;background:0 0;border:none;border-radius:28px;align-items:center;gap:4px;padding:6px 8px;display:inline-flex}",
			".SSPv_trigger svg{width:calc(15px + var(--dsh-content-font-delta,0px));height:calc(15px + var(--dsh-content-font-delta,0px));flex:none}",
			".SSPv_trigger:hover,.SSPv_trigger[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}",
			".SSPv_triggerLabel{text-overflow:ellipsis;min-width:0;overflow:hidden}",
			"@media (width<=560px){.SSPv_trigger .SSPv_triggerLabel{display:none}.SSPv_trigger{width:calc(28px + var(--dsh-content-font-delta,0px));justify-content:center;padding:6px}.SSPv_root+.SSPv_root{margin-left:0}}",
			/*
			 * 覆盖一：隐藏官方收尾操作行里的两枚 pill（本轮用量 / 本轮用时），改由本插件渲染合并版。
			 * 注意：槽位内容外面还有一层 <div data-slot=... style="display:contents"> 包装，
			 * 因此不能用「> span.SSPv_root」判断自己的 pill 是否存在（上一版就是这么失效的）。
			 * 主规则依赖插件挂载时给操作行打上的 data-statsline-turn-pills 标记：
			 * 只有插件 pill 真的渲染出来才隐藏官方 pill，万一插件没生效官方显示照旧。
			 * :has() 那条单独成规则，浏览器不支持时只会丢掉它自己。
			 */
			"[data-turn-tail] div[class$='_actions'][data-statsline-turn-pills] > span[class$='_root']:not(.SSPv_root){display:none!important}",
			/*
			 * 0.2.0 把官方用量 pill 和时间戳一起塞进了 _actions > span._endInfo，
			 * 上面那条「只认直接子元素」的规则再也匹配不到它 —— 于是官方用量 pill 一直留在页面上。
			 * 这两条按 endInfo 内部匹配（endInfo 里只有官方用量 pill 是 span._root，时间戳是 span._timeEnd）。
			 */
			"[data-turn-tail] div[class$='_actions'][data-statsline-turn-pills] span[class$='_endInfo'] > span[class$='_root']:not(.SSPv_root){display:none!important}",
			"[data-turn-tail] div[class$='_actions']:has([data-slot='conversation.chat.assistant-actions'] span.SSPv_root) span[class$='_endInfo'] > span[class$='_root']:not(.SSPv_root){display:none!important}",
			/* 排序：本插件 pill 紧贴在「时间 / 收尾信息块」左边，占官方用量 pill 原来的位置。 */
			"[data-turn-tail] div[class$='_actions'] [data-slot='conversation.chat.assistant-actions'] span.SSPv_root{order:1}",
			"[data-turn-tail] div[class$='_actions'] > span[class$='_endInfo']{order:2}",
			/*
			 * 覆盖二：官方产物文件卡片的「总结」原本是单行省略号（white-space:nowrap + ellipsis），
			 * 这里取消截断，完整折行显示（卡片高度自适应）。用「类名后缀」匹配，避免绑定构建哈希。
			 * 注意官方还会用正则剥掉描述**末尾的整段括号**（cardDescription），所以 present 的
			 * 说明不要以括号结尾，否则那一段永远看不到。
			 */
			"[data-presented-file]{height:auto;min-height:60px}",
			"[data-presented-file] span[class$='_description']{display:block;white-space:normal;overflow:visible;text-overflow:clip;-webkit-line-clamp:unset;line-clamp:unset}",
		].join("");
		const tagId = "dsh-display-polish/StatsPills.module.css";
		if (typeof document !== "undefined" && document.querySelector("style[data-plugin-css=" + JSON.stringify(tagId) + "]") === null) {
			const tag = document.createElement("style");
			tag.dataset.plugin = "dsh-display-polish";
			tag.dataset.pluginCss = tagId;
			tag.textContent = css;
			document.head.appendChild(tag);
		}
		const cls = {
			pillsRoot: "SSPv_pillsRoot",
			anchor: "SSPv_anchor",
			pill: "SSPv_pill",
			pillLabel: "SSPv_pillLabel",
			pillGrow: "SSPv_pillGrow",
			pillFixed: "SSPv_pillFixed",
			pillSep: "SSPv_pillSep",
			panel: "SSPv_panel",
			panelWide: "SSPv_panelWide",
			panelTitle: "SSPv_panelTitle",
			panelTitleValue: "SSPv_panelTitleValue",
			panelTitleLabel: "SSPv_panelTitleLabel",
			panelRule: "SSPv_panelRule",
			panelDetails: "SSPv_panelDetails",
			panelRoute: "SSPv_panelRoute",
			reasoning: "SSPv_reasoning",
			panelSub: "SSPv_panelSub",
			panelSubTitle: "SSPv_panelSubTitle",
			panelSubLabel: "SSPv_panelSubLabel",
			toolLine: "SSPv_toolLine",
			toolSub: "SSPv_toolSub",
			subTotalLine: "SSPv_subTotalLine",
			steps: "SSPv_steps",
			stepNo: "SSPv_stepNo",
			stepDigits: "SSPv_stepDigits",
			stepBody: "SSPv_stepBody",
			stepTools: "SSPv_stepTools",
			stepToolsCol: "SSPv_stepToolsCol",
			stepToolLine: "SSPv_stepToolLine",
			stepTag: "SSPv_stepTag",
			stepHitHot: "SSPv_stepHitHot",
			stepHead: "SSPv_stepHead",
			stepTool: "SSPv_stepTool",
			stepTokens: "SSPv_stepTokens",
			footer: "SSPv_footer",
			ghostButton: "SSPv_ghostButton",
			lang: "SSPv_lang",
			langButton: "SSPv_langButton",
			raw: "SSPv_rawBox",
			ctxTotal: "SSPv_ctxTotal",
			ctxEvents: "SSPv_ctxEvents",
			ctxStep: "SSPv_ctxStep",
			ctxBody: "SSPv_ctxBody",
			ctxEventHead: "SSPv_ctxEventHead",
			ctxEventDetail: "SSPv_ctxEventDetail",
			ctxNote: "SSPv_ctxNote",
			root: "SSPv_root",
			trigger: "SSPv_trigger",
			triggerLabel: "SSPv_triggerLabel",
		};
		//#endregion
		//#region 字典（金额单位统一「元」）
		const NS = "statsline";
		const zh = {
			"number.groupSeparator": ",",
			"number.thousand": "{value}K",
			"number.million": "{value}M",
			"stats.counts": "{turns} 轮 {steps} 步",
			"stats.llmShort": "模型 {duration}",
			"stats.toolShort": "工具 {duration}",
			"stats.waitShort": "等待 {duration}",
			"stats.cacheHit": "缓存命中 {percent}%",
			"stats.cacheHitLabel": "缓存命中率",
			"stats.provider": "提供方",
			"stats.model": "模型",
			"stats.dialog.title": "会话统计",
			"stats.dialog.usageTitle": "Token 用量",
			"stats.dialog.llmTime": "模型用时",
			"stats.dialog.toolTime": "工具调用用时",
			"stats.dialog.ttft": "首 token 平均（TTFT）",
			"stats.dialog.speed": "输出速度（TPS）",
			"stats.waitUser": "等待用户选择",
			"stats.askWait": "询问用时",
			"stats.turnUsageTitle": "本轮用量",
			"stats.turnUsageTitleCost": "本轮用量（{cost} 元）",
			"stats.turnUsageTrigger": "本轮 {cost} 元",
			"stats.reasoningLabel": "推理输出（{cost} 元）",
			"stats.reasoningLabelPlain": "推理输出",
			"stats.timeOther": "其他",
			"stats.withCost": "{label}（{cost} 元）",
			"stats.toolTotal": "工具调用所在步花费（{amount} 元）",
			"stats.toolPerTool": "按工具",
			"stats.toolPerStep": "按步",
			"stats.toolSummary": "{name} ×{count} → {amount} 元",
			"stats.toolStep": "第{step}步（{amount} 元）：{tools}",
			"stats.stepNo": "第{step}步",
			"stats.stepNoPrefix": "第",
			"stats.stepNoSuffix": "步",
			"stats.stepHeadOpen": " (",
			"stats.stepHeadClose": ")",
			"stats.stepCostPart": "{cost} 元",
			"stats.stepHitPart": "{hit}%",
			"stats.stepCompacted": "上下文压缩",
			"stats.stepTools": "：{tools}",
			"stats.stepTokens": "未缓存 {uncached} · 缓存读 {cacheRead} · 缓存写 {cacheWrite} · 输出 {output}",
			"stats.stepLoss": "失效 {tokens} tok",
			"stats.stepLossNone": "失效 -",
			"stats.rawNoBuckets": "（这一步没有 4 桶数据）",
			"stats.partSep": "，",
			"stats.listSep": "、",
			"stats.contextTitle": "上下文缓存",
			"stats.contextTotal": "总额外花费 {cost} 元",
			"stats.contextTotalUnknown": "总额外花费 -",
			"stats.ctxEventHead": "(失效{pct}%，额外{cost}元)：",
			"stats.ctxEventDetail": "{reason}，{tokens} tok",
			"stats.reasonEvicted": "缓存回收",
			"stats.reasonRewrite": "前缀改写",
			"stats.reasonCompact": "前缀改写（压缩）",
			"stats.reasonModel": "模型/模式变更",
			"stats.reasonTools": "工具改动",
			"stats.reasonContext": "上下文注入",
			"stats.contextNote": "注：失效 tok = 上一步「未缓存+缓存读+输出」− 本步缓存读；正常一步会差 0–3 块（最多 255 tok），只列 >255 的失效；压缩步按压缩后实际输入计。原因按主机端指纹判定：请求头的 config（模型/模式）、tools（工具）和 system message（上下文注入）；拿不到时退回「全失效=缓存回收、部分失效=前缀改写」。",
			"stats.rawShow": "原始数据",
			"stats.rawHide": "收起原始数据",
			"stats.langLabel": "界面语言",
			"stats.langZh": "中",
			"stats.langEn": "EN",
			"stats.toolSubTitle": "子工具调用（分摊）",
			"stats.toolSubPerTool": "按子工具",
			"stats.toolSubSummary": "{name} ×{count} → {amount} 元",
			"stats.toolSubTotal": "合计 {count} 次 → {amount} 元",
			"stats.subToolNote": "注：子工具只统计 run_code 内部的调用；直接调用的步只算在「按工具」里，所以合计通常更小，两者不能相加。",
			"stats.costNote": "注：金额 = 该步模型请求花费（按调用次数平均分摊给各子工具）",
			"duration.minutesOnly": "{minutes}分",
			"duration.compactSeconds": "{seconds}秒",
			"duration.compactMinutes": "{minutes}分{seconds}秒",
			"duration.seconds": "{seconds}秒",
			"duration.minutes": "{minutes}分{seconds}秒",
			"message.tokensPerSecond": "{tps} tok/s",
			"message.ranFor": "用时 {duration}",
			"message.ranInterrupted": "用时（中断） {duration}",
			"stats.turnTimeInterrupted": "本轮用时（已中断）",
			"message.turnUsage.title": "本轮用量",
			"message.turnUsage.count": "{count} tok",
			"message.turnUsage.cacheHit": "缓存命中",
			"message.turnUsage.input": "未缓存输入",
			"message.turnUsage.cacheRead": "缓存输入",
			"message.turnUsage.cacheWrite": "缓存写入",
			"message.turnUsage.output": "输出",
			"message.turnUsage.reasoning": "（其中推理 {tokens}）",
			"message.turnTime.title": "本轮用时和速度",
			"message.turnTime.duration": "本轮总用时",
			"message.turnTime.speed": "输出速度（TPS）",
			"message.turnTime.ttft": "首 token 用时（TTFT）",
		};
		const en = {
			"number.groupSeparator": ",",
			"number.thousand": "{value}K",
			"number.million": "{value}M",
			"stats.counts": "{turns} turns {steps} steps",
			"stats.llmShort": "Model {duration}",
			"stats.toolShort": "Tools {duration}",
			"stats.waitShort": "Wait {duration}",
			"stats.cacheHit": "Cache hit {percent}%",
			"stats.cacheHitLabel": "Cache hit rate",
			"stats.provider": "Provider",
			"stats.model": "Model",
			"stats.dialog.title": "Session statistics",
			"stats.dialog.usageTitle": "Token usage",
			"stats.dialog.llmTime": "LLM time",
			"stats.dialog.toolTime": "Tool time",
			"stats.dialog.ttft": "Avg time to first token (TTFT)",
			"stats.dialog.speed": "Tokens per second (TPS)",
			"stats.waitUser": "Wait for user",
			"stats.askWait": "Ask wait",
			"stats.turnUsageTitle": "Turn usage",
			"stats.turnUsageTitleCost": "Turn usage ({cost} CNY)",
			"stats.turnUsageTrigger": "Turn {cost} CNY",
			"stats.reasoningLabel": "Reasoning output ({cost} CNY)",
			"stats.reasoningLabelPlain": "Reasoning output",
			"stats.timeOther": "Other",
			"stats.withCost": "{label} ({cost} CNY)",
			"stats.toolTotal": "Step cost where tools ran ({amount} CNY)",
			"stats.toolPerTool": "By tool",
			"stats.toolPerStep": "By step",
			"stats.toolSummary": "{name} ×{count} → ¥{amount}",
			"stats.toolStep": "step {step} (¥{amount}): {tools}",
			"stats.stepNo": "Step {step}",
			"stats.stepNoPrefix": "Step ",
			"stats.stepNoSuffix": "",
			"stats.stepHeadOpen": " (",
			"stats.stepHeadClose": ")",
			"stats.stepCostPart": "{cost} CNY",
			"stats.stepHitPart": "{hit}%",
			"stats.stepCompacted": "compacted",
			"stats.stepTools": ": {tools}",
			"stats.stepTokens": "uncached {uncached} · cache read {cacheRead} · cache write {cacheWrite} · output {output}",
			"stats.stepLoss": "miss {tokens} tok",
			"stats.stepLossNone": "miss -",
			"stats.rawNoBuckets": "(no per-step buckets)",
			"stats.partSep": ", ",
			"stats.listSep": ", ",
			"stats.contextTitle": "Context cache",
			"stats.contextTotal": "Extra cost {cost} CNY",
			"stats.contextTotalUnknown": "Extra cost -",
			"stats.ctxEventHead": "(miss {pct}%, extra {cost} CNY):",
			"stats.ctxEventDetail": "{reason}, {tokens} tok",
			"stats.reasonEvicted": "cache evicted",
			"stats.reasonRewrite": "prefix rewritten",
			"stats.reasonCompact": "prefix rewritten (compacted)",
			"stats.reasonModel": "model/mode changed",
			"stats.reasonTools": "tool schema changed",
			"stats.reasonContext": "context injected",
			"stats.contextNote": "Note: miss tok = previous step uncached+cache-read+output − this step cache read; a normal step misses 0–3 blocks (up to 255 tok) and only misses over 255 tok are listed; compacted steps count only what was actually re-sent. The reason uses the host-side fingerprints: request-header config (model/mode), tools, and the system message (context injection); otherwise it falls back to full miss = evicted / partial = rewritten.",
			"stats.rawShow": "Raw data",
			"stats.rawHide": "Hide raw data",
			"stats.langLabel": "UI language",
			"stats.langZh": "中",
			"stats.langEn": "EN",
			"stats.toolSubTitle": "Sub-tool calls (apportioned)",
			"stats.toolSubPerTool": "By sub-tool",
			"stats.toolSubSummary": "{name} ×{count} → ¥{amount}",
			"stats.toolSubTotal": "{count} calls → ¥{amount}",
			"stats.subToolNote": "Note: sub-tools only count calls made inside run_code; steps that called tools directly are counted only under “By tool”, so this total is usually smaller — the two must not be added.",
			"duration.minutesOnly": "{minutes}m",
			"duration.compactSeconds": "{seconds}s",
			"duration.compactMinutes": "{minutes}m{seconds}s",
			"duration.seconds": "{seconds}s",
			"duration.minutes": "{minutes}m{seconds}s",
			"message.tokensPerSecond": "{tps} tok/s",
			"message.ranFor": "Ran for {duration}",
			"message.ranInterrupted": "Ran for {duration} (interrupted)",
			"stats.turnTimeInterrupted": "Turn time (interrupted)",
			"message.turnUsage.title": "Turn usage",
			"message.turnUsage.count": "{count} tok",
			"message.turnUsage.cacheHit": "Cache hit",
			"message.turnUsage.input": "Uncached input",
			"message.turnUsage.cacheRead": "Cached input",
			"message.turnUsage.cacheWrite": "Cache write",
			"message.turnUsage.output": "Output",
			"message.turnUsage.reasoning": " ({tokens} reasoning)",
			"message.turnTime.title": "Turn time and speed",
			"message.turnTime.duration": "Total run time",
			"message.turnTime.speed": "Tokens per second (TPS)",
			"message.turnTime.ttft": "Time to first token (TTFT)",
		};
		//#endregion
		//#region 界面语言（插件自带，默认中文，与 DSH 全局语言解耦）
		/*
		 * DSH 的 t 来自宿主 locale：宿主是英文时，弹层里连「第9步」都会变成 step 9，
		 * 而且用户没法在插件内部切回来。这里改成插件自带一套语言：
		 *  - 默认中文，选择存 localStorage（dsh-display-polish:lang）；
		 *  - 弹层底部有一个不起眼的「中 / EN」，改了立刻重渲染所有 pill 与弹层。
		 */
		const LANG_KEY = "dsh-display-polish:lang";
		const readStoredLang = () => {
			try {
				return localStorage.getItem(LANG_KEY) === "en" ? "en" : "zh";
			} catch {
				return "zh";
			}
		};
		let pluginLang = readStoredLang();
		const langListeners = new Set();
		function setPluginLang(next) {
			pluginLang = next === "en" ? "en" : "zh";
			try {
				localStorage.setItem(LANG_KEY, pluginLang);
			} catch {}
			for (const listener of [...langListeners]) {
				try {
					listener(pluginLang);
				} catch {}
			}
		}
		function usePluginLang() {
			const [lang, setLang] = react.useState(pluginLang);
			react.useEffect(() => {
				langListeners.add(setLang);
				setLang(pluginLang);
				return () => {
					langListeners.delete(setLang);
				};
			}, []);
			return lang;
		}
		function translate(lang, key, params) {
			const dict = lang === "en" ? en : zh;
			let text = typeof dict[key] === "string" ? dict[key] : typeof zh[key] === "string" ? zh[key] : key;
			if (params !== void 0 && params !== null) for (const name of Object.keys(params)) text = text.split("{" + name + "}").join(String(params[name]));
			return text;
		}
		/** 组件里用的翻译函数：跟随插件自己的界面语言，不跟 DSH 全局语言走。 */
		function useTranslate() {
			const lang = usePluginLang();
			return react.useMemo(() => (key, params) => translate(lang, key, params), [lang]);
		}
		/*
		 * 工具名在中文界面下的显示名，口径与 DSH 自己的 `tool.title.*` 一致
		 * （dsh-client-ui-tool 的 TOOL_TITLE_KEYS / TOOL_VARIANTS，0.5.5 补齐 cordis_* / session_* / job_* 等）。
		 * 保持既有约定：grep/glob/present 用 DSH 字典里的描述性名字；pwsh 这类命令工具保留原名。
		 */
		const TOOL_NAME_ZH = {
			read: "读取",
			read_image: "读取图片",
			write: "写入",
			edit: "编辑",
			apply_patch: "应用补丁",
			grep: "搜索文件内容",
			glob: "查找文件",
			web_search: "网页搜索",
			web_fetch: "网页获取",
			present: "交付文件",
			todo_write: "更新任务清单",
			ask_user_question: "提问",
			skill: "加载技能",
			run_code: "运行代码",
			create_goal: "创建目标",
			get_goal: "查看目标",
			update_goal: "更新目标",
			schedule_create: "创建自动化任务",
			schedule_list: "查看自动化任务",
			schedule_view: "查看自动化任务详情",
			schedule_edit: "编辑自动化任务",
			schedule_delete: "删除自动化任务",
			schedule_update: "修改自动化任务",
			subagent: "创建子智能体",
			subagent_fork: "派生子智能体",
			list_agents: "查看子智能体",
			send_message: "发送消息",
			interrupt_agent: "中断智能体",
			list_subagent_models: "查看可用模型",
			job_list: "查看后台任务",
			job_output: "读取任务输出",
			job_kill: "取消后台任务",
			workflow: "运行工作流",
			ralph: "运行循环工作流",
			lsp: "查询代码符号",
			spawn_teammate: "创建队友",
			team_task_create: "创建团队任务",
			team_task_get: "读取团队任务",
			team_task_update: "更新团队任务",
			team_task_list: "查看团队任务",
			wait_agent: "等待消息",
			session_event_read: "读取事件",
			session_event_search: "搜索事件",
			session_event_trace: "追踪事件",
			session_search: "搜索会话",
			session_trace: "追踪会话",
			terminal_open: "创建终端",
			terminal_read: "读取终端",
			terminal_list: "查看终端",
			terminal_signal: "发送终端信号",
			terminal_close: "关闭终端",
			cordis_package_inspect: "查询 Cordis 环境",
			cordis_runtime_inspect: "查询 Cordis 环境",
			cordis_run: "运行 Cordis 插件",
			cordis_stop: "停止 Cordis 插件",
			cordis_undefine: "移除 Cordis 插件",
			cordis_inspect_list: "检查提供方",
			cordis_inspect_query: "查询运行时",
			cordis_inspect_self: "检查动态插件"
		};
		/** 工具显示名：中文界面用 DSH 同款译名，其余原样（pwsh 等）。 */
		function toolLabel(name, lang) {
			if (typeof name !== "string" || name.length === 0) return String(name ?? "");
			if (lang === "en") return name;
			return TOOL_NAME_ZH[name] ?? name;
		}
		//#endregion
		//#region 官方口径的换算（缓存命中率、token、时长）
		function formatTokens(value, t) {
			const scaled = (candidate) => candidate >= 100 ? String(Math.round(candidate)) : String(Math.round(candidate * 10) / 10);
			if (value < 1e3) return String(value);
			if (value < 1e6) return t("number.thousand", { value: scaled(value / 1e3) });
			return t("number.million", { value: scaled(value / 1e6) });
		}
		function formatExactTokens(value, t) {
			const digits = String(value);
			const groups = [];
			for (let end = digits.length; end > 0; end -= 3) groups.unshift(digits.slice(Math.max(0, end - 3), end));
			return groups.join(t("number.groupSeparator"));
		}
		function formatDuration(ms, t) {
			const s = ms / 1e3;
			if (s < 60) return t("duration.compactSeconds", { seconds: Math.round(s * 10) / 10 });
			const whole = Math.round(s);
			return t("duration.compactMinutes", {
				minutes: Math.floor(whole / 60),
				seconds: whole % 60
			});
		}
		/**
		 * 只到分钟的时长：对话栏下方那行的「模型 X」用它。
		 * 秒位会因为流式输出不停跳动，让整行 pill 的宽度一直变；显示到分钟就稳定了（不足 1 分按 1 分算）。
		 */
		function formatMinuteSpan(ms, t) {
			const minutes = Math.max(1, Math.floor(Math.max(0, ms) / 6e4));
			return t("duration.minutesOnly", { minutes });
		}
		function formatRunDuration(ms, t) {
			const total = Math.max(0, Math.floor(ms / 1e3));
			const minutes = Math.floor(total / 60);
			const seconds = total % 60;
			return minutes > 0 ? t("duration.minutes", {
				minutes,
				seconds: String(seconds).padStart(2, "0")
			}) : t("duration.seconds", { seconds });
		}
		function formatLatencySeconds(ms) {
			const s = Math.max(0, ms) / 1e3;
			return s < 10 ? String(Math.round(s * 10) / 10) : String(Math.round(s));
		}
		function formatTokensPerSecond(tps) {
			const clamped = Math.max(0, tps);
			return clamped >= 10 ? String(Math.round(clamped)) : String(Math.round(clamped * 10) / 10);
		}
		/** 百分比单位刻度：两位小数时 1% = 100 单位。 */
		function percentScale(decimalPlaces) {
			return Math.pow(10, decimalPlaces) * 100;
		}
		/** 官方算法：把缓存读取占比四舍五入到精确百分比单位（正半数进位，纯整数运算）。 */
		function roundedPercentUnits(cacheReadTokens, denominator, decimalPlaces) {
			const scale = percentScale(decimalPlaces);
			const doubledScale = scale * 2;
			const denominatorQuotient = Math.floor(denominator / doubledScale);
			const denominatorRemainder = denominator % doubledScale;
			let lower = 0;
			let upper = scale;
			while (lower < upper) {
				const candidate = Math.floor((lower + upper + 1) / 2);
				const factor = candidate * 2 - 1;
				if (cacheReadTokens >= factor * denominatorQuotient + Math.ceil(factor * denominatorRemainder / doubledScale)) lower = candidate;
				else upper = candidate - 1;
			}
			return lower;
		}
		/** 定长小数输出（两位小数时恒补零，如 99.00 / 99.90）。 */
		function displayPercentUnits(units, decimalPlaces) {
			const scale = Math.pow(10, decimalPlaces);
			const whole = Math.floor(units / scale);
			const fraction = units % scale;
			if (decimalPlaces === 0) return String(whole);
			return whole + "." + String(fraction).padStart(decimalPlaces, "0");
		}
		/**
		 * 官方口径的缓存命中率，默认保留两位小数。
		 * 计算方式与官方 formatCacheHitPercent 完全一致：整数域精确比较；
		 * 一旦两位小数会把「部分命中」进位成 100.00，就退到官方那套自动加精度的写法
		 * （如 99.9999），绝不让部分命中显示成 100。
		 */
		function formatCacheHitPercent(cacheReadTokens, promptTokens, decimalPlaces = 2) {
			if (!(promptTokens > 0)) return null;
			/*
			 * 防御：投影里的 totalTokens 偶尔会和 cacheRead 对不上（流式/换投影的瞬间见过 cacheRead > prompt）。
			 * 以前 miss 会算成负数，下面的 `while (scaledDoubleGap <= denominatorTens)` 就**死循环**——
			 * 表现是整个页面卡死（不是掉帧）。这里先把 cacheRead 夹进 [0, prompt]，miss 保证非负。
			 */
			const readTokens = Math.max(0, Math.min(cacheReadTokens, promptTokens));
			const missedInputTokens = promptTokens - readTokens;
			/*
			 * 100% 不写小数，但前面补 decimalPlaces 个半角空格把宽度补回来（「  100%」与「99.90%」等宽），
			 * 这样同一列/同一行里的百分比仍然对齐 —— 用户要求。
			 */
			if (missedInputTokens === 0) return " ".repeat(Math.max(0, decimalPlaces)) + "100";
			const roundedUnits = roundedPercentUnits(readTokens, promptTokens, decimalPlaces);
			if (roundedUnits < percentScale(decimalPlaces)) return displayPercentUnits(roundedUnits, decimalPlaces);
			let distinguishingPlaces = 1;
			let scaledDoubleGap = missedInputTokens * 200;
			const denominatorTens = Math.floor(promptTokens / 10);
			/* 兜底：正常情况下 1~3 次就跳出；加了 guard 之后即使出现意外数值也不会挂住渲染线程。 */
			let guard = 0;
			while (scaledDoubleGap <= denominatorTens && guard < 64) {
				scaledDoubleGap *= 10;
				distinguishingPlaces += 1;
				guard += 1;
			}
			const denominatorOnes = promptTokens % 10;
			let roundedLoss = 5;
			for (let loss = 1; loss < 5; loss += 1) {
				const factor = loss * 2 + 1;
				const threshold = factor * denominatorTens + Math.floor(factor * denominatorOnes / 10);
				if (scaledDoubleGap <= threshold) {
					roundedLoss = loss;
					break;
				}
			}
			return "99." + "9".repeat(distinguishingPlaces - 1) + String(10 - roundedLoss);
		}
		function billedInputTokens(usage) {
			return usage.uncachedInputTokens + usage.cacheReadTokens + (usage.cacheWriteTokens ?? 0);
		}
		function sessionCacheHitPercent(usage) {
			return formatCacheHitPercent(usage.cacheReadTokens, billedInputTokens(usage), 2);
		}
		function turnCacheHitPercent(usage) {
			if (usage === void 0 || usage === null || usage.cacheReadTokens === void 0 || usage.totalTokens === void 0) return null;
			return formatCacheHitPercent(usage.cacheReadTokens, usage.totalTokens - usage.outputTokens, 2);
		}
		function fmt4(n) {
			const value = typeof n === "number" && Number.isFinite(n) ? n : 0;
			return value.toLocaleString(undefined, {
				minimumFractionDigits: 4,
				maximumFractionDigits: 4
			});
		}
		function usageOutputTokens(usage) {
			if (typeof usage !== "object" || usage === null) return null;
			const value = usage.outputTokens;
			return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
		}
		function assistantStepReading(node) {
			const timing = node.timing;
			return {
				ttftMs: timing !== void 0 && timing.stepStartTime !== null && timing.firstTokenTime !== null ? Math.max(0, timing.firstTokenTime - timing.stepStartTime) : null,
				decodeMs: timing !== void 0 && timing.firstTokenTime !== null ? Math.max(0, timing.completedTime - timing.firstTokenTime) : null,
				outputTokens: usageOutputTokens(node.usage)
			};
		}
		function deriveStats(nodes) {
			const turns = new Set();
			let steps = 0;
			let llmMs = 0;
			let toolMs = 0;
			let ttftMs = 0;
			let ttftSteps = 0;
			let decodeMs = 0;
			let decodeTokens = 0;
			for (const node of nodes) {
				if (node.kind === "tool-result") {
					if (node.callTime !== null) toolMs += Math.max(0, node.time - node.callTime);
					continue;
				}
				if (node.kind !== "assistant") continue;
				turns.add(node.turn);
				steps += 1;
				if (node.timing !== void 0 && node.timing.stepStartTime !== null) llmMs += Math.max(0, node.timing.completedTime - node.timing.stepStartTime);
				const reading = assistantStepReading(node);
				if (reading.ttftMs !== null) {
					ttftMs += reading.ttftMs;
					ttftSteps += 1;
				}
				if (reading.decodeMs !== null && reading.outputTokens !== null) {
					decodeMs += reading.decodeMs;
					decodeTokens += reading.outputTokens;
				}
			}
			return {
				turns: turns.size,
				steps,
				llmMs,
				toolMs,
				ttftMs,
				ttftSteps,
				decodeMs,
				decodeTokens
			};
		}
		//#endregion
		//#region 弹层底座（官方 stat-dialog 同款 + 可滚动 + 视口钳制）
		const PANEL_MARGIN = 12;
		/** 面板底边与触发 pill 之间的间距（官方 useAnchoredPosition side:"top" 的同款语义）。 */
		const PANEL_GAP = 8;
		/** 面板最大宽度（宽面板 = 本轮用量，窄面板 = 会话统计 / 用时 / Token 用量）。 */
		const PANEL_MAX_WIDE = 340;
		const PANEL_MAX_NARROW = 340;
		/**
		 * 弹层的开关、锚点与定位。
		 *
		 * 定位方式是「左下角锚定」：left = 触发 pill 的左边缘，bottom = 视口底 − pill 顶边 + 间距。
		 * 这样**不需要读面板自己的宽高**（以前的实现要量宽度探针 + offsetHeight → 每次都强制一次全页重排），
		 * 面板第一次渲染就已经在正确位置，不再有「先隐藏 → 量 → setState → 再渲染」的第二次提交。
		 * 空间不够时用 CSS 变量 --SSPv-space 限制 max-height，仍然保持在 pill 上方。
		 */
		function useStatDialog(controlled) {
			const [ownOpen, setOwnOpen] = react.useState(false);
			const open = controlled !== void 0 && controlled !== null && controlled.open !== void 0 ? controlled.open : ownOpen;
			const setOpen = controlled !== void 0 && controlled !== null && typeof controlled.setOpen === "function" ? controlled.setOpen : setOwnOpen;
			const rootRef = react.useRef(null);
			const panelRef = react.useRef(null);
			const openedAt = react.useRef(0);
			const label = controlled !== void 0 && controlled !== null && typeof controlled.label === "string" ? controlled.label : "panel";
			/* 触发按钮统一走这个：记一下时刻（诊断用），然后翻转开关。 */
			const toggle = () => {
				openedAt.current = performance.now();
				setOpen(!open);
			};
			react.useLayoutEffect(() => {
				if (!open) return;
				const anchor = rootRef.current;
				const panel = panelRef.current;
				if (anchor === null || panel === null) return;
				/*
				 * 只读「锚点」的 rect（pill 早就在 DOM 里，读它不会引起面板自身重排），
				 * 位置直接写 style，不走 state —— 面板只渲染一次、只布局一次。
				 */
				const place = () => {
					const rect = anchor.getBoundingClientRect();
					const maxWidth = panel.classList.contains(cls.panelWide) ? PANEL_MAX_WIDE : PANEL_MAX_NARROW;
					const maxLeft = Math.max(PANEL_MARGIN, window.innerWidth - PANEL_MARGIN - Math.min(maxWidth, window.innerWidth - PANEL_MARGIN * 2));
					const left = Math.min(Math.max(rect.left, PANEL_MARGIN), maxLeft);
					const bottom = Math.max(PANEL_MARGIN, window.innerHeight - rect.top + PANEL_GAP);
					panel.style.left = Math.round(left) + "px";
					panel.style.bottom = Math.round(bottom) + "px";
					/* 上方可用高度：CSS 用它限制 max-height，于是面板永远不会越过视口顶部。 */
					panel.style.setProperty("--SSPv-space", Math.max(0, Math.round(rect.top - PANEL_MARGIN - PANEL_GAP)) + "px");
					panel.style.visibility = "visible";
				};
				place();
				/* 诊断：点开 → 两帧之后（含绘制）用了多久、面板里有多少节点。一行一次，不刷屏。 */
				if (openedAt.current > 0) {
					const startedAt = openedAt.current;
					openedAt.current = 0;
					requestAnimationFrame(() => requestAnimationFrame(() => {
						report("perf:open", label + " " + Math.round(performance.now() - startedAt) + "ms nodes=" + panel.querySelectorAll("*").length + " width=" + Math.round(panel.offsetWidth));
					}));
				}
				/* 滚动/缩放只按帧合并一次重算；面板内部的滚动不改变面板位置，直接忽略。 */
				let frame = 0;
				const schedule = () => {
					if (frame !== 0) return;
					frame = requestAnimationFrame(() => {
						frame = 0;
						place();
					});
				};
				const onScroll = (event) => {
					const target = event.target;
					if (target !== null && typeof target === "object" && (target === panel || (target instanceof Node && panel.contains(target)))) return;
					schedule();
				};
				window.addEventListener("resize", schedule);
				window.addEventListener("scroll", onScroll, true);
				return () => {
					if (frame !== 0) cancelAnimationFrame(frame);
					window.removeEventListener("resize", schedule);
					window.removeEventListener("scroll", onScroll, true);
				};
			}, [open]);
			react.useEffect(() => {
				if (!open) return;
				const onPointerDown = (event) => {
					const target = event.target;
					if (rootRef.current !== null && rootRef.current.contains(target)) return;
					if (panelRef.current !== null && panelRef.current.contains(target)) return;
					setOpen(false);
				};
				const onKeyDown = (event) => {
					if (event.key === "Escape") setOpen(false);
				};
				document.addEventListener("pointerdown", onPointerDown, true);
				document.addEventListener("keydown", onKeyDown);
				return () => {
					document.removeEventListener("pointerdown", onPointerDown, true);
					document.removeEventListener("keydown", onKeyDown);
				};
			}, [open, setOpen]);
			return {
				open,
				setOpen,
				toggle,
				rootRef,
				panelRef
			};
		}
		/**
		 * 弹层底座。用官方同款做法 createPortal 到 document.body：
		 * 面板不再继承触发点祖先的 opacity / overflow（收尾操作行是「hover 才淡入」的），
		 * 鼠标移到面板上、行失去 hover 时面板也就不会变成半透明。
		 */
		function StatPanel(props) {
			const panel = h("div", {
				ref: props.panelRef,
				className: cls.panel + (props.wide === true ? " " + cls.panelWide : ""),
				role: "dialog",
				"aria-label": props.ariaLabel !== undefined ? props.ariaLabel : props.title
			}, h("div", { className: cls.panelTitle }, h("span", {
				className: cls.panelTitleLabel
			}, props.icon !== void 0 ? h(props.icon, {}) : null, props.title), props.titleValue !== void 0 ? h("span", {
				className: cls.panelTitleValue
			}, props.titleValue) : null), h("div", {
				className: cls.panelRule,
				"aria-hidden": true
			}), props.children);
			return typeof document === "undefined" || reactDom === void 0 || typeof reactDom.createPortal !== "function" ? panel : reactDom.createPortal(panel, document.body);
		}
		//#endregion
		//#region 每轮统计的共享读取（一次请求喂所有轮次）
		const TURNS_TTL_MS = 4000;
		let turnsCache = {
			sessionId: void 0,
			at: 0,
			value: null,
			promise: null
		};
		function fetchTurns(sessionId) {
			const now = Date.now();
			if (turnsCache.sessionId === sessionId) {
				if (turnsCache.value !== null && now - turnsCache.at < TURNS_TTL_MS) return Promise.resolve(turnsCache.value);
				if (turnsCache.promise !== null) return turnsCache.promise;
			}
			const url = sessionId === void 0 ? "/api/balance/turns" : "/api/balance/turns?session=" + encodeURIComponent(sessionId);
			const promise = fetch(url).then((response) => response.json()).then((body) => {
				if (body !== null && typeof body === "object" && body.ok === true && Array.isArray(body.turns)) {
					turnsCache = {
						sessionId,
						at: Date.now(),
						value: body,
						promise: null
					};
					return body;
				}
				turnsCache = {
					sessionId,
					at: 0,
					value: null,
					promise: null
				};
				return null;
			}).catch(() => {
				turnsCache = {
					sessionId,
					at: 0,
					value: null,
					promise: null
				};
				return null;
			});
			turnsCache = {
				sessionId,
				at: 0,
				value: null,
				promise
			};
			return promise;
		}
		/** 某一轮的主机端统计；轮次刚结束可能稍晚就绪，故带重试。 */
		function useTurnEntry(sessionId, turn, messageId) {
			const [entry, setEntry] = react.useState(null);
			react.useEffect(() => {
				let live = true;
				let timer = void 0;
				let attempts = 0;
				setEntry(null);
				if (turn === void 0 && messageId === void 0) return;
				const read = (body) => {
					if (body === null) return false;
					/* 桌面版 0.2.0 的 data-turn-tail 可能与主机端轮次编号不一致，再按 messageId 反查一次。 */
					const found = (turn === void 0 ? void 0 : body.turns.find((item) => item.turn === turn)) ?? (messageId === void 0 ? void 0 : body.turns.find((item) => Array.isArray(item.messageIds) && item.messageIds.includes(messageId)));
					if (found === void 0 || typeof found.cost !== "number") return false;
					const detail = found.detail;
					/* 上一轮的最后一步 = 本轮首步「本该命中的缓存」的参照（估算旧对话缓存过期用）。 */
					const index = body.turns.indexOf(found);
					const previous = index > 0 ? body.turns[index - 1] : void 0;
					setEntry({
						cost: found.cost,
						model: typeof found.model === "string" && found.model.length > 0 ? found.model : void 0,
						modelName: typeof found.modelName === "string" && found.modelName.length > 0 ? found.modelName : void 0,
						llmMs: typeof found.llmMs === "number" ? found.llmMs : void 0,
						toolMs: typeof found.toolMs === "number" ? found.toolMs : void 0,
						waitMs: typeof found.waitMs === "number" ? found.waitMs : void 0,
						ttftMs: typeof found.ttftMs === "number" ? found.ttftMs : void 0,
						tokensPerSecond: typeof found.tokensPerSecond === "number" ? found.tokensPerSecond : void 0,
						askMs: typeof found.askMs === "number" ? found.askMs : 0,
						runMs: typeof found.runMs === "number" ? found.runMs : void 0,
						totalTokens: typeof found.totalTokens === "number" ? found.totalTokens : void 0,
						modelNames: body.modelNames !== null && typeof body.modelNames === "object" ? body.modelNames : void 0,
						providerNames: body.providerNames !== null && typeof body.providerNames === "object" ? body.providerNames : void 0,
						modelProviders: body.modelProviders !== null && typeof body.modelProviders === "object" ? body.modelProviders : void 0,
						detail: detail !== void 0 && detail !== null && typeof detail.uncachedInputCost === "number" && typeof detail.cacheReadCost === "number" && typeof detail.outputCost === "number" ? detail : null,
						steps: Array.isArray(found.stepsDetail) ? found.stepsDetail : [],
						prevSteps: Array.isArray(previous?.stepsDetail) ? previous.stepsDetail : [],
						prevTurn: typeof previous?.turn === "number" ? previous.turn : void 0,
						turn: typeof found.turn === "number" ? found.turn : void 0
					});
					return true;
				};
				const poll = () => {
					attempts += 1;
					fetchTurns(sessionId).then((body) => {
						if (!live) return;
						if (read(body)) return;
						if (attempts < 12) timer = setTimeout(poll, 3000);
					});
				};
				poll();
				return () => {
					live = false;
					if (timer !== void 0) clearTimeout(timer);
				};
			}, [sessionId, turn]);
			return entry;
		}
		/** 工具调用明细：按工具聚合 + 按 step 明细。 */
		function toolBreakdown(steps) {
			let total = 0;
			const perTool = new Map();
			for (const step of steps) {
				const stepCost = typeof step.cost === "number" ? step.cost : 0;
				const tools = Array.isArray(step.tools) ? step.tools : [];
				if (tools.length === 0) continue;
				total += stepCost;
				const totalCount = tools.reduce((sum, item) => sum + item.count, 0) || 1;
				for (const item of tools) {
					const current = perTool.get(item.name) ?? {
						count: 0,
						cost: 0
					};
					current.count += item.count;
					current.cost += stepCost * item.count / totalCount;
					perTool.set(item.name, current);
				}
			}
			const summary = [...perTool.entries()].map(([name, value]) => ({
				name,
				count: value.count,
				cost: value.cost
			})).sort((a, b) => b.cost - a.cost);
			const stepLines = steps.filter((step) => Array.isArray(step.tools) && step.tools.length > 0);
			/* run_code 内部真正调用的工具（pwsh / read / edit / grep / …）汇总：父工具下面一层。 */
			/*
			 * 子工具（run_code 内部真正执行的 pwsh / read / edit / grep…）：主机端只给次数，
			 * 金额按「本步调用次数占比」把该步金额分摊下去（与上面按工具分摊同一口径）。
			 */
			const subTools = new Map();
			let subCount = 0;
			for (const step of steps) {
				const subs = Array.isArray(step.subTools) ? step.subTools : [];
				if (subs.length === 0) continue;
				const stepCost = typeof step.cost === "number" ? step.cost : 0;
				const subTotal = subs.reduce((sum, item) => sum + item.count, 0);
				for (const sub of subs) {
					const current = subTools.get(sub.name) ?? {
						count: 0,
						cost: 0
					};
					current.count += sub.count;
					current.cost += subTotal > 0 ? stepCost * sub.count / subTotal : 0;
					subTools.set(sub.name, current);
					subCount += sub.count;
				}
			}
			const subSummary = [...subTools.entries()].map(([name, value]) => ({
				name,
				count: value.count,
				cost: value.cost
			})).sort((a, b) => b.cost - a.cost || b.count - a.count);
			const subCost = subSummary.reduce((sum, item) => sum + item.cost, 0);
			return {
				total,
				summary,
				subSummary,
				subCount,
				subCost,
				stepLines
			};
		}
		/**
		 * 目录里查不到时的兜底显示名：把路由 id 变成可读名字
		 * （deepseek-official → DeepSeek Official，deepseek-v4.1-flash → DeepSeek V4.1 Flash）。
		 */
		function prettyName(id) {
			if (typeof id !== "string" || id.length === 0) return id;
			return id.split(/[-_]/).filter((part) => part.length > 0).map((part) => /^v?\d/.test(part) ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1)).join(" ");
		}

		/**
		 * 一步的 4 桶读数。主机端 stepsDetail 里每步都带 uncachedInputTokens / cacheReadTokens /
		 * cacheWriteTokens / outputTokens（2026-10-27 起）；旧数据缺字段时 hasBuckets=false，
		 * 界面只显示金额，不显示百分比与 token 行，避免把「没有数据」显示成 0。
		 */
		function stepReading(step) {
			const num = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : void 0;
			const uncached = num(step?.uncachedInputTokens);
			const cacheRead = num(step?.cacheReadTokens);
			const cacheWrite = num(step?.cacheWriteTokens);
			const output = num(step?.outputTokens);
			const hasBuckets = uncached !== void 0 || cacheRead !== void 0 || output !== void 0;
			const prompt = hasBuckets ? (uncached ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0) : 0;
			const total = prompt + (output ?? 0);
			return {
				hasBuckets,
				uncached: uncached ?? 0,
				cacheRead: cacheRead ?? 0,
				cacheWrite: cacheWrite ?? 0,
				output: output ?? 0,
				prompt,
				total,
				hit: hasBuckets ? formatCacheHitPercent(cacheRead ?? 0, prompt, 2) : null,
				outputShare: hasBuckets && total > 0 ? (output ?? 0) / total : null
			};
		}
		/**
		 * 步头括号里的部分：` (0.0120 元，81.0%)`（步号由 grid 第一列单独渲染）。
		 * 命中率单独包一个 span：缓存未命中步 / 压缩步要把它加粗提亮（一眼定位）。
		 */
		function stepHeadChildren(step, t, hot) {
			const reading = stepReading(step);
			const cost = typeof step?.cost === "number" ? step.cost : 0;
			const parts = [t("stats.stepHeadOpen"), t("stats.stepCostPart", { cost: fmt4(cost) })];
			if (reading.hasBuckets && reading.hit !== null) {
				parts.push(t("stats.partSep"));
				parts.push(h("span", {
					key: "hit",
					className: hot ? cls.stepHitHot : void 0
				}, t("stats.stepHitPart", { hit: reading.hit })));
			}
			parts.push(t("stats.stepHeadClose"));
			return parts;
		}
		/**
		 * 按步明细（0.5.6 布局）。
		 *
		 * 两列 grid：左列 `第15步 (0.0137 元，85.86%):`，右列工具。两列在整个 `.SSPv_steps` 里共享宽度，
		 * 所以冒号、工具名都对齐；工具各自一行（block），第一个工具就在步头这一行，其余换行后
		 * 对齐到工具名第一个字符。子工具（`-pwsh ×1`）同样落在工具列里。
		 *
		 * 步号数字放在定宽 `digitWidth ch` 的 span 里并居中：「第」「步」对齐，2 位数正好填满。
		 * 括号、冒号统一用半角（用户要求）。
		 *
		 * memo 化：面板每次定位/重渲染都不该重建上百步的 DOM。
		 */
		const StepLines = react.memo(function StepLines(props) {
			const t = props.t;
			const lang = props.lang;
			const compacted = props.compacted;
			const missSteps = props.missSteps;
			const steps = props.steps;
			const maxStep = steps.reduce((max, step, index) => Math.max(max, typeof step?.step === "number" ? step.step : index + 1), 0);
			const digitWidth = Math.max(1, String(maxStep).length);
			const has = (set, value) => set !== void 0 && set !== null && typeof set.has === "function" && set.has(value);
			const rows = [];
			steps.forEach((step, index) => {
				const stepNo = typeof step?.step === "number" ? step.step : index + 1;
				const tools = Array.isArray(step?.tools) ? step.tools : [];
				const subs = Array.isArray(step?.subTools) ? step.subTools : [];
				const isCompacted = has(compacted, stepNo);
				const isMiss = has(missSteps, stepNo);
				const head = stepHeadChildren(step, t, isCompacted || isMiss);
				const lines = [
					...tools.map((item, toolIndex) => h("div", {
						key: "tool-" + stepNo + "-" + toolIndex,
						className: cls.stepToolLine
					}, h("span", {
						className: cls.stepTool,
						title: item.name
					}, toolLabel(item.name, lang) + " ×" + item.count))),
					...subs.map((sub) => h("div", {
						key: "sub-" + stepNo + "-" + sub.name,
						className: cls.stepToolLine + " " + cls.toolSub
					}, "-" + toolLabel(sub.name, lang) + " ×" + sub.count))
				];
				rows.push(h("div", {
					key: "head-" + stepNo,
					className: cls.stepHead,
					"data-step": stepNo
				}, t("stats.stepNoPrefix"), h("span", {
					className: cls.stepDigits,
					style: { width: digitWidth + "ch" }
				}, String(stepNo)), t("stats.stepNoSuffix"), head, tools.length > 0 ? ":" : ""));
				rows.push(h("div", {
					key: "body-" + stepNo,
					className: cls.stepToolsCol
				}, isCompacted ? h("div", { className: cls.stepTag }, t("stats.stepCompacted")) : null, lines));
			});
			return h("div", {
				className: cls.steps
			}, rows);
		});
		/** 缓存失效的显示下限（tok）：正常一步最多 3 块未命中 + 63 tok 尾差 = 255，只显示超过它的失效。 */
		const MIN_LOSS_TOKENS = 255;
		/** prompt 比「上一步应命中长度」小这么多 tok → 判定为上下文压缩（前缀改写）。 */
		const CACHE_SHRINK_TOKENS = 1024;
		/**
		 * 上下文缓存失效（逐次事件）。
		 *
		 * 模型（0.6.0 起按用户要求去掉 64 取整）：
		 *   T_i = U_i + R_i + O_i           第 i 步结束时「已经算过」的全部 token（含输出）
		 *   失效 E = T_{i-1} − R_i          再夹到本步真正发出去的 prompt 以内
		 * 不再按 64 对齐：块尾差最多 63 tok，低于 MIN_LOSS_TOKENS，不会进事件。
		 *
		 * 事件 = 一次超过 MIN_LOSS_TOKENS 的失效，带步号、占比、原因、token 与额外金额。
		 * 原因判定（主机端 `stepsDetail[].header` 给出 config/tools 的哈希）：
		 *   - 压缩步（prompt 比该命中长度小 >1024）        → 前缀改写（压缩）
		 *   - config 哈希变了（provider/model/推理强度）   → 模型/模式变更
		 *   - tools 哈希变了                               → 工具改动
		 *   - 全失效（R=0）                                → 缓存回收
		 *   - 部分失效                                      → 前缀改写
		 * 额外金额 = E ×（未缓存单价 − 缓存读单价）。
		 */
		function contextAnalysis(entry, fallbackRates) {
			const steps = Array.isArray(entry?.steps) ? [...entry.steps].filter((step) => step !== null && typeof step === "object").sort((a, b) => (a.step ?? 0) - (b.step ?? 0)) : [];
			if (steps.length === 0) return null;
			const detail = entry?.detail;
			const ratio = (cost, tokens) => typeof cost === "number" && Number.isFinite(cost) && typeof tokens === "number" && tokens > 0 ? cost / tokens : void 0;
			const uncachedRate = ratio(detail?.uncachedInputCost, detail?.uncachedInputTokens) ?? fallbackRates?.uncached;
			const cacheReadRate = ratio(detail?.cacheReadCost, detail?.cacheReadTokens) ?? fallbackRates?.cacheRead;
			const delta = uncachedRate !== void 0 && cacheReadRate !== void 0 ? Math.max(0, uncachedRate - cacheReadRate) : void 0;
			const previousSteps = Array.isArray(entry?.prevSteps) ? [...entry.prevSteps].filter((step) => step !== null && typeof step === "object").sort((a, b) => (a.step ?? 0) - (b.step ?? 0)) : [];
			const previousReading = previousSteps.length === 0 ? null : stepReading(previousSteps[previousSteps.length - 1]);
			const headerOf = (step) => step?.header !== null && typeof step?.header === "object" && typeof step.header.config === "string" && typeof step.header.tools === "string" ? step.header : void 0;
			/* 参照：上一步结束时的 T（= prompt + 输出）；跨轮时取上一轮最后一步。 */
			const firstTurn = previousReading === null || !previousReading.hasBuckets;
			let prevT = firstTurn ? void 0 : previousReading.prompt + previousReading.output;
			let prevHeader = previousSteps.length === 0 ? void 0 : headerOf(previousSteps[previousSteps.length - 1]);
			const events = [];
			const compacted = new Set();
			/** 每一步的失效 tok（原始数据里逐行给出，不限于超过阈值的那些）。 */
			const lossByStep = new Map();
			let lostTokens = 0;
			for (const step of steps) {
				const reading = stepReading(step);
				if (!reading.hasBuckets) {
					prevT = void 0;
					prevHeader = headerOf(step);
					continue;
				}
				const stepNo = typeof step?.step === "number" ? step.step : steps.indexOf(step) + 1;
				const prompt = reading.prompt;
				const header = headerOf(step);
				const configChanged = prevHeader !== void 0 && header !== void 0 && prevHeader.config !== header.config;
				const toolsChanged = prevHeader !== void 0 && header !== void 0 && prevHeader.tools !== header.tools;
				const systemChanged = prevHeader !== void 0 && header !== void 0 && typeof prevHeader.system === "string" && typeof header.system === "string" && prevHeader.system !== header.system;
				if (prevT !== void 0 && prevT > 0) {
					const isCompacted = prompt + CACHE_SHRINK_TOKENS < prevT;
					/* 压缩后旧前缀被改写：失效只按压缩后真正发出去的内容算（否则会超过本轮总额）。 */
					const lost = isCompacted ? Math.max(0, prompt - reading.cacheRead) : Math.max(0, Math.min(prevT, prompt) - reading.cacheRead);
					if (isCompacted) compacted.add(stepNo);
					lossByStep.set(stepNo, lost);
					if (lost > MIN_LOSS_TOKENS) {
						const reason = isCompacted ? "compact" : configChanged ? "model" : toolsChanged ? "tools" : systemChanged ? "context" : reading.cacheRead === 0 ? "evicted" : "rewrite";
						const pct = prevT > 0 ? Math.min(100, Math.round(lost / prevT * 100)) : 100;
						const cost = delta === void 0 ? void 0 : lost * delta;
						events.push({ step: stepNo, tokens: lost, pct, reason, cost });
						lostTokens += lost;
					}
				}
				prevT = prompt + reading.output;
				prevHeader = header ?? prevHeader;
			}
			const rawLostCost = delta === void 0 ? void 0 : lostTokens * delta;
			const costCeiling = Math.min(typeof entry?.cost === "number" ? entry.cost : Number.POSITIVE_INFINITY, typeof detail?.uncachedInputCost === "number" ? detail.uncachedInputCost : Number.POSITIVE_INFINITY);
			const lostCost = rawLostCost === void 0 ? void 0 : Number.isFinite(costCeiling) ? Math.min(rawLostCost, costCeiling) : rawLostCost;
			return {
				events,
				lostTokens,
				lostCost,
				compacted,
				lossByStep
			};
		}
		const RATES_TTL_MS = 5 * 60e3;
		let ratesCache = {
			at: 0,
			value: null,
			promise: null
		};
		/** 整场会话的单价（元 / token）：每轮明细缺缓存读时（整轮没命中）用 /api/balance/cost 兜底。 */
		function fetchSessionRates() {
			if (ratesCache.value !== null && Date.now() - ratesCache.at < RATES_TTL_MS) return Promise.resolve(ratesCache.value);
			if (ratesCache.promise !== null) return ratesCache.promise;
			const promise = fetch("/api/balance/cost").then((response) => response.json()).then((body) => {
				const breakdown = body?.breakdown;
				const value = body?.ok === true && breakdown !== null && typeof breakdown === "object" ? {
					uncached: typeof breakdown.input === "number" && body.uncachedInputTokens > 0 ? breakdown.input / body.uncachedInputTokens : void 0,
					cacheRead: typeof breakdown.cacheRead === "number" && body.cacheReadTokens > 0 ? breakdown.cacheRead / body.cacheReadTokens : void 0
				} : null;
				ratesCache = {
					at: Date.now(),
					value,
					promise: null
				};
				return value;
			}).catch(() => {
				ratesCache = {
					at: 0,
					value: null,
					promise: null
				};
				return null;
			});
			ratesCache = {
				at: 0,
				value: null,
				promise
			};
			return promise;
		}
		function useSessionRates(enabled) {
			const [rates, setRates] = react.useState(ratesCache.value);
			react.useEffect(() => {
				if (!enabled) return;
				let live = true;
				fetchSessionRates().then((value) => {
					if (live) setRates(value);
				});
				return () => {
					live = false;
				};
			}, [enabled]);
			return rates;
		}
		/** 弹层底部那个不起眼的语言开关：中 / EN（默认中文）。 */
		function LangToggle(props) {
			const t = props.t;
			const lang = usePluginLang();
			return h("span", {
				className: cls.lang,
				role: "group",
				"aria-label": t("stats.langLabel"),
				"data-plugin-lang": lang
			}, h("button", {
				type: "button",
				className: cls.langButton,
				"data-active": lang === "zh",
				title: "中文",
				onClick: () => {
					setPluginLang("zh");
				}
			}, t("stats.langZh")), h("button", {
				type: "button",
				className: cls.langButton,
				"data-active": lang === "en",
				title: "English",
				onClick: () => {
					setPluginLang("en");
				}
			}, t("stats.langEn")));
		}
		/**
		 * 弹层底部：左边「原始数据」可展开；右边语言开关（`showLang: false` 时不出现）。
		 *
		 * 语言开关只在「会话统计 / Token 用量」这两个轻量弹层里出现 —— 每轮用量弹层可能有上百步，
		 * 里面每多一个会订阅语言状态的组件，就多一份误伤性能的机会（用户反馈展开/滚动卡）。
		 */
		function PanelFooter(props) {
			const t = props.t;
			const [openRaw, setOpenRaw] = react.useState(false);
			const hasRaw = props.raw !== void 0 && props.raw !== null;
			const showLang = props.showLang !== false;
			return h(Fragment, null, h("div", {
				className: cls.footer
			}, hasRaw ? h("button", {
				type: "button",
				className: cls.ghostButton,
				"aria-expanded": openRaw,
				"data-raw-toggle": props.turn,
				onClick: () => {
					setOpenRaw(!openRaw);
				}
			}, t(openRaw ? "stats.rawHide" : "stats.rawShow")) : h("span", null), showLang ? h(LangToggle, { t }) : null), openRaw && hasRaw ? props.raw : null);
		}
		/**
		 * 「原始数据」展开区：不是 JSON，而是**整理过的按步 token 桶** ——
		 * `第9步  未缓存 10,465 · 缓存读 44,672 · 缓存写 0 · 输出 323 · 失效 36 tok`。
		 *
		 * 每步只显示与计费有关的 4 个数 + 该步的失效 tok；它们是面板上半部分那行
		 * 「第9步（0.0120 元，81.0%）」的原始依据。失效 tok 由 contextAnalysis 逐步骤算好传进来，
		 * 会话第一步没有「上一步」可参照，显示 `-`。
		 */
		function RawSteps(props) {
			const t = props.t;
			const lossByStep = props.lossByStep;
			const rows = [];
			props.steps.forEach((step, index) => {
				const stepNo = typeof step?.step === "number" ? step.step : index + 1;
				const reading = stepReading(step);
				const loss = lossByStep === void 0 ? void 0 : lossByStep.get(stepNo);
				const lossText = loss === void 0 ? t("stats.stepLossNone") : t("stats.stepLoss", { tokens: formatExactTokens(loss, t) });
				rows.push(h("div", { key: "raw-no-" + stepNo, className: cls.stepNo }, t("stats.stepNo", { step: stepNo })));
				rows.push(h("div", {
					key: "raw-body-" + stepNo,
					className: cls.stepBody
				}, reading.hasBuckets ? t("stats.stepTokens", {
					uncached: formatExactTokens(reading.uncached, t),
					cacheRead: formatExactTokens(reading.cacheRead, t),
					cacheWrite: formatExactTokens(reading.cacheWrite, t),
					output: formatExactTokens(reading.output, t)
				}) + " · " + lossText : t("stats.rawNoBuckets")));
			});
			return h("div", {
				className: cls.raw,
				"data-turn-raw": props.turn
			}, h("div", {
				className: cls.steps
			}, rows));
		}

		/** 合并后的「本轮用量」pill：官方用量 + 插件花费（金额 4 位小数，单位元）。 */
		function TurnUsagePanel(props) {
			const dialog = useStatDialog({ label: "turn-usage" });
			const t = props.t;
			const usage = props.tokenUsage;
			const entry = props.entry;
			const tokens = {
				uncached: usage?.uncachedInputTokens ?? entry?.detail?.uncachedInputTokens ?? 0,
				cacheRead: usage?.cacheReadTokens ?? entry?.detail?.cacheReadTokens,
				cacheWrite: usage?.cacheWriteTokens ?? entry?.detail?.cacheWriteTokens,
				output: usage?.outputTokens ?? entry?.detail?.outputTokens ?? 0,
				/* 0.2.0 桌面版槽位只给 messageId、拿不到节点，用量总数由主机端 totalTokens 兜底。 */
				total: usage?.totalTokens ?? entry?.totalTokens,
				reasoning: usage?.reasoningTokens
			};
			const cost = entry !== null && entry !== void 0 ? entry.cost : void 0;
			const title = cost === void 0 ? t("stats.turnUsageTitle") : t("stats.turnUsageTitleCost", { cost: fmt4(cost) });
			/* 外面（chip）只显示「本轮 0.4216 元」。 */
			const trigger = cost === void 0 ? t("message.turnUsage.title") : t("stats.turnUsageTrigger", { cost: fmt4(cost) });
			const detail = entry?.detail ?? null;
			/* 只显示该轮真正生效的那一次请求的提供方 / 模型（旧模型回退到新模型时 routes 会有多条）。 */
			const routes = usage?.routes ?? [];
			const route = routes.length > 0 ? routes[routes.length - 1] : void 0;
			const providerNames = entry?.providerNames ?? {};
			const modelProviders = entry?.modelProviders ?? {};
			/* 0.2.0 桌面版拿不到每轮节点里的 provider：用主机端目录（model → provider）反查。 */
			let providerId = route?.provider;
			if ((providerId === void 0 || providerId.length === 0) && entry?.model !== void 0) providerId = modelProviders[entry.model];
			const provider = providerId === void 0 || providerId.length === 0 ? void 0 : providerNames[providerId] ?? prettyName(providerId);
			/* 模型：优先用主机端从「活动模型目录」取到的显示名（名字改过也跟着变），
			   其次才是请求头里记录的路由 id。 */
			const routeModel = route?.model !== void 0 && route.model.length > 0 ? route.model : void 0;
			const rawModel = entry?.model !== void 0 && entry.model.length > 0 ? entry.model : routeModel;
			const modelNames = entry?.modelNames ?? {};
			const model = entry?.modelName !== void 0 && entry.modelName.length > 0
				? entry.modelName
				: (rawModel === void 0 ? void 0 : modelNames[rawModel] ?? prettyName(rawModel));
			const hit = turnCacheHitPercent(usage);
			const withCost = (label, amount) => amount === void 0 || !Number.isFinite(amount) ? label : t("stats.withCost", {
				label,
				cost: fmt4(amount)
			});
			const breakdown = react.useMemo(() => toolBreakdown(entry?.steps ?? []), [entry?.steps]);
			const lang = usePluginLang();
			const sessionRates = useSessionRates(dialog.open);
			const context = react.useMemo(() => contextAnalysis(entry, sessionRates), [entry, sessionRates]);
			/*
			 * 按步明细可能上百行：先让面板带着上半部分出现（第一帧就可见），
			 * 下一帧再挂「按步」这块 —— 展开的「卡顿感」大多来自这一口气建几百个节点。
			 */
			const [stepsReady, setStepsReady] = react.useState(false);
			react.useEffect(() => {
				if (!dialog.open) {
					setStepsReady(false);
					return;
				}
				/* 两帧：第一帧先把「上半部分」画出来，第二帧再挂按步明细。 */
				let inner = 0;
				const outer = requestAnimationFrame(() => {
					inner = requestAnimationFrame(() => {
						setStepsReady(true);
					});
				});
				return () => {
					cancelAnimationFrame(outer);
					cancelAnimationFrame(inner);
				};
			}, [dialog.open]);
			/* 按步明细：每一步（含没有工具调用的纯思考步），按 step 号排序。 */
			const orderedSteps = react.useMemo(() => Array.isArray(entry?.steps) ? [...entry.steps].filter((step) => step !== null && typeof step === "object").sort((a, b) => (a.step ?? 0) - (b.step ?? 0)) : [], [entry?.steps]);
			const stepSection = react.useMemo(() => orderedSteps.length === 0 ? null : h("div", {
				className: cls.panelSub,
				"data-turn-steps": props.turn
			}, h("div", {
				/* 与「按工具」同一个小标题样式：两块的文字颜色/字重保持一致。 */
				className: cls.panelSubLabel
			}, t("stats.toolPerStep")), h(StepLines, {
				t,
				lang,
				steps: orderedSteps,
				compacted: context === null ? void 0 : context.compacted,
				/* 缓存未命中步的命中率加粗提亮，和上面「上下文缓存」里的失效步对得上。 */
				missSteps: context === null ? void 0 : new Set(context.events.map((event) => event.step))
			}), h("div", {
				className: cls.toolSub
			}, t("stats.costNote"))), [orderedSteps, t, lang, props.turn, context]);
			/*
			 * 上下文缓存（逐次失效）：**只有真的发生失效才出现**（用户要求）。
			 * 小标题下面一行是「总额外花费」，再往下是逐次事件，冒号后换行：
			 *   `第 1步 (失效100%，额外0.4312元)：`
			 *   `   缓存回收，440,000 tok`
			 * 步号与按步明细一样用定宽居中数字（1 位/2 位对齐），详情缩进到括号下方。
			 */
			const contextSection = context === null || context.events.length === 0 ? null : (() => {
				const lastStep = context.events.reduce((max, event) => Math.max(max, event.step), 0);
				const digitWidth = Math.max(1, String(lastStep).length);
				return h("div", {
					className: cls.panelSub,
					"data-turn-context": props.turn
				}, h("div", {
					className: cls.panelSubTitle
				}, t("stats.contextTitle")), h("div", {
					className: cls.ctxTotal,
					"data-ctx-total": ""
				}, context.lostCost === void 0 ? t("stats.contextTotalUnknown") : t("stats.contextTotal", { cost: fmt4(context.lostCost) })), h("div", {
					className: cls.ctxEvents
				}, context.events.flatMap((event) => [h("div", {
					key: "s-" + event.step,
					className: cls.ctxStep
				}, t("stats.stepNoPrefix"), h("span", {
					className: cls.stepDigits,
					style: { width: digitWidth + "ch" }
				}, String(event.step)), t("stats.stepNoSuffix")), h("div", {
					key: "b-" + event.step,
					className: cls.ctxBody,
					"data-loss-step": event.step
				}, h("div", {
					className: cls.ctxEventHead
				}, t("stats.ctxEventHead", {
					/* 占比 <1% 时显示 <1，避免「失效0%」这种读起来像没失效的写法。 */
					pct: event.pct >= 1 ? String(event.pct) : "<1",
					cost: event.cost === void 0 ? "-" : fmt4(event.cost)
				})), h("div", {
					className: cls.ctxEventDetail
				}, t("stats.ctxEventDetail", {
					reason: t(event.reason === "compact" ? "stats.reasonCompact" : event.reason === "model" ? "stats.reasonModel" : event.reason === "tools" ? "stats.reasonTools" : event.reason === "context" ? "stats.reasonContext" : event.reason === "evicted" ? "stats.reasonEvicted" : "stats.reasonRewrite"),
					tokens: formatExactTokens(event.tokens, t)
				})))])), h("div", {
					key: "note",
					className: cls.ctxNote
				}, t("stats.contextNote")));
			})();
			/*
			 * 「原始数据」：整理成按步的 token 桶清单（不是 JSON、不是代码块），
			 * 每一步一行：`未缓存 10,465 · 缓存读 44,672 · 缓存写 0 · 输出 323 · 失效 36 tok`。
			 * 只有点开时才建这些行，收起时零开销。
			 */
			const rawNode = react.useMemo(() => h(RawSteps, {
				t,
				turn: props.turn,
				steps: orderedSteps,
				lossByStep: context === null ? void 0 : context.lossByStep
			}), [t, props.turn, orderedSteps, context]);
			const rows = [];
			if (provider !== void 0) rows.push(h(Fragment, { key: "provider" }, h("dt", null, t("stats.provider")), h("dd", { className: cls.panelRoute }, provider)));
			if (model !== void 0) rows.push(h(Fragment, { key: "model" }, h("dt", null, t("stats.model")), h("dd", {
				className: cls.panelRoute,
				title: model !== rawModel ? rawModel : void 0
			}, model)));
			if (hit !== null) rows.push(h(Fragment, { key: "hit" }, h("dt", null, t("stats.cacheHitLabel")), h("dd", null, hit + "%")));
			rows.push(h(Fragment, { key: "in" }, h("dt", null, withCost(t("message.turnUsage.input"), detail?.uncachedInputCost)), h("dd", null, t("message.turnUsage.count", { count: formatExactTokens(tokens.uncached, t) }))));
			if (tokens.cacheRead !== void 0) rows.push(h(Fragment, { key: "cr" }, h("dt", null, withCost(t("message.turnUsage.cacheRead"), detail?.cacheReadCost)), h("dd", null, t("message.turnUsage.count", { count: formatExactTokens(tokens.cacheRead, t) }))));
			if (tokens.cacheWrite !== void 0 && tokens.cacheWrite !== 0) rows.push(h(Fragment, { key: "cw" }, h("dt", null, withCost(t("message.turnUsage.cacheWrite"), detail?.cacheWriteCost)), h("dd", null, t("message.turnUsage.count", { count: formatExactTokens(tokens.cacheWrite, t) }))));
			rows.push(h(Fragment, { key: "out" }, h("dt", null, withCost(t("message.turnUsage.output"), detail?.outputCost)), h("dd", null, t("message.turnUsage.count", { count: formatExactTokens(tokens.output, t) }))));
			/*
			 * 推理输出单独一行（" -" 前缀 = 总-分结构）。它仍是输出的一部分：
			 * 金额按其在输出 token 中的占比从输出金额里拆分（不是额外费用）。
			 */
			if (tokens.reasoning !== void 0 && tokens.reasoning > 0) {
				const reasoningCost = detail !== null && detail !== void 0 && typeof detail.outputCost === "number" && tokens.output > 0 ? detail.outputCost * tokens.reasoning / tokens.output : void 0;
				/* 推理单独一行、整行铺开：" -推理输出（0.0648 元） 32,389 tok"。 */
				rows.push(h("dt", {
					key: "reasoning",
					className: cls.reasoning,
					style: { gridColumn: "1 / -1", textAlign: "left" }
				}, "-" + (reasoningCost === void 0 ? t("stats.reasoningLabelPlain") : t("stats.reasoningLabel", { cost: fmt4(reasoningCost) })) + " " + t("message.turnUsage.count", { count: formatExactTokens(tokens.reasoning, t) })));
			}
			return h("span", {
				ref: dialog.rootRef,
				className: cls.root
			}, h("button", {
				type: "button",
				className: cls.trigger,
				"aria-haspopup": "dialog",
				"aria-expanded": dialog.open,
				"aria-label": title,
				"data-turn-usage": props.turn,
				onClick: () => {
					dialog.toggle();
				}
			}, h(IconDatabase, {}), h("span", {
				className: cls.triggerLabel
			}, trigger)), dialog.open ? h(StatPanel, {
				panelRef: dialog.panelRef,
				title,
				icon: IconDatabase,
				titleValue: tokens.total !== void 0 ? t("message.turnUsage.count", { count: formatExactTokens(tokens.total, t) }) : void 0,
				wide: true,
				ariaLabel: t("stats.turnUsageTitle")
			}, h("dl", {
				className: cls.panelDetails,
				"data-turn-usage-details": props.turn
			}, rows), breakdown.total > 0 ? h("div", {
				className: cls.panelSub
			}, h("div", {
				className: cls.panelSubTitle
			}, t("stats.toolTotal", { amount: fmt4(breakdown.total) })), breakdown.summary.length > 0 ? h("div", {
				className: cls.panelSubLabel
			}, t("stats.toolPerTool")) : null, breakdown.summary.map((item) => h("div", {
				key: "sum-" + item.name,
				className: cls.toolLine
			}, t("stats.toolSummary", {
				name: toolLabel(item.name, lang),
				count: item.count,
				amount: fmt4(item.cost)
			})))) : null, stepsReady ? stepSection : null, breakdown.subSummary.length > 0 ? h("div", {
				className: cls.panelSub,
				"data-turn-subtools": props.turn
			}, h("div", {
				className: cls.panelSubTitle
			}, t("stats.toolSubTitle")), h("div", {
				className: cls.toolLine + " " + cls.subTotalLine
			}, t("stats.toolSubTotal", {
				count: breakdown.subCount,
				amount: fmt4(breakdown.subCost)
			})), h("div", {
				className: cls.panelSubLabel
			}, t("stats.toolSubPerTool")), breakdown.subSummary.map((item) => h("div", {
				key: "subcost-" + item.name,
				className: cls.toolLine
			}, t("stats.toolSubSummary", {
				name: toolLabel(item.name, lang),
				count: item.count,
				amount: fmt4(item.cost)
			}))), h("div", {
				className: cls.toolSub
			}, t("stats.subToolNote"))) : null, contextSection, h(PanelFooter, {
				t,
				turn: props.turn,
				raw: rawNode,
				showLang: false
			})) : null);
		}
		/** 「用时」pill：官方三项 + 分出的模型 / 工具调用 / 等待用户选择用时。 */
		function TurnTimePanel(props) {
			const dialog = useStatDialog({ label: "turn-time" });
			const t = props.t;
			const entry = props.entry;
			/* 总-分结构：第一行「本轮总用时」，其余一律以 " -" 前缀表示它是总用时的组成部分。 */
			const sub = (label) => "-" + label;
			const breakdown = [];
			const llmMs = entry?.llmMs ?? 0;
			const toolMs = entry?.toolMs ?? 0;
			const waitMs = entry?.waitMs ?? 0;
			if (llmMs > 0) breakdown.push(h(Fragment, { key: "llm" }, h("dt", null, sub(t("stats.dialog.llmTime"))), h("dd", null, formatDuration(llmMs, t))));
			if (toolMs > 0) breakdown.push(h(Fragment, { key: "tool" }, h("dt", null, sub(t("stats.dialog.toolTime"))), h("dd", null, formatDuration(toolMs, t))));
			if (waitMs > 0) breakdown.push(h(Fragment, { key: "wait" }, h("dt", null, sub(t("stats.waitUser"))), h("dd", null, formatDuration(waitMs, t))));
			/*
			 * 「其他」= 轮次总墙钟时间未归入模型/工具/等待的部分（step 之间的间隙、收尾等）。
			 * 补上这一行，上面的分项才与「本轮总用时」对得上。
			 */
			/* 提问类工具（ask_user_question）的时长是「等人回答」，单独一行，不并入工具调用用时。 */
			const askMs = entry?.askMs ?? 0;
			if (askMs > 0) breakdown.push(h(Fragment, { key: "ask" }, h("dt", null, sub(t("stats.askWait"))), h("dd", null, formatDuration(askMs, t))));
			const restMs = Math.max(0, props.runMs - llmMs - toolMs - waitMs - askMs);
			if (entry !== null && entry !== void 0 && restMs >= 500) breakdown.push(h(Fragment, { key: "rest" }, h("dt", null, sub(t("stats.timeOther"))), h("dd", null, formatDuration(restMs, t))));
			return h("span", {
				ref: dialog.rootRef,
				className: cls.root
			}, h("button", {
				type: "button",
				className: cls.trigger,
				"aria-haspopup": "dialog",
				"aria-expanded": dialog.open,
				"aria-label": props.interrupted === true ? t("stats.turnTimeInterrupted") : t("message.turnTime.title"),
				"data-turn-time": props.turn,
				onClick: () => {
					dialog.toggle();
				}
			}, h(IconClock, {}), h("span", {
				className: cls.triggerLabel
			}, t(props.interrupted === true ? "message.ranInterrupted" : "message.ranFor", { duration: formatRunDuration(props.runMs, t) }))), dialog.open ? h(StatPanel, {
				panelRef: dialog.panelRef,
				title: props.interrupted === true ? t("stats.turnTimeInterrupted") : t("message.turnTime.title"),
				icon: IconClock
			}, h("dl", {
				className: cls.panelDetails,
				"data-turn-time-details": props.turn
			}, h("dt", { key: "run" }, t("message.turnTime.duration")), h("dd", { key: "runv" }, formatRunDuration(props.runMs, t)), breakdown, props.tokensPerSecond !== void 0 ? h(Fragment, { key: "tps" }, h("dt", null, sub(t("message.turnTime.speed"))), h("dd", null, t("message.tokensPerSecond", { tps: formatTokensPerSecond(props.tokensPerSecond) }))) : null, props.ttftMs !== void 0 ? h(Fragment, { key: "ttft" }, h("dt", null, sub(t("message.turnTime.ttft"))), h("dd", null, t("duration.seconds", { seconds: formatLatencySeconds(props.ttftMs) }))) : null), h(PanelFooter, { t, showLang: false })) : null);
		}
		//#endregion
		//#region 会话统计行（接管官方 stats 单元格）
		function useWaitMs(sessionId, usage) {
			const [waitMs, setWaitMs] = react.useState(0);
			react.useEffect(() => {
				let live = true;
				fetchTurns(sessionId).then((body) => {
					if (live && body !== null && typeof body.totals?.waitMs === "number") setWaitMs(body.totals.waitMs);
				});
				return () => {
					live = false;
				};
			}, [sessionId, usage]);
			return waitMs;
		}
		function labelValue(label, value) {
			return label + " " + value;
		}
		function TimePill({ stats, waitMs, t, open, setOpen }) {
			const dialog = useStatDialog({
				open,
				setOpen,
				label: "session-time"
			});
			const counts = t("stats.counts", {
				turns: stats.turns,
				steps: stats.steps
			});
			const tps = stats.decodeMs > 0 ? t("message.tokensPerSecond", { tps: formatTokensPerSecond(stats.decodeTokens / (stats.decodeMs / 1e3)) }) : null;
			/*
			 * 输入框下面那行只留「模型 1分1秒 · 工具 36秒 · 50 tok/s」——轮数/步数移进弹层标题，
			 * 省下的横向空间让用量 pill 能同时显示总 tok 与缓存命中率。
			 */
			const inline = [];
			/*
			 * 三者统一用「到分钟」的格式：秒位会随流式输出不停跳动，而且这一行要和
			 * 官方两枚 pill + 余额芯片挤在同一行里，数字越长越容易溢出换行。
			 */
			if (stats.llmMs > 0) inline.push(t("stats.llmShort", { duration: formatMinuteSpan(stats.llmMs, t) }));
			if (stats.toolMs > 0) inline.push(t("stats.toolShort", { duration: formatMinuteSpan(stats.toolMs, t) }));
			if (waitMs > 0) inline.push(t("stats.waitShort", { duration: formatMinuteSpan(waitMs, t) }));
			if (tps !== null) inline.push(tps);
			const label = inline.length > 0 ? inline.join(" · ") : counts;
			return h("span", {
				ref: dialog.rootRef,
				className: cls.anchor
			}, h("button", {
				type: "button",
				className: cls.pill,
				"aria-haspopup": "dialog",
				"aria-expanded": dialog.open,
				"aria-label": label,
				onClick: () => {
					dialog.toggle();
				}
			}, h(IconGauge, {}), h("span", {
				className: cls.pillLabel
			}, label)), dialog.open ? h(StatPanel, {
				panelRef: dialog.panelRef,
				title: t("stats.dialog.title"),
				icon: IconGauge,
				titleValue: counts
			}, h("dl", {
				className: cls.panelDetails,
				"data-session-stats-details": true
			}, stats.llmMs > 0 ? h(Fragment, { key: "llm" }, h("dt", null, t("stats.dialog.llmTime")), h("dd", null, formatDuration(stats.llmMs, t))) : null, stats.toolMs > 0 ? h(Fragment, { key: "tool" }, h("dt", null, t("stats.dialog.toolTime")), h("dd", null, formatDuration(stats.toolMs, t))) : null, waitMs > 0 ? h(Fragment, { key: "wait" }, h("dt", null, t("stats.waitUser")), h("dd", null, formatDuration(waitMs, t))) : null, stats.ttftSteps > 0 ? h(Fragment, { key: "ttft" }, h("dt", null, t("stats.dialog.ttft")), h("dd", null, formatDuration(stats.ttftMs / stats.ttftSteps, t))) : null, stats.decodeMs > 0 ? h(Fragment, { key: "tps" }, h("dt", null, t("stats.dialog.speed")), h("dd", null, t("message.tokensPerSecond", { tps: formatTokensPerSecond(stats.decodeTokens / (stats.decodeMs / 1e3)) }))) : null), h(PanelFooter, { t })) : null);
		}
		function UsagePill({ usage, t, open, setOpen }) {
			const dialog = useStatDialog({
				open,
				setOpen,
				label: "session-usage"
			});
			const total = billedInputTokens(usage) + usage.outputTokens;
			const totalText = t("message.turnUsage.count", { count: formatTokens(total, t) });
			const cacheHit = sessionCacheHitPercent(usage);
			const cacheHitText = cacheHit !== null ? t("stats.cacheHit", { percent: cacheHit }) : null;
			return h("span", {
				ref: dialog.rootRef,
				className: cls.anchor
			}, h("button", {
				type: "button",
				className: cls.pill,
				"aria-haspopup": "dialog",
				"aria-expanded": dialog.open,
				"aria-label": cacheHitText === null ? totalText : totalText + " · " + cacheHitText,
				onClick: () => {
					dialog.toggle();
				}
			}, h(IconDatabase, {}), h("span", {
				className: cls.pillLabel
			}, h("span", { className: cls.pillGrow }, totalText), cacheHitText !== null ? h(Fragment, null, h("span", {
				className: cls.pillSep,
				"aria-hidden": true
			}, "·"), h("span", { className: cls.pillFixed }, cacheHitText)) : null)), dialog.open ? h(StatPanel, {
				panelRef: dialog.panelRef,
				title: t("stats.dialog.usageTitle"),
				icon: IconDatabase,
				titleValue: t("message.turnUsage.count", { count: formatExactTokens(total, t) })
			}, h("dl", {
				className: cls.panelDetails,
				"data-session-stats-usage": true
			}, cacheHit !== null ? h(Fragment, { key: "hit" }, h("dt", null, t("stats.cacheHitLabel")), h("dd", null, cacheHit + "%")) : null, h("dt", { key: "in" }, t("message.turnUsage.input")), h("dd", { key: "inv" }, t("message.turnUsage.count", { count: formatExactTokens(usage.uncachedInputTokens, t) })), h("dt", { key: "cr" }, t("message.turnUsage.cacheRead")), h("dd", { key: "crv" }, t("message.turnUsage.count", { count: formatExactTokens(usage.cacheReadTokens, t) })), usage.cacheWriteTokens !== 0 ? h(Fragment, { key: "cw" }, h("dt", null, t("message.turnUsage.cacheWrite")), h("dd", null, t("message.turnUsage.count", { count: formatExactTokens(usage.cacheWriteTokens, t) }))) : null, h("dt", { key: "out" }, t("message.turnUsage.output")), h("dd", { key: "outv" }, t("message.turnUsage.count", { count: formatExactTokens(usage.outputTokens, t) }))), h(PanelFooter, { t })) : null);
		}
		/** 中文兜底翻译（老调用点 / 宿主 t 缺失时用），与插件语言开关无关。 */
		function localT(key, params) {
			return translate("zh", key, params);
		}
		/** 客户端代码版本标记：宿主日志里看到它就说明页面跑的是这一版。 */
		const CLIENT_BUILD = "v23-display-polish";
		/** 把客户端现场报给宿主（落盘到 ~/.dsh/balance-client-report.log）——不依赖浏览器控制台。 */
		function report(tag, info) {
			try {
				const url = "/api/balance/client-report?tag=" + encodeURIComponent(tag) + "&info=" + encodeURIComponent(String(CLIENT_BUILD + " " + info).slice(0, 400));
				fetch(url).catch(() => {});
			} catch {}
		}
		/** 渲染兜底：子组件抛错时记一笔（宿主日志可读）并返回 null，避免整棵子树消失。 */
		function safeRender(label, render) {
			try {
				return h(PillBoundary, { label }, render());
			} catch (error) {
				report("error:" + label, String(error?.stack ?? error).slice(0, 300));
				return null;
			}
		}
		/** 诊断：把 DOM 实况（位置/可见性/同一行里还有谁）写进 localStorage。 */
		function beaconDom(label, info) {
			try {
				localStorage.setItem("dsh-display-polish:dom:" + label, info + "@" + new Date().toISOString());
			} catch {}
		}
		/** 描述一个元素的类名与是否被 CSS 藏起来。 */
		function describeElement(element) {
			const name = String(element.className ?? element.tagName ?? "?");
			let hidden = "";
			try {
				const style = getComputedStyle(element);
				if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") hidden = "(hidden)";
			} catch {}
			return name.slice(0, 70) + hidden;
		}
		/** 主机端 /api/balance/turns 的汇总：客户端拿不到 projection / 节点数据时的兜底数据源。 */
		function useSessionTotals(sessionId) {
			const [data, setData] = react.useState(null);
			react.useEffect(() => {
				let live = true;
				let timer;
				let attempts = 0;
				const read = (body) => {
					if (body === null || typeof body !== "object" || body.ok === false) return false;
					const totals = body.totals;
					if (totals === null || typeof totals !== "object") return false;
					setData({
						totals,
						turns: Array.isArray(body.turns) ? body.turns : []
					});
					return true;
				};
				const poll = () => {
					attempts += 1;
					fetchTurns(sessionId).then((body) => {
						if (!live) return;
						if (read(body)) return;
						if (attempts < 12) timer = setTimeout(poll, 3000);
					});
				};
				poll();
				return () => {
					live = false;
					if (timer !== void 0) clearTimeout(timer);
				};
			}, [sessionId]);
			return data;
		}
		const EMPTY_NODES = [];
		const selectChatNodes = (snapshot) => snapshot?.legacy?.nodes;
		const selectSessionNodes = (snapshot) => snapshot?.chat?.legacy?.nodes;
		const StatsPillsPlus = react.memo(function StatsPillsPlus(props) {
			const t = useTranslate();
			const fromChat = typeof props.useChat === "function" ? props.useChat(selectChatNodes) : void 0;
			const fromSession = typeof props.useSession === "function" ? props.useSession(selectSessionNodes) : void 0;
			const settledNodes = fromChat ?? fromSession ?? EMPTY_NODES;
			const projectedUsage = typeof props.useProjection === "function" ? props.useProjection("tokenUsage") : void 0;
			const projected = typeof props.useProjection === "function" ? props.useProjection("sessionStats") : void 0;
			/*
			 * 0.2.0 的槽位不给 sessionId，但提供 useSession 这个会话 store hook
			 * （官方就是 useSession((s) => s.sessionId)）；旧版没有它时回落到 ctx.sessions 记录的当前会话。
			 */
			const storeSessionId = typeof props.useSession === "function" ? props.useSession((s) => (s === void 0 ? void 0 : s.sessionId)) : void 0;
			const sessionId = props.sessionId ?? storeSessionId ?? currentSessionId;
			const hostData = useSessionTotals(sessionId);
			const hostUsage = react.useMemo(() => {
				if (hostData === null || hostData.turns.length === 0) return void 0;
				let uncached = 0;
				let cacheRead = 0;
				let cacheWrite = 0;
				let output = 0;
				for (const turn of hostData.turns) {
					const detail = turn.detail;
					if (detail === void 0 || detail === null) continue;
					uncached += detail.uncachedInputTokens ?? 0;
					cacheRead += detail.cacheReadTokens ?? 0;
					cacheWrite += detail.cacheWriteTokens ?? 0;
					output += detail.outputTokens ?? 0;
				}
				return {
					uncachedInputTokens: uncached,
					cacheReadTokens: cacheRead,
					cacheWriteTokens: cacheWrite,
					outputTokens: output,
					totalTokens: uncached + cacheRead + cacheWrite + output
				};
			}, [hostData]);
			const usage = projectedUsage !== void 0 ? projectedUsage : hostUsage;
			const projectedStats = react.useMemo(() => projected ?? deriveStats(settledNodes), [projected, settledNodes]);
			const stats = projectedStats !== void 0 && (projectedStats.steps > 0 || projectedStats.llmMs > 0 || projectedStats.toolMs > 0 || projectedStats.waitMs > 0) ? projectedStats : hostData === null ? projectedStats : {
				steps: hostData.totals.steps,
				llmMs: hostData.totals.llmMs,
				toolMs: hostData.totals.toolMs,
				waitMs: hostData.totals.waitMs
			};
			const waitMs = useWaitMs(sessionId, usage);
			const [openPill, setOpenPill] = react.useState(null);
			const hasTokens = usage !== void 0 && (billedInputTokens(usage) > 0 || usage.outputTokens > 0);
			/*
			 * 注意：这里以前每次渲染都 report()/beaconRender() 一次 —— report() 会发一个 HTTP 请求，
			 * 于是每次重渲染（包括流式输出、面板重定位）都打一次日志，是卡顿的隐形来源之一。
			 * 现在只保留挂载后那一次 DOM 渲染报告（下面的 effect）。
			 */
			react.useEffect(() => {
				try {
					const mine = document.querySelector("[data-composer-stats]");
					if (mine === null) {
						beaconDom("statsPills", "not-mounted");
						return;
					}
					const rect = mine.getBoundingClientRect();
					const style = getComputedStyle(mine);
					const row = mine.parentElement;
					const kids = row === null ? [] : [...row.children].map(describeElement);
					const domInfo = "rect=" + Math.round(rect.width) + "x" + Math.round(rect.height) + "@" + Math.round(rect.left) + "," + Math.round(rect.top) + " display=" + style.display + " vis=" + style.visibility + " opacity=" + style.opacity + " rowKids=" + kids.length + " [" + kids.join(" | ") + "]";
					beaconDom("statsPills", domInfo);
					report("dom:statsPills", domInfo);
				} catch (error) {
					beaconDom("statsPills", "err " + (error?.message ?? error));
				}
			}, []);
			const variant = props.variant;
			const timePill = stats !== void 0 && stats.steps > 0 ? safeRender("StatsTimePill", () => h(TimePill, {
				key: "time",
				stats,
				waitMs,
				t,
				open: openPill === "time",
				setOpen: (open) => {
					setOpenPill(open ? "time" : null);
				}
			})) : null;
			const usagePill = hasTokens ? safeRender("StatsUsagePill", () => h(UsagePill, {
				key: "usage",
				usage,
				t,
				open: openPill === "usage",
				setOpen: (open) => {
					setOpenPill(open ? "usage" : null);
				}
			})) : null;
			/*
			 * 0.2.1 的 dock 拆成两个条目（activity / usage），每个条目只渲染自己那枚 pill，
			 * 直接以「裸 anchor」形态嵌进 dock 那一行（与官方 pill 同构）。
			 * 0.1.5 / 0.2.0 只有一个 stats 条目，仍走下面「整行两枚」的旧形态。
			 */
			if (variant === "time" || variant === "usage") {
				const pill = variant === "time" ? timePill : usagePill;
				if (pill === null) return null;
				return h("span", {
					className: cls.anchor,
					"data-composer-stats": variant === "time" ? true : void 0
				}, pill);
			}
			if (timePill === null && usagePill === null) return null;
			return h("div", {
				className: cls.pillsRoot,
				"data-composer-stats": true
			}, timePill, usagePill);
		});
		//#endregion
		//#region 每轮收尾操作行：合并后的两枚 pill（list 槽，纯新增）
		let currentSessionId = void 0;
		/** 由 messageId 反查收尾节点（其 data 同时带该轮 tokenUsage / ttft / TPS）。 */
		function turnTailForMessage(snapshot, messageId) {
			if (snapshot === void 0 || snapshot === null || messageId === void 0) return void 0;
			const store = snapshot.nodes;
			if (store === void 0 || store === null || typeof store.values !== "function") return void 0;
			for (const node of store.values()) {
				if (node === null || typeof node !== "object" || node.kind !== "turn-tail") continue;
				const finalNode = node.data?.closing?.finalNode;
				if (finalNode !== undefined && finalNode !== null && finalNode.messageId === messageId) return node;
			}
			return void 0;
		}
		const selectTurnTailForMessage = (messageId) => (snapshot) => turnTailForMessage(snapshot, messageId);
		const TurnPills = react.memo(function TurnPills(props) {
			const t = useTranslate();
			const messageId = props.messageId;
			const storeSessionId = typeof props.useSession === "function" ? props.useSession((s) => (s === void 0 ? void 0 : s.sessionId)) : void 0;
			const sessionId = props.sessionId ?? storeSessionId ?? currentSessionId;
			const selector = react.useMemo(() => selectTurnTailForMessage(messageId), [messageId]);
			const node = typeof props.useChat === "function" ? props.useChat(selector) : void 0;
			const data = node === void 0 ? void 0 : node.data;
			const location = node === void 0 ? void 0 : node.location;
			const turnLocation = location !== void 0 && location !== null && (location.kind === "turn" || location.kind === "step") ? location.turn : void 0;
			/* 桌面版 0.2.0：assistant-actions 只传 messageId，useChat 的 store 形状也不同，
			   节点可能查不到；此时改从收尾行的 data-turn-tail 上读轮次（两版都有这个属性）。 */
			const [domTurn, setDomTurn] = react.useState(void 0);
			const storeTurn = turnLocation === void 0 || turnLocation === null ? void 0 : turnLocation.turn;
			const turn = storeTurn !== void 0 ? storeTurn : domTurn;
			const entry = useTurnEntry(sessionId, turn, messageId);
			/*
			 * 0.2.0 的 assistant-actions 槽只传 messageId：useChat 查不到收尾节点是常态。
			 * 轮次来源依次为「节点 location → data-turn-tail（挂载后回填）→ 主机端按 messageId 反查」，
			 * 主机端 /api/balance/turns 每轮都带 messageIds，所以总有一路能拿到轮次。
			 */
			const resolvedTurn = turn !== void 0 ? turn : entry === null || entry === void 0 ? void 0 : entry.turn;
			const wrapperRef = react.useRef(null);
			/* 总用时：优先节点里的 turn 起止；0.2.0 拿不到节点时用主机端 turn/start→turn/end 算出的 runMs。 */
			const runMs = turnLocation !== void 0 && turnLocation !== null && turnLocation.start !== void 0 && turnLocation.end !== void 0 ? Math.max(0, turnLocation.end.time - turnLocation.start.time) : entry?.runMs;
			const hasUsage = data?.tokenUsage !== void 0 || entry !== null;
			/* 本轮 pill 是否真的渲染出来：只有渲染了才给收尾行打标记去隐藏官方那两枚。 */
			const show = resolvedTurn !== void 0 && (hasUsage || runMs !== void 0);
			/*
			 * 收尾行标记 + 轮次回填：
			 *  - 只在 show 为真时给行打 data-statsline-turn-pills（CSS 据此隐藏官方 pill）；
			 *  - 同时从最近的 [data-turn-tail] 读轮次，补上 0.2.0 里 useChat 查不到节点的情况。
			 * 依赖 [show, resolvedTurn]，于是「空跑一次拿到轮次 → 再渲染出 pill」能收敛。
			 */
			react.useEffect(() => {
				const wrapper = wrapperRef.current;
				if (wrapper === null) return;
				const slot = wrapper.parentElement;
				const row = slot === null ? null : slot.parentElement;
				if (row !== null) {
					if (show) row.setAttribute("data-statsline-turn-pills", "");
					else row.removeAttribute("data-statsline-turn-pills");
				}
				const owner = typeof wrapper.closest === "function" ? wrapper.closest("[data-turn-tail]") : null;
				const raw = owner === null ? null : owner.getAttribute("data-turn-tail");
				if (raw !== null && raw !== void 0 && raw.length > 0) {
					const parsed = Number(raw);
					if (Number.isFinite(parsed) && parsed !== resolvedTurn) setDomTurn(parsed);
				}
				try {
					const rect = wrapper.getBoundingClientRect();
					const style = getComputedStyle(wrapper);
					const kids = row === null ? [] : [...row.children].map(describeElement);
					const domInfo = "rect=" + Math.round(rect.width) + "x" + Math.round(rect.height) + "@" + Math.round(rect.left) + "," + Math.round(rect.top) + " display=" + style.display + " vis=" + style.visibility + " owner=" + (owner === null ? "none" : "ok") + " show=" + (show ? 1 : 0) + " turn=" + (resolvedTurn === void 0 ? -1 : resolvedTurn) + " rowKids=" + kids.length + " [" + kids.join(" | ") + "]";
					beaconDom("turnPills", domInfo);
					report("dom:turnPills", domInfo);
				} catch (error) {
					beaconDom("turnPills", "err " + (error?.message ?? error));
				}
				return () => {
					if (row !== null) row.removeAttribute("data-statsline-turn-pills");
				};
			}, [show, resolvedTurn]);
			/*
			 * 即使暂时没有数据也要渲染这层 display:contents 的壳：有壳上面那个 effect 才跑得到，
			 * 才能读到 [data-turn-tail] 回填轮次（上一版先 return null，壳不存在 → 永远回填不了 → 每轮 pill 永不出现）。
			 */
			return h("span", {
				ref: wrapperRef,
				style: { display: "contents" }
			}, show && hasUsage ? safeRender("TurnUsagePanel", () => h(TurnUsagePanel, {
				t,
				turn: resolvedTurn ?? entry?.turn,
				tokenUsage: data?.tokenUsage,
				entry
			})) : null, show && runMs !== void 0 ? safeRender("TurnTimePanel", () => h(TurnTimePanel, {
				t,
				turn: resolvedTurn ?? entry?.turn,
				runMs,
				/* 主机端从完整事件日志算出的 TTFT/TPS 不受「已加载窗口」限制，优先使用。 */
				tokensPerSecond: entry?.tokensPerSecond ?? data?.tokensPerSecond,
				ttftMs: entry?.ttftMs ?? data?.ttftMs,
				entry
			})) : null);
		});
		//#endregion
		//#region 中断轮兜底（turnTail 槽）
		/**
		 * 正常收尾的轮次由 assistant-actions 里的 TurnPills 渲染；中断 / 报错的轮次官方只渲染
		 * turnTail 槽、没有 actions 行，所以这里补一个兜底条目：
		 * 只有当同一行里「没有」actions 槽时才渲染，于是两种轮次各出现一次 pill，不会重复。
		 */
		const TurnTailPills = react.memo(function TurnTailPills(props) {
			const t = useTranslate();
			const storeSessionId = typeof props.useSession === "function" ? props.useSession((s) => (s === void 0 ? void 0 : s.sessionId)) : void 0;
			const sessionId = props.sessionId ?? storeSessionId ?? currentSessionId;
			const wrapperRef = react.useRef(null);
			const [orphan, setOrphan] = react.useState(false);
			react.useEffect(() => {
				const wrapper = wrapperRef.current;
				if (wrapper === null || typeof wrapper.closest !== "function") return;
				const row = wrapper.closest("[data-turn-tail]");
				const hasActions = row !== null && row.querySelector("[data-slot='conversation.chat.assistant-actions']") !== null;
				setOrphan(!hasActions);
			}, []);
			/*
			 * 官方给 turnTail 的 props.turn 不是数字，而是轮次对象：
			 * { turn: 14, start: {time, seq}, end: {time, seq} }。
			 * 轮次号取 turn.turn；总用时优先用 start/end 的墙钟差（中断轮同样有效），
			 * 拿不到再回落到主机端算好的 runMs。
			 */
			const turnInfo = props.turn;
			const turn = turnInfo !== null && typeof turnInfo === "object" ? typeof turnInfo.turn === "number" ? turnInfo.turn : void 0 : typeof turnInfo === "number" ? turnInfo : void 0;
			const wallMs = turnInfo !== null && typeof turnInfo === "object" && turnInfo.start !== void 0 && turnInfo.end !== void 0 && typeof turnInfo.start.time === "number" && typeof turnInfo.end.time === "number" ? Math.max(0, turnInfo.end.time - turnInfo.start.time) : void 0;
			const entry = useTurnEntry(sessionId, turn, void 0);
			const runMs = wallMs !== void 0 ? wallMs : entry?.runMs;
			if (!orphan || turn === void 0) return h("span", { ref: wrapperRef, style: { display: "contents" } });
			return h("span", { ref: wrapperRef, style: { display: "contents" } }, entry !== null ? safeRender("TurnUsagePanel", () => h(TurnUsagePanel, {
				t,
				turn,
				tokenUsage: void 0,
				entry
			})) : null, runMs !== void 0 ? safeRender("TurnTimePanel", () => h(TurnTimePanel, {
				t,
				turn,
				runMs,
				tokensPerSecond: entry?.tokensPerSecond,
				ttftMs: entry?.ttftMs,
				entry,
				interrupted: true
			})) : null);
		});
		//#endregion
		//#region src/client/index.ts
		const inject = ["slots", "locale", "sessions"];
		function apply(ctx) {
			report("apply", "client plugin applied");
			ctx.effect(() => ctx.locale.register(NS, {
				zh,
				en
			}), "dsh-display-polish: dictionaries");
			const syncSession = () => {
				try {
					const snapshot = ctx.sessions.list.getSnapshot();
					currentSessionId = snapshot?.current;
				} catch {
					currentSessionId = void 0;
				}
			};
			syncSession();
			ctx.effect(() => {
				syncSession();
				const unsubscribe = ctx.sessions.list.subscribe(syncSession);
				return () => unsubscribe();
			}, "dsh-display-polish: session tracker");
			/**
			 * 注册槽位条目：先直接注册（槽位已声明时立刻生效），失败则按 250ms 重试，
			 * 最多 60 次（15 秒）——覆盖 ui-conversation / ui-chat 声明槽位的先后差异。
			 * 不依赖 slots.inject 的回调时机。
			 */
			const registerSlot = (scope, options, component, label) => {
				const slots = scope.slots;
				let disposable;
				let timer;
				let attempts = 0;
				const attempt = () => {
					if (disposable !== void 0) return;
					attempts += 1;
					try {
						disposable = slots.register(options, component);
						report("registered", label);
						try {
							localStorage.setItem("dsh-display-polish:beacon", label + "@" + new Date().toISOString());
						} catch {}
						return;
					} catch (error) {
						if (attempts === 1 || attempts % 20 === 0) console.warn("[dsh-display-polish] " + label + " 待槽位声明（第 " + attempts + " 次）：", error?.message ?? error);
						if (attempts < 60) timer = setTimeout(attempt, 250);
					}
				};
				scope.effect(() => () => {
					if (timer !== void 0) clearTimeout(timer);
					if (disposable !== void 0) disposable();
				}, label);
				attempt();
			};
			/*
			 * 只依赖 slots：0.2.0 起客户端不再提供 "conversation" 服务
			 * （ui-conversation 改用 uiSession.provide），继续 inject 它会永远等不到，
			 * 整个注册回调就不会执行 —— 插件看上去「没生效」。
			 */
			ctx.inject(["slots"], (scope) => {
				/*
				 * 官方 dock 的条目 id 随版本变过：
				 *   0.2.1 起：id "activity"（轮/步 + tok/s）与 id "usage"（token + 缓存命中），两个条目；
				 *   0.1.5 / 0.2.0：只有一个 id "stats"。
				 * 同一 id 上「priority 更低者渲染」，所以在两个 id 上各注册一个 -1 就能把官方两枚顶掉；
				 * 如果只按老 id 注册，官方两枚会照常出现 —— 一行里就有「插件 + 官方」两套 pill，直接溢出。
				 * 先看槽位当前的占位者决定用哪套 id，两套版本都能用。
				 */
				const dockIds = (() => {
					try {
						const snapshot = typeof scope.slots.snapshot === "function" ? scope.slots.snapshot("conversation.composer.dock") : void 0;
						const occupants = Array.isArray(snapshot) && snapshot.length > 0 && Array.isArray(snapshot[0].occupants) ? snapshot[0].occupants : [];
						if (occupants.some((item) => item !== null && typeof item === "object" && item.id === "activity")) return ["activity", "usage"];
						if (occupants.some((item) => item !== null && typeof item === "object" && item.id === "stats")) return ["stats"];
					} catch {}
					return ["activity", "usage"];
				})();
				dockIds.forEach((dockId, dockIndex) => {
					const variant = dockId === "activity" ? "time" : dockId === "usage" ? "usage" : void 0;
					const component = variant === void 0 ? StatsPillsPlus : (props) => h(StatsPillsPlus, {
						...props,
						variant
					});
					registerSlot(scope, {
						name: "conversation.composer.dock",
						id: dockId,
						priority: -1,
						order: dockIndex,
						locale: NS,
						registrant: "dsh-display-polish"
					}, component, "dsh-display-polish: dock pill " + dockId);
				});
				// list 槽的新 id：纯新增，官方产物链 / 收尾动作 / 反馈按钮一概不动。
				registerSlot(scope, {
					name: "conversation.chat.assistant-actions",
					id: "turn-cost",
					order: -10,
					locale: NS,
					registrant: "dsh-display-polish"
				}, TurnPills, "dsh-display-polish: turn pills");
				/*
				 * 中断轮兜底：官方对「没有收尾记录」的轮次只渲染 turnTail 槽、不给 assistant-actions。
				 * 这个条目只在同一行没有 actions 槽时才渲染（正常轮什么都不显示）。
				 */
				registerSlot(scope, {
					name: "conversation.chat.turnTail",
					id: "turn-pills-fallback",
					order: 90,
					locale: NS,
					registrant: "dsh-display-polish"
				}, TurnTailPills, "dsh-display-polish: interrupted turn pills");
			});
		}
		//#endregion
		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
