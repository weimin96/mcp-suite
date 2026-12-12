import { z } from 'zod'

const invalidXmlCharacter = /[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u

function text(maxLength: number) {
  return z.string().max(maxLength).trim().min(1).refine(
    value => !invalidXmlCharacter.test(value),
    'Text contains characters that cannot be written to a PPTX file',
  )
}

const title = text(100).refine(value => !/[\r\n\t]/.test(value), 'Use a single line for the title')
const bullet = text(130).refine(value => !/[\r\n\t]/.test(value), 'Use a single line per bullet')

export const presentationSchema = z.strictObject({
  title,
  theme: z.enum(['modern', 'minimal', 'dark']).default('modern'),
  aspectRatio: z.enum(['16:9', '4:3']).default('16:9'),
  slides: z.array(z.strictObject({
    title,
    body: text(640).optional(),
    bullets: z.array(bullet).min(1).max(8).optional(),
  })).min(1).max(24),
})

export type Presentation = z.infer<typeof presentationSchema>
