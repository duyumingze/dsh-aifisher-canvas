/**
 * edit 的 host 侧预校验与诊断（P0 参数/错误治理）。
 *
 * 背景：2026-12-15 的会话日志里，`invalidate` 的 26 次工具错误里有相当一部分是
 * `{"ok":false,"code":"INVALID"}` 裸回执——模型不知道是第几个 operation、哪个字段写错，
 * 只能原样重试或干脆放弃。画布侧的错误码是协议契约，不适合改；host 可以在**下发前**
 * 按同一份契约校验一遍，把错误变成 `operationIndex/kind/field/expected/example/hint`。
 *
 * 这里刻意只做「确定能判的」结构校验：类型/必填/允许字段/重复 ref。模型名是否存在、
 * 参数键是否被某模型接受，仍以画布返回为准（不做猜测性拒绝）。
 */

export const EDIT_OPERATION_KINDS = [
  'create',
  'update',
  'configure',
  'delete',
  'connect',
  'disconnect',
  'group',
  'ungroup',
  'renameGroup',
  'arrange',
  'duplicate',
] as const;

export type EditOperationKind = (typeof EDIT_OPERATION_KINDS)[number];

/** 每种 operation 允许出现的字段（来自 canvasControlProtocol.d.ts，一个不多）。 */
const ALLOWED_FIELDS: Record<EditOperationKind, readonly string[]> = {
  create: ['kind', 'ref', 'type', 'x', 'y', 'title', 'prompt', 'text'],
  update: ['kind', 'nodeId', 'patch'],
  configure: ['kind', 'nodeId', 'model', 'parameters'],
  delete: ['kind', 'nodeId'],
  connect: ['kind', 'sourceId', 'targetId', 'sourcePort'],
  disconnect: ['kind', 'sourceId', 'targetId', 'targetPort'],
  group: ['kind', 'ref', 'nodeIds', 'label'],
  ungroup: ['kind', 'groupId'],
  renameGroup: ['kind', 'groupId', 'label'],
  arrange: ['kind', 'nodeIds', 'columns'],
  duplicate: ['kind', 'nodes', 'x', 'y'],
};

const CREATE_TYPES = new Set(['Image', 'Video', 'Audio', 'Text']);
const UPDATE_PATCH_FIELDS = new Set(['title', 'prompt', 'text', 'x', 'y']);

export interface EditValidationIssue {
  message: string;
  operationIndex?: number;
  kind?: string;
  field?: string;
  expected?: string;
  example?: string;
  hint?: string;
  opKinds?: string[];
}

type ValidationResult =
  | { ok: true; operations: Array<Record<string, unknown>> }
  | { ok: false; issue: EditValidationIssue };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function stringList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => isNonEmptyString(item))
  );
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function fail(issue: EditValidationIssue): ValidationResult {
  return { ok: false, issue };
}

function fieldError(
  index: number,
  kind: string,
  field: string,
  expected: string,
  example: string,
  message?: string,
): ValidationResult {
  return fail({
    message:
      message ??
      `operations[${index}]（${kind}）的 ${field} 不合法：需要 ${expected}。`,
    operationIndex: index,
    kind,
    field,
    expected,
    example,
    hint: '按 expected/example 修正这一个字段；不要原样重发整批 operations。',
    opKinds: [...EDIT_OPERATION_KINDS],
  });
}

function checkAllowedFields(
  index: number,
  kind: EditOperationKind,
  operation: Record<string, unknown>,
): ValidationResult | null {
  const allowed = ALLOWED_FIELDS[kind];
  for (const key of Object.keys(operation)) {
    if (allowed.includes(key)) continue;
    return fail({
      message: `operations[${index}]（${kind}）不接受字段 "${key}"。`,
      operationIndex: index,
      kind,
      field: key,
      expected: `只允许：${allowed.join(', ')}`,
      example: `{"kind":"${kind}",...只写允许字段}`,
      hint:
        kind === 'update' || kind === 'create'
          ? '模型/参数请用 configure；分组请用 group/ungroup；不要把这些字段塞进本 operation。'
          : '字段名按契约写；多余字段会被画布整批拒绝。',
      opKinds: [...EDIT_OPERATION_KINDS],
    });
  }
  return null;
}

