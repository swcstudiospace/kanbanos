import { z } from "zod";

export const kanbanosProtocolTraceSchema = z
  .object({
    traceId: z.string().min(1).optional(),
    parentId: z.string().min(1).optional(),
    spanId: z.string().min(1).optional(),
    traceparent: z.string().min(1).optional(),
  })
  .strict();
export type KanbanOSProtocolTrace = z.infer<typeof kanbanosProtocolTraceSchema>;
