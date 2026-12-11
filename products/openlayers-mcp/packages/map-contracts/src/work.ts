import { z } from 'zod'

/** Immutable product-owned work versions. A work is a named lineage of
 * committed MapSessionSnapshot revisions; saving never rewrites an old one. */
export const workSources = ['ai', 'manual'] as const
export type WorkSource = (typeof workSources)[number]

export const MAX_WORK_TITLE_LENGTH = 120

const workIdSchema = z.string().uuid()
const revisionSchema = z.number().int().positive()

export const workToolSchemas = {
  work_list: z.object({}),
  work_get: z.object({
    workId: workIdSchema,
    revision: revisionSchema.optional(),
  }),
  work_save: z.object({
    workId: workIdSchema.optional(),
    title: z.string().trim().min(1).max(MAX_WORK_TITLE_LENGTH).optional(),
    source: z.enum(workSources).optional(),
  }),
  work_open: z.object({
    workId: workIdSchema,
    revision: revisionSchema.optional(),
  }),
} as const

export type WorkToolName = keyof typeof workToolSchemas

export const workToolDescriptions: Record<WorkToolName, string> = {
  work_list:
    'List saved works and their immutable versions for the current space, newest first. Requires SQLite session persistence.',
  work_get:
    'Read one saved work and its version history. Pass revision to inspect one immutable version. Requires SQLite session persistence.',
  work_save:
    'Copy the current committed map session into a new immutable work version. Omit workId to create a new work. Requires SQLite session persistence; never changes existing versions.',
  work_open:
    'Create a new durable map session from one immutable work version so work can continue. Omit revision to use the latest version. Requires SQLite session persistence.',
}