/** 下发前校验 edit.operations；通过时返回同一份数组（不复制语义，只保证是对象）。 */
export function validateEditOperations(operations: unknown): ValidationResult {
  if (!Array.isArray(operations) || operations.length === 0) {
    return {
      ok: false,
      issue: {
        message: 'edit 需要非空 operations 数组。',
        field: 'operations',
        expected: '非空数组',
        example:
          '[{"kind":"create","ref":"n1","type":"Image","title":"镜头 1","prompt":"雨夜街口"}]',
        hint: '一次 edit 可以合并多个 operation；不要发空数组。',
        opKinds: [...EDIT_OPERATION_KINDS],
      },
    };
  }

  const refs = new Map<string, number>();
  const rememberRef = (ref: string, index: number): ValidationResult | null => {
    const previous = refs.get(ref);
    if (previous !== undefined) {
      return fail({
        message: `operations[${index}] 的 ref "${ref}" 与 operations[${previous}] 重复。`,
        operationIndex: index,
        kind: 'ref',
        field: 'ref',
        expected: '同一次 edit 内唯一的 ref',
        example: `把后一个 ref 改成 "${ref}-2"`,
        hint: 'ref 只在本次 edit 内有效，不能复用；引用前面创建的节点直接写原 ref。',
        opKinds: [...EDIT_OPERATION_KINDS],
      });
    }
    refs.set(ref, index);
    return null;
  };

  const list: Array<Record<string, unknown>> = [];
  for (let index = 0; index < operations.length; index += 1) {
    const raw = operations[index];
    if (!isRecord(raw)) {
      return fieldError(
        index,
        'unknown',
        'operations[i]',
        '对象 {kind:...}',
        '{"kind":"delete","nodeId":"node-id"}',
        `operations[${index}] 必须是对象，收到 ${Array.isArray(raw) ? '数组' : typeof raw}。`,
      );
    }
    const kindValue = raw.kind;
    if (typeof kindValue !== 'string' || !(EDIT_OPERATION_KINDS as readonly string[]).includes(kindValue)) {
      return fail({
        message: `operations[${index}] 的 kind 不合法：${
          kindValue === undefined ? '缺少 kind' : JSON.stringify(kindValue)
        }。`,
        operationIndex: index,
        kind: typeof kindValue === 'string' ? kindValue : undefined,
        field: 'kind',
        expected: EDIT_OPERATION_KINDS.join(' | '),
        example: '{"kind":"update","nodeId":"n1","patch":{"prompt":"…"}}',
        hint: 'kind 必须是 11 种 operation 之一；先看 guide name:"edit"。',
        opKinds: [...EDIT_OPERATION_KINDS],
      });
    }
    const kind = kindValue as EditOperationKind;
    const operation = raw as Record<string, unknown>;
    const allowedIssue = checkAllowedFields(index, kind, operation);
    if (allowedIssue) return allowedIssue;

    switch (kind) {
      case 'create': {
        if (!isNonEmptyString(raw.ref)) {
          return fieldError(index, kind, 'ref', '非空字符串', '{"kind":"create","ref":"n1",...}');
        }
        const refIssue = rememberRef(raw.ref, index);
        if (refIssue) return refIssue;
        if (!isNonEmptyString(raw.type)) {
          return fieldError(index, kind, 'type', 'Image | Video | Audio | Text', '{"kind":"create","ref":"n1","type":"Image"}');
        }
        if (!CREATE_TYPES.has(raw.type)) {
          return fieldError(
            index,
            kind,
            'type',
            'Image | Video | Audio | Text（大小写敏感）',
            `{"kind":"create","ref":"n1","type":"Text","text":"剧本正文"}`,
            `operations[${index}] 的 type "${raw.type}" 不在 create 支持的类型里。`,
          );
        }
        for (const key of ['x', 'y'] as const) {
          if (raw[key] !== undefined && !finiteNumber(raw[key])) {
            return fieldError(index, kind, key, '有限数字', '{"kind":"create","ref":"n1","type":"Image","x":0,"y":0}');
          }
        }
        for (const key of ['title', 'prompt', 'text'] as const) {
          if (raw[key] !== undefined && typeof raw[key] !== 'string') {
            return fieldError(index, kind, key, '字符串', '{"kind":"create","ref":"n1","type":"Text","text":"正文"}');
          }
        }
        break;
      }
      case 'update': {
        if (!isNonEmptyString(raw.nodeId)) {
          return fieldError(index, kind, 'nodeId', '节点 id（或本次 create 的 ref）', '{"kind":"update","nodeId":"n1","patch":{"title":"新标题"}}');
        }
        if (!isRecord(raw.patch) || Object.keys(raw.patch).length === 0) {
          return fieldError(index, kind, 'patch', '非空对象 {title?,prompt?,text?,x?,y?}', '{"kind":"update","nodeId":"n1","patch":{"prompt":"新提示词"}}');
        }
        for (const [key, value] of Object.entries(raw.patch)) {
          if (!UPDATE_PATCH_FIELDS.has(key)) {
            return fieldError(
              index,
              kind,
              `patch.${key}`,
              'title | prompt | text | x | y',
              '{"kind":"update","nodeId":"n1","patch":{"prompt":"…"}}',
              `operations[${index}] 的 patch 不接受 "${key}"；改模型/参数用 configure。`,
            );
          }
          if (key === 'x' || key === 'y') {
            if (!finiteNumber(value)) {
              return fieldError(index, kind, `patch.${key}`, '有限数字', '{"kind":"update","nodeId":"n1","patch":{"x":120}}');
            }
          } else if (typeof value !== 'string') {
            return fieldError(index, kind, `patch.${key}`, '字符串', '{"kind":"update","nodeId":"n1","patch":{"title":"新标题"}}');
          }
        }
        break;
      }
      case 'configure': {
        if (!isNonEmptyString(raw.nodeId)) {
          return fieldError(index, kind, 'nodeId', '节点 id（或本次 create 的 ref）', '{"kind":"configure","nodeId":"n1","model":"模型名","parameters":{}}');
        }
        if (!isNonEmptyString(raw.model)) {
          return fieldError(index, kind, 'model', 'models 返回的模型显示名（逐字一致）', '{"kind":"configure","nodeId":"n1","model":"模型名","parameters":{}}');
        }
        if (!isRecord(raw.parameters)) {
          return fieldError(index, kind, 'parameters', '对象（键为模型参数名）', '{"kind":"configure","nodeId":"n1","model":"模型名","parameters":{"aspectRatio":"16:9"}}');
        }
        for (const [key, value] of Object.entries(raw.parameters)) {
          if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
            return fieldError(
              index,
              kind,
              `parameters.${key}`,
              '字符串/数字/布尔值',
              '{"kind":"configure","nodeId":"n1","model":"模型名","parameters":{"generateCount":1}}',
              `operations[${index}] 的 parameters.${key} 不是合法标量；嵌套对象会被画布拒绝。`,
            );
          }
        }
        break;
      }
      case 'delete': {
        if (!isNonEmptyString(raw.nodeId)) {
          return fieldError(index, kind, 'nodeId', '节点 id', '{"kind":"delete","nodeId":"node-id"}');
        }
        break;
      }
      case 'connect':
      case 'disconnect': {
        if (!isNonEmptyString(raw.sourceId)) {
          return fieldError(index, kind, 'sourceId', '节点 id 或本次 create 的 ref', `{"kind":"${kind}","sourceId":"a","targetId":"b"}`);
        }
        if (!isNonEmptyString(raw.targetId)) {
          return fieldError(index, kind, 'targetId', '节点 id 或本次 create 的 ref', `{"kind":"${kind}","sourceId":"a","targetId":"b"}`);
        }
        const portKey = kind === 'connect' ? 'sourcePort' : 'targetPort';
        if (raw[portKey] !== undefined && !(Number.isSafeInteger(raw[portKey]) && (raw[portKey] as number) >= 0)) {
          return fieldError(index, kind, portKey, '非负整数', `{"kind":"${kind}","sourceId":"a","targetId":"b","${portKey}":0}`);
        }
        break;
      }
      case 'group': {
        if (!isNonEmptyString(raw.ref)) {
          return fieldError(index, kind, 'ref', '非空字符串', '{"kind":"group","ref":"g1","nodeIds":["n1","n2"],"label":"第一组"}');
        }
        const refIssue = rememberRef(raw.ref, index);
        if (refIssue) return refIssue;
        if (!stringList(raw.nodeIds)) {
          return fieldError(index, kind, 'nodeIds', '非空字符串数组（节点 id 或本次 ref）', '{"kind":"group","ref":"g1","nodeIds":["n1","n2"],"label":"第一组"}');
        }
        if (typeof raw.label !== 'string') {
          return fieldError(index, kind, 'label', '字符串', '{"kind":"group","ref":"g1","nodeIds":["n1","n2"],"label":"第一组"}');
        }
        break;
      }
      case 'ungroup': {
        if (!isNonEmptyString(raw.groupId)) {
          return fieldError(index, kind, 'groupId', '分组 id', '{"kind":"ungroup","groupId":"group-id"}');
        }
        break;
      }
      case 'renameGroup': {
        if (!isNonEmptyString(raw.groupId)) {
          return fieldError(index, kind, 'groupId', '分组 id', '{"kind":"renameGroup","groupId":"group-id","label":"新名字"}');
        }
        if (typeof raw.label !== 'string') {
          return fieldError(index, kind, 'label', '字符串', '{"kind":"renameGroup","groupId":"group-id","label":"新名字"}');
        }
        break;
      }
      case 'arrange': {
        if (!stringList(raw.nodeIds)) {
          return fieldError(index, kind, 'nodeIds', '非空字符串数组', '{"kind":"arrange","nodeIds":["n1","n2"],"columns":2}');
        }
        if (!(Number.isSafeInteger(raw.columns) && (raw.columns as number) > 0)) {
          return fieldError(index, kind, 'columns', '正整数', '{"kind":"arrange","nodeIds":["n1","n2"],"columns":2}');
        }
        break;
      }
      case 'duplicate': {
        if (!Array.isArray(raw.nodes) || raw.nodes.length === 0) {
          return fieldError(index, kind, 'nodes', '非空数组 [{nodeId,ref}]', '{"kind":"duplicate","nodes":[{"nodeId":"n1","ref":"copy1"}],"x":0,"y":0}');
        }
        for (let itemIndex = 0; itemIndex < raw.nodes.length; itemIndex += 1) {
          const item = raw.nodes[itemIndex];
          if (!isRecord(item) || !isNonEmptyString(item.nodeId) || !isNonEmptyString(item.ref)) {
            return fieldError(
              index,
              kind,
              `nodes[${itemIndex}]`,
              '{nodeId,ref}（都为非空字符串）',
              '{"kind":"duplicate","nodes":[{"nodeId":"n1","ref":"copy1"}],"x":0,"y":0}',
            );
          }
          const key = `nodes[${itemIndex}]`;
          if (Object.keys(item).some((name) => name !== 'nodeId' && name !== 'ref')) {
            return fieldError(
              index,
              kind,
              key,
              '只允许 nodeId 与 ref',
              '{"kind":"duplicate","nodes":[{"nodeId":"n1","ref":"copy1"}],"x":0,"y":0}',
            );
          }
          const refIssue = rememberRef(item.ref, index);
          if (refIssue) return refIssue;
        }
        for (const key of ['x', 'y'] as const) {
          if (!finiteNumber(raw[key])) {
            return fieldError(index, kind, key, '有限数字', '{"kind":"duplicate","nodes":[{"nodeId":"n1","ref":"copy1"}],"x":0,"y":0}');
          }
        }
        break;
      }
    }
    list.push(operation);
  }
  return { ok: true, operations: list };
}

