export type JsonSchema = Record<string, unknown>

export type CesiumToolLocale = 'en' | 'zh-CN'

export interface CesiumToolAnnotations {
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
  untrustedContentHint?: boolean
}

export interface CesiumToolLocalization {
  description: string
  parameters: Readonly<Record<string, string>>
}

export interface CesiumToolContract {
  name: string
  title: string
  description: string
  inputSchema: JsonSchema
  outputSchema: JsonSchema
  annotations: CesiumToolAnnotations
  localizations: Readonly<Record<CesiumToolLocale, CesiumToolLocalization>>
}

/** Collections with an explicit Cesium draw order. IDs are ordered bottom to top. */
export type CesiumLayerOrderGroup = 'imagery' | 'dataSource' | 'primitive'

export interface CesiumLayerOrder {
  layerIds: string[]
}
