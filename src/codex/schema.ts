import { CodexProtocolError } from './codex-endpoint';
import { z } from 'zod';

const notificationSchema = z.enum([
  'turn/started',
  'turn/plan/updated',
  'item/started',
  'item/completed',
  'turn/completed',
  'serverRequest/resolved',
  'thread/status/changed',
  'error',
]);
const requestSchema = z.enum([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'item/tool/requestUserInput',
  'mcpServer/elicitation/request',
]);
const idSchema = z.union([z.string(), z.number().int()]);
const rpcMessageSchema = z
  .looseObject({
    id: idSchema.optional(),
    method: z.string().optional(),
    params: z.unknown().optional(),
    error: z.object({ code: z.number(), message: z.string() }).optional(),
  })
  .refine(
    (message) =>
      message.method !== undefined ||
      (message.id !== undefined && 'result' in message !== 'error' in message),
  );
const threadSchema = z.looseObject({
  id: z.string().min(1),
  name: z.string().nullable().optional(),
  cwd: z.string().min(1),
});
const turnSchema = z.looseObject({
  id: z.string().min(1),
  items: z.array(z.unknown()),
  itemsView: z.enum(['notLoaded', 'summary', 'full']),
});
const cursorSchema = z.string().nullable();

const threadIdSchema = z.string().min(1);
const turnIdSchema = z.string().min(1);
const requestIdSchema = z.union([z.string().min(1), z.number().int()]);

const requestBaseSchema = z.object({
  threadId: threadIdSchema,
  turnId: turnIdSchema,
  itemId: z.string().min(1),
  startedAtMs: z.number().int().nonnegative(),
});

const commandExecutionRequestSchema = requestBaseSchema
  .extend({
    kind: z.enum(['command', 'humanCommand', 'writeStdin']),
    environmentId: z.string().nullable(),
    reason: z.string().nullable().optional(),
    command: z.string().nullable().optional(),
    cwd: z.string().nullable().optional(),
  })
  .loose();

const fileChangeRequestSchema = requestBaseSchema
  .extend({
    reason: z.string().nullable().optional(),
    grantRoot: z.string().nullable().optional(),
  })
  .loose();

const permissionsRequestSchema = requestBaseSchema
  .extend({
    environmentId: z.string().nullable(),
    cwd: z.string().min(1),
    reason: z.string().nullable(),
    permissions: z.looseObject({
      network: z.unknown().nullable(),
      fileSystem: z.unknown().nullable(),
    }),
  })
  .loose();

const toolUserInputRequestSchema = requestBaseSchema
  .extend({
    questions: z
      .array(
        z.object({
          id: z.string().min(1),
          header: z.string(),
          question: z.string(),
          isOther: z.boolean(),
          isSecret: z.boolean(),
          options: z.array(z.object({ label: z.string(), description: z.string() })).nullable(),
        }),
      )
      .min(1),
    isBlocking: z.boolean(),
    autoResolutionMs: z.number().int().nonnegative().nullable(),
  })
  .loose();

const elicitationBaseSchema = z.object({
  threadId: threadIdSchema,
  turnId: turnIdSchema.nullable(),
  serverName: z.string().min(1),
  environmentId: z.string().nullable(),
  _meta: z.unknown().nullable(),
});

const elicitationRequestSchema = z.union([
  elicitationBaseSchema.extend({
    mode: z.literal('openai/userVerification'),
    title: z.string(),
    description: z.string(),
    challenge: z.string(),
  }),
  elicitationBaseSchema.extend({
    mode: z.literal('form'),
    message: z.string(),
    requestedSchema: z.object({
      type: z.literal('object'),
      properties: z.looseObject({}),
      required: z.array(z.string().min(1)).optional(),
    }),
  }),
  elicitationBaseSchema.extend({
    mode: z.enum(['openai/form', 'openaiForm']),
    message: z.string(),
    requestedSchema: z.unknown(),
  }),
  elicitationBaseSchema.extend({
    mode: z.literal('url'),
    message: z.string(),
    url: z.string(),
    elicitationId: z.string().min(1),
  }),
]);

export const codexRequestSchema = z.discriminatedUnion('method', [
  z.object({
    method: z.literal('item/commandExecution/requestApproval'),
    params: commandExecutionRequestSchema,
  }),
  z.object({
    method: z.literal('item/fileChange/requestApproval'),
    params: fileChangeRequestSchema,
  }),
  z.object({
    method: z.literal('item/permissions/requestApproval'),
    params: permissionsRequestSchema,
  }),
  z.object({
    method: z.literal('item/tool/requestUserInput'),
    params: toolUserInputRequestSchema,
  }),
  z.object({
    method: z.literal('mcpServer/elicitation/request'),
    params: elicitationRequestSchema,
  }),
]);

const notificationParamsSchema = z
  .object({
    threadId: threadIdSchema,
    turnId: turnIdSchema.optional(),
    item: z.looseObject({ type: z.string().min(1) }).optional(),
    turn: z
      .object({
        id: turnIdSchema,
        status: z.string().optional(),
        error: z.object({ message: z.string() }).nullable().optional(),
      })
      .loose()
      .optional(),
    explanation: z.string().nullable().optional(),
    plan: z.array(z.looseObject({})).optional(),
    status: z.looseObject({ type: z.string().optional() }).optional(),
    requestId: requestIdSchema.optional(),
    error: z.object({ message: z.string() }).optional(),
    willRetry: z.boolean().optional(),
  })
  .loose();

export const codexNotificationSchema = z.discriminatedUnion('method', [
  z.object({ method: z.literal('turn/started'), params: notificationParamsSchema }),
  z.object({ method: z.literal('turn/plan/updated'), params: notificationParamsSchema }),
  z.object({ method: z.literal('item/started'), params: notificationParamsSchema }),
  z.object({ method: z.literal('item/completed'), params: notificationParamsSchema }),
  z.object({ method: z.literal('turn/completed'), params: notificationParamsSchema }),
  z.object({ method: z.literal('serverRequest/resolved'), params: notificationParamsSchema }),
  z.object({ method: z.literal('thread/status/changed'), params: notificationParamsSchema }),
  z.object({ method: z.literal('error'), params: notificationParamsSchema }),
]);

function parse<T>(schema: z.ZodType<T>, value: unknown, method: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new CodexProtocolError(`Invalid Codex payload: ${method}`);
  }
  return result.data;
}

export {
  notificationSchema,
  requestSchema,
  idSchema,
  rpcMessageSchema,
  threadSchema,
  turnSchema,
  cursorSchema,
  parse,
};