/**
 * 本次 edit 触碰到的 id（节点或分组），给「只回改动节点」的快照用。
 *
 * `created` 来自画布 edit 回执的 `{ref,id}[]`；`preSnapshot` 是可选的编辑前 read，
 * 用来把 ungroup 的组成员也纳入回执（删除/解组后它们就查不到了）。
 */
export function collectTouchedIds(
  operations: readonly unknown[],
  created: unknown,
  preSnapshot?: unknown,
): string[] {
  const createdById = new Map<string, string>();
  if (Array.isArray(created)) {
    for (const raw of created) {
      if (!isRecord(raw)) continue;
      if (typeof raw.ref === 'string' && typeof raw.id === 'string') {
        createdById.set(raw.ref, raw.id);
      }
    }
  }
  const resolve = (value: unknown): string =>
    typeof value === 'string' ? createdById.get(value) ?? value : '';

  const preGroupMembers = new Map<string, string[]>();
  if (isRecord(preSnapshot) && Array.isArray(preSnapshot.groups)) {
    for (const rawGroup of preSnapshot.groups) {
      if (!isRecord(rawGroup)) continue;
      if (typeof rawGroup.id !== 'string' || !Array.isArray(rawGroup.nodeIds)) continue;
      preGroupMembers.set(
        rawGroup.id,
        rawGroup.nodeIds.filter((id): id is string => typeof id === 'string' && id.length > 0),
      );
    }
  }

  const touched = new Set<string>();
  const add = (id: string): void => {
    if (id) touched.add(id);
  };
  for (const raw of operations) {
    if (!isRecord(raw)) continue;
    const kind = typeof raw.kind === 'string' ? raw.kind : '';
    switch (kind) {
      case 'create':
        add(resolve(raw.ref));
        break;
      case 'update':
      case 'configure':
      case 'delete':
        add(resolve(raw.nodeId));
        break;
      case 'connect':
      case 'disconnect':
        add(resolve(raw.sourceId));
        add(resolve(raw.targetId));
        break;
      case 'group': {
        add(resolve(raw.ref));
        if (Array.isArray(raw.nodeIds)) {
          for (const id of raw.nodeIds) add(resolve(id));
        }
        break;
      }
      case 'ungroup': {
        const groupId = resolve(raw.groupId);
        add(groupId);
        for (const member of preGroupMembers.get(groupId) ?? []) add(member);
        break;
      }
      case 'renameGroup':
        add(resolve(raw.groupId));
        break;
      case 'arrange':
        if (Array.isArray(raw.nodeIds)) {
          for (const id of raw.nodeIds) add(resolve(id));
        }
        break;
      case 'duplicate': {
        if (Array.isArray(raw.nodes)) {
          for (const item of raw.nodes) {
            if (isRecord(item) && typeof item.ref === 'string') add(createdById.get(item.ref) ?? '');
          }
        }
        break;
      }
    }
  }
  return [...touched];
}

/** 诊断用：本次 operations 的 kind 列表（画布返回 INVALID 时也能告诉模型发了什么）。 */
export function operationKinds(operations: unknown): string[] {
  if (!Array.isArray(operations)) return [];
  return operations
    .map((raw) => (isRecord(raw) && typeof raw.kind === 'string' ? raw.kind : '?'))
    .slice(0, 40);
}
