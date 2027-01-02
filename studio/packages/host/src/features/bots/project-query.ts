import { z } from "zod";

const terms = z.array(z.string().trim().min(1).max(100).refine(s=>!/[\x00-\x1f:]/u.test(s) && !/^(?:[\\/]|\.\.)|[\\/]\.\.(?:[\\/]|$)/u.test(s))).min(1).max(4);
export const projectQuery = z.discriminatedUnion("kind",[
  z.object({kind:z.literal("git"),limit:z.number().int().min(1).max(10).optional(),today:z.boolean().optional(),files:z.boolean().optional(),
    changes:z.enum(["staged","unstaged","untracked","all"]).optional(),workingFiles:terms.optional()}).strict(),
  z.object({kind:z.literal("files"),terms}).strict(),
  z.object({kind:z.literal("source"),terms,trace:z.boolean().optional()}).strict(),
  z.object({kind:z.literal("diff"),revision:z.string().regex(/^(?:latest|working|[a-f0-9]{7,64})$/i)}).strict(),
  z.object({kind:z.literal("previous")}).strict(),
]);
export type ProjectQuery = z.infer<typeof projectQuery>;
