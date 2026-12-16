/**
 * canvas_control 的按需使用手册（action:"guide"）。
 *
 * 工具描述只放每次请求都必须看到的核心；11 种 operation 字段、各 action 必填参数、
 * 错误码矩阵这些长尾内容放这里，用 guide topic 一次读一篇（约 0.5–1.2K 字符），
 * 不再用「先去读源码/契约文档」的方式让模型付大段上下文。
 */
import { GUIDE_TOPICS, type GuideTopic } from './actionCatalog';

const GUIDES: Record<GuideTopic, string> = {
  overview: `【画布助手手册｜overview】
你在操作一个 AIFISHER 无限画布。查看/修改画布、建节点、改提示词、出图/视频/音频、落分镜或资产，一律用 canvas_control；纯知识问答不调用。

最短路径：models 查模型 → edit 一次合并多个 operation（revision 可省略，成功只回改动节点）→ prepareGeneration 准备批次 → 停手等用户在画布 UI 点「确认本批生成与费用」→ 生成事件到来后 preview（有视觉能力再 read_image）→ 失败则改原因再准备。

铁律：
1. 生成只到 prepareGeneration；永不调用 runGeneration 或预算授权。
2. configure 的 model 必须是 models 返回的显示名；参数键必须来自该模型定义；换模型与设参数写进同一次 configure。
3. 不要为了验证改没改成功再 read；edit 回执就是本次改动节点。
4. 不确定字段/错误怎么修，先 action:"guide" 读对应 topic；不要猜。
5. 画布未打开（NO_OPEN_CANVAS）时请用户先打开画布和项目，不要连续重试。
6. 回答简短中文，不贴大段 JSON/工具原文。`,

  edit: `【画布助手手册｜edit】
edit 参数：operations:[{kind,...}]；一次可做多步。revision 可省略，host 自动补；create/重复建节点会自动落位避让。

11 种 operation：
- create {ref,type:"Image"|"Video"|"Audio"|"Text",x?,y?,title?,prompt?,text?}。Text 的 text 是正文、prompt 是转换模板；只给 prompt 会被当正文。
- update {nodeId,patch:{title?,prompt?,text?,x?,y?}}。改模型/参数用 configure。
- configure {nodeId,model,parameters:{...}}。参数键和模型名只信 models 当次返回；parameters 只收字符串/数字/布尔值。
- delete {nodeId}
- connect/disconnect {sourceId,targetId,sourcePort?/targetPort?}
- group {ref,nodeIds,label}；ungroup {groupId}；renameGroup {groupId,label}；arrange {nodeIds,columns}
- duplicate {nodes:[{nodeId,ref}],x,y}

要点：
1. 本轮 create 的 ref 可直接作为后续 operation 的 nodeId/sourceId/targetId；同一次 edit 内 ref 不能重复。
2. 不要给 create/update/configure 塞 locks/model/parameters/groupId 等不属于该 kind 的字段，整批会被拒。
3. configure 触发换模型时未显式传的高级参数会被重置；目标节点在生成中/有待结算尝试时 configure 会 INVALID。
4. 失败先看 operationIndex/field/expected/example，只修那一处再重发；不要原样重试。
5. 一次 edit 成功回 {ok,revision,operationId,created,snapshot:{nodes:[本次改动]}}；operationId 可给 undo。
例：[{"kind":"create","ref":"s1","type":"Image","title":"镜头 1","prompt":"雨夜街口"},{"kind":"configure","nodeId":"s1","model":"模型名","parameters":{"aspectRatio":"16:9"}}]`,

  read: `【画布助手手册｜read】
read 默认：节点最多 30 条、字段精简（不含 lastFrame/compositorGraph/textRichContent/parameters），prompt/textContent 截到 240 字；超页带 readSummary.nextOffset/truncated。继续读：read {offset:下一页,limit:1-200}。要某节点全文/参数：detail:"full"（原样，不裁剪）。

view:"digest"：不回正文，只给 counts（按类型/状态）、edgeCount、groups、selectedNodeIds、hints；最多列 60 个节点。做多步规划先看摘要。

action:"query"：按邻域或关键词定向找节点。
- {nodeId,path:"self"|"upstream"|"downstream"|"connected",depth:1-3}
- {keyword?,type?,page?,pageSize?}
只回命中节点与两端都在结果里的连线。

action:"preview"：{nodeIds?} 把有结果的节点解析成本机文件路径；图片用 read_image 自评，视频/音频需画面时可再用 command 的 media 截帧。preview 不改画布。没有视觉能力的模型不要调 read_image，把 preview 的路径交给用户确认。

@节点引用：用户消息里的 @[标题](aifisher-node:id) 会由宿主附一条只读快照；要最新状态仍用 read/query。`,

  generation: `【画布助手手册｜generation】
1) models：{type?:"Image"|"Video"|"Audio"|"Text", name?}；type 可写小写 image/video/audio/text，缺省按 Image。指定 name 才返回该模型的参数定义（JSON，约 1.2K 内）。
2) recipe：{recipe:{name:"shot-list",shots:[{title?,prompt,type?,model?,parameters?}],anchorId?,columns?}}。一次展开全部镜头，最多 24 个；默认不连到剧本节点；不回全量快照。
3) prepareGeneration：{nodeIds}，最多 20 个；只产出 awaiting-approval 计划，不花钱。用户确认在画布 UI。
- 同一项目已有 pending/running 批次：同 nodeIds 直接返回 reused:true；不同则 PENDING_BATCH_EXISTS（带已有 planId/节点）——先让用户确认或取消（cancelTask 取消任务，不是批次），不要叠第二个批次。
4) cancelTask：{nodeIds:[一个任务节点]}；取消正在生成的任务。
5) tasks：查看任务状态，可按 nodeIds 过滤。
6) 生成事件是宿主通知，不是用户发言：先 preview；只有当前模型支持图像输入才 read_image 看图，再把「收下/重跑/挪后期」告诉用户。无视觉能力时把 preview 路径交给用户确认；失败先修原因（缺节点/模型未开通/提示词/参数），再 prepareGeneration 重新准备。
红线：永不调用/绕过 runGeneration；确认与费用授权只在画布 UI。`,

  pipeline: `【画布助手手册｜pipeline】
创作类任务先用 skillLoad 载入 canvas-film-pipeline；按阶段推进，一次只载一个阶段模块；每阶段最多读 2 个 references、合计 ≤60K 字符；大模块用 skillLoad{file} 按需读。

memory：{op:"list"} | {op:"set",kind:"style|character|model|param|rule|note",text,key?,importance?} | {op:"remove",id} | {op:"anchor-add"|"anchor-set"|"anchor-remove",...}。锚点引用角色定妆/画风参考节点；记忆/进度会自动注入画布会话。
consistency：{op:"status"} | {op:"lock"|"unlock",nodeIds?}。把全部锚点接到镜头；先有锚点才能 lock。
assetlibrary：{op:"list"} | {op:"add"|"update",kind:"character|scene|prop|style",name,prompt,tags?,nodeId?} | {op:"remove",id} | {op:"link",id,nodeId} | {op:"import",locks:[...]} | {op:"use",id,nodeIds?}。use 会把定妆节点登记为锚点并锁到镜头。
camera：{op:"list"} | {op:"set",enabled?,body?,lens?,focalLength?,aperture?} | {op:"apply"|"strip",nodeIds?} | {op:"reset"}。body/lens 用 list 返回的 id（也认中英文名）；apply 幂等写入提示词末尾。
intent：{op:"compile"|"apply",brief,shots?,type?,aspectRatio?,duration?,model?,style?,includeLocks?,qualityAnchor?,limitClause?,columns?,anchorId?}。compile 只回计划；apply 一次落画布。
crew：{op:"plan",brief,shots?,roles?} 生成任务包；{op:"receive",role,deliverable:{shots?/locks?/verdicts?},apply?,importLocks?} 回收校验，apply:true 才展开。
skills / skillLoad：列出/载入技能；skills 会附 references 顶层清单（path+bytes），name 可只查一个。skillLoad 返回完整 SKILL.md 正文；带 file:"references/contract-canvas.md" 只读该参考文件（只收 references/ 相对路径、拒绝 .. 与绝对路径、单文件 ≤80K）。`,

  state: `【画布助手手册｜state】
progress：{op:"get"} | {op:"clear"} | {op:"set",phase,brief?,approvedPlan?,approvedNodeIds?,referenceNodeIds?,note?}。phase 取 intake/concept/script/breakdown/references/storyboard/video/audio/review/complete；首次必填。每回合会随项目记忆注入。
spend：项目级生成估算账本与软预算（只估算、不授权）。{op:"summary"} | {op:"entries",entries?} | {op:"set-budget",budgetCny} | {op:"clear-budget"}。金额按本地价目（ZZAI/百炼图像 profile）估算，未知模型计 unknownItems；软预算只告警、不拦截，确认仍只在画布 UI。
copilot：{ } → summaries + suggestions + consistency + memory 计数；用来决定下一步。
review：{op:"scan"|"fix",apply?}。scan 只读：提示词结构、锚点覆盖、结果文件格式/尺寸/大小、失败归因；最多回 20 条节点问题（summary 里仍有总数）。fix 给追加式修补计划，apply:true 才写回。不做主观画质打分；画面判断用 preview + read_image。
projects：{name?,offset?} 列出/搜索项目。
assets：{name?,offset?} 搜索素材库可导入素材。
使用建议：接手项目先 read view:"digest" → progress → copilot；改画布失败时看 errors 手册。`,

  job: `【画布助手手册｜job】
job 是 host 侧后台长任务：read → shots → lock → prepare → 等确认 → 失败自动准备重试批次 → 汇报。它只调用 prepareGeneration，不审批、不花钱。

op：
- create：{name,shots:[{title?,prompt,type?,model?,parameters?}],columns?,anchorId?,lockAnchors?,prepare?,retry?:{enabled?,maxAttempts?}}；也可以只给 brief（{brief:"一句话",shotsCount?,type?,aspectRatio?,duration?,model?,style?}），host 用意图编译器生成 shots。
- list：列出（当前项目）
- status：{id} 查进度
- cancel：{id} 取消

create 成功回 job 与提示：后台建节点/锁参考/准备批次，然后等用户在画布右下角点「确认本批生成与费用」。用 status 查，不要轮询过密；通知会推到会话。
失败/重试：失败节点会自动准备重试批次（仍需用户确认）。job 的 id 不是节点 id；准备批次节点看 job 或 events。`,

  errors: `【画布助手手册｜errors】
失败统一是 {ok:false, code, message, ...}，常见附带：hint（下一步）、missing/expected/example（缺什么/该写什么）、operationIndex/kind/field（edit 第几条哪个字段）、action、result（画布原始回执）、opKinds、revision、retryable。

错误矩阵：
- INVALID：参数结构错。edit 先看 operationIndex/field/expected/example，只修那一处；configure 多半是模型名/参数键不是 models 返回的。
- NEED_COMMAND：顶层参数不完整（如 command 缺 command.action、edit 缺 operations）。按 expected/example 补齐。
- CONFLICT：revision 过期或批次/节点状态冲突。重新 read 取当前 revision；prepare 的 CONFLICT 先看 PENDING_BATCH_EXISTS。
- PENDING_BATCH_EXISTS：已有待确认/运行批次，回执带 planId 与已有 nodeIds；同批已返回 reused:true，不同批不要叠发。
- TOO_MANY_NODES：一批超过 20 节点，拆两批或先 recipe 落节点再分批准备。
- NO_OPEN_CANVAS：画布/项目没打开，retryable:false；请用户先打开画布并打开项目，不要连续重试。
- NEED_REVISION：宿主读不到 revision；先 action:"read" 再重试。
- NOT_FOUND / NODE_GONE：节点/分组/资产不存在——重新 read/query 确认 id。
- UNAVAILABLE：通道/服务没就绪（模型未配置、画布内部不支持），按 message 修环境；不要原样重试。
- CLOUD_NOT_CONFIGURED / AUTH / QUOTA：模型渠道问题；如实告诉用户，不要假装生成过。
- CANVAS_BRIDGE_FAILED：画布页面不可达；检查是否被切走/关闭。

通用纪律：读 code/message/hint，先改一个具体原因；不要原样重发同一调用。
模型健康：连续看到 AUTH/QUOTA/429 时，如实告诉用户当前来源不可用（换可用模型或充值），不要在画布工具里原样重试；回复保持简短，简单任务默认推理档 high 即可、非必要不要 max。`,
};

export function guideTopics(): ReadonlyArray<{ name: GuideTopic; title: string; description: string }> {
  return GUIDE_TOPICS;
}

export function guideText(topic: string | undefined): { topic: GuideTopic; text: string } | { error: string } {
  const name = (topic && topic.trim() ? topic.trim() : 'overview') as GuideTopic;
  if (!Object.prototype.hasOwnProperty.call(GUIDES, name)) {
    return { error: `未知 guide topic：${String(topic)}（可用：${GUIDE_TOPICS.map((item) => item.name).join(' / ')}）。` };
  }
  return { topic: name, text: GUIDES[name] };
}

export { GUIDE_TOPICS };
