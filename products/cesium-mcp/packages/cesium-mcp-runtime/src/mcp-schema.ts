import { fromJsonSchema } from '@modelcontextprotocol/server'
import type { StandardSchemaWithJSON } from '@modelcontextprotocol/server'
import {
  addFormats,
  Ajv,
  AjvJsonSchemaValidator,
} from '@modelcontextprotocol/server/validators/ajv'
import type { JsonSchema } from 'cesium-mcp-contracts'

const ajv = new Ajv({
  allErrors: true,
  strict: false,
  useDefaults: true,
})
addFormats(ajv)

const validator = new AjvJsonSchemaValidator(ajv)

/**
 * Wrap the canonical JSON Schema for SDK v2 while retaining the default-value
 * behavior that the previous Zod adapter provided.
 */
export function createMcpInputSchema(schema: JsonSchema): StandardSchemaWithJSON {
  return fromJsonSchema(schema, validator)
}

/**
 * Validate against a broader schema while advertising a narrower one.
 *
 * Thread-bound Cesium requests hide sessionId from tools/list because the
 * host already binds the browser session in a trusted request header. Older
 * agents may still echo that same sessionId back in tool arguments. Accepting
 * it at validation time lets the runtime verify/ignore that redundant value
 * without re-advertising it to new clients.
 */
export function createMcpInputSchemaWithAdvertisedSchema(
  validationSchema: StandardSchemaWithJSON,
  advertisedSchema: JsonSchema,
): StandardSchemaWithJSON {
  const standard = validationSchema['~standard']
  return {
    '~standard': {
      ...standard,
      jsonSchema: {
        input: () => advertisedSchema,
        output: () => advertisedSchema,
      },
    },
  }
}

/** Wrap a canonical output JSON Schema for SDK v2 registration and validation. */
export function createMcpOutputSchema(schema: JsonSchema): StandardSchemaWithJSON {
  return fromJsonSchema(schema, validator)
}
