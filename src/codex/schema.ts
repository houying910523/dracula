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
